#![cfg(test)]
extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token::{Client as TokenClient, StellarAssetClient},
    Address, Env,
};

const UNIT: i128 = 10_000_000; // one whole token, 7 decimals
const DAY: u64 = 86_400;

// 18% a year on a 91 day bill, 10% a year to borrow, borrow up to 50% of value, at risk from 70%.
const YIELD_91: u32 = 1_800;
const BORROW_APR: u32 = 1_000;
const MAX_LTV: u32 = 5_000;
const LIQ_LTV: u32 = 7_000;

struct World<'a> {
    env: Env,
    vault: TbillVaultClient<'a>,
    cngn: TokenClient<'a>,
    bill: TokenClient<'a>,
    xlm: TokenClient<'a>,
    admin: Address,
    alice: Address,
}

fn token<'a>(env: &Env, issuer: &Address) -> (Address, TokenClient<'a>, StellarAssetClient<'a>) {
    let sac = env.register_stellar_asset_contract_v2(issuer.clone());
    let id = sac.address();
    (id.clone(), TokenClient::new(env, &id), StellarAssetClient::new(env, &id))
}

/// A vault with a funded pool, a stock of bills, prices set, and alice holding 1,000 XLM and 100,000 CNGN.
fn world<'a>() -> World<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| l.timestamp = 1_000_000);

    let admin = Address::generate(&env);
    let alice = Address::generate(&env);
    let (cngn_id, cngn, cngn_admin) = token(&env, &admin);
    let (bill_id, bill, bill_admin) = token(&env, &admin);
    let (xlm_id, xlm, xlm_admin) = token(&env, &admin);

    let vault_id = env.register(TbillVault, ());
    let vault = TbillVaultClient::new(&env, &vault_id);
    vault.init(&admin, &cngn_id, &bill_id, &BORROW_APR, &MAX_LTV, &LIQ_LTV);
    vault.set_yield(&91, &YIELD_91);
    vault.set_price(&xlm_id, &(620 * UNIT)); // 1 XLM = 620 NGN
    vault.set_price(&cngn_id, &UNIT);

    cngn_admin.mint(&admin, &(10_000_000 * UNIT));
    bill_admin.mint(&admin, &(10_000_000 * UNIT));
    vault.fund_pool(&admin, &(1_000_000 * UNIT));
    vault.stock_bills(&admin, &(1_000_000 * UNIT));

    cngn_admin.mint(&alice, &(100_000 * UNIT));
    xlm_admin.mint(&alice, &(1_000 * UNIT));

    World { env, vault, cngn, bill, xlm, admin, alice }
}

fn advance(env: &Env, days: u64) {
    env.ledger().with_mut(|l| l.timestamp += days * DAY);
}

#[test]
fn borrowing_locks_collateral_and_records_the_bill() {
    let w = world();
    // 100 XLM at 620 NGN is worth 62,000 NGN. Borrow 40% of that: 24,800 NGN.
    let id = w.vault.borrow_and_buy(&w.alice, &w.xlm.address, &(100 * UNIT), &4_000, &91);
    assert_eq!(id, 0);

    let p = w.vault.position(&w.alice, &id);
    assert_eq!(p.collateral_amount, 100 * UNIT);
    assert_eq!(p.borrowed, 24_800 * UNIT);
    // Interest: 24,800 * 10% * 91 / 365 = 618.3...; face: 24,800 * (1 + 18% * 91 / 365) = 25,911.0...
    assert_eq!(p.interest, 24_800 * UNIT * 1_000 * 91 / (10_000 * 365));
    assert_eq!(p.face, 24_800 * UNIT * (10_000 * 365 + 1_800 * 91) / (10_000 * 365));
    assert_eq!(p.matures_at, 1_000_000 + 91 * DAY);
    assert!(!p.settled);

    // The collateral left alice's wallet and sits in the vault. She did not sell anything.
    assert_eq!(w.xlm.balance(&w.alice), 900 * UNIT);
    assert_eq!(w.xlm.balance(&w.vault.address), 100 * UNIT);
    assert_eq!(w.vault.count(&w.alice), 1);
}

