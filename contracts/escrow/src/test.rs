//! Contract tests against the real Stellar Asset Contract, with payer and
//! merchant as classic G accounts holding trustlines, as on testnet.
//! Test names RR01-RR10 follow the RefundRoute test plan (spec B12).

use crate::{Error, Phase, RefundRoute, RefundRouteClient, Refunded};
use soroban_sdk::{
    testutils::{
        Address as _, Events as _, IssuerFlags, Ledger as _, MuxedAddress as _,
        StellarAssetContract,
    },
    token::{StellarAssetClient, TokenClient},
    xdr, Address, BytesN, Env, Event as _, MuxedAddress,
};
extern crate std;
use std::rc::Rc;

const PRICE: i128 = 100;
const PAY_UNTIL: u64 = 1_000;
const DISPUTE_UNTIL: u64 = 2_000;

#[test]
fn cancellation_locks_only_reviewed_event_and_preserves_refunds() {
    let fixture = T::new();
    let client = fixture.c();
    let event = soroban_sdk::symbol_short!("festival");
    let other = soroban_sdk::symbol_short!("concert");
    for (index, name) in [(1, &event), (2, &event), (3, &other)] {
        client.open_ticket(
            name,
            &fixture.id(index),
            &fixture.payer,
            &PRICE,
            &PAY_UNTIL,
            &DISPUTE_UNTIL,
        );
    }
    let pay = |index| {
        client.try_pay(
            &fixture.id(index),
            &PRICE,
            &fixture.sac.address(),
            &DISPUTE_UNTIL,
        )
    };
    assert!(pay(1).is_ok());
    assert_eq!(client.try_cancel(&event, &1), Err(Ok(Error::WrongVersion)));
    client.cancel(&event, &2);
    assert_eq!(pay(2), Err(Ok(Error::Cancelled)));
    assert!(pay(3).is_ok());
    fixture.at(DISPUTE_UNTIL + 1);
    assert_eq!(
        client.try_release(&fixture.id(1), &1),
        Err(Ok(Error::Cancelled))
    );
    client.release(&fixture.id(3), &1);
    client.refund(&fixture.id(1), &fixture.id(4), &PRICE, &1);
    let page = client.event_page(&event, &1);
    assert!(page.cancelled);
    assert_eq!(page.count, 2);
    assert_eq!(page.tickets.len(), 1);
    assert_eq!(page.tickets.first().unwrap().0, fixture.id(2));
}

#[test]
fn frozen_payout_has_a_finite_grace_period() {
    let fixture = T::new();
    let order = fixture.paid_order(1);
    fixture.c().flag(&order, &1);
    fixture.at(DISPUTE_UNTIL + super::GRACE);
    assert_eq!(
        fixture.c().try_release(&order, &2),
        Err(Ok(Error::HoldActive))
    );
    fixture.at(DISPUTE_UNTIL + super::GRACE + 1);
    fixture.c().release(&order, &2);
    assert!(!fixture.c().get_order(&order).hold);
}

struct T {
    env: Env,
    sac: StellarAssetContract,
    merchant: Address,
    payer: Address,
    escrow: Address,
}

impl T {
    fn new() -> Self {
        let env = Env::default();
        env.mock_all_auths();
        let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
        let merchant = account(&env, &sac);
        let payer = account(&env, &sac);
        let escrow = env.register(RefundRoute, (merchant.clone(), sac.address()));
        StellarAssetClient::new(&env, &sac.address()).mint(&payer, &1_000);
        T {
            env,
            sac,
            merchant,
            payer,
            escrow,
        }
    }

    fn c(&self) -> RefundRouteClient<'_> {
        RefundRouteClient::new(&self.env, &self.escrow)
    }

    fn token(&self) -> TokenClient<'_> {
        TokenClient::new(&self.env, &self.sac.address())
    }

    fn id(&self, n: u8) -> BytesN<32> {
        BytesN::from_array(&self.env, &[n; 32])
    }

    /// Opens order `n` for the payer and pays it: version 1, phase Paid.
    fn paid_order(&self, n: u8) -> BytesN<32> {
        let o = self.id(n);
        self.c()
            .open(&o, &self.payer, &PRICE, &PAY_UNTIL, &DISPUTE_UNTIL);
        self.c()
            .pay(&o, &PRICE, &self.sac.address(), &DISPUTE_UNTIL);
        o
    }

    fn at(&self, timestamp: u64) {
        self.env.ledger().with_mut(|l| l.timestamp = timestamp);
    }
}

