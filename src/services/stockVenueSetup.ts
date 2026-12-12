import { config } from "@/config";
import { setStockVenue } from "@/services/stockVenue";
import { setExtraAssets, setStockCatalogueOverride } from "@/services/stocks";
import { createDemoVenue, demoStocks } from "@/services/venues/demo";
import { createZeroExVenue } from "@/services/venues/zeroEx";
import { createPrivyTradeSigner } from "@/services/privyTradeSigner";
import { prismaTradeStore } from "@/services/venues/prismaTradeStore";
import { chainNavReader, chainUintReader, createTBillVenue, routeVenues } from "@/services/venues/tbill";
import { createNgnBillVenue } from "@/services/venues/ngnBill";
import { getStockVenue, type StockVenue } from "@/services/stockVenue";
import type { StockToken } from "@/services/stocks";
import { createLogger } from "@/utils/logger";

const logger = createLogger("stock-venue-setup");

/**
 * Register the configured trading venue, if there is a complete configuration for
 * one. Anything missing leaves stocks switched off, and says why. Never throws: a
 * misconfigured venue must not stop the rest of the app from starting.
 */
function registerMainVenue(): boolean {
  const v = (config as any).stocks?.venue ?? {};
  if (!v.kind) {
    logger.info("No stock venue configured; buying and selling stocks stays off");
    return false;
  }
  if (v.kind === "demo") {
    // A pretend market for demos: nothing is traded on any chain.
    setStockVenue(createDemoVenue());
    setStockCatalogueOverride((now) => demoStocks(now));
    logger.warn("DEMO stock venue registered: trades are simulated, no real money moves");
    return true;
  }
  if (v.kind !== "0x") {
    logger.error("Unknown STOCKS_VENUE; stocks stay off", { kind: v.kind });
    return false;
  }
  const missing = [
    !v.zeroExApiKey && "STOCKS_0X_API_KEY",
    !(v.zeroExAllowedTargets?.length) && "STOCKS_0X_ALLOWED_TARGETS",
    !config.privy.enabled && "the Privy treasury wallet (PRIVY_*)",
    !config.treasury.address && "TREASURY_ADDRESS",
  ].filter(Boolean);
  if (missing.length) {
    logger.error("0x venue is not fully configured; stocks stay off", { missing });
    return false;
  }
  try {
    setStockVenue(
      createZeroExVenue({
        apiKey: v.zeroExApiKey,
        baseUrl: v.zeroExBaseUrl,
        treasury: config.treasury.address,
        usdc: config.treasury.tokenContract,
        allowedTargets: v.zeroExAllowedTargets,
        slippageBps: config.stocks.maxSlippageBps,
        maxBuyUsdcUnits: BigInt(Math.round(config.stocks.maxOrderUsd * 1.05 * 10 ** config.treasury.tokenDecimals)),
        signer: createPrivyTradeSigner({ allowedTargets: v.zeroExAllowedTargets }),
        store: prismaTradeStore,
      })
    );
    logger.info("0x stock venue registered");
    return true;
  } catch (error: any) {
    logger.error("Could not set up the 0x venue; stocks stay off", { error: error?.message });
    return false;
  }
}

/** The T-bill token as the catalogue shows it: priced from the contract's own price, which grows with time. */
export function tbillToken(contract: string, nav: bigint, now = Date.now()): StockToken {
  return {
    address: contract.toLowerCase(),
    symbol: "tTBILL",
    ticker: "TBILL",
    name: "US Treasury Bill (testnet)",
    decimals: 6,
    multiplier: 1,
    navPrice: Number(nav) / 1e6,
    navUpdatedAt: new Date(now).toISOString(),
    isin: null,
    totalSupply: null,
  };
}

/** The naira bill token. Its price is in dollars: the bill's price in cNGN divided by cNGN per dollar. */
export function ngnBillToken(contract: string, nav: bigint, ngnPerUsd: bigint, now = Date.now()): StockToken {
  return {
    address: contract.toLowerCase(),
    symbol: "tNGNBILL",
    ticker: "NGNBILL",
    name: "Nigerian Treasury Bill (testnet)",
    decimals: 6,
    multiplier: 1,
    navPrice: Number(nav) / Number(ngnPerUsd),
    navUpdatedAt: new Date(now).toISOString(),
    isin: null,
    totalSupply: null,
  };
}