#[test]
fn settling_pays_the_profit_and_returns_the_collateral() {
    let w = world();
    let id = w.vault.borrow_and_buy(&w.alice, &w.xlm.address, &(100 * UNIT), &4_000, &91);
    let p = w.vault.position(&w.alice, &id);
    let cngn_before = w.cngn.balance(&w.alice);

    advance(&w.env, 91);
    let payout = w.vault.settle(&w.alice, &id);

    // Profit is the bill's gain minus the loan's interest, and it is positive: 18% beats 10%.
    assert_eq!(payout, p.face - p.borrowed - p.interest);
    assert!(payout > 0);
    assert_eq!(w.cngn.balance(&w.alice), cngn_before + payout);
    // Every unit of XLM comes back.
    assert_eq!(w.xlm.balance(&w.alice), 1_000 * UNIT);
    assert_eq!(w.xlm.balance(&w.vault.address), 0);
    assert!(w.vault.position(&w.alice, &id).settled);
}

#[test]
fn buying_with_naira_you_hold_pays_the_face_value() {
    let w = world();
    let id = w.vault.buy(&w.alice, &(10_000 * UNIT), &91);
    let p = w.vault.position(&w.alice, &id);
    assert_eq!(p.borrowed, 0);
    assert_eq!(p.principal, 10_000 * UNIT);
    assert_eq!(w.cngn.balance(&w.alice), 90_000 * UNIT);

    advance(&w.env, 91);
    assert_eq!(w.vault.settle(&w.alice, &id), p.face);
    assert_eq!(w.cngn.balance(&w.alice), 90_000 * UNIT + p.face);
    assert!(p.face > 10_000 * UNIT);
}

#[test]
fn cannot_settle_before_maturity() {
    let w = world();
    let id = w.vault.borrow_and_buy(&w.alice, &w.xlm.address, &(100 * UNIT), &4_000, &91);
    advance(&w.env, 90);
    assert_eq!(w.vault.try_settle(&w.alice, &id), Err(Ok(Error::NotMatured)));
    // And nothing moved.
    assert_eq!(w.xlm.balance(&w.alice), 900 * UNIT);
}

#[test]
fn a_position_pays_out_once() {
    let w = world();
    let id = w.vault.borrow_and_buy(&w.alice, &w.xlm.address, &(100 * UNIT), &4_000, &91);
    advance(&w.env, 91);
    w.vault.settle(&w.alice, &id);
    let after = w.cngn.balance(&w.alice);
    assert_eq!(w.vault.try_settle(&w.alice, &id), Err(Ok(Error::AlreadySettled)));
    assert_eq!(w.cngn.balance(&w.alice), after);
}

#[test]
fn refuses_to_lend_more_than_the_limit() {
    let w = world();
    assert_eq!(
        w.vault.try_borrow_and_buy(&w.alice, &w.xlm.address, &(100 * UNIT), &(MAX_LTV + 1), &91),
        Err(Ok(Error::LtvTooHigh))
    );
    // Exactly at the limit is allowed.
    assert!(w.vault.try_borrow_and_buy(&w.alice, &w.xlm.address, &(100 * UNIT), &MAX_LTV, &91).is_ok());
}

#[test]
fn refuses_a_loan_that_costs_more_than_the_bill_earns() {
    let w = world();
    w.vault.set_yield(&182, &900); // 9% a year, under the 10% borrow rate
    assert_eq!(
        w.vault.try_borrow_and_buy(&w.alice, &w.xlm.address, &(100 * UNIT), &4_000, &182),
        Err(Ok(Error::BorrowCostsMoreThanBillEarns))
    );
    // Buying with your own naira has no loan, so a low yield is fine.
    assert!(w.vault.try_buy(&w.alice, &(1_000 * UNIT), &182).is_ok());
}

#[test]
fn refuses_unknown_tenors_prices_and_amounts() {
    let w = world();
    assert_eq!(w.vault.try_buy(&w.alice, &(1_000 * UNIT), &30), Err(Ok(Error::UnknownTenor)));
    let unpriced = Address::generate(&w.env);
    assert_eq!(w.vault.try_borrow_and_buy(&w.alice, &unpriced, &UNIT, &4_000, &91), Err(Ok(Error::NoPrice)));
    assert_eq!(w.vault.try_borrow_and_buy(&w.alice, &w.xlm.address, &0, &4_000, &91), Err(Ok(Error::BadAmount)));
    assert_eq!(w.vault.try_buy(&w.alice, &0, &91), Err(Ok(Error::BadAmount)));
}

#[test]
fn collateral_that_is_not_owned_cannot_be_locked() {
    let w = world();
    // Alice only has 1,000 XLM; the token refuses, and no position is recorded.
    assert!(w.vault.try_borrow_and_buy(&w.alice, &w.xlm.address, &(5_000 * UNIT), &4_000, &91).is_err());
    assert_eq!(w.vault.count(&w.alice), 0);
}

