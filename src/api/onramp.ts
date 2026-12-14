import { Router, Request, Response } from "express";
import { config } from "@/config";
import { requireApiKey } from "@/api/middleware/auth";
import { onswitch, OnswitchError } from "@/services/onswitch";
import { startOnswitchTopup } from "@/services/onswitchTopup";
import { prisma } from "@/db/prisma";

// ============================================
// NGN -> USDC on-ramp API (Onswitch). Server-to-server: every call needs x-api-key.
//   POST /api/onramp/quote     { country, currency, amount }
//   POST /api/onramp/initiate  { userId, country, currency, amount }   -> the one-time bank account to pay
//   GET  /api/onramp/countries                         -> countries and currencies we can take money from
//   GET  /api/onramp/:reference                         -> our record of the payment
// Credit happens only from the signed webhook (/webhook/onswitch), never from these calls.
// ============================================

export const onrampApiRouter = Router();
onrampApiRouter.use(requireApiKey);
onrampApiRouter.use((_req, res, next) => (config.onswitch.enabled ? next() : res.status(503).json({ error: "On-ramp not configured" })));

onrampApiRouter.get("/countries", async (_req: Request, res: Response) => {
  try {
    res.json({ countries: await onswitch.countries() });
  } catch (e) {
    res.status(502).json({ error: (e as Error).message });
  }
});

onrampApiRouter.post("/quote", async (req: Request, res: Response) => {
  const amount = Number(req.body?.amount);
  const country = String(req.body?.country ?? "NG").toUpperCase();
  const currency = String(req.body?.currency ?? "NGN").toUpperCase();
  if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: "amount must be a positive number" });
  try {
    res.json({ quote: await onswitch.quote(amount, country, currency) });
  } catch (e) {
    const err = e as OnswitchError;
    res.status(err.status >= 400 && err.status < 600 ? err.status : 502).json({ error: err.message });
  }
});

onrampApiRouter.post("/initiate", async (req: Request, res: Response) => {
  const userId = String(req.body?.userId ?? "");
  const amount = Number(req.body?.amount);
  const country = String(req.body?.country ?? "NG").toUpperCase();
  const currency = String(req.body?.currency ?? "NGN").toUpperCase();
  if (!userId) return res.status(400).json({ error: "userId is required" });
  const r = await startOnswitchTopup({ userId, amount, country, currency });
  if (!r.ok) return res.status(r.reason === "unavailable" ? 502 : r.reason === "no_user" ? 404 : 400).json({ error: r.message, reason: r.reason });
  const d = r.order.deposit;
  res.json({
    reference: r.reference,
    pay: d && { amount: d.amount, bankName: d.bank_name, accountNumber: d.account_number, accountName: d.account_name, expiresAt: d.expires_at },
    youGetUsdc: r.order.destination?.amount,
    rate: r.order.rate,
  });
});

onrampApiRouter.get("/:reference", async (req: Request, res: Response) => {
  const intent = await prisma.paymentIntent.findUnique({ where: { reference: req.params.reference } });
  if (!intent || intent.rail !== "onswitch") return res.status(404).json({ error: "Not found" });
  res.json({ reference: intent.reference, state: intent.state, userId: intent.userId });
});
