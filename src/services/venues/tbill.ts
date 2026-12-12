import { encodeFunctionData, parseAbi } from "viem";
import { OrderRefused } from "@/services/orderErrors";
import { getReceipt as defaultGetReceipt, transferred, type Receipt } from "@/services/chainRpc";
import type { BuyQuote, SellQuote, StockVenue, VenueResult, VenueStatus, VenueToken } from "@/services/stockVenue";
import type { TradeSigner, TradeStore, VenueTradeRow } from "@/services/venues/zeroEx";
import { createLogger } from "@/utils/logger";

const logger = createLogger("tbill-venue");

// ============================================
// Tokenized T-bill venue (proof of concept: the mock contract on Base Sepolia)
//
// There is no pool to trade against: the T-bill contract itself sells at its price (`nav()`, which
// grows with time) and redeems at the same price. So a buy is approve(USDC) then buy(usdc), and a sell
// is one redeem(tokens). The same safety rules as the 0x venue: write the trade down before sending,
// idempotent on the reference, amounts read from the receipt, "not mined yet" is unknown and never a
// refusal, and the signer may only call the allowlisted contracts.
// ============================================

const ABI = parseAbi([
  "function nav() view returns (uint256)",
  "function buy(uint256 usdcIn) returns (uint256)",
  "function redeem(uint256 tokens) returns (uint256)",
  "function approve(address spender, uint256 value) returns (bool)",
]);
const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;
const ONE = 1_000_000n; // nav() is in USDC units (6 decimals) per whole token; the token has 6 decimals too

export interface TBillConfig {
  /** The T-bill contract: also the token. */
  contract: string;
  usdc: string;
  treasury: string;
  signer: TradeSigner;
  store: TradeStore;
  maxBuyUsdcUnits: bigint;
  /** nav() right now, in USDC units per token. Reads the chain by default. */
  readNav: () => Promise<bigint>;
  getReceipt?: (txHash: string) => Promise<Receipt | null>;
  sleep?: (ms: number) => Promise<void>;
  confirmTimeoutMs?: number;
  pollMs?: number;
}

/** A no-argument uint256 view function over plain JSON-RPC. */
export function chainUintReader(rpcUrl: string, contract: string, fn: "nav" | "ngnPerUsd"): () => Promise<bigint> {
  const abi = parseAbi(["function nav() view returns (uint256)", "function ngnPerUsd() view returns (uint256)"]);
  return async () => {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: contract, data: encodeFunctionData({ abi, functionName: fn }) }, "latest"] }),
      signal: AbortSignal.timeout(15_000),
    });
    const body: any = await res.json();
    if (!res.ok || body.error || typeof body.result !== "string") throw new Error(`${fn} could not be read: ${body.error?.message ?? res.status}`);
    return BigInt(body.result);
  };
}

