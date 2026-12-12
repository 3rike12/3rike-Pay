# Naira T-bills (testnet proof of concept)

Buy and hold a naira Treasury bill from WhatsApp, cash it out to the naira wallet, and borrow naira against it.
**Testnet only, and nothing to do with USDC.** The bill and the cNGN it is paid in are mocks on Base Sepolia.

## What people can say
- `buy ₦5000 of tbills` (also `invest 5k in t-bills`): takes naira from the naira wallet, buys bills.
- `my tbills`: bills held, what they're worth, and how much they could borrow.
- `sell my tbills` or `cash out ₦1000 of my tbills`: back into the naira wallet at today's price.
- `borrow ₦2000 against my tbills`: up to 50% of the bills' value, 12% a year simple interest. The bills used as security are locked until the loan is repaid.
- `my loan`, `repay my loan`: repays the oldest loan in full and returns the bills.
"bills" alone is never treated as T-bills (it means electricity and airtime bills): a request has to say t-bill, treasury bill, ngn bill or naira bill.

## How it works
- `MockTBill`: one bill is worth `nav()` cNGN, starting at 1.000000 and growing at a fixed rate a year (1800 bps, about 18%, like a Nigerian bill). Buy with cNGN, redeem for cNGN.
- `MockCNGN`: a plain naira stablecoin (1 token = 1 naira). The owner mints it. No swap, no USDC.
- People deal in naira only. The treasury wallet (Privy) settles in cNGN on Base Sepolia through `src/services/venues/tbill.ts` (approve cNGN then buy; or redeem), with the same safety rules as the stock venue: the trade is written down first, idempotent on the order reference, amounts read from receipts, an unmined trade is never refunded.
- `src/services/bills.ts` is the money side: naira wallet debit/credit, bill positions, `BillOrder` rows, loans (`BillLoan`). Every movement has an idempotency key; a paid-for order that did not settle is re-driven by the background pass.

## Run it
1. Deploy from a machine with a funded Base Sepolia key in a file (the key is never printed):
   `node scripts/tbill-deploy.mjs --key-file /path/to/key --treasury <treasury wallet address>`
   It deploys both contracts and mints test cNGN to the bill (to pay interest) and to the treasury (to buy bills with). The treasury wallet also needs a little Sepolia ETH for gas, or Privy gas sponsorship.
2. Environment on a **separate testnet instance with its own database**:
   ```
   BILLS_CONTRACT=<bill address>
   BILLS_CNGN_CONTRACT=<cNGN address>
   ```
   (optional: `BILLS_MIN_NGN`, `BILLS_LTV_PERCENT`, `BILLS_LOAN_RATE_PERCENT`, `BILLS_RPC_URL`). It refuses to start the bills on any chain but Base Sepolia (`BILLS_CAIP2`), and needs the Privy wallet and `TREASURY_ADDRESS`.
3. Allow the treasury wallet to call the two contracts in the Privy policy, rebuild, then in WhatsApp: `buy ₦5000 of tbills`.

## Not in the POC
Real issuer tokens, real cNGN delivered to a user wallet (people only see naira), liquidation if the bills lose value, partial repayments, the adult check for bills, and tax/regulatory wording.