/// A classic account with an authorized trustline for the asset.
fn account(env: &Env, sac: &StellarAssetContract) -> Address {
    let address = MuxedAddress::generate(env).address();
    let xdr::ScAddress::Account(account_id) = xdr::ScAddress::from(&address) else {
        unreachable!()
    };
    let asset = match sac.asset() {
        xdr::Asset::CreditAlphanum4(a) => xdr::TrustLineAsset::CreditAlphanum4(a),
        xdr::Asset::CreditAlphanum12(a) => xdr::TrustLineAsset::CreditAlphanum12(a),
        xdr::Asset::Native => xdr::TrustLineAsset::Native,
    };
    let entries = [
        (
            xdr::LedgerKey::Account(xdr::LedgerKeyAccount {
                account_id: account_id.clone(),
            }),
            xdr::LedgerEntryData::Account(xdr::AccountEntry {
                account_id: account_id.clone(),
                balance: 0,
                flags: 0,
                home_domain: Default::default(),
                inflation_dest: None,
                num_sub_entries: 0,
                seq_num: xdr::SequenceNumber(0),
                thresholds: xdr::Thresholds([1; 4]),
                signers: Default::default(),
                ext: xdr::AccountEntryExt::V0,
            }),
        ),
        (
            xdr::LedgerKey::Trustline(xdr::LedgerKeyTrustLine {
                account_id: account_id.clone(),
                asset: asset.clone(),
            }),
            xdr::LedgerEntryData::Trustline(xdr::TrustLineEntry {
                account_id,
                asset,
                balance: 0,
                limit: i64::MAX,
                flags: xdr::TrustLineFlags::AuthorizedFlag as u32,
                ext: xdr::TrustLineEntryExt::V0,
            }),
        ),
    ];
    for (key, data) in entries {
        let entry = xdr::LedgerEntry {
            data,
            last_modified_ledger_seq: 0,
            ext: xdr::LedgerEntryExt::V0,
        };
        env.host()
            .add_ledger_entry(&Rc::new(key), &Rc::new(entry), None)
            .unwrap();
    }
    address
}

/// Addresses whose signature `call` needed (top-level authorizations only).
fn signers(t: &T, call: impl FnOnce()) -> std::vec::Vec<&Address> {
    call();
    let auths = t.env.auths();
    [&t.merchant, &t.payer]
        .into_iter()
        .filter(|a| auths.iter().any(|(who, _)| who == *a))
        .collect()
}

#[test]
fn rr01_pay_once() {
    let t = T::new();
    let o = t.paid_order(7);
    assert_eq!(t.token().balance(&t.escrow), PRICE);
    assert_eq!(t.token().balance(&t.payer), 900);
    assert_eq!(
        t.c().try_pay(&o, &PRICE, &t.sac.address(), &DISPUTE_UNTIL),
        Err(Ok(Error::WrongPhase))
    );
    assert_eq!(t.token().balance(&t.escrow), PRICE);
    let order = t.c().get_order(&o);
    assert_eq!(
        (order.paid, order.version, order.phase),
        (PRICE, 1, Phase::Paid)
    );
}

#[test]
fn rr02_pay_rejects_terms_that_differ_from_the_order() {
    let t = T::new();
    let o = t.id(7);
    t.c().open(&o, &t.payer, &PRICE, &PAY_UNTIL, &DISPUTE_UNTIL);
    let sac = t.sac.address();
    assert_eq!(
        t.c().try_pay(&o, &90, &sac, &DISPUTE_UNTIL),
        Err(Ok(Error::WrongParameter))
    );
    assert_eq!(
        t.c().try_pay(&o, &PRICE, &t.escrow, &DISPUTE_UNTIL),
        Err(Ok(Error::WrongParameter))
    );
    assert_eq!(
        t.c().try_pay(&o, &PRICE, &sac, &2_500),
        Err(Ok(Error::WrongParameter))
    );
    assert_eq!(t.token().balance(&t.escrow), 0);
}

#[test]
fn rr03_refund_70_reject_50_refund_30() {
    let t = T::new();
    let o = t.paid_order(7);
    let r1 = t.c().refund(&o, &t.id(1), &70, &1);
    assert_eq!(
        (r1.remaining, r1.phase, r1.version),
        (30, Phase::Partial, 2)
    );
    assert_eq!(
        t.c().try_refund(&o, &t.id(2), &50, &2),
        Err(Ok(Error::OverLimit))
    );
    let r3 = t.c().refund(&o, &t.id(3), &30, &2);
    assert_eq!(
        (r3.remaining, r3.phase, r3.version),
        (0, Phase::Refunded, 3)
    );
    assert_eq!(t.token().balance(&t.payer), 1_000);
    assert_eq!(t.token().balance(&t.escrow), 0);
    // The merchant cannot take anything afterwards; release only closes it.
    t.at(DISPUTE_UNTIL + 1);
    t.c().release(&o, &3);
    let order = t.c().get_order(&o);
    assert_eq!((order.phase, order.released), (Phase::Released, 0));
    assert_eq!(t.token().balance(&t.merchant), 0);
}

