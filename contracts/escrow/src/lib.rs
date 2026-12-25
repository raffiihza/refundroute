#![no_std]
//! RefundRoute escrow: per-order escrow for one merchant and one token.
//!
//! The merchant opens an order that binds the payer account, the price and
//! two deadlines. The payer locks the price with `pay`. From then on:
//!
//! - `refund` sends up to the remaining balance to the bound payer. There is
//!   no destination argument, and each `request` id executes at most once.
//! - `flag` / `clear_hold` let the payer freeze and unfreeze `release`.
//!   Refunds stay allowed during a hold because they can only reach the payer.
//! - `release` pays the remainder to the merchant after `dispute_until`.
//! - `expire` closes an order nobody paid before `pay_until`.
//!
//! Every mutation bumps `Order::version`; callers pass the version they
//! displayed, so two approvals racing on the same state cannot both apply.
//!
//! Invariant: `remaining = paid - refunded - released >= 0`, and the sum of
//! all remaining balances never exceeds the token balance held here. Tokens
//! sent straight to the contract address are reported by `get_unallocated`
//! and never credited to an order.
//!
//! Used by the RefundRoute web app (`app/`) and `scripts/e2e.sh`.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token::TokenClient,
    Address, BytesN, Env, Executable,
};

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Phase {
    Open,
    Paid,
    Partial,
    Refunded,
    Released,
    Expired,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Order {
    pub payer: Address,
    pub price: i128,
    pub paid: i128,
    pub refunded: i128,
    pub released: i128,
    pub pay_until: u64,
    pub dispute_until: u64,
    pub hold: bool,
    pub version: u32,
    pub phase: Phase,
    /// Ledger of `open`; event history for the order starts here.
    pub opened_ledger: u32,
}

impl Order {
    fn remaining(&self) -> i128 {
        self.paid - self.refunded - self.released
    }
}

/// Proof of one executed refund, stored under `(order, request)`.
/// Replaying the same request with the same intent returns this receipt
/// without moving funds again.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Receipt {
    pub value: i128,
    pub expected_version: u32,
    pub remaining: i128,
    pub version: u32,
    pub phase: Phase,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub merchant: Address,
    pub sac: Address,
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    NotFound = 1,
    AlreadyExists = 2,
    WrongPhase = 3,
    WrongVersion = 4,
    WrongParameter = 5,
    InvalidAmount = 6,
    OverLimit = 7,
    IntentMismatch = 8,
    DeadlinePassed = 9,
    DeadlineNotReached = 10,
    DisputeWindowActive = 11,
    DisputeDeadlineTooSoon = 12,
    HoldActive = 13,
    UnsupportedPayer = 14,
}

#[contracttype]
enum Key {
    Config,
    /// Sum of `remaining` over all orders; see `get_unallocated`.
    Escrowed,
    Order(BytesN<32>),
    Receipt(BytesN<32>, BytesN<32>),
}

#[contractevent]
pub struct Opened {
    #[topic]
    pub order: BytesN<32>,
    pub payer: Address,
    pub price: i128,
    pub pay_until: u64,
    pub dispute_until: u64,
}

#[contractevent]
pub struct Paid {
    #[topic]
    pub order: BytesN<32>,
    pub amount: i128,
    pub version: u32,
}

#[contractevent]
pub struct Held {
    #[topic]
    pub order: BytesN<32>,
    pub active: bool,
    pub version: u32,
}

#[contractevent]
pub struct Refunded {
    #[topic]
    pub order: BytesN<32>,
    pub request: BytesN<32>,
    pub amount: i128,
    pub remaining: i128,
    pub version: u32,
}

#[contractevent]
pub struct Released {
    #[topic]
    pub order: BytesN<32>,
    pub amount: i128,
    pub version: u32,
}

#[contractevent]
pub struct Expired {
    #[topic]
    pub order: BytesN<32>,
    pub version: u32,
}

const DAY: u32 = 17_280; // ledgers at 5s
const TTL_THRESHOLD: u32 = 30 * DAY;
const TTL_EXTEND_TO: u32 = 60 * DAY;

#[contract]
pub struct RefundRoute;

#[contractimpl]
impl RefundRoute {
    pub fn __constructor(env: Env, merchant: Address, sac: Address) {
        let s = env.storage().instance();
        s.set(&Key::Config, &Config { merchant, sac });
        s.set(&Key::Escrowed, &0i128);
    }

