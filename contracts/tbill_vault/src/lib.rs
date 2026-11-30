#![no_std]
//! TbillVault: tokenized Nigerian T-bills, bought against collateral you keep.
//!
//! A T-bill is a zero-coupon instrument: you pay a discounted price today and are paid its face
//! value at maturity (91, 182 or 364 days). This contract lets a holder of XLM, USDC or cNGN
//! buy one WITHOUT selling what they hold: the holder locks the asset as collateral, the vault
//! lends the naira (CNGN) to pay for the bill, and at maturity the bill's face value repays the
//! loan, then the collateral is released along with the profit.
//!
//! Non-custodial by construction: every state change that moves the holder's funds needs the
//! holder's own signature (`require_auth`), the collateral can only go back to the holder it came
//! from, and the contract has no key that can move it elsewhere.
//!
//! Amounts are in each token's own units (7 decimals on Stellar). Prices are NGN per whole unit of
//! a collateral token, scaled by 1e7, and are set by the admin. This is a TESTNET oracle; a real
//! deployment needs a live, manipulation-resistant feed.
//!
//! Fees (all start at zero and are capped in code, so they cannot be set abusively):
//!   - a bill fee, a small share of the amount borrowed, added to what the borrower owes at maturity (they pay nothing upfront);
//!   - an interest share: the protocol's cut of the interest the loan pays, the rest staying in the pool for lenders;
//!   - on a liquidation, everything taken from the collateral goes to the protocol.
//! Fees are tracked per token, apart from the pool's cash, and only what has actually been earned can be withdrawn.
//!
//! Liquidation: when a position's loan-to-value reaches the at-risk line, anyone may call `liquidate`. It
//! closes the position early: the bill is sold back to the vault at cost (which repays the borrowed naira),
//! the loan's interest and a penalty are taken from the collateral, and the rest of the collateral goes back to
//! the owner. It can only ever send collateral to the owner or keep the amount owed; it cannot be used on a
//! healthy position.

use soroban_sdk::{contract, contracterror, contractimpl, contracttype, token, Address, Env};

const PRICE_SCALE: i128 = 10_000_000; // prices are fixed point, 7 decimals
const BPS: i128 = 10_000;
const DAY_SECS: u64 = 86_400;
const YEAR_DAYS: i128 = 365;
const MAX_TENOR_DAYS: u32 = 364;
/// Taken from the collateral on liquidation, as a share of what was borrowed.
const LIQUIDATION_PENALTY_BPS: i128 = 500;
/// The most the protocol may take: half of the interest, and 2% of an amount borrowed. Enforced in `set_fees`.
const MAX_INTEREST_SHARE_BPS: u32 = 5_000;
const MAX_BILL_FEE_BPS: u32 = 200;

// A day of ledgers is about 17,280 (5 second ledgers). Keep a position's record alive for a year.
const LEDGERS_PER_DAY: u32 = 17_280;
const KEEP_MIN: u32 = 300 * LEDGERS_PER_DAY;
const KEEP_MAX: u32 = 400 * LEDGERS_PER_DAY;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    BadAmount = 3,
    UnknownTenor = 4,
    NoPrice = 5,
    LtvTooHigh = 6,
    BorrowCostsMoreThanBillEarns = 7,
    NotEnoughBills = 8,
    NotMatured = 9,
    AlreadySettled = 10,
    NoSuchPosition = 11,
    PoolTooSmall = 12,
    NotAtRisk = 13,
    FeeTooHigh = 14,
    NotEnoughFees = 15,
}

#[contracttype]
#[derive(Clone)]
pub struct Config {
    pub admin: Address,
    /// The naira token the bills are priced and paid in (CNGN).
    pub cngn: Address,
    /// The tokenized T-bill (NGNTB). The vault holds an inventory of it.
    pub bill: Address,
    /// What a loan costs a year, in basis points, fixed when the loan opens.
    pub borrow_apr_bps: u32,
    /// The most that can be borrowed against collateral value, in basis points.
    pub max_ltv_bps: u32,
    /// At or above this loan-to-value a position is flagged at risk.
    pub liquidation_ltv_bps: u32,
}

