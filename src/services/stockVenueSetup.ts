import { config } from "@/config";
import { setStockVenue } from "@/services/stockVenue";
import { setExtraAssets, setStockCatalogueOverride } from "@/services/stocks";
import { createDemoVenue, demoStocks } from "@/services/venues/demo";
import { createZeroExVenue } from "@/services/venues/zeroEx";
import { createPrivyTradeSigner } from "@/services/privyTradeSigner";
import { prismaTradeStore } from "@/services/venues/prismaTradeStore";
import { chainNavReader, createTBillVenue, routeVenues } from "@/services/venues/tbill";
import { getStockVenue } from "@/services/stockVenue";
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

/**
 * Register whatever is configured: the main venue (stocks) and/or the T-bill. With both, each token goes to its own
 * venue. Never throws.
 */
export function registerConfiguredVenue(): boolean {
  const main = registerMainVenue();
  const t = (config as any).stocks?.tbill ?? {};
  if (!t.contract) return main;
  const missing = [!config.privy.enabled && "the Privy treasury wallet (PRIVY_*)", !config.treasury.address && "TREASURY_ADDRESS"].filter(Boolean);
  if (missing.length || !/^0x[a-fA-F0-9]{40}$/.test(t.contract)) {
    logger.error("T-bill is not fully configured; it stays off", { missing, contract: t.contract });
    return main;
  }
  try {
    const readNav = chainNavReader(t.rpcUrl, t.contract);
    const venue = createTBillVenue({
      contract: t.contract,
      usdc: t.usdc,
      treasury: config.treasury.address,
      signer: createPrivyTradeSigner({ allowedTargets: [t.contract], caip2: t.caip2 }),
      store: prismaTradeStore,
      maxBuyUsdcUnits: BigInt(Math.round(config.stocks.maxOrderUsd * 1.05 * 10 ** config.treasury.tokenDecimals)),
      readNav,
    });
    const mainVenue = getStockVenue();
    setStockVenue(routeVenues(mainVenue, venue, t.contract));
    setExtraAssets(async (now) => [tbillToken(t.contract, await readNav(), now)]);
    logger.info("T-bill registered (proof of concept)", { contract: t.contract, caip2: t.caip2 });
    return true;
  } catch (error: any) {
    logger.error("Could not set up the T-bill; it stays off", { error: error?.message });
    return main;
  }
}