const ADDR = /^0x[a-fA-F0-9]{40}$/;
const BASE_SEPOLIA_USDC = "0x036cbd53842c5426634e7929541ec2318f3dcf7e";

/** True only when this instance's treasury token is the Base Sepolia USDC: a testnet instance with no real money. */
export function isTestnetTreasury(): boolean {
  return String(config.treasury.tokenContract || "").toLowerCase() === BASE_SEPOLIA_USDC;
}

/**
 * Register whatever is configured: the main venue (stocks), the USD bill and/or the naira bill. Each token goes to
 * its own venue. Never throws.
 */
export function registerConfiguredVenue(): boolean {
  const main = registerMainVenue();
  const t = (config as any).stocks?.tbill ?? {};
  const wantUsd = !!t.contract;
  const wantNgn = !!(t.ngnBill || t.cngn);
  if (!wantUsd && !wantNgn) return main;
  // The bills are mock tokens on a testnet. They must never run next to real money: only an instance whose own
  // treasury is the testnet USDC may switch them on, so a production instance that has the variables by mistake
  // keeps them off.
  if (!isTestnetTreasury()) {
    logger.error("The T-bill proof of concept is testnet only; it stays off because this instance's treasury is not the Base Sepolia USDC", { treasuryToken: config.treasury.tokenContract });
    return main;
  }
  const missing = [!config.privy.enabled && "the Privy treasury wallet (PRIVY_*)", !config.treasury.address && "TREASURY_ADDRESS"].filter(Boolean);
  if (missing.length) {
    logger.error("Bills are not fully configured; they stay off", { missing });
    return main;
  }
  const extras: Array<{ token: string; venue: StockVenue }> = [];
  const assets: Array<(now: number) => Promise<StockToken>> = [];
  const maxBuy = BigInt(Math.round(config.stocks.maxOrderUsd * 1.05 * 10 ** config.treasury.tokenDecimals));
  try {
    if (wantUsd && ADDR.test(t.contract)) {
      const readNav = chainNavReader(t.rpcUrl, t.contract);
      extras.push({
        token: t.contract,
        venue: createTBillVenue({ contract: t.contract, usdc: t.usdc, treasury: config.treasury.address, signer: createPrivyTradeSigner({ allowedTargets: [t.contract], caip2: t.caip2 }), store: prismaTradeStore, maxBuyUsdcUnits: maxBuy, readNav }),
      });
      assets.push(async (now) => tbillToken(t.contract, await readNav(), now));
    } else if (wantUsd) logger.error("STOCKS_TBILL_CONTRACT is not an address; the USD bill stays off", { contract: t.contract });
    if (wantNgn) {
      if (ADDR.test(t.ngnBill) && ADDR.test(t.cngn)) {
        const readNav = chainNavReader(t.rpcUrl, t.ngnBill);
        const readRate = chainUintReader(t.rpcUrl, t.cngn, "ngnPerUsd");
        extras.push({
          token: t.ngnBill,
          venue: createNgnBillVenue({
            bill: t.ngnBill, cngn: t.cngn, usdc: t.usdc, treasury: config.treasury.address,
            signer: createPrivyTradeSigner({ allowedTargets: [t.ngnBill, t.cngn], caip2: t.caip2 }),
            store: prismaTradeStore, maxBuyUsdcUnits: maxBuy, readNav, readRate,
          }),
        });
        assets.push(async (now) => ngnBillToken(t.ngnBill, await readNav(), await readRate(), now));
      } else logger.error("The naira bill needs both STOCKS_NGNBILL_CONTRACT and STOCKS_CNGN_CONTRACT (addresses); it stays off");
    }
    if (!extras.length) return main;
    setStockVenue(routeVenues(getStockVenue(), extras));
    setExtraAssets(async (now) => Promise.all(assets.map((a) => a(now))));
    logger.info("Bills registered (proof of concept)", { usd: wantUsd, ngn: wantNgn, caip2: t.caip2 });
    return true;
  } catch (error: any) {
    logger.error("Could not set up the bills; they stay off", { error: error?.message });
    return main;
  }
}
