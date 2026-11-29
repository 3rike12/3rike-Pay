import { createHmac, timingSafeEqual } from "crypto";
import { config } from "@/config";
import { createLogger } from "@/utils/logger";
import type { IntentState } from "@/rails/types";

const logger = createLogger("paycrest");

// ============================================
// Paycrest: naira in, USDC on Base out (NGN only for now)
//
// The customer pays a bank account Paycrest gives us for ONE order; Paycrest then sends USDC to the
// treasury on Base and tells us by webhook. We never see a card or a bank login.
//
// Rules this module keeps:
//   - Every on-ramp order carries the payer's KYC (Paycrest requires it), built from what we already
//     stored. Anything missing is reported by name so the client can ask for exactly that.
//   - A webhook is trusted only after its HMAC-SHA256 signature checks out over the RAW bytes.
//   - Paycrest documents no dedupe key, so callers must treat (order id, event) as the identity.
// ============================================

export const PAYCREST_NETWORK = "base";
export const PAYCREST_TOKEN = "USDC";

export class PaycrestError extends Error {
  constructor(message: string, readonly status: number, readonly fields?: Array<{ field: string; message: string }>) {
    super(message);
  }
}

// --------------------------------------------
// Webhooks
// --------------------------------------------

/**
 * Check `X-Paycrest-Signature`: lower-case hex HMAC-SHA256 of the raw body, keyed with the API secret.
 * Compared in constant time on the UTF-8 bytes of the two hex strings, as Paycrest documents.
 */