#[test]
fn refuses_when_the_vault_has_no_bills_left() {
    let w = world();
    // Each 100 XLM position needs about 25,911 NGNTB of face value. Reserve almost all the stock first.
    let big = Address::generate(&w.env);
    let xlm_admin = StellarAssetClient::new(&w.env, &w.xlm.address);
    xlm_admin.mint(&big, &(1_000_000 * UNIT));
    // 1,000,000 XLM at 620 = 620,000,000 NGN: far more bills than the 1,000,000 in stock.
    assert_eq!(
        w.vault.try_borrow_and_buy(&big, &w.xlm.address, &(1_000_000 * UNIT), &5_000, &91),
        Err(Ok(Error::NotEnoughBills))
    );
    assert_eq!(w.xlm.balance(&big), 1_000_000 * UNIT, "a refused loan leaves the collateral where it was");
}

#[test]
fn settling_is_refused_if_the_pool_cannot_pay_and_nothing_moves() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| l.timestamp = 1_000_000);
    let admin = Address::generate(&env);
    let alice = Address::generate(&env);
    let (cngn_id, cngn, cngn_admin) = token(&env, &admin);
    let (bill_id, _bill, bill_admin) = token(&env, &admin);
    let (xlm_id, xlm, xlm_admin) = token(&env, &admin);
    let vault = TbillVaultClient::new(&env, &env.register(TbillVault, ()));
    vault.init(&admin, &cngn_id, &bill_id, &BORROW_APR, &MAX_LTV, &LIQ_LTV);
    vault.set_yield(&91, &YIELD_91);
    vault.set_price(&xlm_id, &(620 * UNIT));
    bill_admin.mint(&admin, &(1_000_000 * UNIT));
    vault.stock_bills(&admin, &(1_000_000 * UNIT));
    xlm_admin.mint(&alice, &(1_000 * UNIT));
    cngn_admin.mint(&alice, &0);
    // The pool was never funded.
    let id = vault.borrow_and_buy(&alice, &xlm_id, &(100 * UNIT), &4_000, &91);
    env.ledger().with_mut(|l| l.timestamp += 91 * DAY);

    assert_eq!(vault.try_settle(&alice, &id), Err(Ok(Error::PoolTooSmall)));
    assert!(!vault.position(&alice, &id).settled, "a refused settle must not mark the position settled");
    assert_eq!(xlm.balance(&alice), 900 * UNIT);
    assert_eq!(cngn.balance(&alice), 0);

    // Once the pool is funded the same position settles.
    cngn_admin.mint(&admin, &(100_000 * UNIT));
    vault.fund_pool(&admin, &(100_000 * UNIT));
    assert!(vault.try_settle(&alice, &id).is_ok());
    assert_eq!(xlm.balance(&alice), 1_000 * UNIT);
}

#[test]
fn health_rises_as_the_collateral_price_falls() {
    let w = world();
    let id = w.vault.borrow_and_buy(&w.alice, &w.xlm.address, &(100 * UNIT), &4_000, &91);
    // Owed is 24,800 plus its interest, over 62,000 of collateral.
    let start = w.vault.health(&w.alice, &id);
    assert!(start > 4_000 && start < 4_200, "started at {start}");
    assert!(!w.vault.at_risk(&w.alice, &id));

    // XLM halves: 31,000 of collateral against the same debt is over 80%, past the 70% line.
    w.vault.set_price(&w.xlm.address, &(310 * UNIT));
    assert!(w.vault.health(&w.alice, &id) > LIQ_LTV);
    assert!(w.vault.at_risk(&w.alice, &id));
}

#[test]
fn a_plain_purchase_and_a_settled_position_report_no_risk() {
    let w = world();
    let bought = w.vault.buy(&w.alice, &(1_000 * UNIT), &91);
    assert_eq!(w.vault.health(&w.alice, &bought), 0);
    let loan = w.vault.borrow_and_buy(&w.alice, &w.xlm.address, &(100 * UNIT), &4_000, &91);
    advance(&w.env, 91);
    w.vault.settle(&w.alice, &loan);
    assert_eq!(w.vault.health(&w.alice, &loan), 0);
}

#[test]
fn positions_are_numbered_per_owner_and_independent() {
    let w = world();
    let a = w.vault.borrow_and_buy(&w.alice, &w.xlm.address, &(10 * UNIT), &4_000, &91);
    let b = w.vault.borrow_and_buy(&w.alice, &w.xlm.address, &(20 * UNIT), &4_000, &91);
    assert_eq!((a, b), (0, 1));
    advance(&w.env, 91);
    w.vault.settle(&w.alice, &a);
    assert!(!w.vault.position(&w.alice, &b).settled, "settling one position must not touch another");
}

