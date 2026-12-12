import { encodeFunctionData, parseAbi } from "viem";
import { OrderRefused } from "@/services/orderErrors";
import { getReceipt as defaultGetReceipt, transferred, type Receipt } from "@/services/chainRpc";
import type { BuyQuote, SellQuote, StockVenue, VenueResult, VenueStatus, VenueToken } from "@/services/stockVenue";
import type { TradeSigner, TradeStore, VenueTradeRow } from "@/services/venues/zeroEx";
import { createLogger } from "@/utils/logger";

const logger = createLogger("ngn-bill-venue");

// ============================================
// Naira Treasury bill venue (proof of concept: mock contracts on Base Sepolia)
//
// The bill is paid for in cNGN, the naira stablecoin, but the treasury holds USDC. So:
//   buy  = approve(USDC) -> swap USDC to cNGN -> approve(cNGN) -> buy the bill
//   sell = redeem the bill for cNGN -> swap cNGN back to USDC
// Same safety rules as the other venues: the trade is written down before anything is sent, every step has its
// own idempotency key (a resume repeats nothing), amounts come from receipts, an unmined step is an error and
// never a refusal, and the signer may only call the two allowlisted contracts.
// ============================================

const ABI = parseAbi([
  "function approve(address spender, uint256 value) returns (bool)",
  "function swapFromUsdc(uint256 usdcIn) returns (uint256)",
  "function swapToUsdc(uint256 cngnIn) returns (uint256)",
  "function buy(uint256 payIn) returns (uint256)",
  "function redeem(uint256 tokens) returns (uint256)",
]);
const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;
const ONE = 1_000_000n;

export interface NgnBillConfig {
  /** The bill contract: also the token people hold. */
  bill: string;
  /** The mock cNGN contract (also the swap against USDC). */
  cngn: string;
  usdc: string;
  treasury: string;
  signer: TradeSigner;
  store: TradeStore;
  maxBuyUsdcUnits: bigint;
  /** The bill's price in cNGN units per token, and cNGN per USDC (6 decimals). */
  readNav: () => Promise<bigint>;
  readRate: () => Promise<bigint>;
  getReceipt?: (txHash: string) => Promise<Receipt | null>;
  sleep?: (ms: number) => Promise<void>;
  confirmTimeoutMs?: number;
  pollMs?: number;
}