#[contracttype]
#[derive(Clone)]
pub enum Key {
    Config,
    /// NGN per whole unit of a collateral token, times 1e7.
    Price(Address),
    /// Annual discount yield for a tenor in days, in basis points.
    Yield(u32),
    /// Bills in the vault already promised to open positions.
    ReservedBills,
    /// TESTNET DEMO ONLY: how many times faster than real time a bill matures. 1 (the default) is real time.
    TimeScale,
    /// The protocol's share of loan interest, in basis points of the interest. Zero until the admin sets it.
    InterestShareBps,
    /// A one-time fee on each loan, in basis points of the amount borrowed. Zero until the admin sets it.
    BillFeeBps,
    /// What the protocol has earned in a token and not yet withdrawn.
    Fees(Address),
    /// How many positions an owner has opened (the next id).
    Count(Address),
    Position(Address, u32),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Position {
    pub collateral_token: Address,
    /// Zero for a plain purchase paid from a balance.
    pub collateral_amount: i128,
    /// Naira borrowed. Zero for a plain purchase.
    pub borrowed: i128,
    /// Interest on the loan to maturity, fixed at the start.
    pub interest: i128,
    /// The bill fee, fixed at the start and owed at maturity along with the loan and its interest.
    pub fee: i128,
    /// What the bill cost.
    pub principal: i128,
    /// What the bill pays at maturity.
    pub face: i128,
    pub opened_at: u64,
    pub matures_at: u64,
    pub settled: bool,
}

#[contract]
pub struct TbillVault;

fn config(env: &Env) -> Result<Config, Error> {
    env.storage().instance().get(&Key::Config).ok_or(Error::NotInitialized)
}

fn reserved(env: &Env) -> i128 {
    env.storage().instance().get(&Key::ReservedBills).unwrap_or(0)
}

fn load(env: &Env, owner: &Address, id: u32) -> Result<Position, Error> {
    env.storage().persistent().get(&Key::Position(owner.clone(), id)).ok_or(Error::NoSuchPosition)
}

fn save(env: &Env, owner: &Address, id: u32, p: &Position) {
    let key = Key::Position(owner.clone(), id);
    env.storage().persistent().set(&key, p);
    env.storage().persistent().extend_ttl(&key, KEEP_MIN, KEEP_MAX);
}

/// The discounted price of a bill that pays `face`: face / (1 + yield * days / 365).
fn price_for_face(face: i128, yield_bps: u32, days: u32) -> i128 {
    let denom = BPS * YEAR_DAYS;
    face * denom / (denom + yield_bps as i128 * days as i128)
}

/// The face value of a bill bought for `principal`: principal * (1 + yield * days / 365).
fn face_for_price(principal: i128, yield_bps: u32, days: u32) -> i128 {
    let denom = BPS * YEAR_DAYS;
    principal * (denom + yield_bps as i128 * days as i128) / denom
}

#[contractimpl]
impl TbillVault {
    pub fn init(
        env: Env,
        admin: Address,
        cngn: Address,
        bill: Address,
        borrow_apr_bps: u32,
        max_ltv_bps: u32,
        liquidation_ltv_bps: u32,
    ) -> Result<(), Error> {
        if env.storage().instance().has(&Key::Config) {
            return Err(Error::AlreadyInitialized);
        }
        admin.require_auth();
        if max_ltv_bps == 0 || liquidation_ltv_bps < max_ltv_bps || liquidation_ltv_bps as i128 >= BPS {
            return Err(Error::BadAmount);
        }
        env.storage().instance().set(
            &Key::Config,
            &Config { admin, cngn, bill, borrow_apr_bps, max_ltv_bps, liquidation_ltv_bps },
        );
        Ok(())
    }