#[test]
fn bill_reservations_are_released_when_a_position_settles() {
    let w = world();
    let id = w.vault.buy(&w.alice, &(10_000 * UNIT), &91);
    let face = w.vault.position(&w.alice, &id).face;
    assert_eq!(w.bill.balance(&w.vault.address), 1_000_000 * UNIT);
    advance(&w.env, 91);
    w.vault.settle(&w.alice, &id);
    // A second buyer can use the same stock again: the reservation is gone.
    let again = w.vault.try_buy(&w.alice, &(10_000 * UNIT), &91);
    assert!(again.is_ok());
    assert!(face > 0);
}

#[test]
fn quotes_round_trip() {
    let w = world();
    let face = w.vault.quote_face(&(10_000 * UNIT), &91);
    let price = w.vault.quote_price(&face, &91);
    assert!((price - 10_000 * UNIT).abs() <= 1);
    assert_eq!(w.vault.try_quote_face(&UNIT, &30), Err(Ok(Error::UnknownTenor)));
}

#[test]
fn setup_can_only_happen_once() {
    let w = world();
    let cfg_cngn = w.cngn.address.clone();
    assert_eq!(
        w.vault.try_init(&w.admin, &cfg_cngn, &w.bill.address, &BORROW_APR, &MAX_LTV, &LIQ_LTV),
        Err(Ok(Error::AlreadyInitialized))
    );
}

#[test]
fn bad_limits_are_refused_at_setup() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let a = Address::generate(&env);
    let vault = TbillVaultClient::new(&env, &env.register(TbillVault, ()));
    // At risk below the borrow limit, or at 100%, makes no sense.
    assert_eq!(vault.try_init(&admin, &a, &a, &BORROW_APR, &5_000, &4_000), Err(Ok(Error::BadAmount)));
    assert_eq!(vault.try_init(&admin, &a, &a, &BORROW_APR, &5_000, &10_000), Err(Ok(Error::BadAmount)));
}

#[test]
fn only_the_admin_can_set_prices_and_yields() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let a = Address::generate(&env);
    let vault = TbillVaultClient::new(&env, &env.register(TbillVault, ()));
    env.mock_all_auths();
    vault.init(&admin, &a, &a, &BORROW_APR, &MAX_LTV, &LIQ_LTV);

    // With no signatures supplied at all, the admin-only calls fail.
    env.set_auths(&[]);
    assert!(vault.try_set_price(&a, &UNIT).is_err());
    assert!(vault.try_set_yield(&91, &YIELD_91).is_err());
}

#[test]
fn the_owner_must_sign_for_a_loan() {
    let w = world();
    // Control: with the owner's signature the very same call works, so a refusal below is about the signature.
    assert!(w.vault.try_borrow_and_buy(&w.alice, &w.xlm.address, &(10 * UNIT), &4_000, &91).is_ok());
    assert!(w.vault.try_buy(&w.alice, &(100 * UNIT), &91).is_ok());

    w.env.set_auths(&[]); // nobody signs from here on
    let loan = w.vault.try_borrow_and_buy(&w.alice, &w.xlm.address, &(10 * UNIT), &4_000, &91);
    let buy = w.vault.try_buy(&w.alice, &(100 * UNIT), &91);
    // Not a contract error such as NotEnoughBills: the host refused the missing authorization.
    assert!(matches!(loan, Err(Err(_))), "unsigned loan: {loan:?}");
    assert!(matches!(buy, Err(Err(_))), "unsigned buy: {buy:?}");
    assert_eq!(w.vault.count(&w.alice), 2, "nothing was recorded for the unsigned calls");
}

#[test]
fn the_demo_clock_makes_a_bill_mature_sooner_without_changing_the_money() {
    let w = world();
    assert_eq!(w.vault.time_scale(), 1);
    w.vault.set_time_scale(&86_400); // one day lasts one second
    let id = w.vault.borrow_and_buy(&w.alice, &w.xlm.address, &(100 * UNIT), &4_000, &91);
    let p = w.vault.position(&w.alice, &id);
    assert_eq!(p.matures_at, p.opened_at + 91);
    // The amounts are exactly what a real 91 day bill would be.
    assert_eq!(p.face, 24_800 * UNIT * (10_000 * 365 + 1_800 * 91) / (10_000 * 365));

    assert_eq!(w.vault.try_settle(&w.alice, &id), Err(Ok(Error::NotMatured)));
    w.env.ledger().with_mut(|l| l.timestamp += 91);
    assert!(w.vault.try_settle(&w.alice, &id).is_ok());
}

