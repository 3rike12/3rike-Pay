# 3rike Pay: crypto invoicing on NEAR Intents

> **NEAR Hackathon submission, track: Real-World Money (`realworld`).**

**What it is.** A WhatsApp wallet for people and small merchants in Africa. Anyone can **add money from any chain and token**, **request a payment** with a link or QR code, hold **one balance in their own currency (KES, TZS or NGN)**, and **cash out to a Nigerian bank account**. Every incoming payment lands as **USDC** in a treasury, routed by **NEAR Intents**, so nobody has to run a wallet, bridge or reconciliation per chain. (A merchant can also issue invoices; a top-up is just an invoice you pay yourself.)

**Problem.** Small merchants in Africa get paid by people who hold money on different chains and in different tokens. Supporting each chain means a wallet, a bridge and a reconciliation process per chain.

**How NEAR is used.** Every payment, invoice or top-up, goes through NEAR Intents:
- **1Click API (NEAR Intents)** turns "customer holds token X on chain Y" into "merchant receives USDC", with one quote and one deposit address per invoice. (`src/services/nearIntents.ts`)
- The quote is `EXACT_OUTPUT`: the merchant receives exactly the invoice value, and the customer's input absorbs slippage.
- Settlement is by polling 1Click `/v0/status`; `SUCCESS` credits the merchant ledger, `REFUNDED` and `FAILED` are shown to the customer. (`src/services/cryptoInvoice.ts`)
- The treasury can be a **NEAR Intents account** (`NEAR_INTENTS_RECIPIENT=treasury.near`, `NEAR_INTENTS_RECIPIENT_TYPE=INTENTS`), which is cheaper than delivering to an EVM address.

## Try it (no WhatsApp, no API keys, no funds)

Requires Node 18+. Steps 1 to 5 only call the public 1Click API (quotes mint a deposit address; nothing moves until someone sends funds).

1. `npm install`
2. `cp .env.example .env` then set two values in `.env`:
   - `DATABASE_URL=file:./prisma/dev.db`
   - `NEAR_INTENTS_RECIPIENT=<an address you control>` (an `0x...` EVM address, or a NEAR account for an Intents treasury)
3. `npm run db:generate:sqlite && npm run db:push:sqlite`
4. In one terminal run `npm run dev` (API); in another run `npm run dev:web` (Vite site).
5. `npm run demo:invoice` prints a reference. Open `http://localhost:5173/pay/<reference>`, choose **USDC on arb**, then press **Get payment details**. The page shows the amount, network, deposit address, QR code, and payment status.
6. *(Optional, real money, about $3.50)* Send exactly the amount shown, on the network shown, to the address. See: the tracker moves to "Payment received, converting" and then **Paid**; the merchant's ledger balance increases. Check with `npm run treasury:report`.

### Or with Docker (API + Redis + Postgres, one command)

1. `cp .env.example .env`, then set in `.env`:
   - `DATABASE_URL=postgresql://threerike:threerike@postgres:5432/threerike_pay`
   - `NEAR_INTENTS_RECIPIENT=<an address you control>`
   - `COMPOSE_FILE=docker-compose.yml:docker-compose.local.yml` (publishes ports on your machine)
2. `docker compose --profile local-db up --build` (wait until `docker compose ps` shows the app as healthy)
3. `docker compose exec app node dist/cli/demoInvoice.js` prints a reference. With the Vite site running locally, open `http://localhost:5173/pay/<reference>` to view the payment page.
4. `docker compose logs app | grep -i queue` : See: `Durable crypto payment queue started`. Redis is wired in, so payment tracking runs on a BullMQ queue that survives restarts.

The app runs `prisma db push` on boot, so `DATABASE_URL` must point at a database you intend it to change.

### Production: Vercel website + EC2 API

The Vercel project serves the marketing site at `https://3rike.com` and the payment flow at `/pay` and `/pay/<reference>`. The API runs separately on EC2 at `https://api-pay.3rike.com`.

