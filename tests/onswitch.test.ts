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
