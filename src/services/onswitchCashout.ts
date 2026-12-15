import { randomUUID } from "crypto";
import { Prisma } from "@prisma/client";
import { config } from "@/config";
import { prisma } from "@/db/prisma";
import { ledger, SYSTEM_ACCOUNTS } from "@/services/ledger";
import { getTreasurySigner } from "@/services/withdrawal";
import { applyRailEvent } from "@/rails/settlement";
import { toUsd, onChainBalanceUsd, liabilities } from "@/services/treasury";
import { formatCurrency } from "@/utils/helpers";
import { createLogger } from "@/utils/logger";
import { onswitch, OnswitchError, mapOnswitchOfframpStatus } from "@/services/onswitch";

const logger = createLogger("onswitch-cashout");

// ============================================
// Cash out to any country (Onswitch off-ramp)
//
// Same order as the Naira cash-out, and for the same reason: the money can never be spent twice.
//   1. Ask Onswitch for the payout (nothing is spent yet), so a refused request never touches the balance.
//   2. DEBIT the ledger (idempotent).
//   3. The treasury sends the USDC to Onswitch's one-time deposit address. With no signer the payout is parked as
//      `awaiting_signature` for an operator.
//   4. Onswitch's webhook settles it: COMPLETED -> done, FAILED / REVERSED -> the balance is credited back.
// Any failure before the USDC leaves the treasury reverses the debit.
// ============================================

export interface PayoutQuote {
  /** Dollars (USDC) the treasury sends. */
  usdc: number;
  rate: number;
  /** What the person receives, in `currency`. */
  receive: number;
  currency: string;
}

/** USDC for `amount` of the person's `sourceCurrency` (a balance currency, or USD for the stocks wallet): whole cents, rounded down. */
export function usdcFor(sourceCurrency: string, amount: number): number {
  const usd = sourceCurrency.toUpperCase() === "USD" ? amount : toUsd(amount, sourceCurrency.toUpperCase());
  return Math.floor(usd * 100) / 100;
}

export async function quotePayout(p: { sourceCurrency: string; amount: number; country: string; currency: string; channel: string }): Promise<PayoutQuote> {
  const usdc = usdcFor(p.sourceCurrency, p.amount);
  if (!(usdc > 0)) throw new Error("Enter a larger amount.");
  const q = await onswitch.offrampQuote(usdc, p.country, p.currency, p.channel);
  return { usdc, rate: q.rate, receive: q.destination.amount, currency: p.currency };
}

export type StartPayout =
  | { ok: true; reference: string; status: "processing" | "awaiting_signature"; quote: PayoutQuote }
  | { ok: false; message: string };

export async function startOnswitchCashout(p: {
  userId: string;
  sourceCurrency: string;
  amount: number;
  country: string;
  currency: string;
  channel: string;
  beneficiary: Record<string, string>;
  /** Shown to the person in messages. */
  who: string;
}): Promise<StartPayout> {
  if (!config.onswitch.enabled) return { ok: false, message: "Cash-outs are not switched on yet." };
  if (!config.treasury.address) return { ok: false, message: "Cash-outs are temporarily unavailable." };
  const source = p.sourceCurrency.toUpperCase();
  const usdc = usdcFor(source, p.amount);
  if (!(usdc > 0)) return { ok: false, message: "Enter a larger amount." };

  // Fail closed: never promise a payout the treasury can't fund.
  try {
    const [assets, owed] = await Promise.all([onChainBalanceUsd(), liabilities()]);
    if (assets < usdc || assets < owed.totalUsd) {
      logger.error("Treasury cannot cover payout", { assets, liabilities: owed.totalUsd, usdc });
      return { ok: false, message: "Cash-outs are temporarily unavailable. Please try again shortly." };
    }
  } catch (error: any) {
    logger.error("Could not read the treasury; refusing payout", { error: error?.message });
    return { ok: false, message: "Cash-outs are temporarily unavailable. Please try again shortly." };
  }

  const reference = randomUUID();
  let order;
  try {
    order = await onswitch.offrampInitiate({
      reference,
      amountUsdc: usdc,
      country: p.country,
      currency: p.currency,
      channel: p.channel,
      beneficiary: p.beneficiary,
      refundAddress: config.treasury.address,
      callbackUrl: `https://${process.env.API_DOMAIN || "api-pay.3rike.com"}/webhook/onswitch`,
      narration: `Payout to ${p.who}`.slice(0, 60),
    });
  } catch (error) {
    const message = error instanceof OnswitchError ? error.message : "I couldn't set up that payout.";
    logger.warn("Onswitch off-ramp refused", { message });
    return { ok: false, message };
  }
  const deposit = order.deposit;
  if (!deposit?.address) return { ok: false, message: "I couldn't set up that payout. Please try again." };
  const quote: PayoutQuote = { usdc: deposit.amount, rate: order.rate, receive: order.destination.amount, currency: p.currency };

  await ledger.debit({
    userId: p.userId,
    amount: p.amount,
    currency: source,
    reference,
    description: `Cash out to ${p.currency}`,
    metadata: { type: "cashout", provider: "onswitch", usdc: quote.usdc },
    counter: SYSTEM_ACCOUNTS.worldOut,
    idempotencyKey: `cashout-debit:${reference}`,
  });

  const reverse = async (why: string) => {
    await ledger.credit({
      userId: p.userId,
      amount: p.amount,
      currency: source,
      reference,
      description: `Cash-out reversed: ${why}`,
      metadata: { type: "cashout_reversal", provider: "onswitch" },
      counter: SYSTEM_ACCOUNTS.worldOut,
      idempotencyKey: `cashout-reversal:${reference}`,
    });
    await prisma.transaction.updateMany({ where: { reference }, data: { status: "failed" } });
  };

  try {
    await prisma.transaction.create({
      data: {
        userId: p.userId,
        reference,
        type: "cashout",
        amount: p.amount,
        currency: source,
        status: "processing",
        description: `Cash out ${formatCurrency(quote.receive, p.currency)} (${p.country})`,
        accountName: p.who,
        metadata: { provider: "onswitch", country: p.country, currency: p.currency, channel: p.channel, usdc: quote.usdc, receive: quote.receive, rate: quote.rate, depositAddress: deposit.address } as Prisma.InputJsonValue,
      },
    });
    await applyRailEvent({
      reference,
      kind: "cashout",
      direction: "out",
      rail: "onswitch",
      userId: p.userId,
      railRef: reference,
      initialState: "created",
      event: { type: "processing", providerStatus: "INITIATED" },
      payload: { country: p.country, currency: p.currency, usdc: quote.usdc },
    });

    const signer = getTreasurySigner();
    if (!signer) {
      await prisma.transaction.updateMany({ where: { reference }, data: { status: "awaiting_signature" } });
      logger.warn("No treasury signer: payout parked for manual funding", { reference, depositAddress: deposit.address, usdc: quote.usdc });
      return { ok: true, reference, status: "awaiting_signature", quote };
    }
    await signer.send({
      to: deposit.address,
      amountUnits: BigInt(Math.round(quote.usdc * 10 ** config.treasury.tokenDecimals)).toString(),
      asset: config.treasury.tokenContract,
      reference,
    });
    return { ok: true, reference, status: "processing", quote };
  } catch (error: any) {
    logger.error("Payout failed before funds left the treasury; reversing", { reference, error: error?.message });
    await reverse(error?.message || "error");
    return { ok: false, message: "The cash-out failed and your balance was restored." };
  }
}

