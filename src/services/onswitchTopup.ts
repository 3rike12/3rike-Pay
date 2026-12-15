import { randomUUID } from "crypto";
import { config } from "@/config";
import { prisma } from "@/db/prisma";
import { ledger } from "@/services/ledger";
import { applyRailEvent } from "@/rails/settlement";
import { fromUsd } from "@/services/treasury";
import { formatCurrency } from "@/utils/helpers";
import { createLogger } from "@/utils/logger";
import { applyOnswitchOfframpWebhook } from "@/services/onswitchCashout";
import { onswitch, OnswitchError, mapOnswitchStatus, type OnswitchOnramp } from "@/services/onswitch";

const logger = createLogger("onswitch-topup");

// ============================================
// Naira -> USDC top-up through Onswitch
//
//   startOnswitchTopup   creates the order and records a payment (PaymentIntent, rail "onswitch"). Returns the one-time
//                        bank account to pay.
//   applyOnswitchWebhook turns a VERIFIED webhook into a state change; on COMPLETED it credits the balance exactly once.
// The USDC lands in the treasury on Base, which is what backs the balance we credit.
// ============================================

export type StartOnswitchTopup =
  | { ok: true; reference: string; order: OnswitchOnramp }
  | { ok: false; reason: "not_configured" | "no_treasury" | "no_user" | "below_minimum" | "refused" | "unavailable"; message: string };

export async function startOnswitchTopup(p: { userId: string; amount: number; country: string; currency: string }): Promise<StartOnswitchTopup> {
  if (!config.onswitch.enabled) return { ok: false, reason: "not_configured", message: "Top-ups are not switched on yet." };
  if (!config.treasury.address) return { ok: false, reason: "no_treasury", message: "No treasury address is configured to receive the USDC." };
  if (!Number.isFinite(p.amount) || p.amount <= 0) return { ok: false, reason: "below_minimum", message: "Enter an amount to add." };

  const user = await prisma.user.findUnique({ where: { id: p.userId } });
  if (!user) return { ok: false, reason: "no_user", message: "Unknown user." };

  // The quote tells us what this buys in USDC, so the minimum is checked in dollars whatever the currency.
  try {
    const q = await onswitch.quote(p.amount, p.country, p.currency);
    if (q.destination?.amount < config.onswitch.minUsd) {
      const minLocal = Math.ceil(config.onswitch.minUsd * q.rate);
      return { ok: false, reason: "below_minimum", message: `The smallest top-up is about ${formatCurrency(minLocal, p.currency)}.` };
    }
  } catch (error) {
    if (error instanceof OnswitchError) return { ok: false, reason: error.status >= 500 ? "unavailable" : "refused", message: error.message };
    throw error;
  }

  const reference = randomUUID(); // Onswitch requires a UUID
  let order: OnswitchOnramp;
  try {
    order = await onswitch.initiate({
      reference,
      amount: p.amount,
      country: p.country,
      currency: p.currency,
      walletAddress: config.treasury.address,
      holderName: "3rike Pay treasury",
      callbackUrl: `https://${process.env.API_DOMAIN || "api-pay.3rike.com"}/webhook/onswitch`,
    });
  } catch (error) {
    if (error instanceof OnswitchError) return { ok: false, reason: error.status >= 500 ? "unavailable" : "refused", message: error.message };
    throw error;
  }

  await applyRailEvent({
    reference,
    kind: "topup",
    direction: "in",
    rail: "onswitch",
    userId: user.id,
    railRef: order.reference,
    event: { type: "awaiting_funds", providerStatus: "AWAITING_DEPOSIT", detail: { reference: order.reference } },
    payload: { amount: p.amount, country: p.country, currency: p.currency, usdcExpected: order.destination?.amount, deposit: order.deposit },
  });
  logger.info("Onswitch top-up started", { reference, amount: p.amount, currency: p.currency });
  return { ok: true, reference, order };
}

export type OnswitchWebhookResult =
  | { status: "ignored"; why: string }
  | { status: "applied"; state: string; phone?: string | null; notify?: string }
  | { status: "duplicate" };

/** Apply one VERIFIED Onswitch webhook payload. Throws on a storage failure so Onswitch retries. */
export async function applyOnswitchWebhook(payload: any): Promise<OnswitchWebhookResult> {
  const data = payload?.data ?? {};
  // A payout (cash-out) report belongs to the cash-out service.
  if (String(data.type ?? "").toUpperCase() === "OFFRAMP") return applyOnswitchOfframpWebhook(payload);
  const reference = typeof data.reference === "string" ? data.reference : "";
  const status = String(data.status ?? "");
  if (data.type && data.type !== "ONRAMP") return { status: "ignored", why: "not an on-ramp order" };
  if (!reference) return { status: "ignored", why: "no reference" };

  const intent = await prisma.paymentIntent.findUnique({ where: { reference } });
  if (!intent || intent.rail !== "onswitch") return { status: "ignored", why: "unknown reference" };

  const user = intent.userId ? await prisma.user.findUnique({ where: { id: intent.userId } }) : null;
  const currency = (user?.currency || "NGN").toUpperCase();

  if (status.toUpperCase() === "BLOCKED") {
    return { status: "applied", state: intent.state, phone: user?.phone, notify: "*Your payment is being reviewed*\n\nWe received it and it is under a routine check. You don't need to pay again. I'll message you when it's done." };
  }
  const type = mapOnswitchStatus(status);
  if (!type) return { status: "ignored", why: `status ${status} needs no action` };

  const usdc = Number(data.destination?.amount);
  let credited = 0;
  const applied = await applyRailEvent({
    reference,
    kind: "topup",
    direction: "in",
    rail: "onswitch",
    userId: intent.userId ?? undefined,
    railRef: reference,
    event: { type, providerStatus: status, dedupeKey: status, detail: { hash: data.meta?.hash, usdc } },
    // Runs only for a report that really advances the payment, and is safe to repeat (idempotency key).
    post: async (move) => {
      if (move.to !== "settled") return;
      if (!user) throw new Error(`Onswitch order ${reference} settled for a payment with no user`);
      if (!Number.isFinite(usdc) || usdc <= 0) throw new Error(`Onswitch settled ${reference} with no usable amount`);
      credited = Math.round(fromUsd(usdc, currency) * 100) / 100;
      await ledger.credit({
        userId: user.id,
        amount: credited,
        currency,
        reference,
        description: "Top-up",
        metadata: { rail: "onswitch", usdc, hash: data.meta?.hash },
        idempotencyKey: `onswitch-credit:${reference}`,
      });
    },
  });

  if (applied.move.kind === "duplicate") return { status: "duplicate" };
  if (applied.move.kind === "conflict") return { status: "ignored", why: "conflicting report refused" };

  const notify =
    type === "settled" ? `*Money received*\n\n${formatCurrency(credited, currency)} has been added to your balance.\n\nWant to invest it? Send *move ${Math.max(1, Math.floor(credited))} to my stocks wallet*.`
    : type === "refunded" ? "*Your payment was returned*\n\nThe transfer couldn't be completed, so the money was refunded."
    : type === "failed" ? "*That top-up didn't go through*\n\nNothing was added to your balance. If you already sent money, it will be returned. Start a new top-up to try again."
    : undefined;
  return { status: "applied", state: type, phone: user?.phone, notify };
}