export function verifyPaycrestSignature(rawBody: Buffer, signatureHeader: string | undefined, secret: string): boolean {
  if (!Buffer.isBuffer(rawBody) || typeof signatureHeader !== "string" || !secret.trim()) return false;
  const expected = Buffer.from(createHmac("sha256", secret.trim()).update(rawBody).digest("hex"), "utf8");
  const got = Buffer.from(signatureHeader.trim().toLowerCase(), "utf8");
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** Paycrest event name -> the state every rail shares. Null: not a state change (or not an event we act on). */
export function mapPaycrestEvent(event: string): IntentState | null {
  switch (event) {
    case "payment_order.pending":
      return "awaiting_funds";
    case "payment_order.deposited":
    case "payment_order.validated":
    case "payment_order.settling":
    case "payment_order.refunding":
      return "processing";
    case "payment_order.settled":
      return "settled";
    case "payment_order.refunded":
      return "refunded";
    case "payment_order.expired":
      return "expired";
    default:
      return null; // includes payment_order.compliance_hold: the order stays pending
  }
}

// --------------------------------------------
// KYC: what Paycrest needs about the payer
// --------------------------------------------

export interface PaycrestKyc {
  entityType: "person";
  personDetails: {
    fullName: string;
    /** YYYY-MM-DD; Paycrest requires the payer to be 18 or over. */
    birthDate: string;
    idDocument: { type: "BVN" | "nationalID"; number: string; issuerCountry: "NG" };
  };
}

export type KycBuild = { ok: true; kyc: PaycrestKyc } | { ok: false; missing: Array<"fullName" | "birthDate" | "idNumber" | "adult"> };

/** Build the KYC block from what we stored. A BVN is preferred; a NIN is sent as `nationalID`. */
export function buildPaycrestKyc(input: {
  firstName?: string | null;
  lastName?: string | null;
  fallbackName?: string | null;
  birthDate?: string | null;
  bvn?: string | null;
  nin?: string | null;
}, now = new Date()): KycBuild {
  const missing: Array<"fullName" | "birthDate" | "idNumber" | "adult"> = [];
  const fullName = [input.firstName, input.lastName].filter(Boolean).join(" ").trim() || (input.fallbackName ?? "").trim();
  if (!fullName) missing.push("fullName");

  const birthDate = (input.birthDate ?? "").trim();
  const born = /^\d{4}-\d{2}-\d{2}$/.test(birthDate) ? new Date(`${birthDate}T00:00:00Z`) : null;
  if (!born || Number.isNaN(born.getTime())) missing.push("birthDate");
  else {
    const eighteen = new Date(Date.UTC(born.getUTCFullYear() + 18, born.getUTCMonth(), born.getUTCDate()));
    if (eighteen.getTime() > now.getTime()) missing.push("adult");
  }

  const bvn = (input.bvn ?? "").replace(/\D/g, "");
  const nin = (input.nin ?? "").replace(/\D/g, "");
  const id = bvn.length === 11 ? ({ type: "BVN", number: bvn } as const) : nin.length === 11 ? ({ type: "nationalID", number: nin } as const) : null;
  if (!id) missing.push("idNumber");

  if (missing.length || !id) return { ok: false, missing };
  return { ok: true, kyc: { entityType: "person", personDetails: { fullName, birthDate, idDocument: { ...id, issuerCountry: "NG" } } } };
}

// --------------------------------------------
// API client
// --------------------------------------------

export interface RefundAccount {
  institution: string;
  accountIdentifier: string;
  accountName: string;
}

export interface OnrampOrder {
  id: string;
  status: string;
  /** Crypto the recipient will get. */
  amount: string;
  rate?: string;
  reference?: string;
  providerAccount: {
    institution: string;
    accountIdentifier: string;
    accountName: string;
    /** Naira the payer must send, exactly. */
    amountToTransfer: string;
    currency: string;
    validUntil: string;
  };
}

async function call<T>(method: "GET" | "POST", path: string, body?: unknown, auth = true): Promise<T> {
  const cfg = config.paycrest;
  if (auth && !cfg.enabled) throw new PaycrestError("Paycrest is not configured (PAYCREST_API_KEY / PAYCREST_API_SECRET).", 503);
  let res: Response;
  try {
    res = await fetch(`${cfg.baseUrl}${path}`, {
      method,
      headers: { "Content-Type": "application/json", ...(auth ? { "API-Key": cfg.apiKey } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error: any) {
    throw new PaycrestError(`Could not reach Paycrest: ${error?.message ?? "network error"}`, 503);
  }
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    const data = json?.data;
    const fields = Array.isArray(data) ? data : data && typeof data === "object" && data.field ? [data] : undefined;
    logger.warn("Paycrest refused a request", { path, status: res.status, message: json?.message, fields: fields?.map((f: any) => f.field) });
    throw new PaycrestError(json?.message || `Paycrest answered ${res.status}`, res.status, fields);
  }
  return json?.data as T;
}

export const paycrest = {
  /** Naira per USDC to BUY crypto (what an on-ramp pays). Public: needs no key. */
  async buyRate(amountUsdc: number): Promise<{ rate: number; providerIds: string[] }> {
    const data = await call<any>("GET", `/rates/${PAYCREST_NETWORK}/${PAYCREST_TOKEN}/${amountUsdc}/NGN`, undefined, false);
    const rate = Number(data?.buy?.rate);
    if (!Number.isFinite(rate) || rate <= 0) throw new PaycrestError("Paycrest has no naira rate right now.", 503);
    return { rate, providerIds: data?.buy?.providerIds ?? [] };
  },

  /** Banks Paycrest can refund to. Public: needs no key. */
  async institutions(currency = "NGN"): Promise<Array<{ name: string; code: string; type: string }>> {
    return (await call<any>("GET", `/institutions/${currency}`, undefined, false)) ?? [];
  },

  /** Start a naira -> USDC order. `amountNgn` is what the payer sends; USDC goes to `recipient` on Base. */
  async createOnrampOrder(p: { reference: string; amountNgn: number; recipient: string; refundAccount: RefundAccount; kyc: PaycrestKyc }): Promise<OnrampOrder> {
    return call<OnrampOrder>("POST", "/sender/orders", {
      amount: String(p.amountNgn),
      amountIn: "fiat",
      reference: p.reference,
      source: { type: "fiat", currency: "NGN", country: "NG", refundAccount: p.refundAccount, kyc: p.kyc },
      destination: { type: "crypto", currency: PAYCREST_TOKEN, recipient: { address: p.recipient, network: PAYCREST_NETWORK } },
    });
  },

  async getOrder(id: string): Promise<any> {
    return call<any>("GET", `/sender/orders/${encodeURIComponent(id)}`);
  },
};
