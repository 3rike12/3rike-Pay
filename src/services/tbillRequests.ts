import crypto from "crypto";
import { prisma } from "@/db/prisma";
import { createLogger } from "@/utils/logger";
import * as vault from "@/services/tbillVault";
import { getLink, noteSigned } from "@/services/tbillWallet";
import type { Quote } from "@/services/tbillVault";

const logger = createLogger("tbill-requests");

// ============================================
// A T-bill request: a quote, and a link that lets a person sign it in their OWN wallet.
//
//   created   the quote was made and the link sent
//   prepared  a wallet connected and a transaction was built for it to sign
//   submitted the signed transaction was sent (the outcome may still be pending)
//   confirmed it landed: the collateral is locked and the bill bought
//   failed    it did not (nothing was locked or bought)
//   expired   nobody finished it in time
//
// Each move is a guarded update, so two tabs or a double tap cannot send the same request twice.
// The money itself is never here: the vault contract holds it, and the person's wallet signs.
// ============================================

export const REQUEST_TTL_MS = 15 * 60_000;

export type RequestState = "created" | "prepared" | "submitted" | "confirmed" | "failed" | "expired" | "cancelled";

export interface TbillRequestRow {
  id: string;
  reference: string;
  userId: string;
  kind: "borrow";
  collateral: string;
  amount: number;
  ltvBps: number;
  tenorDays: number;
  quote: Quote;
  owner: string | null;
  txHash: string | null;
  positionId: number | null;
  state: RequestState;
  failure: string | null;
  expiresAt: Date;
  createdAt: Date;
}

export type RequestListener = (row: TbillRequestRow) => Promise<void> | void;
let listener: RequestListener | null = null;
/** The bot registers here to tell the person when their request lands or fails. */
export function setRequestListener(fn: RequestListener | null) {
  listener = fn;
}
async function announce(row: TbillRequestRow) {
  try {
    await listener?.(row);
  } catch (error: any) {
    logger.warn("Could not announce a T-bill result", { reference: row.reference, error: error?.message });
  }
}

const table = () => (prisma as any).tbillRequest;
const load = async (reference: string): Promise<TbillRequestRow | null> => table().findUnique({ where: { reference } });

/** Move a request from one of `from` to `to`, only if it is still in that state. True if this call made the move. */
async function advance(reference: string, from: RequestState[], to: RequestState, data: Record<string, unknown> = {}): Promise<boolean> {
  const { count } = await table().updateMany({ where: { reference, state: { in: from } }, data: { state: to, ...data } });
  return count === 1;
}

export async function createRequest(p: { userId: string; quote: Quote; now?: number }): Promise<TbillRequestRow> {
  const q = p.quote;
  // A person who linked a wallet in WhatsApp gets requests tied to it: only that wallet can then prepare or sign.
  const link = await getLink(p.userId).catch(() => null);
  return table().create({
    data: {
      owner: link?.address ?? null,
      reference: crypto.randomBytes(9).toString("base64url"),
      userId: p.userId,
      kind: q.kind,
      collateral: q.collateral,
      amount: q.amount,
      ltvBps: q.ltvBps,
      tenorDays: q.tenorDays,
      quote: q,
      expiresAt: new Date((p.now ?? Date.now()) + REQUEST_TTL_MS),
    },
  });
}

export const getRequest = load;

/** The request, with an overdue unfinished one marked expired. */
export async function currentRequest(reference: string, now = Date.now()): Promise<TbillRequestRow | null> {
  const row = await load(reference);
  if (!row) return null;
  if (["created", "prepared"].includes(row.state) && row.expiresAt.getTime() <= now) {
    await advance(reference, ["created", "prepared"], "expired");
    return load(reference);
  }
  return row;
}

/** A wallet connected: build the transaction it should sign. Can be repeated (a refreshed page). */
export async function prepareRequest(reference: string, owner: string, now = Date.now()): Promise<vault.PreparedTx> {
  const row = await currentRequest(reference, now);
  if (!row) throw new vault.TbillError("This link isn't valid.");
  if (row.state === "expired") throw new vault.TbillError("This link has expired. Ask the bot for a new one.");
  if (row.state === "cancelled") throw new vault.TbillError("This request was cancelled. Ask the bot for a new one.");
  if (row.state !== "created" && row.state !== "prepared") throw new vault.TbillError("This request is already done.");
  // The wallet linked in WhatsApp is only a suggestion: a phone's wallet app usually has a different address from the
  // desktop one. Whoever signs borrows against their own XLM, so the signing wallet simply becomes the owner below.

  const prepared = await vault.prepare(owner, row.quote);
  await advance(reference, ["created", "prepared"], "prepared", { owner });
  return prepared;
}

/** The person backed out. Only a request nothing has been sent for yet can be cancelled; a repeat is harmless. */
export async function cancelRequest(reference: string, now = Date.now()): Promise<TbillRequestRow> {
  const row = await currentRequest(reference, now);
  if (!row) throw new vault.TbillError("This link isn't valid.");
  if (row.state === "created" || row.state === "prepared") await advance(reference, ["created", "prepared"], "cancelled");
  else if (!["cancelled", "expired"].includes(row.state)) throw new vault.TbillError("This request is already on its way, so it can't be cancelled.");
  return (await load(reference))!;
}

/** The wallet signed: check it, send it, and record how it went. Safe to call again. */
export async function submitRequest(reference: string, signedXdr: string, now = Date.now()): Promise<TbillRequestRow> {
  const row = await currentRequest(reference, now);
  if (!row) throw new vault.TbillError("This link isn't valid.");
  if (row.state === "confirmed" || row.state === "failed") return row; // a repeat: the same answer
  if (row.state === "expired") throw new vault.TbillError("This link has expired. Ask the bot for a new one.");
  if (row.state === "cancelled") throw new vault.TbillError("This request was cancelled. Ask the bot for a new one.");
  if (!row.owner) throw new vault.TbillError("Connect your wallet first.");
  const fn = "borrow_and_buy";

  // Only one caller gets to send it. A second one (a double tap, a second tab) finds it already submitted.
  const mine = await advance(reference, ["prepared"], "submitted");
  if (!mine) return (await load(reference))!;

  try {
    const done = await vault.submit(signedXdr, row.owner, fn);
    await advance(reference, ["submitted"], "confirmed", { txHash: done.txHash, positionId: Number.isFinite(done.positionId) ? done.positionId : null });
    const result = (await load(reference))!;
    // They proved the wallet by signing with it: remember it (never replacing a different linked wallet).
    await noteSigned(result.userId, row.owner).catch((e: any) => logger.warn("Could not record the signed wallet", { error: e?.message }));
    await announce(result);
    return result;
  } catch (error: any) {
    if (error?.pending) {
      // Sent, outcome unknown: stay submitted with the hash. Never mark it failed on a guess.
      await table().updateMany({ where: { reference }, data: { txHash: error.txHash } });
      return (await load(reference))!;
    }
    // Refused before anything was sent (not ours, not signed) can be tried again; anything else is final.
    const message = error instanceof vault.TbillError ? error.message : "The transaction didn't go through.";
    if (!(error instanceof vault.TbillError)) logger.error("T-bill submit failed", { reference, error: error?.message });
    const retryable = error instanceof vault.TbillRejected;
    await advance(reference, ["submitted"], retryable ? "prepared" : "failed", retryable ? {} : { failure: message });
    const result = (await load(reference))!;
    if (!retryable) await announce(result);
    throw error instanceof vault.TbillError ? error : new vault.TbillError(message);
  }
}
