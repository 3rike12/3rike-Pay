import { Router, Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { config } from "@/config";
import { createLogger } from "@/utils/logger";
import { cancelRequest, currentRequest, prepareRequest, submitRequest, type TbillRequestRow } from "@/services/tbillRequests";
import { TbillError, tbillConfig } from "@/services/tbillVault";
import { shortAddress } from "@/services/tbillWallet";

const logger = createLogger("tbills-api");

// Public API behind the signing page the bot links to.
//
//   GET  /api/tbills/:reference            the quote and where the request stands
//   POST /api/tbills/:reference/prepare    {address} -> the transaction for that wallet to sign
//   POST /api/tbills/:reference/submit     {signedXdr} -> sends it, answers with where it stands
//
// It never exposes who asked (no user id, no phone). The request reference is the only thing that opens it,
// and it can only be used to sign with a wallet the signer controls: nothing here moves money by itself.

const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 40,
  message: { error: "Too many requests. Please slow down." },
  standardHeaders: true,
  legacyHeaders: false,
});

export const tbillsApiRouter = Router();

function view(row: TbillRequestRow) {
  const cfg = tbillConfig();
  return {
    reference: row.reference,
    state: row.state,
    quote: row.quote,
    expiresAt: row.expiresAt,
    failure: row.failure,
    // Once it has a hash, a link to see it on the public ledger.
    txUrl: row.txHash ? `${cfg.explorer}/tx/${row.txHash}` : null,
    positionId: row.positionId,
    // The wallet this request is tied to, shortened. Never the person, only the public address's ends.
    wallet: row.owner ? shortAddress(row.owner) : null,
    network: { passphrase: cfg.passphrase, name: "Stellar testnet" },
    // Public by design (it is sent to browsers): lets a phone connect a wallet app over WalletConnect.
    walletConnectProjectId: config.walletConnect.projectId || null,
  };
}

const fail = (res: Response, error: unknown, fallback: string) => {
  if (error instanceof TbillError) return res.status(400).json({ error: error.message });
  logger.error(fallback, { error: (error as any)?.message });
  return res.status(500).json({ error: "Something went wrong" });
};

tbillsApiRouter.get("/:reference", limiter, async (req: Request, res: Response) => {
  try {
    const row = await currentRequest(req.params.reference);
    if (!row) return res.status(404).json({ error: "Not found" });
    res.json(view(row));
  } catch (error) {
    fail(res, error, "T-bill view failed");
  }
});

tbillsApiRouter.post("/:reference/prepare", limiter, async (req: Request, res: Response) => {
  try {
    const address = String(req.body?.address || "").trim();
    const prepared = await prepareRequest(req.params.reference, address);
    res.json({ xdr: prepared.xdr, networkPassphrase: prepared.networkPassphrase });
  } catch (error) {
    fail(res, error, "T-bill prepare failed");
  }
});

tbillsApiRouter.post("/:reference/cancel", limiter, async (req: Request, res: Response) => {
  try {
    res.json(view(await cancelRequest(req.params.reference)));
  } catch (error) {
    fail(res, error, "T-bill cancel failed");
  }
});

tbillsApiRouter.post("/:reference/submit", limiter, async (req: Request, res: Response) => {
  try {
    const signedXdr = String(req.body?.signedXdr || "");
    if (!signedXdr) return res.status(400).json({ error: "Missing the signed transaction." });
    const row = await submitRequest(req.params.reference, signedXdr);
    res.json(view(row));
  } catch (error) {
    fail(res, error, "T-bill submit failed");
  }
});