**Vercel**

1. Use the existing `3rike-pay` Vercel project with its root directory set to the repository root so it reads `vercel.json`.
2. Ensure Production has `PAY_API_URL=https://api-pay.3rike.com`. The CLI can inspect/update it with `vercel env ls production` and `vercel env update PAY_API_URL production --value https://api-pay.3rike.com --type config --yes`.
3. Add `3rike.com` to the project with `vercel domains add 3rike.com 3rike-pay`, then inspect the required records with `vercel domains inspect 3rike.com`. Apply those records at the DNS provider, keeping existing mail and provider-verification records. The `/pay` rewrites continue to serve the invoice UI.

**EC2 API**

1. Point `api-pay.3rike.com` to the EC2 public IP. Allow inbound TCP 80 and 443 for Caddy, and restrict SSH to your admin IP. Do not expose the app, Redis, or database ports publicly.
2. Clone the repository on EC2, create `.env` from `.env.example`, and set production values. In particular, use a reachable Postgres `DATABASE_URL`, `PUBLIC_BASE_URL=https://pay.3rike.com`, `API_DOMAIN=api-pay.3rike.com`, a strong `AGENT_DB_PASSWORD`, and the existing provider secrets.
3. Run `docker compose --profile edge up -d --build`. The image builds only the API; Caddy obtains and renews TLS certificates and proxies the API domain to the private app port. Redis and agent memory stay on the Compose network and persistent volumes.
4. For later releases, run `git pull` and `docker compose --profile edge up -d --build`, then inspect `docker compose ps` and `docker compose logs --tail=100 app caddy`.

The API already permits browser cross-origin requests. WhatsApp invoice and T-bill signing links use `PUBLIC_BASE_URL`, which is `https://pay.3rike.com` (the Vercel project that serves `/pay` and `/invest`).

Other checks:
- `npm test` : the unit tests (the 6 that need a local Redis skip themselves when none is running).
- `npm run demo:probe` : prints the live token list and a live quote from the 1Click API, no server needed.
- Other currencies: `npm run demo:invoice -- NGN 20000`.
- There is **no testnet** for NEAR Intents, so step 6 uses mainnet with a small amount.

### Add money (top-up)

`/topup 13000` (or the "Add money" menu row) creates a pay link for the merchant
themselves. They pay from any wallet on any chain, NEAR Intents settles it to
USDC in the treasury, and their balance is credited when it lands. A top-up is
an invoice paid by its own merchant, so it reuses the pay page, the payment
tracking and the settle path, minus the platform fee.

### Cash out to a Nigerian bank (AutoRamp off-ramp)

`/cashout 13000 gtbank 0123456789` converts the merchant's balance (in their one
currency, KES / TZS / NGN) to naira and pays it to a verified bank account.
The ledger is debited first; AutoRamp's `offramp.completed` / `offramp.failed`
webhook settles it, and a failure credits the balance back.

The treasury must send the USDC (Base) to the deposit address AutoRamp returns.
With the `PRIVY_*` variables set, a Privy server wallet signs and sends it
(`src/services/privySigner.ts`; pair it with a Privy policy that allows only the
USDC contract and a per-transaction cap). Without them, cash-outs are parked as
`awaiting_signature` and `npm run cashout:pending` lists the exact USDC amount
and address for an operator to fund by hand.

### Basic KYC (Toden)

Set `TODEN_SECRET_KEY` (the workflow id is in `src/config/toden.json`) and payouts (`/cashout`,
`/withdraw`) require a verified merchant. `/verify` sends a hosted link
(ID document + selfie + liveness); Toden's signed webhook
(`POST /webhook/toden`, `X-Myaza-Signature-V2`, secret `TODEN_WEBHOOK_SECRET`)
marks the merchant verified or tells them why not. Unset, KYC is skipped.

## What was built during the hackathon (and what was already here)