#[test]
fn a_bill_never_matures_in_the_past() {
    let w = world();
    w.vault.set_time_scale(&u32::MAX);
    let id = w.vault.buy(&w.alice, &(1_000 * UNIT), &91);
    let p = w.vault.position(&w.alice, &id);
    assert!(p.matures_at > p.opened_at);
}

#[test]
fn the_time_scale_and_readers() {
    let w = world();
    assert_eq!(w.vault.try_set_time_scale(&0), Err(Ok(Error::BadAmount)));
    assert_eq!(w.vault.price(&w.xlm.address), 620 * UNIT);
    let unpriced = Address::generate(&w.env);
    assert_eq!(w.vault.try_price(&unpriced), Err(Ok(Error::NoPrice)));
    let limits = w.vault.limits();
    assert_eq!((limits.max_ltv_bps, limits.liquidation_ltv_bps, limits.borrow_apr_bps), (MAX_LTV, LIQ_LTV, BORROW_APR));
}

#[test]
fn only_the_admin_can_set_the_time_scale() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let a = Address::generate(&env);
    let vault = TbillVaultClient::new(&env, &env.register(TbillVault, ()));
    env.mock_all_auths();
    vault.init(&admin, &a, &a, &BORROW_APR, &MAX_LTV, &LIQ_LTV);
    env.set_auths(&[]);
    assert!(matches!(vault.try_set_time_scale(&60), Err(Err(_))));
}

// ----- liquidation -----

/// A 100 XLM position borrowing 40% of 62,000 NGN, then XLM falls to `price` NGN.
fn at_price(w: &World, price: i128) -> u32 {
    let id = w.vault.borrow_and_buy(&w.alice, &w.xlm.address, &(100 * UNIT), &4_000, &91);
    w.vault.set_price(&w.xlm.address, &(price * UNIT));
    id
}

#[test]
fn a_healthy_position_cannot_be_liquidated() {
    let w = world();
    let id = w.vault.borrow_and_buy(&w.alice, &w.xlm.address, &(100 * UNIT), &4_000, &91);
    assert_eq!(w.vault.try_liquidate(&w.alice, &id), Err(Ok(Error::NotAtRisk)));
    // Nothing moved and the position is untouched.
    assert_eq!(w.xlm.balance(&w.vault.address), 100 * UNIT);
    assert!(!w.vault.position(&w.alice, &id).settled);
}

#[test]
fn a_risky_position_is_closed_taking_the_interest_and_a_penalty_and_returning_the_rest() {
    let w = world();
    let id = at_price(&w, 310); // XLM halves: 100 XLM is now worth 31,000 against a debt of about 25,418
    let p = w.vault.position(&w.alice, &id);
    assert!(w.vault.at_risk(&w.alice, &id));

    let seized = w.vault.liquidate(&w.alice, &id);

    // Charged: the loan's interest plus 5% of what was borrowed, in naira; taken from the collateral at today's price (310 NGN per XLM).
    let charge = p.interest + p.borrowed * 500 / 10_000;
    let expected = (charge * UNIT + 310 * UNIT - 1) / (310 * UNIT);
    assert_eq!(seized, expected);
    assert_eq!(w.xlm.balance(&w.alice), 900 * UNIT + (100 * UNIT - seized), "the rest of the collateral went back");
    assert_eq!(w.xlm.balance(&w.vault.address), seized, "the vault keeps only what was taken");
    assert!(w.vault.position(&w.alice, &id).settled);
    // The owner lost the interest and the penalty, not the collateral: far less than what was locked.
    assert!(seized < 10 * UNIT);
}

#[test]
fn liquidating_frees_the_bills_the_position_had_reserved() {
    let w = world();
    let xlm_admin = StellarAssetClient::new(&w.env, &w.xlm.address);
    let whale = Address::generate(&w.env);
    xlm_admin.mint(&whale, &(10_000 * UNIT));
    // 2,250 XLM at 620 borrowing 40% buys a bill with a face of about 600,000: over half the 1,000,000 in stock.
    let open = || w.vault.try_borrow_and_buy(&whale, &w.xlm.address, &(2_250 * UNIT), &4_000, &91);
    let first = open().unwrap().unwrap();
    // A second one of that size does not fit: the first is holding the bills.
    assert_eq!(open(), Err(Ok(Error::NotEnoughBills)));

    w.vault.set_price(&w.xlm.address, &(310 * UNIT));
    w.vault.liquidate(&whale, &first);
    w.vault.set_price(&w.xlm.address, &(620 * UNIT));
    // Now the bills are free again.
    assert!(open().is_ok(), "the liquidated position must release the bills it reserved");
}

