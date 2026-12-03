import { acquireLock } from "@/utils/idempotency";
import { getStockVenue } from "@/services/stockVenue";
import { reconcileStuckOrders } from "@/services/stockOrders";
import { getStocks } from "@/services/stocks";
import { recordPrices, prismaPriceStore } from "@/services/priceHistory";
import { createLogger } from "@/utils/logger";

const logger = createLogger("stock-scheduler");

/** How long an order may sit unfinished before the background pass resolves it. Longer than any normal venue call. */
export const STUCK_AFTER_MS = 5 * 60_000;

/**
 * One pass of the background work: record new prices, then resolve any order left unfinished.
 * Safe to run from several instances at once (every step is idempotent); the lock only avoids doing it twice.
 */
export async function runStockJobs(): Promise<{ stuck: number } | null> {
  try {
    await recordPrices(await getStocks(), prismaPriceStore);
  } catch (error: any) {
    logger.warn("Could not record prices", { error: error?.message });
  }
  if (!getStockVenue()) return null;
  const stuck = await reconcileStuckOrders(STUCK_AFTER_MS);
  if (stuck) logger.info("Stock jobs ran", { stuck });
  return { stuck };
}

/** Start the background pass on a timer. Returns a function that stops it. */
export function startStockScheduler(intervalMs = 60_000): () => void {
  const tick = async () => {
    const lock = await acquireLock("stock-scheduler", Math.max(1, Math.floor(intervalMs / 1000) - 5));
    if (!lock) return;
    try {
      await runStockJobs();
    } catch (error: any) {
      logger.error("Stock jobs failed", { error: error?.message });
    } finally {
      await lock.release();
    }
  };
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref?.();
  logger.info("Stock scheduler started", { everyMs: intervalMs });
  return () => clearInterval(timer);
}
