import { describe, it, expect } from "vitest";
import { toRequest } from "@/services/stockIntentModel";
import { matchCountry } from "@/bot/onramp";
import { matchPayoutCountry } from "@/bot/offramp";

const ctx = { userId: "u", held: [], turns: [], currency: "NGN" };

describe("the intent engine reads add money and cash out", () => {
  it("passes on what the person said for a cash-out", () => {
    const text = "cash out 50 dollars to my GTBank account 0123456789 in Nigeria";
    const r: any = toRequest({ intent: "offramp", amount: 50, currency: "USD", country: "Nigeria", bank: "GTBank", account: "0123456789", source: null }, text, ctx);
    expect(r).toMatchObject({ intent: "offramp", amount: 50, currency: "USD", country: "Nigeria", bank: "GTBank", account: "0123456789" });
  });

  it("drops an account number the person never wrote (a made-up one would pay a stranger)", () => {
    const r: any = toRequest({ intent: "offramp", account: "9999999999", bank: "GTBank" }, "withdraw to gtbank", ctx);
    expect(r.intent).toBe("offramp");
    expect(r.account).toBeUndefined();
  });

  it("drops an amount the person never wrote", () => {
    const r: any = toRequest({ intent: "onramp", amount: 5000 }, "add money", ctx);
    expect(r).toEqual({ intent: "onramp" });
  });

  it("onramp keeps the country and amount, and ignores payout-only fields", () => {
    const r: any = toRequest({ intent: "onramp", amount: 20000, currency: "NGN", country: "Nigeria", account: "123456", bank: "x" }, "add 20000 naira from Nigeria", ctx);
    expect(r).toEqual({ intent: "onramp", amount: 20000, currency: "NGN", country: "Nigeria" });
  });

  it("matches countries by name, code or currency", () => {
    const c = [{ country: "GH", name: "Ghana", currencies: ["GHS"] }, { country: "NG", name: "Nigeria", currencies: ["NGN"] }];
    expect(matchCountry(c, "ghana")?.country).toBe("GH");
    expect(matchCountry(c, "ng")?.country).toBe("NG");
    expect(matchCountry(c, undefined, "GHS")?.country).toBe("GH");
    expect(matchCountry(c, undefined, "USD")).toBeUndefined();
    const p = c.map((x) => ({ ...x, channels: ["BANK"], defaultChannel: "BANK" }));
    expect(matchPayoutCountry(p, "Nigeria")?.country).toBe("NG");
  });
});
