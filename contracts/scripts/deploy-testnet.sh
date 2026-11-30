#!/usr/bin/env bash
# Deploy and configure the TbillVault on Stellar TESTNET. Safe to re-run: each run makes a NEW vault
# (an old one keeps whatever was locked in it) and rewrites the vault entry in contracts/testnet.json.
#
# Needs the Stellar CLI keys tbill-issuer (the vault admin) and tbill-treasury (funds the pool), and the
# assets in contracts/testnet.json. TIME_SCALE=1 is real time; the demo default makes one day last one
# second, so a 91 day bill matures in about a minute and a half.
set -euo pipefail
cd "$(dirname "$0")/.."

NET=testnet
TIME_SCALE="${TIME_SCALE:-86400}"
POOL_CNGN="${POOL_CNGN:-50000000000000}"      # 5,000,000 CNGN, in 7-decimal units
BILL_STOCK="${BILL_STOCK:-9000000000000}"     # 900,000 NGNTB
XLM_PRICE_NGN="${XLM_PRICE_NGN:-620}"
USDC_PRICE_NGN="${USDC_PRICE_NGN:-1550}"
# What the protocol earns: its share of loan interest (20%) and a one-time fee on each loan (0.5%). Capped in the contract at 50% and 2%.
INTEREST_SHARE_BPS="${INTEREST_SHARE_BPS:-2000}"
BILL_FEE_BPS="${BILL_FEE_BPS:-50}"

j() { python3 -c "import json,sys;d=json.load(open('testnet.json'));print(eval(sys.argv[1]))" "$1"; }
ISS=$(j "d['issuer']"); TRE=$(j "d['treasury']")
USDC=$(j "d['assets']['USDC']['contract']"); CNGN=$(j "d['assets']['CNGN']['contract']"); BILL=$(j "d['assets']['NGNTB']['contract']"); XLM=$(j "d['assets']['XLM']['contract']")

stellar contract build >/dev/null
ALIAS="tbill_vault_$(date +%s)"
VAULT=$(stellar contract deploy --wasm target/wasm32v1-none/release/tbill_vault.wasm --source tbill-issuer --network $NET --alias "$ALIAS" | tail -1)
echo "vault: $VAULT"

call() { local src=$1; shift; stellar contract invoke --id "$VAULT" --source "$src" --network $NET -- "$@" >/dev/null; }
call tbill-issuer init --admin "$ISS" --cngn "$CNGN" --bill "$BILL" --borrow_apr_bps 1000 --max_ltv_bps 5000 --liquidation_ltv_bps 7000
call tbill-issuer set_yield --tenor_days 91  --yield_bps 1800
call tbill-issuer set_yield --tenor_days 182 --yield_bps 1950
call tbill-issuer set_yield --tenor_days 364 --yield_bps 2100
call tbill-issuer set_price --token "$XLM"  --price_e7 "$((XLM_PRICE_NGN * 10000000))"
call tbill-issuer set_price --token "$USDC" --price_e7 "$((USDC_PRICE_NGN * 10000000))"
call tbill-issuer set_price --token "$CNGN" --price_e7 10000000
call tbill-issuer set_time_scale --scale "$TIME_SCALE"
call tbill-issuer set_fees --interest_share_bps "$INTEREST_SHARE_BPS" --bill_fee_bps "$BILL_FEE_BPS"

# The assets are allowlisted (AUTH_REQUIRED): the vault must be approved to hold them, like any investor.
for T in "$CNGN" "$BILL"; do
  stellar contract invoke --id "$T" --source tbill-issuer --network $NET -- set_authorized --id "$VAULT" --authorize true >/dev/null
done
stellar tx new payment --source tbill-issuer --network $NET --destination "$TRE" --asset "CNGN:$ISS" --amount "$POOL_CNGN" >/dev/null
stellar tx new payment --source tbill-issuer --network $NET --destination "$TRE" --asset "NGNTB:$ISS" --amount "$BILL_STOCK" >/dev/null
call tbill-treasury fund_pool   --from "$TRE" --amount "$POOL_CNGN"
call tbill-treasury stock_bills --from "$TRE" --amount "$BILL_STOCK"

VAULT="$VAULT" INTEREST_SHARE_BPS="$INTEREST_SHARE_BPS" BILL_FEE_BPS="$BILL_FEE_BPS" TIME_SCALE="$TIME_SCALE" XLM_PRICE_NGN="$XLM_PRICE_NGN" python3 - <<'PY'
import json, os
d = json.load(open("testnet.json"))
d["vault"] = {
    "contract": os.environ["VAULT"], "admin": d["issuer"],
    "borrowAprBps": 1000, "maxLtvBps": 5000, "liquidationLtvBps": 7000,
    "yieldBps": {"91": 1800, "182": 1950, "364": 2100},
    "fees": {"interestShareBps": int(os.environ["INTEREST_SHARE_BPS"]), "billFeeBps": int(os.environ["BILL_FEE_BPS"])}, "xlmPriceNgn": int(os.environ["XLM_PRICE_NGN"]), "timeScale": int(os.environ["TIME_SCALE"]),
    "sdk": "soroban-sdk 28 (stellar-cli 28.1.0)",
    "note": "TESTNET. The vault is authorized by the issuer to hold the AUTH_REQUIRED assets. timeScale > 1 is a demo clock.",
}
json.dump(d, open("testnet.json", "w"), indent=2); open("testnet.json", "a").write("\n")
PY
echo "done. vault $VAULT, time scale $TIME_SCALE"
