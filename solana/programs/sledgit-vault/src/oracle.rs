//! A price check against Pyth, for pairs whose two tokens have a feed. The owner's policy fixes each token's price
//! account and feed, so the agent cannot choose which price is read. The account is read directly (no SDK): it must
//! be owned by Pyth's receiver program, be a fully verified `PriceUpdateV2`, and carry the policy's feed id.
use anchor_lang::prelude::*;

use crate::error::VaultError;
use crate::policy::{PriceFeed, Refusal};

pub const PYTH_RECEIVER: Pubkey = pubkey!("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
/// Pyth's price feed program. Its accounts (one per shard and feed) only ever move forward in time; an ordinary
/// price-update account can be rewritten or closed by whoever posted it, so the policy accepts only these.
pub const PYTH_PRICE_FEED_PROGRAM: Pubkey = pubkey!("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");

/// The price feed account for a shard and feed id.
pub fn feed_account(shard_id: u16, feed_id: &[u8; 32]) -> Pubkey {
    Pubkey::find_program_address(&[&shard_id.to_le_bytes(), feed_id], &PYTH_PRICE_FEED_PROGRAM).0
}
/// sha256("account:PriceUpdateV2")[..8]
const PRICE_UPDATE_DISCRIMINATOR: [u8; 8] = [34, 241, 35, 99, 157, 126, 244, 205];
// PriceUpdateV2 with `VerificationLevel::Full` (a one-byte tag, 1), checked against live mainnet accounts on
// 2 Dec 2026: discriminator 0..8, write authority 8..40, verification 40, then the price message.
const OFF_VERIFICATION: usize = 40;
const VERIFICATION_FULL: u8 = 1;
const OFF_FEED_ID: usize = 41;
const OFF_PRICE: usize = 73;
const OFF_CONF: usize = 81;
const OFF_EXPONENT: usize = 89;
const OFF_PUBLISH_TIME: usize = 93;
const MIN_LEN: usize = OFF_PUBLISH_TIME + 8;

pub const BPS: u128 = 10_000;
/// Largest power of ten the price maths will scale by; anything beyond is refused.
const MAX_SCALE: i32 = 30;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Price {
    pub price: i64,
    pub conf: u64,
    pub exponent: i32,
    pub publish_time: i64,
}

/// Read the policy's price account. A wrong account is an error (the request was malformed), never a refusal.
pub fn read(account: &AccountInfo, feed: &PriceFeed) -> Result<Price> {
    require_keys_eq!(*account.key, feed.account, VaultError::BadPriceAccount);
    require_keys_eq!(*account.owner, PYTH_RECEIVER, VaultError::BadPriceAccount);
    parse(&account.try_borrow_data()?, &feed.feed_id)
}

pub fn parse(d: &[u8], feed_id: &[u8; 32]) -> Result<Price> {
    require!(d.len() >= MIN_LEN && d[..8] == PRICE_UPDATE_DISCRIMINATOR, VaultError::BadPriceAccount);
    require!(d[OFF_VERIFICATION] == VERIFICATION_FULL, VaultError::BadPriceAccount);
    require!(d[OFF_FEED_ID..OFF_FEED_ID + 32] == feed_id[..], VaultError::BadPriceAccount);
    Ok(Price {
        price: i64::from_le_bytes(d[OFF_PRICE..OFF_PRICE + 8].try_into().unwrap()),
        conf: u64::from_le_bytes(d[OFF_CONF..OFF_CONF + 8].try_into().unwrap()),
        exponent: i32::from_le_bytes(d[OFF_EXPONENT..OFF_EXPONENT + 4].try_into().unwrap()),
        publish_time: i64::from_le_bytes(d[OFF_PUBLISH_TIME..OFF_PUBLISH_TIME + 8].try_into().unwrap()),
    })
}

/// A price the vault will act on: positive, recent, and with a confidence interval no wider than the policy allows.
pub fn usable(p: &Price, now: i64, max_age_s: u16, max_conf_bps: u16) -> core::result::Result<(), Refusal> {
    if p.price <= 0 { return Err(Refusal::OraclePrice); }
    if now.saturating_sub(p.publish_time) > max_age_s as i64 { return Err(Refusal::OracleStale); }
    // conf / price > max_conf_bps / 10_000
    if (p.conf as u128) * BPS > (p.price as u128) * (max_conf_bps as u128) { return Err(Refusal::OracleConf); }
    Ok(())
}

/// The least output the oracle allows for `amount_in`: the amount at the two feeds' prices, less `max_dev_bps`.
/// Amounts are in each mint's smallest unit. Anything that does not fit the arithmetic is refused, never guessed.
pub fn floor(amount_in: u64, p_in: &Price, dec_in: u8, p_out: &Price, dec_out: u8, max_dev_bps: u16) -> core::result::Result<u64, Refusal> {
    if p_in.price <= 0 || p_out.price <= 0 || max_dev_bps as u128 > BPS { return Err(Refusal::OraclePrice); }
    // out = in * (price_in * 10^exp_in) / (price_out * 10^exp_out) * 10^(dec_out - dec_in)
    let k = (p_in.exponent as i64) - (p_out.exponent as i64) + (dec_out as i64) - (dec_in as i64);
    if k.unsigned_abs() > MAX_SCALE as u64 { return Err(Refusal::OraclePrice); }
    let scale = 10u128.checked_pow(k.unsigned_abs() as u32).ok_or(Refusal::OraclePrice)?;
    let mut n = (amount_in as u128).checked_mul(p_in.price as u128).ok_or(Refusal::OraclePrice)?;
    let mut d = p_out.price as u128;
    if k >= 0 { n = n.checked_mul(scale).ok_or(Refusal::OraclePrice)?; } else { d = d.checked_mul(scale).ok_or(Refusal::OraclePrice)?; }
    let expected = n / d;
    let floor = expected.checked_mul(BPS - max_dev_bps as u128).ok_or(Refusal::OraclePrice)? / BPS;
    u64::try_from(floor).map_err(|_| Refusal::OraclePrice)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn px(price: i64, exponent: i32) -> Price { Price { price, conf: 0, exponent, publish_time: 1_000 } }

    fn account(tag: u8, feed: [u8; 32], p: &Price) -> Vec<u8> {
        let mut d = vec![0u8; 134];
        d[..8].copy_from_slice(&PRICE_UPDATE_DISCRIMINATOR);
        d[OFF_VERIFICATION] = tag;
        d[OFF_FEED_ID..OFF_FEED_ID + 32].copy_from_slice(&feed);
        d[OFF_PRICE..OFF_PRICE + 8].copy_from_slice(&p.price.to_le_bytes());
        d[OFF_CONF..OFF_CONF + 8].copy_from_slice(&p.conf.to_le_bytes());
        d[OFF_EXPONENT..OFF_EXPONENT + 4].copy_from_slice(&p.exponent.to_le_bytes());
        d[OFF_PUBLISH_TIME..OFF_PUBLISH_TIME + 8].copy_from_slice(&p.publish_time.to_le_bytes());
        d
    }

    #[test]
    fn parse_accepts_only_a_fully_verified_update_of_the_right_feed() {
        let p = Price { price: 7_230_760_692, conf: 1_952_031, exponent: -8, publish_time: 1_796_000_000 };
        assert_eq!(parse(&account(1, [7; 32], &p), &[7; 32]).unwrap(), p);
        assert!(parse(&account(0, [7; 32], &p), &[7; 32]).is_err(), "partly verified");
        assert!(parse(&account(1, [8; 32], &p), &[7; 32]).is_err(), "another feed");
        let mut bad = account(1, [7; 32], &p); bad[0] ^= 1;
        assert!(parse(&bad, &[7; 32]).is_err(), "another account type");
        assert!(parse(&account(1, [7; 32], &p)[..100], &[7; 32]).is_err(), "too short");
    }

    #[test]
    fn usable_checks_sign_age_and_confidence() {
        let p = Price { price: 10_000, conf: 100, exponent: -2, publish_time: 1_000 };
        assert_eq!(usable(&p, 1_060, 60, 100), Ok(()));
        assert_eq!(usable(&p, 1_061, 60, 100), Err(Refusal::OracleStale));
        assert_eq!(usable(&p, 900, 60, 100), Ok(()), "a publish time just ahead of the clock is not stale");
        assert_eq!(usable(&p, 1_000, 60, 99), Err(Refusal::OracleConf));
        assert_eq!(usable(&Price { price: 0, ..p }, 1_000, 60, 100), Err(Refusal::OraclePrice));
        assert_eq!(usable(&Price { price: -5, ..p }, 1_000, 60, 100), Err(Refusal::OraclePrice));
    }

    #[test]
    fn floor_converts_between_decimals_and_exponents() {
        // SOL at 72.30760692 (9 decimals) into USDC at 0.99980317 (6 decimals): 1 SOL -> 72.321842... USDC
        let (sol, usdc) = (px(7_230_760_692, -8), px(99_980_317, -8));
        assert_eq!(floor(1_000_000_000, &sol, 9, &usdc, 6, 0), Ok(72_321_842));
        assert_eq!(floor(1_000_000_000, &sol, 9, &usdc, 6, 100), Ok(71_598_623), "1% under");
        // and back: 72.321842 USDC -> just under 1 SOL
        let back = floor(72_321_842, &usdc, 6, &sol, 9, 0).unwrap();
        assert!(back <= 1_000_000_000 && back > 999_999_000, "{back}");
        // different exponents: a token at 0.00001234 with exponent -10 and 5 decimals
        let meme = px(123_400, -10);
        assert_eq!(floor(100_000 * 100_000, &meme, 5, &usdc, 6, 0), Ok(1_234_242), "100,000 tokens ~ 1.234 USDC");
    }

    #[test]
    fn floor_refuses_what_it_cannot_compute() {
        let (a, b) = (px(7_230_760_692, -8), px(99_980_317, -8));
        assert_eq!(floor(1, &px(0, -8), 9, &b, 6, 0), Err(Refusal::OraclePrice));
        assert_eq!(floor(1, &a, 9, &px(-1, -8), 6, 0), Err(Refusal::OraclePrice));
        assert_eq!(floor(1, &a, 9, &b, 6, 10_001), Err(Refusal::OraclePrice));
        assert_eq!(floor(1, &px(1, 40), 0, &px(1, 0), 0, 0), Err(Refusal::OraclePrice), "scale too large");
        assert_eq!(floor(u64::MAX, &px(i64::MAX, 0), 0, &px(1, 0), 30, 0), Err(Refusal::OraclePrice), "overflow");
        assert_eq!(floor(u64::MAX, &px(i64::MAX, 0), 0, &px(1, 0), 0, 0), Err(Refusal::OraclePrice), "does not fit u64");
        assert_eq!(floor(0, &a, 9, &b, 6, 0), Ok(0));
    }
}