export function createNgnBillVenue(cfg: NgnBillConfig): StockVenue {
  for (const a of [cfg.bill, cfg.cngn, cfg.usdc, cfg.treasury]) if (!ADDRESS_RE.test(a)) throw new Error("Naira bill venue needs valid contract, cNGN, USDC and treasury addresses");
  const bill = cfg.bill.toLowerCase();
  const cngn = cfg.cngn.toLowerCase();
  const usdc = cfg.usdc.toLowerCase();
  const treasury = cfg.treasury.toLowerCase();
  const receiptOf = cfg.getReceipt ?? defaultGetReceipt;
  const sleep = cfg.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const confirmTimeoutMs = cfg.confirmTimeoutMs ?? 60_000;
  const pollMs = cfg.pollMs ?? 2_000;

  const own = (t: VenueToken) => {
    if (t.address.toLowerCase() !== bill) throw new OrderRefused("That isn't the naira bill.");
  };

  async function quoteBuy(token: VenueToken, usdcUnits: bigint): Promise<BuyQuote> {
    own(token);
    const [nav, rate] = await Promise.all([cfg.readNav(), cfg.readRate()]);
    return { tokenUnits: (((usdcUnits * rate) / ONE) * ONE) / nav, priceImpactBps: 0 };
  }
  async function quoteSell(token: VenueToken, tokenUnits: bigint): Promise<SellQuote> {
    own(token);
    const [nav, rate] = await Promise.all([cfg.readNav(), cfg.readRate()]);
    return { usdcUnits: (((tokenUnits * nav) / ONE) * ONE) / rate, priceImpactBps: 0 };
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

  /** Send one step and wait for it. A step that is not mined yet is "unknown": throw, never refuse. */
  async function step(reference: string, name: string, to: string, data: string): Promise<{ txHash: string; receipt: Receipt } | { reverted: string }> {
    const sent = await cfg.signer.sendTransaction({ to, data, value: "0x0", idempotencyKey: `${reference}:${name}`.slice(0, 64) });
    const receipt = await waitForReceipt(sent.txHash);
    if (!receipt) throw new Error(`Naira bill step "${name}" not confirmed yet`);
    if (!receipt.success) return { reverted: `The ${name} step was reverted on chain.` };
    return { txHash: sent.txHash, receipt };
  }

  const reject = async (reference: string, reason: string, persisted: boolean): Promise<VenueResult> => {
    if (persisted) await cfg.store.update(reference, { state: "rejected", failure: reason });
    return { status: "rejected", reason };
  };

  /** What a mined last step shows. The side's other amount is what the order asked for. */
  const outcome = (row: VenueTradeRow, r: Receipt) =>
    row.side === "buy"
      ? { tokenUnits: transferred(r, bill, treasury, "to"), usdcUnits: row.sellAmount }
      : { tokenUnits: row.sellAmount, usdcUnits: transferred(r, usdc, treasury, "to") };

  async function finish(row: VenueTradeRow): Promise<VenueResult> {
    const receipt = await waitForReceipt(row.txHash!);
    if (!receipt) throw new Error("Naira bill trade not confirmed yet");
    if (!receipt.success) return reject(row.reference, "The trade was reverted on chain.", true);
    await cfg.store.update(row.reference, { state: "filled" });
    return { status: "filled", ...outcome(row, receipt), txHash: row.txHash! };
  }

  async function trade(side: "buy" | "sell", p: { reference: string; token: VenueToken; amount: bigint; min: bigint }): Promise<VenueResult> {
    own(p.token);
    const { reference } = p;
    const existing = await cfg.store.find(reference);
    if (existing) {
      if (existing.state === "rejected") return { status: "rejected", reason: existing.failure ?? "rejected" };
      if (existing.txHash) return finish(existing);
    }
    if (side === "buy" && p.amount > cfg.maxBuyUsdcUnits) return reject(reference, "That is above the most one trade may spend.", !!existing);

    const expected = side === "buy" ? (await quoteBuy(p.token, p.amount)).tokenUnits : (await quoteSell(p.token, p.amount)).usdcUnits;
    if (expected < p.min) return reject(reference, "The price moved beyond what was allowed.", !!existing);

    const row = existing ?? (await cfg.store.create({ reference, venue: "ngnbill", side, tokenAddress: bill, sellAmount: p.amount, minBuyAmount: p.min }));
    const call = (fn: "approve" | "swapFromUsdc" | "swapToUsdc" | "buy" | "redeem", args: readonly unknown[]) => encodeFunctionData({ abi: ABI, functionName: fn, args: args as never });

    let last: { txHash: string; receipt: Receipt };
    if (side === "buy") {
      const a1 = await step(reference, "approve-usdc", usdc, call("approve", [cngn, p.amount]));
      if ("reverted" in a1) return reject(reference, a1.reverted, true);
      const sw = await step(reference, "swap-in", cngn, call("swapFromUsdc", [p.amount]));
      if ("reverted" in sw) return reject(reference, sw.reverted, true);
      const naira = transferred(sw.receipt, cngn, treasury, "to");
      if (naira <= 0n) return reject(reference, "The swap to cNGN paid out nothing.", true);
      const a2 = await step(reference, "approve-cngn", cngn, call("approve", [bill, naira]));
      if ("reverted" in a2) return reject(reference, a2.reverted, true);
      const b = await step(reference, "buy", bill, call("buy", [naira]));
      if ("reverted" in b) return reject(reference, b.reverted, true);
      last = b;
    } else {
      const rd = await step(reference, "redeem", bill, call("redeem", [p.amount]));
      if ("reverted" in rd) return reject(reference, rd.reverted, true);
      const naira = transferred(rd.receipt, cngn, treasury, "to");
      if (naira <= 0n) return reject(reference, "The redemption paid out nothing.", true);
      const sw = await step(reference, "swap-out", cngn, call("swapToUsdc", [naira]));
      if ("reverted" in sw) return reject(reference, sw.reverted, true);
      last = sw;
    }
    await cfg.store.update(reference, { txHash: last.txHash });
    logger.info("Naira bill trade done", { reference, side, txHash: last.txHash });
    return { status: "filled", ...outcome(row, last.receipt), txHash: last.txHash };
  }

  return {
    id: "ngnbill",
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