    /// Admin: the NGN price of one whole unit of `token`, times 1e7. CNGN itself is 1e7.
    pub fn set_price(env: Env, token: Address, price_e7: i128) -> Result<(), Error> {
        config(&env)?.admin.require_auth();
        if price_e7 <= 0 {
            return Err(Error::BadAmount);
        }
        env.storage().instance().set(&Key::Price(token), &price_e7);
        Ok(())
    }

    /// Admin: the annual discount yield, in basis points, for a tenor (91, 182 or 364 days).
    pub fn set_yield(env: Env, tenor_days: u32, yield_bps: u32) -> Result<(), Error> {
        config(&env)?.admin.require_auth();
        if tenor_days == 0 || tenor_days > MAX_TENOR_DAYS || yield_bps == 0 {
            return Err(Error::BadAmount);
        }
        env.storage().instance().set(&Key::Yield(tenor_days), &yield_bps);
        Ok(())
    }

    /// Admin, testnet demo only: make bills mature `scale` times faster, so a 91 day bill can be shown settling.
    /// Yields and interest are still worked out in real days, so every amount stays realistic. 1 is real time.
    pub fn set_time_scale(env: Env, scale: u32) -> Result<(), Error> {
        config(&env)?.admin.require_auth();
        if scale == 0 {
            return Err(Error::BadAmount);
        }
        env.storage().instance().set(&Key::TimeScale, &scale);
        Ok(())
    }

    /// The price of one whole unit of `token` in NGN, times 1e7.
    pub fn price(env: Env, token: Address) -> Result<i128, Error> {
        env.storage().instance().get(&Key::Price(token)).ok_or(Error::NoPrice)
    }

    pub fn limits(env: Env) -> Result<Config, Error> {
        config(&env)
    }

    pub fn time_scale(env: Env) -> u32 {
        env.storage().instance().get(&Key::TimeScale).unwrap_or(1)
    }

    /// Admin: set what the protocol earns. `interest_share_bps` is its cut of the interest a loan pays (at most 50%);
    /// `bill_fee_bps` is a one-time fee on the amount borrowed (at most 2%), owed at maturity. Both start at zero.
    /// Applies to loans opened afterwards: a loan's fee is fixed when it opens.
    pub fn set_fees(env: Env, interest_share_bps: u32, bill_fee_bps: u32) -> Result<(), Error> {
        config(&env)?.admin.require_auth();
        if interest_share_bps > MAX_INTEREST_SHARE_BPS || bill_fee_bps > MAX_BILL_FEE_BPS {
            return Err(Error::FeeTooHigh);
        }
        env.storage().instance().set(&Key::InterestShareBps, &interest_share_bps);
        env.storage().instance().set(&Key::BillFeeBps, &bill_fee_bps);
        Ok(())
    }

    /// The current fee terms: (interest share bps, bill fee bps).
    pub fn fee_terms(env: Env) -> (u32, u32) {
        (
            env.storage().instance().get(&Key::InterestShareBps).unwrap_or(0),
            env.storage().instance().get(&Key::BillFeeBps).unwrap_or(0),
        )
    }

    /// What the protocol has earned in `token` and not yet withdrawn.
    pub fn fees(env: Env, token: Address) -> i128 {
        env.storage().instance().get(&Key::Fees(token)).unwrap_or(0)
    }

    /// Admin: take earned fees. Only what has been EARNED can leave this way, never the pool's cash or anyone's collateral.
    pub fn withdraw_fees(env: Env, token: Address, to: Address, amount: i128) -> Result<(), Error> {
        config(&env)?.admin.require_auth();
        if amount <= 0 {
            return Err(Error::BadAmount);
        }
        let earned: i128 = env.storage().instance().get(&Key::Fees(token.clone())).unwrap_or(0);
        if amount > earned {
            return Err(Error::NotEnoughFees);
        }
        // Take it off the books BEFORE the money moves.
        env.storage().instance().set(&Key::Fees(token.clone()), &(earned - amount));
        token::Client::new(&env, &token).transfer(&env.current_contract_address(), &to, &amount);
        Ok(())
    }

