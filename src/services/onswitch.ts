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

export interface OnswitchPayoutCountry { country: string; name: string; currencies: string[]; channels: string[]; defaultChannel: string }
let payoutCache: { at: number; list: OnswitchPayoutCountry[] } | null = null;

export interface OnswitchOfframp {
  status: string;
  type: string;
  reference: string;
  rate: number;
  source: { amount: number; currency: string; network?: string };
  destination: { amount: number; currency: string };
  deposit?: { amount: number; address: string; asset?: string; note?: string[] };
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

  // ---- Off-ramp: USDC out of the treasury, local money to the person's bank or mobile wallet ----

  /** Countries we can pay out to (direction OFFRAMP), with the channels each one offers. Cached for 10 minutes. */
  async payoutCountries(): Promise<OnswitchPayoutCountry[]> {
    if (payoutCache && Date.now() - payoutCache.at < 600_000) return payoutCache.list;
    const rows = await call<any[]>("get", "/coverage", undefined, { direction: "OFFRAMP" });
    const list = (rows ?? [])
      .filter((r) => Array.isArray(r.currency) && r.currency.length)
      .map((r) => {
        const channels: string[] = (Array.isArray(r.channel) ? r.channel : []).map(String);
        return {
          country: String(r.country),
          name: countryName(String(r.country)),
          currencies: r.currency.map(String),
          channels: channels.length ? channels : [String(r.default_channel || "BANK")],
          defaultChannel: String(r.default_channel || channels[0] || "BANK"),
        };
      });
    payoutCache = { at: Date.now(), list };
    return list;
  },

  /** Banks (code + name) a country pays out to. */
  async institutions(country: string, currency?: string, channel?: string): Promise<Array<{ code: string; name: string }>> {
    const rows = await call<any[]>("get", "/institution", undefined, { country, ...(currency ? { currency } : {}), ...(channel ? { channel } : {}) });
    return (rows ?? []).map((r) => ({ code: String(r.code), name: String(r.name) }));
  },

  /** Who owns this account (Nigeria: bank code + account number). */
  async lookupAccount(country: string, beneficiary: Record<string, string>): Promise<{ accountName: string } | null> {
    try {
      const r = await call<any>("post", "/institution/lookup", { country, beneficiary });
      const name = String(r?.account_name ?? "").trim();
      return name ? { accountName: name } : null;
    } catch {
      return null;
    }
  },

  /** Extra beneficiary fields a country needs, as {path, example, required}. */
  requirement(country: string, currency: string, channel: string): Promise<Array<{ path: string; example?: string; required?: boolean }>> {
    return call("get", "/beneficiary/requirement", undefined, { direction: "OFFRAMP", country, currency, channel });
  },

  offrampQuote(amountUsdc: number, country: string, currency: string, channel: string): Promise<OnswitchQuote> {
    return call<OnswitchQuote>("post", "/offramp/quote", { amount: amountUsdc, country, currency, asset: config.onswitch.asset, channel });
  },

  /** Start a payout. The reply carries `deposit.address`: send exactly `deposit.amount` of USDC there. */
  offrampInitiate(p: {
    reference: string;
    amountUsdc: number;
    country: string;
    currency: string;
    channel: string;
    beneficiary: Record<string, string>;
    refundAddress: string;
    callbackUrl?: string;
    narration?: string;
  }): Promise<OnswitchOfframp> {
    return call<OnswitchOfframp>("post", "/offramp/initiate", {
      amount: p.amountUsdc,
      country: p.country,
      currency: p.currency,
      asset: config.onswitch.asset,
      channel: p.channel,
      reference: p.reference,
      callback_url: p.callbackUrl,
      refund_address: p.refundAddress,
      narration: p.narration,
      reason: "PERSONAL_TRANSFER",
      beneficiary: p.beneficiary,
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

/** Onswitch OFFRAMP status -> shared state. FAILED and REVERSED both mean the payout did not reach the person. */
export function mapOnswitchOfframpStatus(status: string): IntentState | null {
  switch (String(status).toUpperCase()) {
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
      return null; // AWAITING_DEPOSIT: nothing to do yet
  }
}