#[test]
fn rr04_replayed_request_returns_receipt_without_second_transfer() {
    let t = T::new();
    let o = t.paid_order(7);
    let r1 = t.c().refund(&o, &t.id(1), &70, &1);
    assert_eq!(t.c().refund(&o, &t.id(1), &70, &1), r1);
    assert_eq!(t.c().get_refund(&o, &t.id(1)), Some(r1));
    assert_eq!(t.c().get_order(&o).refunded, 70);
    assert_eq!(t.token().balance(&t.payer), 970);
    assert_eq!(
        t.c().try_refund(&o, &t.id(1), &30, &1),
        Err(Ok(Error::IntentMismatch))
    );
    assert_eq!(
        t.c().try_refund(&o, &t.id(1), &70, &2),
        Err(Ok(Error::IntentMismatch))
    );
}

#[test]
fn rr05_two_approvals_from_the_same_version_apply_once() {
    let t = T::new();
    let o = t.paid_order(7);
    t.c().refund(&o, &t.id(1), &70, &1);
    assert_eq!(
        t.c().try_refund(&o, &t.id(2), &50, &1),
        Err(Ok(Error::WrongVersion))
    );
    // After re-reading v2 the limit is 30; 50 is not silently reduced.
    assert_eq!(
        t.c().try_refund(&o, &t.id(2), &50, &2),
        Err(Ok(Error::OverLimit))
    );
    assert_eq!(t.c().get_order(&o).refunded, 70);
}

#[test]
fn rr06_failed_transfer_changes_nothing() {
    let t = T::new();
    let o = t.paid_order(7);
    t.sac.issuer().set_flag(IssuerFlags::RevocableFlag);
    StellarAssetClient::new(&t.env, &t.sac.address()).set_authorized(&t.payer, &false);
    assert!(t.c().try_refund(&o, &t.id(1), &70, &1).is_err());
    let order = t.c().get_order(&o);
    assert_eq!(
        (order.refunded, order.version, order.phase),
        (0, 1, Phase::Paid)
    );
    assert_eq!(t.c().get_refund(&o, &t.id(1)), None);
    assert_eq!(t.token().balance(&t.escrow), PRICE);
    assert_eq!(t.c().get_unallocated(), 0);
}

#[test]
fn rr07_hold_blocks_release_but_not_refunds() {
    let t = T::new();
    let o = t.paid_order(7);
    t.c().flag(&o, &1);
    assert_eq!(t.c().try_flag(&o, &2), Err(Ok(Error::WrongPhase)));
    t.at(DISPUTE_UNTIL + 1);
    assert_eq!(t.c().try_release(&o, &2), Err(Ok(Error::HoldActive)));
    assert_eq!(t.c().refund(&o, &t.id(1), &70, &2).remaining, 30);
    assert_eq!(
        t.c().try_clear_hold(&o, &3, &99),
        Err(Ok(Error::WrongParameter))
    );
    t.c().clear_hold(&o, &3, &30);
    t.c().release(&o, &4);
    let order = t.c().get_order(&o);
    assert_eq!(
        (order.phase, order.released, order.hold),
        (Phase::Released, 30, false)
    );
    assert_eq!(t.token().balance(&t.merchant), 30);
}

#[test]
fn rr07_flag_closes_with_the_dispute_window() {
    let t = T::new();
    let o = t.paid_order(7);
    t.at(DISPUTE_UNTIL + 1);
    assert_eq!(t.c().try_flag(&o, &1), Err(Ok(Error::DeadlinePassed)));
}

#[test]
fn rr07_full_refund_ends_the_hold() {
    let t = T::new();
    let o = t.paid_order(7);
    t.c().flag(&o, &1);
    t.c().refund(&o, &t.id(1), &PRICE, &2);
    assert!(!t.c().get_order(&o).hold);
}

#[test]
fn rr10_direct_transfer_is_unallocated_and_credits_no_order() {
    let t = T::new();
    let o = t.id(7);
    t.c().open(&o, &t.payer, &PRICE, &PAY_UNTIL, &DISPUTE_UNTIL);
    t.token().transfer(&t.payer, &t.escrow, &50);
    assert_eq!(t.c().get_unallocated(), 50);
    assert_eq!(
        t.c().try_refund(&o, &t.id(1), &50, &0),
        Err(Ok(Error::WrongPhase))
    );
    assert_eq!(t.c().get_order(&o).paid, 0);
    t.c().pay(&o, &PRICE, &t.sac.address(), &DISPUTE_UNTIL);
    assert_eq!(t.c().get_unallocated(), 50);
}