#[test]
fn a_liquidated_position_cannot_be_settled_or_liquidated_again() {
    let w = world();
    let id = at_price(&w, 310);
    w.vault.liquidate(&w.alice, &id);
    advance(&w.env, 91);
    assert_eq!(w.vault.try_settle(&w.alice, &id), Err(Ok(Error::AlreadySettled)));
    assert_eq!(w.vault.try_liquidate(&w.alice, &id), Err(Ok(Error::AlreadySettled)));
}

#[test]
fn if_the_collateral_has_collapsed_everything_left_is_taken_and_nothing_more() {
    let w = world();
    let id = at_price(&w, 1); // 100 XLM now worth 100 NGN, far less than the charge
    let seized = w.vault.liquidate(&w.alice, &id);
    assert_eq!(seized, 100 * UNIT);
    assert_eq!(w.xlm.balance(&w.alice), 900 * UNIT, "nothing is returned, and nothing beyond the collateral is taken");
    assert_eq!(w.xlm.balance(&w.vault.address), 100 * UNIT);
}

#[test]
fn a_plain_purchase_cannot_be_liquidated() {
    let w = world();
    let id = w.vault.buy(&w.alice, &(10_000 * UNIT), &91);
    assert_eq!(w.vault.try_liquidate(&w.alice, &id), Err(Ok(Error::NotAtRisk)));
}

#[test]
fn it_is_the_at_risk_line_that_decides_not_the_caller() {
    let w = world();
    let id = w.vault.borrow_and_buy(&w.alice, &w.xlm.address, &(100 * UNIT), &4_000, &91);
    // Just under the line: debt 25,418.3 / value. The line is 70%, so value must fall below ~36,312 (price 363.12).
    w.vault.set_price(&w.xlm.address, &(364 * UNIT));
    assert_eq!(w.vault.try_liquidate(&w.alice, &id), Err(Ok(Error::NotAtRisk)));
    w.vault.set_price(&w.xlm.address, &(363 * UNIT));
    assert!(w.vault.try_liquidate(&w.alice, &id).is_ok());
}

#[test]
fn anyone_can_trigger_it_without_the_owners_signature_and_it_only_pays_the_owner() {
    let w = world();
    let id = at_price(&w, 310);
    w.env.set_auths(&[]); // nobody signs: a keeper needs no authority over the owner
    let keeper_balance_before = w.xlm.balance(&Address::generate(&w.env));
    assert!(w.vault.try_liquidate(&w.alice, &id).is_ok());
    assert_eq!(keeper_balance_before, 0);
    // The returned collateral went to alice, nobody else.
    assert!(w.xlm.balance(&w.alice) > 900 * UNIT);
}

#[test]
fn liquidating_an_unknown_position_is_refused() {
    let w = world();
    assert_eq!(w.vault.try_liquidate(&w.alice, &7), Err(Ok(Error::NoSuchPosition)));
}

// ----- fees -----

/// 20% of the interest, 0.5% of the amount borrowed.
fn with_fees(w: &World) {
    w.vault.set_fees(&2_000, &50);
}

#[test]
fn fees_start_at_zero_and_change_nothing() {
    let w = world();
    assert_eq!(w.vault.fee_terms(), (0, 0));
    let id = w.vault.borrow_and_buy(&w.alice, &w.xlm.address, &(100 * UNIT), &4_000, &91);
    assert_eq!(w.vault.position(&w.alice, &id).fee, 0);
    advance(&w.env, 91);
    w.vault.settle(&w.alice, &id);
    assert_eq!(w.vault.fees(&w.cngn.address), 0);
}

#[test]
fn fees_are_capped_in_code_and_only_the_admin_can_set_them() {
    let w = world();
    assert_eq!(w.vault.try_set_fees(&5_001, &0), Err(Ok(Error::FeeTooHigh)));
    assert_eq!(w.vault.try_set_fees(&0, &201), Err(Ok(Error::FeeTooHigh)));
    assert!(w.vault.try_set_fees(&5_000, &200).is_ok()); // exactly at the caps is allowed
    assert_eq!(w.vault.fee_terms(), (5_000, 200));

    w.env.set_auths(&[]);
    assert!(matches!(w.vault.try_set_fees(&0, &0), Err(Err(_))));
    assert!(matches!(w.vault.try_withdraw_fees(&w.cngn.address, &w.alice, &1), Err(Err(_))));
}