    /// Anyone: put CNGN in the pool that pays bills at maturity.
    pub fn fund_pool(env: Env, from: Address, amount: i128) -> Result<(), Error> {
        from.require_auth();
        if amount <= 0 {
            return Err(Error::BadAmount);
        }
        token::Client::new(&env, &config(&env)?.cngn).transfer(&from, &env.current_contract_address(), &amount);
        Ok(())
    }

    /// Anyone: put NGNTB in the vault. Each position reserves its face value from this stock.
    pub fn stock_bills(env: Env, from: Address, amount: i128) -> Result<(), Error> {
        from.require_auth();
        if amount <= 0 {
            return Err(Error::BadAmount);
        }
        token::Client::new(&env, &config(&env)?.bill).transfer(&from, &env.current_contract_address(), &amount);
        Ok(())
    }

    /// Buy a bill with naira you already hold. Pays `amount` CNGN now, and `face` at maturity.
    pub fn buy(env: Env, owner: Address, amount: i128, tenor_days: u32) -> Result<u32, Error> {
        owner.require_auth();
        let cfg = config(&env)?;
        if amount <= 0 {
            return Err(Error::BadAmount);
        }
        let yield_bps: u32 = env.storage().instance().get(&Key::Yield(tenor_days)).ok_or(Error::UnknownTenor)?;
        let face = face_for_price(amount, yield_bps, tenor_days);
        Self::reserve(&env, &cfg, face)?;

        token::Client::new(&env, &cfg.cngn).transfer(&owner, &env.current_contract_address(), &amount);
        Ok(Self::open(&env, &owner, cfg.cngn, 0, 0, 0, 0, amount, face, tenor_days))
    }

    /// Buy a bill against collateral you keep. Locks `collateral_amount` of `collateral_token`,
    /// borrows `ltv_bps` of its value in naira to pay for the bill, and returns the position id.
    pub fn borrow_and_buy(
        env: Env,
        owner: Address,
        collateral_token: Address,
        collateral_amount: i128,
        ltv_bps: u32,
        tenor_days: u32,
    ) -> Result<u32, Error> {
        owner.require_auth();
        let cfg = config(&env)?;
        if collateral_amount <= 0 || ltv_bps == 0 {
            return Err(Error::BadAmount);
        }
        if ltv_bps > cfg.max_ltv_bps {
            return Err(Error::LtvTooHigh);
        }
        let yield_bps: u32 = env.storage().instance().get(&Key::Yield(tenor_days)).ok_or(Error::UnknownTenor)?;
        // A loan that costs more than the bill earns would lose the holder money at maturity.
        if cfg.borrow_apr_bps >= yield_bps {
            return Err(Error::BorrowCostsMoreThanBillEarns);
        }
        let price: i128 = env.storage().instance().get(&Key::Price(collateral_token.clone())).ok_or(Error::NoPrice)?;

        let value = collateral_amount * price / PRICE_SCALE;
        let borrowed = value * ltv_bps as i128 / BPS;
        if borrowed <= 0 {
            return Err(Error::BadAmount);
        }
        let face = face_for_price(borrowed, yield_bps, tenor_days);
        let interest = borrowed * cfg.borrow_apr_bps as i128 * tenor_days as i128 / (BPS * YEAR_DAYS);
        let bill_fee_bps: u32 = env.storage().instance().get(&Key::BillFeeBps).unwrap_or(0);
        let fee = borrowed * bill_fee_bps as i128 / BPS;
        // What the bill pays must cover the loan, its interest and the fee, or the holder would lose money.
        if face <= borrowed + interest + fee {
            return Err(Error::BorrowCostsMoreThanBillEarns);
        }
        Self::reserve(&env, &cfg, face)?;

        token::Client::new(&env, &collateral_token).transfer(&owner, &env.current_contract_address(), &collateral_amount);
        Ok(Self::open(&env, &owner, collateral_token, collateral_amount, borrowed, interest, fee, borrowed, face, tenor_days))
    }

