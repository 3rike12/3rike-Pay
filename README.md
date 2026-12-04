# 3rike Pay: a WhatsApp wallet for Africa, with tokenized stocks on Base

> **Base Builder Quest (Stocks Maxxing Season), track: Agentic Stock Finance.** See [docs/BASE_STOCKSMAXXING.md](docs/BASE_STOCKSMAXXING.md).

**What it is.** A WhatsApp wallet for people and small merchants in Africa. Anyone can **add money from any chain and token**, **request a payment** with a link or QR code, hold **one balance in their own currency (KES, TZS or NGN)**, **cash out to a Nigerian bank account**, and **buy tokenized US stocks on Base** after an AI assistant has researched them. Every incoming payment lands as **USDC on Base** in a treasury, so nobody has to run a wallet or bridge anything.

**How money moves in.** Every payment, invoice or top-up, goes through [Relay](https://relay.link):
- A quote with `useDepositAddress` turns "customer holds token X on chain Y" into "treasury receives USDC on Base", with one strict deposit address per invoice. (`src/services/relay.ts`)
- The quote is `EXACT_OUTPUT`: the merchant receives exactly the invoice value, and the customer's input absorbs the fee. A $1 bridge costs about 2 cents, so there is no large minimum.
- Settlement is by polling Relay's status endpoint; `SUCCESS` credits the merchant ledger, a refund or failure is shown to the customer. (`src/services/cryptoInvoice.ts`)
- No API key is needed. `RELAY_API_KEY` only raises the rate limit.

**Stocks and the assistant.** `price of tesla` sends a chart, `buy 5000 of tesla` shows every cost and waits for a typed YES, `my stocks` shows profit and loss, `watch tesla 3%` sends a price alert, and a research assistant (read-only tools, every number checked against its sources) answers questions and prepares orders. Orders go through the 0x Swap API on Base from the Privy treasury wallet. Details: [docs/BASE_STOCKSMAXXING.md](docs/BASE_STOCKSMAXXING.md).

## Try it (no WhatsApp, no API keys, no funds)

Requires Node 18+. Steps 1 to 5 only call the public Relay API (quotes mint a deposit address; nothing moves until someone sends funds).

1. `npm install`
2. `cp .env.example .env` then set two values in `.env`:
   - `DATABASE_URL=file:./prisma/dev.db`
   - `RELAY_RECIPIENT=<an address you control>` (an `0x...` address on Base)
3. `npm run db:generate:sqlite && npm run db:push:sqlite`
4. In one terminal run `npm run dev` (API); in another run `npm run dev:web` (Vite site).
5. `npm run demo:invoice` prints a reference. Open `http://localhost:5173/pay/<reference>`, choose **USDC on arb** (or ETH on base), then press **Get payment details**. The page shows the amount, network, deposit address, QR code, and payment status.
6. *(Optional, real money, about $3.50)* Send exactly the amount shown, on the network shown, to the address. See: the tracker moves to "Payment received, converting" and then **Paid**; the merchant's ledger balance increases. Check with `npm run treasury:report`.

### Or with Docker (API + Redis + Postgres, one command)

1. `cp .env.example .env`, then set in `.env`:
   - `DATABASE_URL=postgresql://threerike:threerike@postgres:5432/threerike_pay`
   - `RELAY_RECIPIENT=<an address you control>`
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

The API already permits browser cross-origin requests. WhatsApp invoice links use `PUBLIC_BASE_URL`, which is `https://pay.3rike.com` (the Vercel project that serves `/pay` and `/invest`).

Other checks:
- `npm test` : the unit tests (the 6 that need a local Redis skip themselves when none is running).
- Other currencies: `npm run demo:invoice -- NGN 20000`.
- Relay's quotes are for mainnet, so step 6 uses a small amount of real money.

### Add money (top-up)

`/topup 13000` (or the "Add money" menu row) creates a pay link for the merchant
themselves. They pay from any wallet on any chain, Relay settles it to
USDC on Base in the treasury, and their balance is credited when it lands. A top-up is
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

## How the code is laid out

- `src/services/relay.ts`, `src/rails/relay.ts`: money in and crypto payouts (quotes, status, token list)
- `src/services/cryptoInvoice.ts`, `src/api/pay.ts`, `web/src/pay`: the invoice, the pay page and its API
- `src/rails/`: every provider (Relay, AutoRamp) reports progress in its own words; one state machine maps them onto seven shared states (`created`, `awaiting_funds`, `processing`, `settled`, `refunded`, `failed`, `expired`), so a duplicate webhook is a no-op
- `src/services/treasury.ts`, `withdrawal.ts`, `privySigner.ts`, `cashout.ts`: treasury accounting, crypto withdrawals, bank cash-out
- `src/bot/stocks.ts`, `src/services/stock*.ts`, `src/services/agent/`: tokenized stocks and the research assistant
- `evals/`, `scripts/eval-agent.ts`: accuracy cases for the assistant

**How a payment is detected.** Relay has no webhooks, so we poll its status endpoint. With `REDIS_URL` set, a BullMQ queue (`src/services/cryptoQueue.ts`) owns this: one self-rescheduling job per invoice, retries with back-off, a rate limiter, and a repeating sweep that re-adds any invoice that lost its job. Without Redis an in-process timer chain and sweeper do the same job.

**Known limits.** Prices use a static FX table (`FX_RATES`) unless AutoRamp supplies a live NGN rate; origin chains are EVM only (the refund address must be valid on the customer's chain); every top-up gets its own deposit address; a payer who already holds USDC on Base is not offered a swap (it is the treasury's own asset), so they pay with another token or chain.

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
