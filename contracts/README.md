# T-bill proof of concept (Base Sepolia)

Buy and hold a tokenized US Treasury bill from WhatsApp, like a stock: `buy $10 of tbill`, `my stocks`, `sell my tbill`.
**Testnet only.** The token is a mock (`contracts/MockTBill.sol`): its price starts at 1.00 USDC and grows at a fixed yearly rate
(450 bps by default, about 4.5%), so a holder's value rises over time. That rise shows up as the gain in `my stocks`.

## Keep it away from real money
The bills are mocks on a testnet, so they are fenced off: the app only switches them on when the instance's own treasury token
(`TREASURY_TOKEN_CONTRACT`) is the Base Sepolia USDC. A production instance with the bill variables set by mistake logs an error and
keeps them off. Run the bills as a **separate testnet instance with its own database**, never next to the instance that holds real
balances: they spend from the same dollar wallet, and mock bills must not be bought with real money.

## How it fits
- A new venue, `src/services/venues/tbill.ts`: the contract sells and redeems at its own price, so a buy is `approve(USDC)` then
  `buy(usdc)`, and a sell is one `redeem(tokens)`. Same safety rules as the 0x venue (trade written down before sending, idempotent
  on the order reference, amounts read from the receipt, "not mined yet" is never a refusal).
- The treasury wallet (Privy) signs on Base Sepolia (`STOCKS_TBILL_CAIP2=eip155:84532`) and may only call the T-bill contract.
- It is listed after the stocks, and works with or without the main stock venue (`STOCKS_VENUE`).

## Run it
1. **Deploy** (on a machine with a funded Base Sepolia key in a file; the key is never printed):
   `node scripts/tbill-deploy.mjs --key-file /path/to/key --rate-bps 450`. It prints the contract address.
2. **Fund it** with Base Sepolia USDC from https://faucet.circle.com: some sent to the **contract** (the redemption reserve) and some to
   the **treasury wallet**, which also needs a little Sepolia ETH for gas (or Privy gas sponsorship).
3. **Environment** for a testnet instance (a separate environment from production, because the treasury checks read this chain):
   ```
   STOCKS_TBILL_CONTRACT=<address from step 1>
   TREASURY_RPC_URL=https://sepolia.base.org
   TREASURY_TOKEN_CONTRACT=0x036CbD53842c5426634e7929541eC2318f3dCF7e   # USDC on Base Sepolia
   ```
   plus the Privy wallet and `TREASURY_ADDRESS` of the testnet treasury. Leave `STOCKS_VENUE` empty for T-bill only.
4. Add the contract to the Privy policy allowlist (call target and `approve` on USDC).
5. Rebuild, then in WhatsApp: `buy $5 of tbill`.

## Not in the POC
Real issuer tokens (Ondo, Superstate, OpenEden: KYC and allowlisting, mainnet), interest paid out as cash, tax and regulatory wording,
and a proper redemption queue. The mock redeems instantly from its USDC reserve.

## Naira bill (paid in cNGN)
A second bill, `NGNBILL`, priced in naira and bought through a mock cNGN (the naira stablecoin) that swaps against USDC at a fixed rate.
- `MockCNGN` (in `contracts/MockTBill.sol`): `swapFromUsdc` mints cNGN for USDC, `swapToUsdc` burns it and pays USDC back. The owner sets the rate (`setRate`, default 1 USDC = 1500 cNGN) and can mint test cNGN.
- Buy: approve USDC, swap to cNGN, approve cNGN, buy the bill. Sell: redeem the bill for cNGN, swap back to USDC. The user's wallet is still dollars; the naira exposure is the bill itself, so its dollar value moves with the naira rate as well as with the bill's yield (about 18% a year by default).
- Deploy: `node scripts/tbill-deploy.mjs --key-file <file> --ngn` (prints both addresses). Fund two reserves: USDC to the cNGN contract, and cNGN minted to the bill contract (the owner key calls `mint(bill, amount)` on cNGN) so it can pay interest on redemption.
- Environment: `STOCKS_CNGN_CONTRACT=<cNGN>` and `STOCKS_NGNBILL_CONTRACT=<bill>`, next to the settings above. Add both addresses to the Privy allowlist.
- Try: `buy $5 of ngn bill`.
