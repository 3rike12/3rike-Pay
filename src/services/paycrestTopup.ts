import { config } from "@/config";
import { prisma } from "@/db/prisma";
import { ledger } from "@/services/ledger";
import { applyRailEvent } from "@/rails/settlement";
import { fromUsd } from "@/services/treasury";
import { generateReference, formatCurrency } from "@/utils/helpers";
import { createLogger } from "@/utils/logger";
import { buildPaycrestKyc, mapPaycrestEvent, paycrest, PaycrestError, type RefundAccount, type OnrampOrder } from "@/services/paycrest";

const logger = createLogger("paycrest-topup");

// ============================================
// Naira top-up through Paycrest
//
//   startPaycrestTopup   builds the payer's KYC from what we stored, creates the order, and records a
//                        payment (PaymentIntent, rail "paycrest"). Returns the bank account to pay.
//   applyPaycrestWebhook turns a verified webhook into a state change; on `settled` it credits the
//                        user's balance exactly once.
//
// The USDC lands in the treasury on Base, which is what backs the balance we credit.
// ============================================

export type StartTopup =
  | { ok: true; reference: string; order: OnrampOrder }
  /** Details we still need from the person, by name, so the client can ask for exactly those. */
  | { ok: false; reason: "missing_kyc"; missing: string[] }
  | { ok: false; reason: "refused" | "unavailable" | "below_minimum" | "not_configured" | "no_treasury" | "no_user"; message: string; fields?: Array<{ field: string; message: string }> };

export async function startPaycrestTopup(p: { userId: string; amountNgn: number; refundAccount: RefundAccount }): Promise<StartTopup> {
  if (!config.paycrest.enabled) return { ok: false, reason: "not_configured", message: "Naira top-ups are not switched on yet." };
  if (!config.treasury.address) return { ok: false, reason: "no_treasury", message: "No treasury address is configured to receive the USDC." };
  if (!Number.isFinite(p.amountNgn) || p.amountNgn < config.paycrest.minNgn) {
    return { ok: false, reason: "below_minimum", message: `The smallest naira top-up is ${formatCurrency(config.paycrest.minNgn, "NGN")}.` };
  }

  const user = await prisma.user.findUnique({ where: { id: p.userId }, include: { profile: true, credentials: true } });
  if (!user) return { ok: false, reason: "no_user", message: "Unknown user." };

  const built = buildPaycrestKyc({
    firstName: user.profile?.firstName,
    lastName: user.profile?.lastName,
    fallbackName: user.name,
    birthDate: user.profile?.birthDate,
    bvn: user.credentials?.bvn,
    nin: user.credentials?.nin,
  });
  if (!built.ok) return { ok: false, reason: "missing_kyc", missing: built.missing };

  const reference = generateReference("pcr");
  let order: OnrampOrder;
  try {
    order = await paycrest.createOnrampOrder({ reference, amountNgn: p.amountNgn, recipient: config.treasury.address, refundAccount: p.refundAccount, kyc: built.kyc });
  } catch (error) {
    if (error instanceof PaycrestError) {
      return { ok: false, reason: error.status >= 500 ? "unavailable" : "refused", message: error.message, fields: error.fields };
    }
    throw error;
  }

  // The KYC is NOT stored here: only what is needed to follow the payment.
  await applyRailEvent({
    reference,
    kind: "topup",
    direction: "in",
    rail: "paycrest",
    userId: user.id,
    railRef: order.id,
    event: { type: "awaiting_funds", providerStatus: "initiated", detail: { orderId: order.id } },
    payload: { amountNgn: p.amountNgn, orderId: order.id, providerAccount: order.providerAccount, usdcExpected: order.amount },
  });
  logger.info("Paycrest top-up started", { reference, orderId: order.id, amountNgn: p.amountNgn });
  return { ok: true, reference, order };
}

export type WebhookResult =
  | { status: "ignored"; why: string }
  | { status: "applied"; state: string; phone?: string | null; notify?: string }
  | { status: "duplicate" };

/** Apply one VERIFIED Paycrest webhook payload. Throws on a storage failure so Paycrest retries. */
export async function applyPaycrestWebhook(payload: any): Promise<WebhookResult> {
  const event = String(payload?.event ?? "");
  const data = payload?.data ?? {};
  const reference = typeof data.reference === "string" ? data.reference : "";
  const orderId = typeof data.id === "string" ? data.id : "";

  if (data.direction && data.direction !== "onramp") return { status: "ignored", why: "not an on-ramp order" };
  if (!reference) return { status: "ignored", why: "no reference" };

  const intent = await prisma.paymentIntent.findUnique({ where: { reference } });
  if (!intent || intent.rail !== "paycrest") return { status: "ignored", why: "unknown reference" };
  if (orderId && intent.railRef && intent.railRef !== orderId) {
    logger.error("Paycrest webhook order id does not match our record", { reference });
    return { status: "ignored", why: "order id mismatch" };
  }

  const user = intent.userId ? await prisma.user.findUnique({ where: { id: intent.userId } }) : null;
  const currency = (user?.currency || "NGN").toUpperCase();

  // A compliance review changes no state: tell the person, and do not ask them to pay again.
  if (event === "payment_order.compliance_hold") {
    return { status: "applied", state: intent.state, phone: user?.phone, notify: "*Your payment is being reviewed*\n\nWe received it and it is under a routine check, which can take a little while. You don't need to pay again. I'll message you when it's done." };
  }

  const type = mapPaycrestEvent(event);
  if (!type) return { status: "ignored", why: `event ${event} needs no action` };

  const usdc = Number(data.amount);
  let credited = 0;
  const applied = await applyRailEvent({
    reference,
    kind: "topup",
    direction: "in",
    rail: "paycrest",
    userId: intent.userId ?? undefined,
    railRef: orderId || undefined,
    event: { type, providerStatus: event, dedupeKey: event, detail: { txHash: data.txHash, amount: data.amount, status: data.status } },
    // Runs only for a report that really advances the payment, and is safe to repeat (idempotency key).
    post: async (move) => {
      if (move.to !== "settled") return;
      if (!user) throw new Error(`Paycrest order ${orderId} settled for a payment with no user`);
      if (!Number.isFinite(usdc) || usdc <= 0) throw new Error(`Paycrest settled ${orderId} with no usable amount`);
      credited = Math.round(fromUsd(usdc, currency) * 100) / 100;
      await ledger.credit({
        userId: user.id,
        amount: credited,
        currency,
        reference,
        description: "Naira top-up",
        metadata: { rail: "paycrest", orderId, usdc, txHash: data.txHash },
        idempotencyKey: `paycrest-credit:${reference}`,
      });
    },
  });

  if (applied.move.kind === "duplicate") return { status: "duplicate" };
  if (applied.move.kind === "conflict") return { status: "ignored", why: "conflicting report refused" };

  const notify =
    type === "settled" ? `*Money received*\n\n${formatCurrency(credited, currency)} has been added to your balance.`
    : type === "refunded" ? "*Your payment was returned*\n\nThe transfer couldn't be completed, so the money was refunded to the account you paid from."
    : type === "expired" ? "*That payment window closed*\n\nNo transfer arrived in time. If you already sent it, don't worry: it will be refunded. Start a new top-up to try again."
    : undefined;
  return { status: "applied", state: type, phone: user?.phone, notify };
}