    /// At or after maturity, pay the holder the bill's face value less any loan and its interest,
    /// and release the collateral. Anyone may call it (a keeper can); the money only ever goes to
    /// the owner, so it needs no signature. A position can be settled once.
    pub fn settle(env: Env, owner: Address, id: u32) -> Result<i128, Error> {
        let cfg = config(&env)?;
        let mut p = load(&env, &owner, id)?;
        if p.settled {
            return Err(Error::AlreadySettled);
        }
        if env.ledger().timestamp() < p.matures_at {
            return Err(Error::NotMatured);
        }
        let payout = p.face - p.borrowed - p.interest - p.fee;
        let here = env.current_contract_address();
        let cngn = token::Client::new(&env, &cfg.cngn);
        // The vault pays from the CNGN it holds: the pool, plus holders' purchase money.
        if payout > 0 && cngn.balance(&here) < payout {
            return Err(Error::PoolTooSmall);
        }

        // Mark it settled BEFORE any money moves, so it can never be paid twice.
        p.settled = true;
        save(&env, &owner, id, &p);
        env.storage().instance().set(&Key::ReservedBills, &(reserved(&env) - p.face));

        // The protocol earned its share of the interest, and the bill fee. Booked apart from the pool's cash.
        let share_bps: u32 = env.storage().instance().get(&Key::InterestShareBps).unwrap_or(0);
        Self::earn(&env, &cfg.cngn, p.interest * share_bps as i128 / BPS + p.fee);

        if payout > 0 {
            cngn.transfer(&here, &owner, &payout);
        }
        if p.collateral_amount > 0 {
            token::Client::new(&env, &p.collateral_token).transfer(&here, &owner, &p.collateral_amount);
        }
        Ok(payout)
    }

    /// Close a position whose loan-to-value has reached the at-risk line. Anyone may call it (a keeper can);
    /// the owner's own collateral only ever goes back to the owner. Returns how much collateral was taken.
    ///
    /// The bill is sold back at cost, which repays the borrowed naira, so what is left to cover is the loan's
    /// interest plus a penalty on the amount borrowed. That is taken from the collateral at today's price (all of
    /// it, if it has fallen below that), and the remainder is returned.
    pub fn liquidate(env: Env, owner: Address, id: u32) -> Result<i128, Error> {
        let cfg = config(&env)?;
        let mut p = load(&env, &owner, id)?;
        if p.settled {
            return Err(Error::AlreadySettled);
        }
        if p.borrowed == 0 {
            return Err(Error::NotAtRisk); // a plain purchase has no loan to be at risk on
        }
        let price: i128 = env.storage().instance().get(&Key::Price(p.collateral_token.clone())).ok_or(Error::NoPrice)?;
        let value = p.collateral_amount * price / PRICE_SCALE;
        let ltv = if value <= 0 { i128::MAX } else { (p.borrowed + p.interest + p.fee) * BPS / value };
        if ltv < cfg.liquidation_ltv_bps as i128 {
            return Err(Error::NotAtRisk);
        }

        let charge = p.interest + p.fee + p.borrowed * LIQUIDATION_PENALTY_BPS / BPS;
        // Round up, so the vault is never short by a fraction of a unit; and never more than there is.
        let wanted = (charge * PRICE_SCALE + price - 1) / price;
        let seized = core::cmp::min(wanted, p.collateral_amount);

        // Mark it closed BEFORE any money moves, so it can never be closed or paid twice.
        p.settled = true;
        save(&env, &owner, id, &p);
        env.storage().instance().set(&Key::ReservedBills, &(reserved(&env) - p.face));

        // Everything taken from the collateral goes to the protocol, in the collateral's own token.
        Self::earn(&env, &p.collateral_token, seized);

        let back = p.collateral_amount - seized;
        if back > 0 {
            token::Client::new(&env, &p.collateral_token).transfer(&env.current_contract_address(), &owner, &back);
        }
        Ok(seized)
    }

    pub fn position(env: Env, owner: Address, id: u32) -> Result<Position, Error> {
        load(&env, &owner, id)
    }