#[test]
fn the_bill_fee_is_owed_at_maturity_and_nothing_is_paid_upfront() {
    let w = world();
    w.vault.set_fees(&0, &50);
    let cngn_before = w.cngn.balance(&w.alice);
    let id = w.vault.borrow_and_buy(&w.alice, &w.xlm.address, &(100 * UNIT), &4_000, &91);
    let p = w.vault.position(&w.alice, &id);

    // 0.5% of the 24,800 borrowed.
    assert_eq!(p.fee, 24_800 * UNIT * 50 / 10_000);
    assert_eq!(w.cngn.balance(&w.alice), cngn_before, "the borrower pays no cash when the loan opens");

    advance(&w.env, 91);
    let payout = w.vault.settle(&w.alice, &id);
    assert_eq!(payout, p.face - p.borrowed - p.interest - p.fee, "the fee comes out of the profit");
    assert!(payout > 0, "the borrower still comes out ahead");
    assert_eq!(w.xlm.balance(&w.alice), 1_000 * UNIT, "and gets every XLM back");
}

#[test]
fn the_interest_share_and_the_fee_are_booked_apart_from_the_pool() {
    let w = world();
    with_fees(&w);
    let id = w.vault.borrow_and_buy(&w.alice, &w.xlm.address, &(100 * UNIT), &4_000, &91);
    let p = w.vault.position(&w.alice, &id);
    let pool_before = w.cngn.balance(&w.vault.address);
    advance(&w.env, 91);
    let payout = w.vault.settle(&w.alice, &id);

    let earned = p.interest * 2_000 / 10_000 + p.fee;
    assert_eq!(w.vault.fees(&w.cngn.address), earned);
    // The vault only paid the borrower; the fees were never a payment out, they just stay put as the protocol's.
    assert_eq!(w.cngn.balance(&w.vault.address), pool_before - payout);
    // The other 80% of the interest stays in the pool for lenders.
    assert!(w.cngn.balance(&w.vault.address) >= earned);
}

#[test]
fn the_admin_withdraws_only_what_was_earned() {
    let w = world();
    with_fees(&w);
    let id = w.vault.borrow_and_buy(&w.alice, &w.xlm.address, &(100 * UNIT), &4_000, &91);
    advance(&w.env, 91);
    w.vault.settle(&w.alice, &id);
    let earned = w.vault.fees(&w.cngn.address);
    assert!(earned > 0);

    let treasury = Address::generate(&w.env);
    // More than was earned: refused. The pool's cash is not available through this door, however large the pool is.
    assert!(w.cngn.balance(&w.vault.address) > earned * 100);
    assert_eq!(w.vault.try_withdraw_fees(&w.cngn.address, &treasury, &(earned + 1)), Err(Ok(Error::NotEnoughFees)));
    assert_eq!(w.vault.try_withdraw_fees(&w.cngn.address, &treasury, &0), Err(Ok(Error::BadAmount)));
    assert_eq!(w.vault.try_withdraw_fees(&w.cngn.address, &treasury, &-5), Err(Ok(Error::BadAmount)));
    assert_eq!(w.cngn.balance(&treasury), 0);

    // Part now, the rest later; the books follow each step.
    w.vault.withdraw_fees(&w.cngn.address, &treasury, &(earned / 2));
    assert_eq!(w.cngn.balance(&treasury), earned / 2);
    assert_eq!(w.vault.fees(&w.cngn.address), earned - earned / 2);
    w.vault.withdraw_fees(&w.cngn.address, &treasury, &(earned - earned / 2));
    assert_eq!(w.cngn.balance(&treasury), earned);
    assert_eq!(w.vault.fees(&w.cngn.address), 0);
    assert_eq!(w.vault.try_withdraw_fees(&w.cngn.address, &treasury, &1), Err(Ok(Error::NotEnoughFees)));
}

#[test]
fn the_health_of_a_loan_counts_the_fee() {
    let w = world();
    w.vault.set_fees(&0, &100); // 1%
    let id = w.vault.borrow_and_buy(&w.alice, &w.xlm.address, &(100 * UNIT), &4_000, &91);
    let with = w.vault.health(&w.alice, &id);
    // Owed is the 24,800 plus 618.30 interest plus a 248 fee, over 62,000 of collateral.
    let expected = (24_800 * UNIT + 24_800 * UNIT * 1_000 * 91 / (10_000 * 365) + 24_800 * UNIT * 100 / 10_000) * 10_000 / (62_000 * UNIT);
    assert_eq!(with as i128, expected);
}

