import { describe, it, expect, vi, beforeEach } from "vitest";

const cfg: any = vi.hoisted(() => ({ logLevel: "silent", privy: { enabled: true }, treasury: { address: "0x" + "ef".repeat(20), tokenContract: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", tokenDecimals: 6 }, stocks: { venue: {}, maxOrderUsd: 500, tbill: { contract: "0x" + "ab".repeat(20), usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", caip2: "eip155:84532", rpcUrl: "x", ngnBill: "", cngn: "" } } }));
vi.mock("@/config", () => ({ config: cfg }));
vi.mock("@/services/privyTradeSigner", () => ({ createPrivyTradeSigner: () => ({ sendTransaction: async () => ({ txHash: "0x1" }) }) }));
vi.mock("@/services/venues/prismaTradeStore", () => ({ prismaTradeStore: {} }));

import { registerConfiguredVenue, isTestnetTreasury } from "@/services/stockVenueSetup";
import { getStockVenue, setStockVenue } from "@/services/stockVenue";

beforeEach(() => setStockVenue(null));

describe("the bills never run next to real money", () => {
  it("stay off when the treasury is the mainnet USDC, even with the contract set", () => {
    expect(isTestnetTreasury()).toBe(false);
    expect(registerConfiguredVenue()).toBe(false);
    expect(getStockVenue()).toBeNull();
  });
  it("switch on only when the treasury is the Base Sepolia USDC", () => {
    cfg.treasury.tokenContract = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
    expect(isTestnetTreasury()).toBe(true);
    expect(registerConfiguredVenue()).toBe(true);
    expect(getStockVenue()?.id).toBe("tbill");
  });
});
