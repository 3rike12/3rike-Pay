import { describe, it, expect } from "vitest";
import { parseRampIntent } from "@/utils/rampNlu";

describe("parseRampIntent", () => {
  it.each(["add money", "top up", "topup", "I want to add money", "fund my wallet", "deposit 5000", "add 5000 naira to my balance", "buy usdc", "deposit"])("%s -> onramp", (t) => {
    expect(parseRampIntent(t)).toBe("onramp");
  });
  it.each(["cash out", "withdraw", "I want to withdraw my money", "cashout", "send my money to my bank", "send my money to Ghana"])("%s -> offramp", (t) => {
    expect(parseRampIntent(t)).toBe("offramp");
  });
  it.each([
    "add $20 to my stocks wallet",
    "move 5000 to my stocks wallet",
    "cash out 2000 from purse Trip",
    "buy 5 shares of tesla",
    "sell my apple stock and withdraw",
    "hello",
    "what is my balance",
    "/topup 5000",
    "I want to deposit my thoughts about the weather and how the whole day has been going so far, it was long",
  ])("%s -> not ours", (t) => {
    expect(parseRampIntent(t)).toBeNull();
  });
});