#[test]
fn each_action_requires_exactly_its_owner() {
    let t = T::new();
    let o = t.id(7);
    let c = t.c();
    assert_eq!(
        signers(&t, || c.open(
            &o,
            &t.payer,
            &PRICE,
            &PAY_UNTIL,
            &DISPUTE_UNTIL
        )),
        [&t.merchant]
    );
    assert_eq!(
        signers(&t, || c.pay(&o, &PRICE, &t.sac.address(), &DISPUTE_UNTIL)),
        [&t.payer]
    );
    assert_eq!(signers(&t, || c.flag(&o, &1)), [&t.payer]);
    assert_eq!(signers(&t, || c.clear_hold(&o, &2, &PRICE)), [&t.payer]);
    assert_eq!(
        signers(&t, || {
            c.refund(&o, &t.id(1), &70, &3);
        }),
        [&t.merchant]
    );
    t.at(DISPUTE_UNTIL + 1);
    assert_eq!(signers(&t, || c.release(&o, &4)), [&t.merchant]);
}

#[test]
fn unsigned_calls_are_rejected() {
    let t = T::new();
    let o = t.paid_order(7);
    t.env.set_auths(&[]);
    assert!(t.c().try_refund(&o, &t.id(1), &70, &1).is_err());
    assert!(t.c().try_flag(&o, &1).is_err());
    t.at(DISPUTE_UNTIL + 1);
    assert!(t.c().try_release(&o, &1).is_err());
    assert_eq!(t.token().balance(&t.escrow), PRICE);
}

#[test]
fn refund_emits_event() {
    let t = T::new();
    let o = t.paid_order(7);
    t.c().refund(&o, &t.id(1), &70, &1);
    let event = Refunded {
        order: o,
        request: t.id(1),
        amount: 70,
        remaining: 30,
        version: 2,
    };
    let ours = t.env.events().all().filter_by_contract(&t.escrow);
    assert_eq!(ours.events().last(), Some(&event.to_xdr(&t.env, &t.escrow)));
}

#[test]
fn release_waits_for_the_dispute_deadline() {
    let t = T::new();
    let o = t.paid_order(7);
    t.at(DISPUTE_UNTIL);
    assert_eq!(
        t.c().try_release(&o, &1),
        Err(Ok(Error::DisputeWindowActive))
    );
    t.at(DISPUTE_UNTIL + 1);
    t.c().release(&o, &1);
    assert_eq!(t.token().balance(&t.merchant), PRICE);
    assert_eq!(
        t.c().try_refund(&o, &t.id(1), &1, &2),
        Err(Ok(Error::WrongPhase))
    );
}

#[test]
fn expire_only_after_pay_deadline() {
    let t = T::new();
    let o = t.id(7);
    t.c().open(&o, &t.payer, &PRICE, &PAY_UNTIL, &DISPUTE_UNTIL);
    assert_eq!(t.c().try_expire(&o), Err(Ok(Error::DeadlineNotReached)));
    t.at(PAY_UNTIL + 1);
    assert_eq!(
        t.c().try_pay(&o, &PRICE, &t.sac.address(), &DISPUTE_UNTIL),
        Err(Ok(Error::DeadlinePassed))
    );
    t.c().expire(&o);
    assert_eq!(t.c().get_order(&o).phase, Phase::Expired);
    assert_eq!(
        t.c().try_pay(&o, &PRICE, &t.sac.address(), &DISPUTE_UNTIL),
        Err(Ok(Error::WrongPhase))
    );
}

#[test]
fn open_validates_terms() {
    let t = T::new();
    let o = t.id(7);
    let c = t.c();
    assert_eq!(
        c.try_open(&o, &t.payer, &0, &PAY_UNTIL, &DISPUTE_UNTIL),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        c.try_open(&o, &t.payer, &PRICE, &PAY_UNTIL, &PAY_UNTIL),
        Err(Ok(Error::DisputeDeadlineTooSoon))
    );
    t.at(PAY_UNTIL);
    assert_eq!(
        c.try_open(&o, &t.payer, &PRICE, &PAY_UNTIL, &DISPUTE_UNTIL),
        Err(Ok(Error::DeadlinePassed))
    );
    t.at(0);
    c.open(&o, &t.payer, &PRICE, &PAY_UNTIL, &DISPUTE_UNTIL);
    assert_eq!(
        c.try_open(&o, &t.payer, &PRICE, &PAY_UNTIL, &DISPUTE_UNTIL),
        Err(Ok(Error::AlreadyExists))
    );
}

#[test]
fn open_rejects_contract_payers() {
    let t = T::new();
    let vault = Address::generate(&t.env);
    assert_eq!(
        t.c()
            .try_open(&t.id(7), &vault, &PRICE, &PAY_UNTIL, &DISPUTE_UNTIL),
        Err(Ok(Error::UnsupportedPayer))
    );
}

#[test]
fn get_order_unknown_is_not_found() {
    let t = T::new();
    assert_eq!(t.c().try_get_order(&t.id(9)), Err(Ok(Error::NotFound)));
    assert_eq!(t.c().get_config().merchant, t.merchant);
}
