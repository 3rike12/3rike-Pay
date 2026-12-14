import { createHmac, timingSafeEqual } from "crypto";
import axios from "axios";
import { config } from "@/config";
import { createLogger } from "@/utils/logger";
import type { IntentState } from "@/rails/types";

const logger = createLogger("onswitch");

// ============================================
// Onswitch: naira in (bank transfer), USDC on Base out to the treasury
//
// POST /onramp/initiate gives us a one-time bank account (30 minute window). The customer pays it, Onswitch
// sends USDC to `beneficiary.wallet_address` (the treasury) and tells us by webhook.
// Webhooks are trusted only after `x-switch-signature` (HMAC-SHA256 hex of the RAW body, keyed with the service key) checks out.
// ============================================

export class OnswitchError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export interface OnswitchQuote {
  rate: number;
  expiry?: string;
  settlement?: string;
  fee?: { total: number; platform: number; developer: number; currency: string };
  source: { amount: number; currency: string };
  destination: { amount: number; currency: string };
}

export interface OnswitchOnramp {
  status: string;
  type: string;
  reference: string;
  rate: number;
  source: { amount: number; amount_usd?: number; currency: string; network?: string };
  destination: { amount: number; amount_usd?: number; currency: string; network?: string };
  deposit?: {
    amount: number;
    expires_at?: string;
    account_number: string;
    account_name: string;
    bank_code?: string;
    bank_name: string;
    asset?: string;
    note?: string[];
  };
  meta?: { hash?: string; explorer_url?: string };
}

async function call<T>(method: "get" | "post", path: string, body?: unknown, params?: Record<string, string>): Promise<T> {
  try {
    const res = await axios.request({
      method,
      url: `${config.onswitch.baseUrl}${path}`,
      data: body,
      params,
      headers: { "x-service-key": config.onswitch.serviceKey, "Content-Type": "application/json" },
      timeout: 20000,
    });
    if (res.data?.success === false) throw new OnswitchError(res.data?.message || "Onswitch refused the request", 400);
    return res.data?.data as T;
  } catch (error: any) {
    if (error instanceof OnswitchError) throw error;
    const status = error?.response?.status ?? 502;
    const message = error?.response?.data?.message || error?.message || "Onswitch request failed";
    logger.warn("Onswitch call failed", { path, status, message });
    throw new OnswitchError(message, status);
  }
}

export interface OnswitchCountry { country: string; currencies: string[]; name: string }
let coverageCache: { at: number; list: OnswitchCountry[] } | null = null;

export function countryName(code: string): string {
  try {
    return new Intl.DisplayNames(["en"], { type: "region" }).of(code) || code;
  } catch {
    return code;
  }
}

export const onswitch = {
  /** What `amountNgn` buys right now, with fees and the payment rail. */
  quote(amount: number, country: string, currency: string): Promise<OnswitchQuote> {
    return call<OnswitchQuote>("post", "/onramp/quote", { amount, country, currency, asset: config.onswitch.asset, channel: "BANK" });
  },

  /** Countries we can take money from (direction ONRAMP) that pay by bank transfer, cached for 10 minutes. */
  async countries(): Promise<OnswitchCountry[]> {
    if (coverageCache && Date.now() - coverageCache.at < 600_000) return coverageCache.list;
    const rows = await call<any[]>("get", "/coverage", undefined, { direction: "ONRAMP" });
    const list = (rows ?? [])
      .filter((r) => Array.isArray(r.channel) && r.channel.includes("BANK") && Array.isArray(r.currency) && r.currency.length)
      .map((r) => ({ country: String(r.country), currencies: r.currency.map(String), name: countryName(String(r.country)) }));
    coverageCache = { at: Date.now(), list };
    return list;
  },

  /** Start an order. `reference` must be a UUID. USDC goes to `walletAddress`. */
  initiate(p: { reference: string; amount: number; country: string; currency: string; walletAddress: string; holderName: string; callbackUrl?: string }): Promise<OnswitchOnramp> {
    return call<OnswitchOnramp>("post", "/onramp/initiate", {
      amount: p.amount,
      country: p.country,
      currency: p.currency,
      asset: config.onswitch.asset,
      channel: "BANK",
      reference: p.reference,
      callback_url: p.callbackUrl,
      beneficiary: { holder_type: "BUSINESS", holder_name: p.holderName, wallet_address: p.walletAddress },
    });
  },

  status(reference: string): Promise<OnswitchOnramp> {
    return call<OnswitchOnramp>("get", "/payment/status", undefined, { reference });
  },
};

/** Check `x-switch-signature`: hex HMAC-SHA256 of the raw body, keyed with the service key. Constant time. */
export function verifyOnswitchSignature(rawBody: Buffer, signatureHeader: string | undefined, key: string): boolean {
  if (!Buffer.isBuffer(rawBody) || typeof signatureHeader !== "string" || !key.trim()) return false;
  const expected = Buffer.from(createHmac("sha256", key.trim()).update(rawBody).digest("hex"), "utf8");
  const got = Buffer.from(signatureHeader.trim().toLowerCase(), "utf8");
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** Onswitch status -> the state every rail shares. Null: no state change (BLOCKED stays pending for review). */
export function mapOnswitchStatus(status: string): IntentState | null {
  switch (String(status).toUpperCase()) {
    case "AWAITING_DEPOSIT":
    case "AWAITIGH_DEPOSIT": // sic: the docs' own example response spells it this way
      return "awaiting_funds";
    case "PROCESSING":
    case "SCHEDULED":
      return "processing";
    case "COMPLETED":
      return "settled";
    case "FAILED":
      return "failed";
    case "REVERSED":
      return "refunded";
    default:
      return null;
  }
}
