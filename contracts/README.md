# TbillVault: tokenized Nigerian T-bills, bought against what you already hold

A Soroban contract on **Stellar testnet**. A holder of XLM or USDC buys a T-bill **without selling** what they
hold: they lock it as collateral, the vault lends the naira to pay for the bill, and at maturity the bill's face
value repays the loan, the collateral comes back, and the holder keeps the profit.

```
lock 100 XLM (≈ ₦62,000)  →  borrow ₦24,800 (40%)  →  buys a 91-day T-bill
                                                       pays ₦25,912.94 at maturity
                              ₦618.30 loan interest  →  holder keeps ≈ ₦494.64, and gets the 100 XLM back
```

## Non-custodial

- Every action that moves the holder's funds needs **their own signature** (`require_auth`).
- Collateral can only ever go back to the holder it came from. The contract has no key that can send it elsewhere.
- The server (`src/services/tbillVault.ts`) never holds a key. It quotes from the chain, builds a transaction for the
  holder's wallet to sign, and checks that what comes back signed is exactly that transaction before sending it.

## Tokens (all testnet)

| Token | What it is |
|---|---|
| `NGNTB` | The tokenized T-bill. Issued with `AUTH_REQUIRED`, `AUTH_REVOCABLE` and `CLAWBACK`: only issuer-approved addresses can hold it (the allowlist). |
| `CNGN` | The naira token the loan and the payout are in. A test stand-in for cNGN, which is not on Stellar testnet. Same flags. **Never collateral**: borrowing naira against naira would only cost interest. |
| `XLM` | Native. Collateral. |
| `USDC` | Circle's testnet USDC (get some at faucet.circle.com). Collateral, priced at ₦1,550. |

Addresses are in [`testnet.json`](./testnet.json). Secret keys live in the Stellar CLI keystore, never in the repo.

## Contract

| Function | Who | What |
|---|---|---|
| `borrow_and_buy(owner, collateral_token, amount, ltv_bps, tenor_days)` | owner signs | Locks collateral, borrows `ltv_bps` of its value, buys the bill. One signature. |
| `buy(owner, amount, tenor_days)` | owner signs | Buys a bill with naira the holder already has. In the contract, but **not offered in the app**: the product is borrowing against XLM or USDC. |
| `settle(owner, id)` | anyone | At maturity: pays face value minus loan and interest to the owner, releases the collateral. Pays once. |
| `health(owner, id)` / `at_risk` | anyone | Loan-to-value at today's price; flags a position past the at-risk line. |
| `quote_face`, `quote_price`, `price`, `limits` | anyone | Read-only, for quotes. |
| `set_price`, `set_yield`, `set_time_scale` | admin | Testnet oracle and demo clock. |
| `set_fees(interest_share_bps, bill_fee_bps)` | admin | What the protocol earns. Start at zero; capped in code at 50% of the interest and 2% of the amount borrowed. |
| `fee_terms`, `fees(token)` | anyone | The current terms, and what the protocol has earned and not yet taken. |
| `withdraw_fees(token, to, amount)` | admin | Take earned fees. Only what has been earned can leave this way, never pool cash or collateral. |
| `fund_pool`, `stock_bills` | anyone | Put CNGN / NGNTB in the vault. |

Safety rules enforced in the contract: borrow at most `max_ltv`; refuse a loan that costs more than the bill earns;
refuse when the vault has no bills left; mark a position settled **before** any money moves.

## How 3rike earns

The borrower keeps their XLM or USDC and still earns the T-bill yield, so there is room for a small fee:

- **Bill fee:** a one-time fee on the amount borrowed (testnet: 0.5%). The borrower pays no cash when the loan opens: it is added to what they owe at maturity, so it comes out of their profit.
- **Interest share:** the protocol's cut of the interest a loan pays (testnet: 20%). It is not an extra cost to the borrower; the rest of the interest stays in the pool for lenders.
- **Liquidation:** everything taken from the collateral when a risky position is closed goes to the protocol.

Fees are fixed when a loan opens, tracked per token apart from the pool's cash, and a loan the fee would turn into a loss is refused. On the example loan (₦24,800, 91 days) 3rike earns ₦123.66 + ₦124.00 = ₦247.66, about 1%, and the borrower keeps ₦370.64.

## Known limits (testnet)

- **Liquidation is simple.** Past the at-risk line (70% loan-to-value) anyone can call `liquidate`: the bill is sold back at cost, the loan's interest and a 5% penalty are taken from the collateral, and the rest is returned.
- **The price is an admin-set testnet oracle.** A real deployment needs a live, manipulation-resistant feed.
- **Unaudited.** Fine on testnet; it needs an audit before mainnet (OpenZeppelin contracts do not count as one).
- **Demo clock.** `set_time_scale(n)` makes bills mature `n` times faster so a 91-day bill can be shown settling in
  about 90 seconds. Yields and interest are still worked out in real days, so every amount is realistic.

## Run it

```bash
cd contracts
cargo test                      # 44 unit tests
stellar contract build          # builds target/wasm32v1-none/release/tbill_vault.wasm
./scripts/deploy-testnet.sh     # deploys a new vault, configures it, funds the pool, rewrites testnet.json
```

The deploy script needs the Stellar CLI keys `tbill-issuer` (vault admin) and `tbill-treasury` (funds the pool).
Set `TIME_SCALE=1` for real time.

## The app around it

- **Keeper** (`src/services/tbillKeeper.ts`): every 30 seconds it pays out bills that have matured and closes positions
  past the at-risk line, then messages the person on WhatsApp. Its key (`TBILL_KEEPER_SECRET`) only pays network fees:
  the contract sends money to the position's owner and nowhere else. Without the key, bills wait for someone to call `settle`.
- WhatsApp bot (`src/bot/tbills.ts`): *borrow against 100 XLM to buy tbills* (or *200 USDC*) → a quote and a signing link.
  *link stellar wallet G…* ties a wallet to the chat so the page only asks for a signature.
- API (`src/api/tbills.ts`): `GET /api/tbills/:ref`, `POST …/prepare`, `POST …/submit`.
- Signing page (`web/src/invest/InvestPage.tsx`, at `/invest/:ref`): connect a Stellar wallet (Freighter, xBull,
  LOBSTR, WalletConnect and others) and sign.

Environment overrides (all optional; the defaults are the testnet deployment): `STELLAR_RPC_URL`,
`STELLAR_NETWORK_PASSPHRASE`, `TBILL_VAULT_CONTRACT`, `TBILL_XLM_CONTRACT`, `TBILL_USDC_CONTRACT`, `TBILL_CNGN_CONTRACT`,
`TBILL_READ_ACCOUNT`, `STELLAR_EXPLORER_URL`.