    pub fn count(env: Env, owner: Address) -> u32 {
        env.storage().persistent().get(&Key::Count(owner)).unwrap_or(0)
    }

    /// The loan-to-value of a position in basis points, at today's price: what is owed (the loan, its interest and
    /// the bill fee) over what the collateral is worth. Zero for a purchase with no loan. At or above `liquidation_ltv_bps` it is at risk.
    pub fn health(env: Env, owner: Address, id: u32) -> Result<u32, Error> {
        let p = load(&env, &owner, id)?;
        if p.borrowed == 0 || p.settled {
            return Ok(0);
        }
        let price: i128 = env.storage().instance().get(&Key::Price(p.collateral_token.clone())).ok_or(Error::NoPrice)?;
        let value = p.collateral_amount * price / PRICE_SCALE;
        if value <= 0 {
            return Ok(u32::MAX);
        }
        let ltv = (p.borrowed + p.interest + p.fee) * BPS / value;
        Ok(if ltv > u32::MAX as i128 { u32::MAX } else { ltv as u32 })
    }

    pub fn at_risk(env: Env, owner: Address, id: u32) -> Result<bool, Error> {
        let limit = config(&env)?.liquidation_ltv_bps;
        Ok(Self::health(env, owner, id)? >= limit)
    }

    /// What a bill would cost to pay `face`, and the face a given price buys. For the app's preview.
    pub fn quote_face(env: Env, principal: i128, tenor_days: u32) -> Result<i128, Error> {
        let y: u32 = env.storage().instance().get(&Key::Yield(tenor_days)).ok_or(Error::UnknownTenor)?;
        Ok(face_for_price(principal, y, tenor_days))
    }

    pub fn quote_price(env: Env, face: i128, tenor_days: u32) -> Result<i128, Error> {
        let y: u32 = env.storage().instance().get(&Key::Yield(tenor_days)).ok_or(Error::UnknownTenor)?;
        Ok(price_for_face(face, y, tenor_days))
    }
}

impl TbillVault {
    /// Book `amount` of `token` as earned by the protocol. It stays in the vault until the admin withdraws it.
    fn earn(env: &Env, token: &Address, amount: i128) {
        if amount <= 0 {
            return;
        }
        let key = Key::Fees(token.clone());
        let so_far: i128 = env.storage().instance().get(&key).unwrap_or(0);
        env.storage().instance().set(&key, &(so_far + amount));
    }

    /// Promise `face` bills to a new position, refusing if the vault's stock cannot cover it.
    fn reserve(env: &Env, cfg: &Config, face: i128) -> Result<(), Error> {
        let stock = token::Client::new(env, &cfg.bill).balance(&env.current_contract_address());
        let taken = reserved(env);
        if stock - taken < face {
            return Err(Error::NotEnoughBills);
        }
        env.storage().instance().set(&Key::ReservedBills, &(taken + face));
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn open(
        env: &Env,
        owner: &Address,
        collateral_token: Address,
        collateral_amount: i128,
        borrowed: i128,
        interest: i128,
        fee: i128,
        principal: i128,
        face: i128,
        tenor_days: u32,
    ) -> u32 {
        let id: u32 = env.storage().persistent().get(&Key::Count(owner.clone())).unwrap_or(0);
        let now = env.ledger().timestamp();
        let scale: u64 = env.storage().instance().get::<_, u32>(&Key::TimeScale).unwrap_or(1) as u64;
        let term = core::cmp::max(tenor_days as u64 * DAY_SECS / scale, 1);
        save(
            env,
            owner,
            id,
            &Position {
                collateral_token,
                collateral_amount,
                borrowed,
                interest,
                fee,
                principal,
                face,
                opened_at: now,
                matures_at: now + term,
                settled: false,
            },
        );
        let count_key = Key::Count(owner.clone());
        env.storage().persistent().set(&count_key, &(id + 1));
        env.storage().persistent().extend_ttl(&count_key, KEEP_MIN, KEEP_MAX);
        id
    }
}

#[cfg(test)]
mod test;