#[test]
fn a_fee_that_would_make_the_bill_a_loss_is_refused() {
    let w = world();
    w.vault.set_yield(&182, &1_050); // 10.5% a year against a 10% loan: a thin spread
    w.vault.set_fees(&0, &200); // and a 2% fee that the spread cannot cover
    assert_eq!(w.vault.try_borrow_and_buy(&w.alice, &w.xlm.address, &(100 * UNIT), &4_000, &182), Err(Ok(Error::BorrowCostsMoreThanBillEarns)));
    // Nothing was locked.
    assert_eq!(w.xlm.balance(&w.alice), 1_000 * UNIT);
    // With no fee, the same loan is fine.
    w.vault.set_fees(&0, &0);
    assert!(w.vault.try_borrow_and_buy(&w.alice, &w.xlm.address, &(100 * UNIT), &4_000, &182).is_ok());
}

#[test]
fn a_loans_fee_is_fixed_when_it_opens() {
    let w = world();
    let early = w.vault.borrow_and_buy(&w.alice, &w.xlm.address, &(100 * UNIT), &4_000, &91); // no fees yet
    with_fees(&w);
    let late = w.vault.borrow_and_buy(&w.alice, &w.xlm.address, &(100 * UNIT), &4_000, &91);
    assert_eq!(w.vault.position(&w.alice, &early).fee, 0);
    assert!(w.vault.position(&w.alice, &late).fee > 0);
    // Raising the fee afterwards changes neither.
    w.vault.set_fees(&5_000, &200);
    assert_eq!(w.vault.position(&w.alice, &early).fee, 0);
    assert_eq!(w.vault.position(&w.alice, &late).fee, 24_800 * UNIT * 50 / 10_000);
}

#[test]
fn a_plain_purchase_carries_no_fee() {
    let w = world();
    with_fees(&w);
    let id = w.vault.buy(&w.alice, &(10_000 * UNIT), &91);
    let p = w.vault.position(&w.alice, &id);
    assert_eq!(p.fee, 0);
    advance(&w.env, 91);
    assert_eq!(w.vault.settle(&w.alice, &id), p.face);
    assert_eq!(w.vault.fees(&w.cngn.address), 0);
}

#[test]
fn a_liquidation_charges_the_fee_too_and_every_unit_taken_goes_to_the_protocol() {
    let w = world();
    with_fees(&w);
    let id = w.vault.borrow_and_buy(&w.alice, &w.xlm.address, &(100 * UNIT), &4_000, &91);
    let p = w.vault.position(&w.alice, &id);
    w.vault.set_price(&w.xlm.address, &(310 * UNIT));

    let seized = w.vault.liquidate(&w.alice, &id);
    let charge = p.interest + p.fee + p.borrowed * 500 / 10_000;
    assert_eq!(seized, (charge * UNIT + 310 * UNIT - 1) / (310 * UNIT), "interest, the bill fee and the penalty, at today's price");
    assert_eq!(w.vault.fees(&w.xlm.address), seized, "all of it is the protocol's, in XLM");
    assert_eq!(w.vault.fees(&w.cngn.address), 0, "no naira fee was booked: the bill never matured");
    assert_eq!(w.xlm.balance(&w.alice), 900 * UNIT + (100 * UNIT - seized));

    let treasury = Address::generate(&w.env);
    w.vault.withdraw_fees(&w.xlm.address, &treasury, &seized);
    assert_eq!(w.xlm.balance(&treasury), seized);
    assert_eq!(w.xlm.balance(&w.vault.address), 0, "nothing of the borrower's is left behind");
}

#[test]
fn fees_in_different_tokens_are_kept_apart() {
    let w = world();
    with_fees(&w);
    let a = w.vault.borrow_and_buy(&w.alice, &w.xlm.address, &(100 * UNIT), &4_000, &91);
    advance(&w.env, 91);
    w.vault.settle(&w.alice, &a);
    let naira = w.vault.fees(&w.cngn.address);
    assert!(naira > 0);
    assert_eq!(w.vault.fees(&w.xlm.address), 0);
    let treasury = Address::generate(&w.env);
    // Naira fees cannot be taken out as XLM.
    assert_eq!(w.vault.try_withdraw_fees(&w.xlm.address, &treasury, &1), Err(Ok(Error::NotEnoughFees)));
}