    /// Merchant binds payer, price and deadlines before any money moves.
    /// The payer must be an existing classic account (G...): contract
    /// addresses such as pooled vaults are not accepted as refund targets.
    pub fn open(
        env: Env,
        order: BytesN<32>,
        payer: Address,
        price: i128,
        pay_until: u64,
        dispute_until: u64,
    ) -> Result<(), Error> {
        config(&env).merchant.require_auth();
        let key = Key::Order(order.clone());
        if env.storage().persistent().has(&key) {
            return Err(Error::AlreadyExists);
        }
        if payer.executable() != Some(Executable::Account) {
            return Err(Error::UnsupportedPayer);
        }
        if price <= 0 {
            return Err(Error::InvalidAmount);
        }
        if env.ledger().timestamp() >= pay_until {
            return Err(Error::DeadlinePassed);
        }
        if pay_until >= dispute_until {
            return Err(Error::DisputeDeadlineTooSoon);
        }
        let o = Order {
            payer: payer.clone(),
            price,
            paid: 0,
            refunded: 0,
            released: 0,
            pay_until,
            dispute_until,
            hold: false,
            version: 0,
            phase: Phase::Open,
            opened_ledger: env.ledger().sequence(),
        };
        save(&env, &order, &o);
        Opened {
            order,
            payer,
            price,
            pay_until,
            dispute_until,
        }
        .publish(&env);
        Ok(())
    }

    /// Payer locks exactly the price, once. The caller restates the terms it
    /// displayed; any mismatch with the stored order is rejected.
    pub fn pay(
        env: Env,
        order: BytesN<32>,
        expected_price: i128,
        expected_sac: Address,
        expected_dispute_until: u64,
    ) -> Result<(), Error> {
        let mut o = load(&env, &order)?;
        o.payer.require_auth();
        if o.phase != Phase::Open {
            return Err(Error::WrongPhase);
        }
        if env.ledger().timestamp() > o.pay_until {
            return Err(Error::DeadlinePassed);
        }
        let cfg = config(&env);
        if expected_sac != cfg.sac
            || expected_price != o.price
            || expected_dispute_until != o.dispute_until
        {
            return Err(Error::WrongParameter);
        }
        TokenClient::new(&env, &cfg.sac).transfer(
            &o.payer,
            env.current_contract_address(),
            &o.price,
        );
        o.paid = o.price;
        o.phase = Phase::Paid;
        o.version += 1;
        add_escrowed(&env, o.price);
        save(&env, &order, &o);
        Paid {
            order,
            amount: o.price,
            version: o.version,
        }
        .publish(&env);
        Ok(())
    }

    /// Payer freezes `release` until it calls `clear_hold`. Allowed up to and
    /// including `dispute_until`, while a balance remains.
    pub fn flag(env: Env, order: BytesN<32>, expected_version: u32) -> Result<(), Error> {
        let mut o = load(&env, &order)?;
        o.payer.require_auth();
        check_version(&o, expected_version)?;
        if !matches!(o.phase, Phase::Paid | Phase::Partial) || o.hold {
            return Err(Error::WrongPhase);
        }
        if env.ledger().timestamp() > o.dispute_until {
            return Err(Error::DeadlinePassed);
        }
        o.hold = true;
        o.version += 1;
        save(&env, &order, &o);
        Held {
            order,
            active: true,
            version: o.version,
        }
        .publish(&env);
        Ok(())
    }

    /// Payer lifts its hold after checking the state it saw. `release` still
    /// waits for `dispute_until`.
    pub fn clear_hold(
        env: Env,
        order: BytesN<32>,
        expected_version: u32,
        expected_remaining: i128,
    ) -> Result<(), Error> {
        let mut o = load(&env, &order)?;
        o.payer.require_auth();
        check_version(&o, expected_version)?;
        if !o.hold {
            return Err(Error::WrongPhase);
        }
        if o.remaining() != expected_remaining {
            return Err(Error::WrongParameter);
        }
        o.hold = false;
        o.version += 1;
        save(&env, &order, &o);
        Held {
            order,
            active: false,
            version: o.version,
        }
        .publish(&env);
        Ok(())
    }