export type OfframpWebhookResult =
  | { status: "ignored"; why: string }
  | { status: "applied"; state: string; phone?: string | null; notify?: string }
  | { status: "duplicate" };

/** Apply one VERIFIED Onswitch OFFRAMP webhook. A failed or reversed payout credits the balance back, once. */
export async function applyOnswitchOfframpWebhook(payload: any): Promise<OfframpWebhookResult> {
  const data = payload?.data ?? {};
  const reference = typeof data.reference === "string" ? data.reference : "";
  const status = String(data.status ?? "");
  if (!reference) return { status: "ignored", why: "no reference" };
  const tx = await prisma.transaction.findFirst({ where: { reference, type: "cashout" } });
  if (!tx || (tx.metadata as any)?.provider !== "onswitch") return { status: "ignored", why: "unknown reference" };
  const user = await prisma.user.findUnique({ where: { id: tx.userId } });

  if (status.toUpperCase() === "BLOCKED") {
    return { status: "applied", state: "processing", phone: user?.phone, notify: "*Your cash-out is being reviewed*\n\nIt is under a routine check, which can take a little while. Your money is safe. I'll message you when it's done." };
  }
  const type = mapOnswitchOfframpStatus(status);
  if (!type) return { status: "ignored", why: `status ${status} needs no action` };

  const applied = await applyRailEvent({
    reference,
    kind: "cashout",
    direction: "out",
    rail: "onswitch",
    userId: tx.userId,
    railRef: reference,
    initialState: "processing",
    event: { type, providerStatus: status, dedupeKey: status, detail: { hash: data.meta?.hash } },
    post:
      type === "failed" || type === "refunded"
        ? async () => {
            await ledger.credit({
              userId: tx.userId,
              amount: tx.amount,
              currency: tx.currency,
              reference,
              description: "Cash-out failed: balance restored",
              metadata: { type: "cashout_reversal", provider: "onswitch", status },
              counter: SYSTEM_ACCOUNTS.worldOut,
              idempotencyKey: `cashout-reversal:${reference}`,
            });
          }
        : undefined,
  });
  if (applied.move.kind === "duplicate") return { status: "duplicate" };
  if (applied.move.kind === "conflict") return { status: "ignored", why: "conflicting report refused" };

  const meta = (tx.metadata ?? {}) as any;
  if (type === "settled") await prisma.transaction.update({ where: { id: tx.id }, data: { status: "completed" } });
  else if (type === "failed" || type === "refunded") await prisma.transaction.update({ where: { id: tx.id }, data: { status: "failed" } });

  const notify =
    type === "settled" ? `*Cash-out sent* ✅\n\n${formatCurrency(Number(meta.receive ?? 0), String(meta.currency ?? ""))} is on its way to ${tx.accountName ?? "your account"}.`
    : type === "failed" || type === "refunded" ? `*Cash-out didn't go through*\n\nYour ${formatCurrency(tx.amount, tx.currency)} has been put back in your balance.`
    : undefined;
  return { status: "applied", state: type, phone: user?.phone, notify };
}