export function createTBillVenue(cfg: TBillConfig): StockVenue {
  if (!ADDRESS_RE.test(cfg.contract) || !ADDRESS_RE.test(cfg.usdc) || !ADDRESS_RE.test(cfg.treasury)) throw new Error("T-bill venue needs valid contract, USDC and treasury addresses");
  const contract = cfg.contract.toLowerCase();
  const usdc = cfg.usdc.toLowerCase();
  const treasury = cfg.treasury.toLowerCase();
  const receiptOf = cfg.getReceipt ?? defaultGetReceipt;
  const sleep = cfg.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const confirmTimeoutMs = cfg.confirmTimeoutMs ?? 60_000;
  const pollMs = cfg.pollMs ?? 2_000;

  const own = (t: VenueToken) => {
    if (t.address.toLowerCase() !== contract) throw new OrderRefused("That isn't the T-bill.");
  };

  async function quoteBuy(token: VenueToken, usdcUnits: bigint): Promise<BuyQuote> {
    own(token);
    return { tokenUnits: (usdcUnits * ONE) / (await cfg.readNav()), priceImpactBps: 0 };
  }
  async function quoteSell(token: VenueToken, tokenUnits: bigint): Promise<SellQuote> {
    own(token);
    return { usdcUnits: (tokenUnits * (await cfg.readNav())) / ONE, priceImpactBps: 0 };
  }

  async function waitForReceipt(txHash: string): Promise<Receipt | null> {
    const deadline = Date.now() + confirmTimeoutMs;
    for (;;) {
      const r = await receiptOf(txHash);
      if (r) return r;
      if (Date.now() >= deadline) return null;
      await sleep(pollMs);
    }
  }

  const outcome = (row: VenueTradeRow, r: Receipt) =>
    row.side === "buy"
      ? { tokenUnits: transferred(r, contract, treasury, "to"), usdcUnits: transferred(r, usdc, treasury, "from") }
      : { tokenUnits: transferred(r, contract, treasury, "from"), usdcUnits: transferred(r, usdc, treasury, "to") };

  async function reject(reference: string, reason: string, persisted: boolean): Promise<VenueResult> {
    if (persisted) await cfg.store.update(reference, { state: "rejected", failure: reason });
    return { status: "rejected", reason };
  }

  async function resolve(row: VenueTradeRow): Promise<VenueResult> {
    const receipt = await waitForReceipt(row.txHash!);
    if (!receipt) throw new Error("T-bill trade not confirmed yet"); // unknown: the caller must not refund
    if (!receipt.success) return reject(row.reference, "The trade was reverted on chain.", true);
    const amounts = outcome(row, receipt);
    await cfg.store.update(row.reference, { state: "filled" });
    return { status: "filled", ...amounts, txHash: row.txHash! };
  }

  async function trade(side: "buy" | "sell", p: { reference: string; token: VenueToken; amount: bigint; min: bigint }): Promise<VenueResult> {
    own(p.token);
    const { reference } = p;
    const existing = await cfg.store.find(reference);
    if (existing) {
      if (existing.state === "rejected") return { status: "rejected", reason: existing.failure ?? "rejected" };
      if (existing.txHash) return resolve(existing);
    }
    if (side === "buy" && p.amount > cfg.maxBuyUsdcUnits) return reject(reference, "That is above the most one trade may spend.", !!existing);

    const nav = await cfg.readNav();
    const expected = side === "buy" ? (p.amount * ONE) / nav : (p.amount * nav) / ONE;
    if (expected < p.min) return reject(reference, "The price moved beyond what was allowed.", !!existing);

    const row = existing ?? (await cfg.store.create({ reference, venue: "tbill", side, tokenAddress: contract, sellAmount: p.amount, minBuyAmount: p.min }));

    if (side === "buy") {
      // Approve exactly what is spent, to the T-bill contract only.
      const approval = await cfg.signer.sendTransaction({
        to: usdc,
        data: encodeFunctionData({ abi: ABI, functionName: "approve", args: [contract as `0x${string}`, p.amount] }),
        value: "0x0",
        idempotencyKey: `${reference}:approve`.slice(0, 64),
      });
      const ar = await waitForReceipt(approval.txHash);
      if (!ar) throw new Error("Approval not confirmed yet");
      if (!ar.success) return reject(reference, "The approval was reverted on chain.", true);
    }
    const data = side === "buy" ? encodeFunctionData({ abi: ABI, functionName: "buy", args: [p.amount] }) : encodeFunctionData({ abi: ABI, functionName: "redeem", args: [p.amount] });
    const sent = await cfg.signer.sendTransaction({ to: contract, data, value: "0x0", idempotencyKey: `${reference}:${side}`.slice(0, 64) });
    await cfg.store.update(reference, { txHash: sent.txHash });
    logger.info("T-bill trade sent", { reference, side, txHash: sent.txHash });
    return resolve({ ...row, txHash: sent.txHash });
  }

  return {
    id: "tbill",
    quoteBuy,
    quoteSell,
    buy: (req) => trade("buy", { reference: req.reference, token: req.token, amount: req.usdcUnits, min: req.minTokenUnits }),
    sell: (req) => trade("sell", { reference: req.reference, token: req.token, amount: req.tokenUnits, min: req.minUsdcUnits }),
    async status(reference): Promise<VenueStatus> {
      const row = await cfg.store.find(reference);
      if (!row) return { state: "not_found" };
      if (row.state === "rejected") return { state: "rejected", reason: row.failure ?? "rejected" };
      if (!row.txHash) return { state: "not_found" };
      const receipt = await receiptOf(row.txHash);
      if (!receipt) return { state: "pending" };
      if (!receipt.success) {
        await cfg.store.update(reference, { state: "rejected", failure: "The trade was reverted on chain." });
        return { state: "rejected", reason: "The trade was reverted on chain." };
      }
      if (row.state !== "filled") await cfg.store.update(reference, { state: "filled" });
      return { state: "filled", ...outcome(row, receipt), txHash: row.txHash };
    },
  };
}

/** Send each special token to its own venue and everything else to the main one (null when none is configured). */
export function routeVenues(main: StockVenue | null, extras: Array<{ token: string; venue: StockVenue }>): StockVenue {
  const by = new Map(extras.map((e) => [e.token.toLowerCase(), e.venue]));
  const pick = (token: VenueToken): StockVenue => {
    const own = by.get(token.address.toLowerCase());
    if (own) return own;
    if (!main) throw new OrderRefused("That isn't available right now.");
    return main;
  };
  return {
    id: [main?.id, ...extras.map((e) => e.venue.id)].filter(Boolean).join("+"),
    quoteBuy: async (token, u) => pick(token).quoteBuy(token, u),
    quoteSell: async (token, u) => pick(token).quoteSell(token, u),
    buy: async (r) => pick(r.token).buy(r),
    sell: async (r) => pick(r.token).sell(r),
    async status(reference) {
      for (const e of extras) {
        const a = await e.venue.status(reference);
        if (a.state !== "not_found") return a;
      }
      return main ? main.status(reference) : { state: "not_found" };
    },
  };
}

/** nav() over plain JSON-RPC. */
export const chainNavReader = (rpcUrl: string, contract: string) => chainUintReader(rpcUrl, contract, "nav");
