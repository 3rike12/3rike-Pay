import { describe, it, expect } from "vitest";
import { createHmac } from "crypto";
import { verifyOnswitchSignature, mapOnswitchStatus } from "@/services/onswitch";

describe("onswitch", () => {
  const body = Buffer.from(JSON.stringify({ data: { reference: "r", status: "COMPLETED" } }));
  const sig = createHmac("sha256", "key").update(body).digest("hex");

  it("accepts a correct signature and rejects wrong ones", () => {
    expect(verifyOnswitchSignature(body, sig, "key")).toBe(true);
    expect(verifyOnswitchSignature(body, sig, "other")).toBe(false);
    expect(verifyOnswitchSignature(body, undefined, "key")).toBe(false);
    expect(verifyOnswitchSignature(Buffer.from("tampered"), sig, "key")).toBe(false);
  });

  it("maps statuses to rail states", () => {
    expect(mapOnswitchStatus("COMPLETED")).toBe("settled");
    expect(mapOnswitchStatus("AWAITING_DEPOSIT")).toBe("awaiting_funds");
    expect(mapOnswitchStatus("REVERSED")).toBe("refunded");
    expect(mapOnswitchStatus("BLOCKED")).toBeNull();
  });
});

import { mapOnswitchOfframpStatus } from "@/services/onswitch";
import { usdcFor } from "@/services/onswitchCashout";

describe("onswitch cash-out", () => {
  it("maps payout statuses; a failed or reversed payout is not settled", () => {
    expect(mapOnswitchOfframpStatus("COMPLETED")).toBe("settled");
    expect(mapOnswitchOfframpStatus("FAILED")).toBe("failed");
    expect(mapOnswitchOfframpStatus("REVERSED")).toBe("refunded");
    expect(mapOnswitchOfframpStatus("AWAITING_DEPOSIT")).toBeNull();
  });

  it("sends whole cents of USDC, rounded down, so the payout is never over-funded", () => {
    expect(usdcFor("USD", 12.349)).toBe(12.34);
    expect(usdcFor("usd", 5)).toBe(5);
  });
});
