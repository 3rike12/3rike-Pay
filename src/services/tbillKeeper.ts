import { prisma } from "@/db/prisma";
import { acquireLock } from "@/utils/idempotency";
import { createLogger } from "@/utils/logger";
import { liquidatedMessage, paidOutMessage } from "@/bot/tbills";
import { TbillError, keeperCall, listPositions, type KeeperAction, type PositionView } from "@/services/tbillVault";

const logger = createLogger("tbill-keeper");

// ============================================
// The keeper: the background job that finishes what people started.
//
//   - a bill that has MATURED is settled: the profit is paid and the collateral returned;
//   - a position past the at-risk line is LIQUIDATED: closed early, taking the interest and a fee.
//
// Both are calls anyone may make on the contract, and the money only ever goes to the position's owner. So the
// keeper's key is just a fee payer: it can pay for a call, but it cannot move anyone's funds or take any.
// Every call is guarded by the contract (a position closes once; one not due is refused), so running two
// keepers, or running a pass twice, is safe: the second finds nothing to do.
//
// Without TBILL_KEEPER_SECRET the keeper does not run, and bills simply wait until someone calls `settle`.
// ============================================

export interface KeeperDeps {
  /** Every wallet with positions we know of, and the person each belongs to. */
  owners(): Promise<Array<{ owner: string; userId: string }>>;
  positions(owner: string): Promise<PositionView[]>;
  /** Make the call. Resolves with what the contract returned (7-decimal units). */
  act(action: KeeperAction, owner: string, id: number): Promise<{ amountStroops: bigint }>;
  notify(userId: string, text: string): Promise<void>;
  now(): number;
  /** The most calls in one pass, so a backlog is worked through steadily instead of all at once. */
  maxActions?: number;
}

export interface KeeperReport {
  settled: number;
  liquidated: number;
  /** Not due, already closed, or no longer at risk by the time we looked: nothing to do. */
  skipped: number;
  failed: number;
}

/** Contract answers that mean "nothing to do here", not "something is wrong". */
const NOTHING_TO_DO = new Set([9 /* not matured */, 10 /* already closed */, 13 /* not at risk */]);

const units = (stroops: bigint) => Number(stroops) / 10_000_000;

export async function runKeeperPass(deps: KeeperDeps): Promise<KeeperReport> {
  const report: KeeperReport = { settled: 0, liquidated: 0, skipped: 0, failed: 0 };
  const limit = deps.maxActions ?? 20;
  let acted = 0;

  // One entry per wallet, even if it is linked by more than one row.
  const seen = new Map<string, string>();
  for (const o of await deps.owners()) if (!seen.has(o.owner)) seen.set(o.owner, o.userId);

  for (const [owner, userId] of seen) {
    if (acted >= limit) break;
    let positions: PositionView[];
    try {
      positions = await deps.positions(owner);
    } catch (error: any) {
      logger.warn("Could not read a wallet's positions", { error: error?.message });
      report.failed++;
      continue;
    }

    for (const p of positions) {
      if (acted >= limit) break;
      if (p.settled) continue;
      const due = deps.now() / 1000 >= p.maturesAt;
      const action: KeeperAction | null = due ? "settle" : p.atRisk ? "liquidate" : null;
      if (!action) continue;

      acted++;
      try {
        const { amountStroops } = await deps.act(action, owner, p.id);
        if (action === "settle") {
          report.settled++;
          await tell(deps, userId, paidOutMessage({ collateralUnits: p.collateralUnits, collateralSymbol: p.collateralSymbol, payoutNgn: units(amountStroops) }));
        } else {
          report.liquidated++;
          await tell(deps, userId, liquidatedMessage({ collateralUnits: p.collateralUnits, collateralSymbol: p.collateralSymbol, seizedUnits: units(amountStroops) }));
        }
      } catch (error: any) {
        if (error instanceof TbillError && error.code !== undefined && NOTHING_TO_DO.has(error.code)) {
          report.skipped++;
        } else {
          // One position failing (a network blip) must never stop the rest; the next pass tries it again.
          report.failed++;
          logger.error("Keeper call failed", { action, positionId: p.id, error: error?.message });
        }
      }
    }
  }
  if (report.settled || report.liquidated || report.failed) logger.info("Keeper pass", { ...report });
  return report;
}

/** Telling the person is best effort: the money has already moved, so a failed message must not look like a failed payout. */
async function tell(deps: KeeperDeps, userId: string, text: string) {
  try {
    await deps.notify(userId, text);
  } catch (error: any) {
    logger.warn("Could not tell someone their T-bill was paid", { error: error?.message });
  }
}

/** Wallets to watch: every linked wallet, and every wallet that has signed a confirmed request. */
export async function ownersFromDb(): Promise<Array<{ owner: string; userId: string }>> {
  const p = prisma as any;
  const [links, signed] = await Promise.all([
    p.stellarLink.findMany({ select: { userId: true, address: true } }),
    p.tbillRequest.findMany({ where: { state: "confirmed", owner: { not: null } }, select: { userId: true, owner: true } }),
  ]);
  return [
    ...links.map((l: { userId: string; address: string }) => ({ owner: l.address, userId: l.userId })),
    ...signed.map((r: { userId: string; owner: string }) => ({ owner: r.owner, userId: r.userId })),
  ];
}

/**
 * Start the keeper. Returns a stop function. Does nothing (and says so) without a keeper key. Only one instance
 * works at a time when Redis is there; without it every instance runs, which is safe because the contract guards
 * every call.
 */
export function startTbillKeeper(opts: { notify: KeeperDeps["notify"]; secret?: string; intervalMs?: number }): () => void {
  const secret = opts.secret ?? process.env.TBILL_KEEPER_SECRET ?? "";
  if (!secret) {
    logger.info("T-bill keeper is off: set TBILL_KEEPER_SECRET to pay out matured bills automatically");
    return () => {};
  }
  const intervalMs = opts.intervalMs ?? Number(process.env.TBILL_KEEPER_INTERVAL_SECONDS || 30) * 1000;
  const deps: KeeperDeps = {
    owners: ownersFromDb,
    positions: listPositions,
    act: (action, owner, id) => keeperCall(secret, action, owner, id),
    notify: opts.notify,
    now: () => Date.now(),
  };

  const tick = async () => {
    const lock = await acquireLock("tbill-keeper", Math.max(1, Math.floor(intervalMs / 1000) - 5));
    if (!lock) return;
    try {
      await runKeeperPass(deps);
    } catch (error: any) {
      logger.error("T-bill keeper pass failed", { error: error?.message });
    } finally {
      await lock.release();
    }
  };
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref?.();
  logger.info("T-bill keeper started", { everyMs: intervalMs });
  return () => clearInterval(timer);
}