    /// Merchant refunds `value` to the bound payer. A repeat of the same
    /// `(order, request, value, expected_version)` returns the stored receipt
    /// without a transfer; the same request id with other terms is rejected.
    pub fn refund(
        env: Env,
        order: BytesN<32>,
        request: BytesN<32>,
        value: i128,
        expected_version: u32,
    ) -> Result<Receipt, Error> {
        let cfg = config(&env);
        cfg.merchant.require_auth();
        let receipt_key = Key::Receipt(order.clone(), request.clone());
        if let Some(r) = env.storage().persistent().get::<_, Receipt>(&receipt_key) {
            if r.value != value || r.expected_version != expected_version {
                return Err(Error::IntentMismatch);
            }
            return Ok(r);
        }
        let mut o = load(&env, &order)?;
        if !matches!(o.phase, Phase::Paid | Phase::Partial) {
            return Err(Error::WrongPhase);
        }
        check_version(&o, expected_version)?;
        if value <= 0 {
            return Err(Error::InvalidAmount);
        }
        if value > o.remaining() {
            return Err(Error::OverLimit);
        }
        o.refunded += value;
        o.phase = if o.remaining() == 0 {
            Phase::Refunded
        } else {
            Phase::Partial
        };
        if o.phase == Phase::Refunded {
            o.hold = false;
        }
        o.version += 1;
        add_escrowed(&env, -value);
        save(&env, &order, &o);
        let receipt = Receipt {
            value,
            expected_version,
            remaining: o.remaining(),
            version: o.version,
            phase: o.phase,
        };
        env.storage().persistent().set(&receipt_key, &receipt);
        extend(&env, &receipt_key);
        // A failed transfer aborts the invocation, rolling back every write above.
        TokenClient::new(&env, &cfg.sac).transfer(
            &env.current_contract_address(),
            &o.payer,
            &value,
        );
        Refunded {
            order,
            request,
            amount: value,
            remaining: receipt.remaining,
            version: o.version,
        }
        .publish(&env);
        Ok(receipt)
    }

    /// Merchant takes the remainder after `dispute_until` when no hold is
    /// active. Also closes fully refunded orders (remainder zero).
    pub fn release(env: Env, order: BytesN<32>, expected_version: u32) -> Result<(), Error> {
        let cfg = config(&env);
        cfg.merchant.require_auth();
        let mut o = load(&env, &order)?;
        if !matches!(o.phase, Phase::Paid | Phase::Partial | Phase::Refunded) {
            return Err(Error::WrongPhase);
        }
        check_version(&o, expected_version)?;
        if env.ledger().timestamp() <= o.dispute_until {
            return Err(Error::DisputeWindowActive);
        }
        if o.hold {
            return Err(Error::HoldActive);
        }
        let amount = o.remaining();
        o.released += amount;
        o.phase = Phase::Released;
        o.version += 1;
        add_escrowed(&env, -amount);
        save(&env, &order, &o);
        if amount > 0 {
            TokenClient::new(&env, &cfg.sac).transfer(
                &env.current_contract_address(),
                &cfg.merchant,
                &amount,
            );
        }
        Released {
            order,
            amount,
            version: o.version,
        }
        .publish(&env);
        Ok(())
    }

    /// Anyone may close an unpaid order once `pay_until` has passed.
    pub fn expire(env: Env, order: BytesN<32>) -> Result<(), Error> {
        let mut o = load(&env, &order)?;
        if o.phase != Phase::Open {
            return Err(Error::WrongPhase);
        }
        if env.ledger().timestamp() <= o.pay_until {
            return Err(Error::DeadlineNotReached);
        }
        o.phase = Phase::Expired;
        o.version += 1;
        save(&env, &order, &o);
        Expired {
            order,
            version: o.version,
        }
        .publish(&env);
        Ok(())
    }

    pub fn get_order(env: Env, order: BytesN<32>) -> Result<Order, Error> {
        load(&env, &order)
    }

    pub fn get_refund(env: Env, order: BytesN<32>, request: BytesN<32>) -> Option<Receipt> {
        env.storage()
            .persistent()
            .get(&Key::Receipt(order, request))
    }

    pub fn get_config(env: Env) -> Config {
        config(&env)
    }

    /// Token balance minus the balances owed to orders: funds that arrived
    /// by direct transfer instead of `pay`. Reported for review, never routed.
    pub fn get_unallocated(env: Env) -> i128 {
        let balance =
            TokenClient::new(&env, &config(&env).sac).balance(&env.current_contract_address());
        balance - escrowed(&env)
    }
}

fn config(env: &Env) -> Config {
    env.storage().instance().get(&Key::Config).unwrap()
}

fn escrowed(env: &Env) -> i128 {
    env.storage().instance().get(&Key::Escrowed).unwrap()
}

fn add_escrowed(env: &Env, delta: i128) {
    env.storage()
        .instance()
        .set(&Key::Escrowed, &(escrowed(env) + delta));
}

fn load(env: &Env, order: &BytesN<32>) -> Result<Order, Error> {
    env.storage()
        .persistent()
        .get(&Key::Order(order.clone()))
        .ok_or(Error::NotFound)
}

fn save(env: &Env, order: &BytesN<32>, o: &Order) {
    let key = Key::Order(order.clone());
    env.storage().persistent().set(&key, o);
    extend(env, &key);
}

fn extend(env: &Env, key: &Key) {
    env.storage()
        .persistent()
        .extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn check_version(o: &Order, expected: u32) -> Result<(), Error> {
    if o.version == expected {
        Ok(())
    } else {
        Err(Error::WrongVersion)
    }
}

#[cfg(test)]
mod test;