**Baseline (before the hackathon, commit `28cf5b5`, 16 Oct 2026):** a WhatsApp payment bot with Flutterwave mobile-money collections, AutoRamp bank transfers, a multi-currency ledger, merchant profiles, products and invoices.

**Built for the hackathon (NEAR work only):**
- `src/services/nearIntents.ts` : 1Click client (quotes, status, token list, fiat pricing, token resolution)
- `src/services/cryptoInvoice.ts` : create a crypto payment for an invoice, poll and settle it
- `src/api/pay.ts` + `web/src/pay` : the React/Wagmi customer payment page and its API
- `src/services/treasury.ts`, `src/services/withdrawal.ts` : treasury accounting and crypto withdrawals
- `src/services/privySigner.ts` : Privy server wallet that signs treasury payouts (USDC on Base)
- `src/services/cashout.ts` : cash out the balance to a Nigerian bank through AutoRamp, ledger-first and reversible
- `src/services/kyc.ts`, `src/services/toden.ts` : basic identity check (Toden hosted link), idempotent webhook handling
- `/topup` (add money from any chain), one balance currency per person, a consumer path that needs no shop
- `src/cli/demoInvoice.ts`, `scripts/probe-near-intents.js`, `scripts/treasury-report.ts`, `scripts/pending-cashouts.ts`
- `vercel.json`, `scripts/vercel-build.js` : the pay page hosted on its own domain
- Tests: `tests/nearIntents`, `withdrawal`, `cashout`, `kyc`, `toden`, `privySigner`, `cryptoInvoice`, `cryptoQueue`, `cryptoSweep`, `payPage`, `configRecipient` and the bot flow tests
- Bot: invoices issue a crypto pay link when `PUBLIC_BASE_URL` is set; mobile money and the legacy Nigerian banking features are off by default (`MOBILE_MONEY_ENABLED`, `LEGACY_BANKING_ENABLED`).

**T-bills on Stellar testnet (deployed contracts).** A holder of XLM or USDC borrows naira against it and buys a T-bill without selling the collateral; signing happens in the person's own wallet at `/invest/<ref>`. The vault is a Soroban contract (`contracts/tbill_vault`); all addresses live in `contracts/testnet.json`, and the app uses them as its defaults (`src/services/tbillVault.ts`). Network: Stellar testnet (`Test SDF Network ; September 2015`).

