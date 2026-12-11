import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/config", () => ({ config: { logLevel: "silent" } }));
vi.mock("@/utils/idempotency", () => ({
  acquireLock: async () => ({ release: async () => {} }),
  withIdempotencyKey: async (_k: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@/db/prisma", async () => {
  const { makePositionDb } = await import("./helpers/fakePositionDb");
  const db = makePositionDb();
  return { __db: db, prisma: db };
});
const db = ((await import("@/db/prisma")) as any).__db;

import { giftShares } from "@/services/stockGifts";
import { positions } from "@/services/positions";
import { parseGiftRequest } from "@/utils/stockNlu";

const TSLA = "0xb20000000000000000000016e38fd364d271ba28";
const ONE = 100_000_000n;

beforeEach(() => db.reset());

describe("giftShares", () => {
  it("moves the shares from one person to the other", async () => {
    await positions.credit({ userId: "a", tokenAddress: TSLA, units: 3n * ONE, reference: "buy" });
    await giftShares({ reference: "g1", fromUserId: "a", toUserId: "b", tokenAddress: TSLA, units: ONE });
    expect(await positions.get("a", TSLA)).toBe(2n * ONE);
    expect(await positions.get("b", TSLA)).toBe(ONE);
  });

  it("a repeated gift under the same reference never doubles it", async () => {
    await positions.credit({ userId: "a", tokenAddress: TSLA, units: 3n * ONE, reference: "buy" });
    await giftShares({ reference: "g1", fromUserId: "a", toUserId: "b", tokenAddress: TSLA, units: ONE });
    await giftShares({ reference: "g1", fromUserId: "a", toUserId: "b", tokenAddress: TSLA, units: ONE });
    expect(await positions.get("a", TSLA)).toBe(2n * ONE);
    expect(await positions.get("b", TSLA)).toBe(ONE);
  });

  it("refuses to gift more than is held and moves nothing", async () => {
    await positions.credit({ userId: "a", tokenAddress: TSLA, units: ONE, reference: "buy" });
    await expect(giftShares({ reference: "g2", fromUserId: "a", toUserId: "b", tokenAddress: TSLA, units: 2n * ONE })).rejects.toThrow(/Insufficient/);
    expect(await positions.get("a", TSLA)).toBe(ONE);
    expect(await positions.get("b", TSLA)).toBe(0n);
  });

  it("finishes a gift whose second step never ran", async () => {
    await positions.credit({ userId: "a", tokenAddress: TSLA, units: 2n * ONE, reference: "buy" });
    await positions.debit({ userId: "a", tokenAddress: TSLA, units: ONE, reference: "g3", description: "Gift sent", idempotencyKey: "stock-gift:g3:out" });
    await giftShares({ reference: "g3", fromUserId: "a", toUserId: "b", tokenAddress: TSLA, units: ONE });
    expect(await positions.get("a", TSLA)).toBe(ONE);
    expect(await positions.get("b", TSLA)).toBe(ONE);
  });
});

describe("parseGiftRequest", () => {
  it("reads a gift of part of a holding", () => {
    expect(parseGiftRequest("gift half my Tesla to 08012345678")).toEqual({ intent: "gift", query: "tesla", to: "08012345678", fraction: 0.5 });
  });
  it("reads a gift of an amount of money's worth", () => {
    expect(parseGiftRequest("give $5 of Nvidia to +2348012345678")).toMatchObject({ intent: "gift", query: "nvidia", to: "+2348012345678", amount: 5, currency: "USD" });
  });
  it("reads a gift with no amount, so the bot can ask how much", () => {
    expect(parseGiftRequest("gift Apple to 0801 234 5678")).toEqual({ intent: "gift", query: "apple", to: "08012345678" });
  });
  it("leaves money and invoices alone", () => {
    expect(parseGiftRequest("send 5000 to 08012345678")).toBeNull();
    expect(parseGiftRequest("send my invoice to 08012345678")).toBeNull();
    expect(parseGiftRequest("give 5000 to 08012345678")).toBeNull();
  });
  it("ignores ordinary messages", () => {
    expect(parseGiftRequest("buy $5 of Tesla")).toBeNull();
    expect(parseGiftRequest("sell half my tesla")).toBeNull();
  });
});

import { giftCardSvg, renderGiftCard } from "@/services/giftCard";

describe("the gift card", () => {
  it("draws a PNG", () => {
    const png = renderGiftCard({ from: "Ada", shares: "2", ticker: "TSLA", company: "Tesla, Inc." });
    expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(png.length).toBeGreaterThan(10_000);
  });
  it("names the sender, or hides them when anonymous", () => {
    expect(giftCardSvg({ from: "Ada", shares: "2", ticker: "TSLA", company: "Tesla" })).toContain(">Ada<");
    const hidden = giftCardSvg({ from: null, shares: "1", ticker: "TSLA", company: "Tesla" });
    expect(hidden).not.toContain(">Ada<");
    expect(hidden).toContain("Someone who thinks of you");
    expect(hidden).toContain(">share<");
  });
  it("cannot be broken by markup in a name", () => {
    const svg = giftCardSvg({ from: "<b>&Bob\"", shares: "2", ticker: "A&B", company: "x" });
    expect(svg).toContain("&lt;b&gt;&amp;Bob&quot;");
    expect(() => renderGiftCard({ from: "<b>&Bob\"", shares: "2", ticker: "A&B", company: "x" })).not.toThrow();
  });
});

describe("anonymous gifts", () => {
  it("reads the wish to stay hidden", () => {
    expect(parseGiftRequest("gift half my tesla to 08012345678 anonymously")).toEqual({ intent: "gift", query: "tesla", to: "08012345678", fraction: 0.5, anonymous: true });
    expect(parseGiftRequest("gift $5 of nvidia to 08012345678, secretly")).toMatchObject({ query: "nvidia", anonymous: true });
    expect(parseGiftRequest("gift half my tesla to 08012345678")).not.toHaveProperty("anonymous");
  });
});

import { loadLogo } from "@/services/giftCard";

describe("the logo on the gift card", () => {
  const reply = (type: string, body: Buffer | string, ok = true) =>
    (async () => ({ ok, headers: { get: () => type }, arrayBuffer: async () => new Uint8Array(Buffer.from(body)).buffer })) as any;

  it("loads an https image as a data URI", async () => {
    expect(await loadLogo("https://x.test/a.png", reply("image/png", "abc"))).toBe(`data:image/png;base64,${Buffer.from("abc").toString("base64")}`);
  });
  it("refuses plain http, non-images, oversized files and errors", async () => {
    expect(await loadLogo("http://x.test/a.png", reply("image/png", "abc"))).toBeNull();
    expect(await loadLogo("https://x.test/a", reply("text/html", "<html>"))).toBeNull();
    expect(await loadLogo("https://x.test/a.png", reply("image/png", Buffer.alloc(1_000_001)))).toBeNull();
    expect(await loadLogo("https://x.test/a.png", (async () => { throw new Error("down"); }) as any)).toBeNull();
    expect(await loadLogo(null)).toBeNull();
  });
  it("shows the logo when there is one, the ticker when there is not, and survives a logo it cannot draw", () => {
    const svg = giftCardSvg({ from: "Ada", shares: "2", ticker: "TSLA", company: "Tesla", logo: "data:image/png;base64,AAAA" });
    expect(svg).toContain('href="data:image/png;base64,AAAA"');
    const plain = giftCardSvg({ from: "Ada", shares: "2", ticker: "TSLA", company: "Tesla" });
    expect(plain).toContain(">TSLA<");
    const png = renderGiftCard({ from: "Ada", shares: "2", ticker: "TSLA", company: "Tesla", logo: "data:image/png;base64,not-an-image" });
    expect(png.subarray(0, 4).toString("hex")).toBe("89504e47");
  });
});

describe("shares or dollars", () => {
  it("\"2 shares\" is a count of shares, not money", () => {
    expect(parseGiftRequest("gift 2 shares of tesla to 08012345678")).toEqual({ intent: "gift", query: "tesla", to: "08012345678", shares: 2 });
    expect(parseGiftRequest("send 0.5 shares of apple to 08012345678")).toMatchObject({ query: "apple", shares: 0.5 });
  });
  it("a dollar sign is what it is worth; a number before the stock is an amount of it", () => {
    expect(parseGiftRequest("Gift 0.01rkt to 08033069673")).toMatchObject({ query: "rkt", shares: 0.01 });
    expect(parseGiftRequest("gift $5 of nvidia to 08012345678")).toMatchObject({ query: "nvidia", amount: 5, currency: "USD" });
    expect(parseGiftRequest("gift 5 shares of nvidia to 08012345678")).not.toHaveProperty("amount");
  });
});

describe("gift: a number straight before the stock name is an amount of the stock", () => {
  it("'gift 0.01 rkt to ...' is 0.01 shares, not $0.01", () => {
    const r = parseGiftRequest("Gift 0.01 rkt to 09161794598");
    expect(r?.shares).toBe(0.01);
    expect(r?.amount).toBeUndefined();
  });
  it("money wording stays money", () => {
    expect(parseGiftRequest("gift $5 of tesla to 09161794598")?.amount).toBe(5);
    expect(parseGiftRequest("gift 5 dollars tesla to 09161794598")?.shares).toBeUndefined();
  });
});
