import { describe, it, expect, vi } from "vitest";
vi.mock("@/config", () => ({ config: { logLevel: "silent" } }));

import { createNgnBillVenue } from "@/services/venues/ngnBill";
import { ngnBillToken } from "@/services/stockVenueSetup";
import type { VenueTradeRow } from "@/services/venues/zeroEx";

const BILL = "0x" + "ab".repeat(20);
const CNGN = "0x" + "c1".repeat(20);
const USDC = "0x" + "cd".repeat(20);
const TREASURY = "0x" + "ef".repeat(20);
const ZERO = "0x" + "00".repeat(20);
const TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const pad = (a: string) => "0x" + "0".repeat(24) + a.replace("0x", "");
const amt = (n: bigint) => "0x" + n.toString(16).padStart(64, "0");
const log = (token: string, from: string, to: string, n: bigint) => ({ address: token, topics: [TOPIC, pad(from), pad(to)], data: amt(n) });
const token = { address: BILL, decimals: 6 };
const RATE = 1_500_000_000n; // 1 USDC = 1500 cNGN
const NAV = 1_050_000n; // 1.05 cNGN per bill

function setup(over: { revert?: string; unmined?: string } = {}) {
  const rows = new Map<string, VenueTradeRow>();
  const sent: Array<{ to: string; step: string }> = [];
  const steps = new Map<string, string>();
  const venue = createNgnBillVenue({
    bill: BILL, cngn: CNGN, usdc: USDC, treasury: TREASURY, maxBuyUsdcUnits: 1_000_000_000n,
    readNav: async () => NAV, readRate: async () => RATE,
    signer: { async sendTransaction(p) { const h = "0x" + (sent.length + 1).toString(16).padStart(64, "0"); sent.push({ to: p.to, step: p.idempotencyKey.split(":").pop()! }); steps.set(h, p.idempotencyKey.split(":").pop()!); return { txHash: h }; } },
    store: {
      async find(r) { return rows.get(r) ?? null; },
      async create(row) { const v = { ...row, txHash: null, state: "submitted", failure: null } as VenueTradeRow; rows.set(row.reference, v); return v; },
      async update(r, d) { Object.assign(rows.get(r)!, d); },
    },
    getReceipt: async (tx) => {
      const step = steps.get(tx)!;
      if (over.unmined === step) return null;
      const logs =
        step === "swap-in" ? [log(USDC, TREASURY, CNGN, 10_000_000n), log(CNGN, ZERO, TREASURY, 15_000_000_000n)]
        : step === "buy" ? [log(CNGN, TREASURY, BILL, 15_000_000_000n), log(BILL, ZERO, TREASURY, 14_285_714_285n)]
        : step === "redeem" ? [log(BILL, TREASURY, ZERO, 5_000_000n), log(CNGN, BILL, TREASURY, 5_250_000n)]
        : step === "swap-out" ? [log(CNGN, TREASURY, ZERO, 5_250_000n), log(USDC, CNGN, TREASURY, 3_500n)]
        : [];
      return { success: over.revert !== step, blockNumber: 1, logs };
    },
    sleep: async () => {}, confirmTimeoutMs: 10,
  });
  return { venue, sent, rows };
}

describe("naira bill venue", () => {
  it("quotes through the swap rate and the bill price", async () => {
    const { venue } = setup();
    // $10 = 15,000 cNGN = 14,285.714285 bills at 1.05
    expect((await venue.quoteBuy(token, 10_000_000n)).tokenUnits).toBe(14_285_714_285n);
    // 5 bills = 5.25 cNGN = $0.0035
    expect((await venue.quoteSell(token, 5_000_000n)).usdcUnits).toBe(3_500n);
  });

  it("buy: approve USDC, swap to cNGN, approve cNGN, buy the bill, in that order", async () => {
    const { venue, sent } = setup();
    const r = await venue.buy({ reference: "n1", token, usdcUnits: 10_000_000n, minTokenUnits: 14_000_000_000n });
    expect(r).toMatchObject({ status: "filled", tokenUnits: 14_285_714_285n, usdcUnits: 10_000_000n });
    expect(sent.map((s) => s.step)).toEqual(["approve-usdc", "swap-in", "approve-cngn", "buy"]);
    expect(sent.map((s) => s.to)).toEqual([USDC, CNGN, CNGN, BILL]);
  });

  it("sell: redeem for cNGN, swap back to USDC", async () => {
    const { venue, sent } = setup();
    const r = await venue.sell({ reference: "n2", token, tokenUnits: 5_000_000n, minUsdcUnits: 3_000n });
    expect(r).toMatchObject({ status: "filled", tokenUnits: 5_000_000n, usdcUnits: 3_500n });
    expect(sent.map((s) => s.step)).toEqual(["redeem", "swap-out"]);
  });

  it("the same reference twice sends nothing new", async () => {
    const { venue, sent } = setup();
    await venue.buy({ reference: "n3", token, usdcUnits: 10_000_000n, minTokenUnits: 1n });
    const n = sent.length;
    await venue.buy({ reference: "n3", token, usdcUnits: 10_000_000n, minTokenUnits: 1n });
    expect(sent).toHaveLength(n);
  });

  it("a reverted step is a refusal and stops there; an unmined step throws (no refund)", async () => {
    const a = setup({ revert: "swap-in" });
    expect((await a.venue.buy({ reference: "n4", token, usdcUnits: 10_000_000n, minTokenUnits: 1n })).status).toBe("rejected");
    expect(a.sent.map((s) => s.step)).toEqual(["approve-usdc", "swap-in"]);
    const b = setup({ unmined: "buy" });
    await expect(b.venue.buy({ reference: "n5", token, usdcUnits: 10_000_000n, minTokenUnits: 1n })).rejects.toThrow();
  });

  it("refuses below the floor without sending anything", async () => {
    const { venue, sent } = setup();
    expect((await venue.buy({ reference: "n6", token, usdcUnits: 10_000_000n, minTokenUnits: 15_000_000_000n })).status).toBe("rejected");
    expect(sent).toHaveLength(0);
  });

  it("status reads the last step's receipt", async () => {
    const { venue } = setup();
    await venue.buy({ reference: "n7", token, usdcUnits: 10_000_000n, minTokenUnits: 1n });
    expect(await venue.status("n7")).toMatchObject({ state: "filled", tokenUnits: 14_285_714_285n });
  });

  it("is priced in dollars in the catalogue", () => {
    expect(ngnBillToken(BILL, 1_050_000n, 1_500_000_000n).navPrice).toBeCloseTo(0.0007, 6);
  });
});
