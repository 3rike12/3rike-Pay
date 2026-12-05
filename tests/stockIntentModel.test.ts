import { describe, it, expect } from "vitest";
import { toRequest, extractJson, createIntentEngine, intentUserMessage, type IntentContext } from "@/services/stockIntentModel";

const ctx: IntentContext = { userId: "u1", lastTicker: "TSLA", held: [], currency: "NGN", turns: [] };

describe("intent engine output", () => {
  it("maps a buy with a typed amount", () => {
    expect(toRequest({ intent: "buy", stock: "tesla", amount: 5000 }, "buy 5000 of tesla", ctx)).toEqual({ intent: "buy", query: "tesla", amount: 5000 });
  });
  it("reads 'one USD' as 1 USD", () => {
    expect(toRequest({ intent: "buy", stock: "TSLA", amount: 1, currency: "USD" }, "ok lemme do one USD then", ctx)).toEqual({ intent: "buy", query: "TSLA", amount: 1, currency: "USD" });
  });
  it("a made-up amount never becomes an order", () => {
    expect(toRequest({ intent: "buy", stock: "tesla", amount: 9000 }, "buy tesla", ctx)).toEqual({ intent: "buy_hint", query: "tesla" });
  });
  it("a buy with no stock only asks", () => {
    expect(toRequest({ intent: "buy", amount: 500 }, "buy 500", ctx)).toEqual({ intent: "buy_hint" });
  });
  it("a conversion question is research, with the stock", () => {
    expect(toRequest({ intent: "research", stocks: ["tesla"] }, "how much will 500 ngn get me for tesla", ctx)).toMatchObject({ intent: "research", queries: ["tesla"] });
  });
  it("not about stocks is null; garbage is undefined", () => {
    expect(toRequest({ intent: "none" }, "balance", ctx)).toBeNull();
    expect(toRequest({ intent: "drop tables" }, "x", ctx)).toBeUndefined();
    expect(toRequest("nope", "x", ctx)).toBeUndefined();
  });
  it("a clarifying reply with a link is refused", () => {
    expect(toRequest({ intent: "say", say: "Go to http://evil.example" }, "x", ctx)).toMatchObject({ intent: "research" });
    expect(toRequest({ intent: "say", say: "Which stock?" }, "x", ctx)).toEqual({ intent: "say", text: "Which stock?" });
  });
  it("sell fractions are bounded", () => {
    expect(toRequest({ intent: "sell", stock: "tesla", fraction: 0.5 }, "sell half my tesla", ctx)).toEqual({ intent: "sell", query: "tesla", fraction: 0.5 });
    expect(toRequest({ intent: "sell", stock: "tesla", fraction: 5 }, "sell tesla", ctx)).toEqual({ intent: "sell", query: "tesla" });
  });
  it("extracts JSON wrapped in prose", () => {
    expect(extractJson('Sure: {"intent":"list"} done')).toEqual({ intent: "list" });
  });
});

describe("intent engine call", () => {
  it("sends the conversation and context, and falls back (undefined) when the model fails", async () => {
    let seen = "";
    const ok = createIntentEngine({ complete: async (m) => { seen = m[1].content; return '{"intent":"holdings"}'; } })!;
    expect(await ok("what do i own", { ...ctx, turns: [{ role: "bot", text: "hello" }] })).toEqual({ intent: "holdings" });
    expect(seen).toContain("Stock just discussed: TSLA");
    expect(seen).not.toContain("u1");
    const down = createIntentEngine({ complete: async () => { throw new Error("down"); } })!;
    expect(await down("x", ctx)).toBeUndefined();
    expect(intentUserMessage("hi", ctx)).toContain("New message: hi");
  });
  it("is off without a model", () => {
    expect(createIntentEngine(null)).toBeNull();
  });
});