| Contract | Address |
|---|---|
| **T-bill vault** | [`CDLIR3Z3LNDO53FTR3GAB3IP5CLR2WNLBZY3HGLSF3J2FYNEUBFDZFQJ`](https://stellar.expert/explorer/testnet/contract/CDLIR3Z3LNDO53FTR3GAB3IP5CLR2WNLBZY3HGLSF3J2FYNEUBFDZFQJ) |
| NGNTB (T-bill token) | [`CDHTUUXCCQTEGIMHHVAY4BZHAK44UZSRTUKGGKF6JMKUKDUFZ4BBLG3B`](https://stellar.expert/explorer/testnet/contract/CDHTUUXCCQTEGIMHHVAY4BZHAK44UZSRTUKGGKF6JMKUKDUFZ4BBLG3B) |
| CNGN (naira token for loans and payouts; a test stand-in) | [`CBTSO5X2IM3AIIACFLKNLECY3CMKALZOAGKM4UTXH5I32ZX2XEE2RRWL`](https://stellar.expert/explorer/testnet/contract/CBTSO5X2IM3AIIACFLKNLECY3CMKALZOAGKM4UTXH5I32ZX2XEE2RRWL) |
| XLM (native token contract) | [`CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`](https://stellar.expert/explorer/testnet/contract/CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC) |
| USDC (Circle's testnet USDC) | [`CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`](https://stellar.expert/explorer/testnet/contract/CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA) |

Accounts (public addresses): issuer and vault admin `GCUDQK4J3S4FCYEAA4XVWZLRTJQ3CVKS64ZZJG4UXM6IHWVV4QALBWD7`, treasury `GCAKBMOOIVA2PWEBAADKV5LJLLQRC6JOG7XW3JCO2WPLJCL7JOJMKDNQ`. Secret keys are never in the repo. Override any contract with `TBILL_VAULT_CONTRACT`, `TBILL_XLM_CONTRACT`, `TBILL_USDC_CONTRACT`, `TBILL_CNGN_CONTRACT`. Testnet only and unaudited; see `contracts/README.md` for the contract's rules and known limits.

**Rails.** Every provider (1Click, AutoRamp) reports progress in its own words. `src/rails/` translates them into seven shared states (`created`, `awaiting_funds`, `processing`, `settled`, `refunded`, `failed`, `expired`) and one state machine decides which reports may move a payment, so a duplicate webhook is a no-op and a contradictory one (the bank says "failed" after it paid) is refused instead of paying the user twice. Each report is stored in `RailEvent` against a `PaymentIntent`. Each rail declares its own limits (`RAIL_1CLICK_MIN_USD`, `RAIL_AUTORAMP_MAX_USD`, see `.env.example`), and flows ask the rails whether an amount can be carried instead of hardcoding a minimum. A new provider is a new file in `src/rails/` plus a registry entry.

**Direct USDC (off by default).** Set `DIRECT_USDC_ENABLED=true` and a `TREASURY_ADDRESS` you control. A customer who already holds USDC on Base then pays the treasury with no swap, so no 1Click fee or minimum. Each open invoice is identified by an exact tagged amount (a few micro-USDC added), and a scanner settles the invoice when that exact amount arrives. Details and limits: `docs/proposals/composable-rails.md`.

**Integer money migration.** Balances are also stored in whole minor units. `npm run money:minor` checks the two agree; `npm run money:minor -- --backfill` fills rows written before this. Once the report shows no drift, set `MONEY_READS=minor` to read and check balances in whole minor units (a wallet that still disagrees falls back to the float and is logged). Live FX: `FX_LIVE_SOURCES=autoramp` (default) gives USD/NGN a live rate for cash-outs, cached and age-limited; other currencies use the static table. Design and status: `docs/proposals/composable-rails.md`.

**How a payment is detected.** NEAR Intents has no webhooks, so we poll its status endpoint. With `REDIS_URL` set, a BullMQ queue (`src/services/cryptoQueue.ts`) owns this: one self-rescheduling job per invoice, retries with back-off, a rate limiter, and a repeating sweep that re-adds any invoice that lost its job. Without Redis the same tracking runs in-process (`src/services/cryptoSweep.ts`), so no Redis is needed to try the project. Late payments on an already-expired invoice are still detected and settled.

**Known limits.** Prices use a static FX table (`NEAR_INTENTS_FX_RATES`); origin chains are EVM only (the refund address must be valid on the customer's chain); every top-up gets its own deposit address (a permanent per-user address needs a 1Click partner key or Privy per-user wallets, which are not built); the payout flow has been tested with mocks, not yet with real money end to end.

**Libraries, templates and AI assistance.** Third-party: Express, Prisma, BullMQ, ioredis, axios, `@privy-io/node`, WalletConnect's Ethereum provider (loaded by the pay page), the 1Click API, AutoRamp, Toden and the WhatsApp Cloud API. The pre-hackathon code (commit `28cf5b5`, tag `pre-hackathon`) is baseline. Much of the hackathon code was written with Claude Code (AI assistance) and reviewed by the team.

---

# 3rike Pay

WhatsApp payment bot for sending money to Nigerian bank accounts. Built with Node.js, Express, Prisma, Redis, and the WhatsApp Cloud API. Integrated with AutoRamp for bank transfers and virtual account issuing.

## Features

- **WhatsApp chat bot** — users send, check balance, and verify identity from WhatsApp.
- **WhatsApp Flows** — KYC onboarding and transfer PIN authorization happen inside encrypted WhatsApp Forms.
- **Natural transfer** — users can type things like `send 5k to 1234567890 gtbank` or `transfer four thousand naira to 1234567890 access`.
- **AutoRamp integration** — name enquiry, sub-account creation, and transfers.
- **Redis sessions** — ephemeral user state with per-state TTL (KYC 30 min, transfer 10 min, default 24 h).
- **Dry-run mode** — test the full flow without real money or DB writes.
- **WhatsApp templates** — `transfer_complete`, `transfer_failed`, `onboarding_message`.

## Tech Stack

- Node.js + TypeScript
- Express
- Prisma ORM (SQLite/Postgres)
- Redis (sessions + pending transfer state)
- WhatsApp Cloud API
- AutoRamp API

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Copy env vars
cp .env.example .env

# 3. Fill in .env
#   - DATABASE_URL
#   - WHATSAPP_* tokens
#   - AUTORAMP_API_KEY
#   - REDIS_URL (optional but recommended)
#   - DRY_RUN=true for testing

# 4. Push DB schema
npm run db:push:sqlite

# 5. Start dev server
npm run dev
```

## Environment Variables

Key env vars (see `.env.example` for full list):

| Variable | Purpose |
|----------|---------|
| `DATABASE_URL` | SQLite or Postgres connection string |
| `WHATSAPP_ACCESS_TOKEN` | Permanent token for WhatsApp Cloud API |
| `WHATSAPP_PHONE_NUMBER_ID` | WhatsApp phone number ID |
| `WHATSAPP_BUSINESS_ACCOUNT_ID` | WABA ID |
| `WHATSAPP_VERIFY_TOKEN` | Webhook verification token |
| `AUTORAMP_API_KEY` | AutoRamp API key |
| `REDIS_URL` | Redis connection (e.g. `redis://localhost:6379`) |
| `DRY_RUN` | `true` to skip real money/DB side effects |

## Webhook Endpoints

| Endpoint | Purpose |
|----------|---------|
| `GET /webhook/whatsapp` | WhatsApp webhook verification |
| `POST /webhook/whatsapp` | Incoming WhatsApp messages/status |
| `POST /webhook/autoramp` | AutoRamp events |
| `POST /webhook/flow/kyc` | KYC WhatsApp Flow payload |
| `POST /webhook/flow/transfer` | Transfer PIN Flow payload |

## Dry-Run Commands

When `DRY_RUN=true`, these commands are active:

- `/dry kyc` — open KYC Flow
- `/dry send <natural transfer>` — test a transfer, e.g. `/dry send 5k to 1234567890 gtbank`
- `/dry airtime` — placeholder
- `/clear` — reset session

## Natural Transfer Examples

Users can type:

```text
send 5000 naira to 1234567890 gtbank
transfer 4k to 1234567890 opay
pay five thousand naira to 1234567890 access bank
```

The bot extracts amount, 10-digit account number, and bank name, does name enquiry, then sends a Yes/No confirmation.

## Project Structure

```
src/
  api/              # Express routes (webhooks, flows, notify)
  bot/              # Conversation state machine
  config/           # JSON configs: messages, flows, templates, customMessages
  services/         # WhatsApp, AutoRamp, database, Redis, sessions
  utils/            # helpers, flow crypto, pin hashing, message builder
flows/              # WhatsApp Flow JSON definitions
prisma/             # Prisma schema
```

## Scripts

```bash
npm run dev             # Start dev server
npm run typecheck       # TypeScript check
npm run build           # Build for production
npm run start           # Run production build
npm run db:push:sqlite  # Push Prisma schema to SQLite
```

## Important Notes

- WhatsApp Flow encryption keys can be set via `FLOW_PRIVATE_KEY`, `FLOW_PRIVATE_KEY_BASE64`, or `FLOW_PRIVATE_KEY_PATH`.
- Flow IDs and template names are configured in `src/config/flows.json` and `src/config/templates.json`.
- Templates must be approved in Meta Business Manager before use outside the 24h window.

## License

ISC
