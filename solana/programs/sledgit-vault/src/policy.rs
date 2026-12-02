//! Rules and usage accounting. Pure functions, unit-tested here; the program calls them.
use anchor_lang::prelude::*;

use crate::error::VaultError;

pub const MAX_TOKENS: usize = 4;
pub const MAX_PAIRS: usize = 8;
pub const MAX_TRADES_PER_HOUR: u8 = 12;
/// Hour buckets kept per token: the current clock hour and the 24 before it, so the window is never under 24 hours.
pub const WINDOW_HOURS: usize = 25;
pub const HOUR_S: i64 = 3_600;
pub const TIMELOCK_S: i64 = 24 * HOUR_S;
pub const MAX_DEV_BPS: u16 = 1_000;
pub const MAX_ORACLE_AGE_S: u16 = 300;
pub const MAX_ORACLE_CONF_BPS: u16 = 200;
/// A proposed policy can be applied for this long after its timelock ends; after that it must be proposed again.
pub const APPLY_WINDOW_S: i64 = 24 * HOUR_S;

/// Per-token limits, in the mint's smallest unit. The day cap covers the current clock hour and the 24 before it.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq, InitSpace)]
pub struct TokenLimit {
    pub mint: Pubkey,
    pub max_per_trade: u64,
    pub max_per_day: u64,
    /// Most the owner may hold in the vault after a deposit (0 = no deposits of this token).
    pub deposit_cap: u64,
    /// The token's Pyth price, if it has one. Needed by any pair that sets `max_dev_bps`.
    pub price_feed: Option<PriceFeed>,
}

/// Where a token's USD price is read: Pyth's price feed account for a shard and feed id. `account` must be that
/// account's address (checked when the policy is set), so it cannot be an account someone else can rewrite.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq, InitSpace)]
pub struct PriceFeed {
    pub account: Pubkey,
    pub feed_id: [u8; 32],
    pub shard_id: u16,
}

/// One allowed direction of trade. The owner fixes the pool that prices it and the worst accepted price,
/// so a request is never priced off a pool or a price the agent chose.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq, InitSpace)]
pub struct Pair {
    pub mint_in: Pubkey,
    pub mint_out: Pubkey,
    /// An Orca Whirlpool holding exactly these two mints.
    pub pool: Pubkey,
    /// Worst accepted price, in smallest units: amount_out >= ceil(amount_in * min_price_num / min_price_den).
    pub min_price_num: u64,
    pub min_price_den: u64,
    /// How far below the two tokens' Pyth prices a fill may land, in basis points (0 = no price check for this
    /// pair; then only the fixed band above applies).
    pub max_dev_bps: u16,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq, InitSpace)]
pub struct Policy {
    #[max_len(MAX_TOKENS)]
    pub tokens: Vec<TokenLimit>,
    #[max_len(MAX_PAIRS)]
    pub pairs: Vec<Pair>,
    pub max_trades_per_hour: u8,
    /// Whether the agent key may freeze the vault. Off, a hostile agent cannot stop trading for the owner.
    pub agent_can_freeze: bool,
    /// For pairs with a price check: the oldest price accepted, in seconds, and the widest confidence interval
    /// accepted, in basis points of the price.
    pub oracle_max_age_s: u16,
    pub oracle_max_conf_bps: u16,
}

impl Policy {
    pub fn validate(&self) -> Result<()> {
        require!(self.tokens.len() <= MAX_TOKENS && self.pairs.len() <= MAX_PAIRS, VaultError::PolicyTooLarge);
        require!(self.max_trades_per_hour <= MAX_TRADES_PER_HOUR, VaultError::BadPolicy);
        for (i, t) in self.tokens.iter().enumerate() {
            require!(t.mint != Pubkey::default(), VaultError::BadPolicy);
            require!(t.max_per_trade <= t.max_per_day, VaultError::BadPolicy);
            require!(self.tokens[..i].iter().all(|u| u.mint != t.mint), VaultError::BadPolicy);
            if let Some(f) = &t.price_feed {
                require_keys_eq!(f.account, crate::oracle::feed_account(f.shard_id, &f.feed_id), VaultError::BadPolicy);
                let other = |u: &TokenLimit| u.price_feed.as_ref().is_some_and(|g| g.account == f.account || g.feed_id == f.feed_id);
                require!(!self.tokens[..i].iter().any(other), VaultError::BadPolicy);
            }
        }
        for (i, p) in self.pairs.iter().enumerate() {
            require!(p.mint_in != p.mint_out, VaultError::BadPolicy);
            require!(p.min_price_den > 0 && p.min_price_num > 0, VaultError::BadPolicy);
            require!(self.limit(&p.mint_in).is_some() && self.limit(&p.mint_out).is_some(), VaultError::BadPolicy);
            require!(self.pairs[..i].iter().all(|q| (q.mint_in, q.mint_out) != (p.mint_in, p.mint_out)), VaultError::BadPolicy);
            if p.max_dev_bps > 0 {
                require!(p.max_dev_bps <= MAX_DEV_BPS, VaultError::BadPolicy);
                require!(self.feed(&p.mint_in).is_some() && self.feed(&p.mint_out).is_some(), VaultError::BadPolicy);
                require!((1..=MAX_ORACLE_AGE_S).contains(&self.oracle_max_age_s), VaultError::BadPolicy);
                require!((1..=MAX_ORACLE_CONF_BPS).contains(&self.oracle_max_conf_bps), VaultError::BadPolicy);
            }
        }
        Ok(())
    }

    pub fn limit(&self, mint: &Pubkey) -> Option<&TokenLimit> {
        self.tokens.iter().find(|t| &t.mint == mint)
    }

    pub fn feed(&self, mint: &Pubkey) -> Option<&PriceFeed> {
        self.limit(mint).and_then(|t| t.price_feed.as_ref())
    }

    pub fn pair(&self, mint_in: &Pubkey, mint_out: &Pubkey) -> Option<&Pair> {
        self.pairs.iter().find(|p| &p.mint_in == mint_in && &p.mint_out == mint_out)
    }
}

impl Pair {
    /// Smallest output the band allows for `amount_in`, rounded up. None if it overflows u64.
    pub fn band_floor(&self, amount_in: u64) -> Option<u64> {
        let n = (amount_in as u128).checked_mul(self.min_price_num as u128)?;
        let d = self.min_price_den as u128;
        u64::try_from(n.div_ceil(d)).ok()
    }
}

/// Spending per token in hour buckets (bucket = hour % 25): the current clock hour and the 24 before it. Also the
/// trades started in the current clock hour.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, Default, PartialEq, Eq, InitSpace)]
pub struct Usage {
    pub hour: i64,
    pub mints: [Pubkey; MAX_TOKENS],
    pub spent: [[u64; WINDOW_HOURS]; MAX_TOKENS],
    pub trades: u32,
}

impl Usage {
    /// Clear the buckets that fell out of the window and start the hour's trade count again.
    pub fn roll_to(&mut self, now_hour: i64) {
        if now_hour <= self.hour { return; }
        let gap = now_hour - self.hour;
        for b in self.spent.iter_mut() {
            if gap >= WINDOW_HOURS as i64 { *b = [0; WINDOW_HOURS]; }
            else { for h in self.hour + 1..=now_hour { b[(h.rem_euclid(WINDOW_HOURS as i64)) as usize] = 0; } }
        }
        self.hour = now_hour;
        self.trades = 0;
    }

    fn slot(&self, mint: &Pubkey) -> Option<usize> {
        self.mints.iter().position(|m| m == mint)
    }

    pub fn spent_24h(&self, mint: &Pubkey) -> u64 {
        self.slot(mint).map(|i| self.spent[i].iter().fold(0u64, |a, x| a.saturating_add(*x))).unwrap_or(0)
    }

    pub fn add(&mut self, mint: &Pubkey, amount: u64) -> Result<()> {
        let i = match self.slot(mint) {
            Some(i) => i,
            None => {
                let i = self.slot(&Pubkey::default()).ok_or(VaultError::UsageFull)?;
                self.mints[i] = *mint;
                i
            }
        };
        let h = (self.hour.rem_euclid(WINDOW_HOURS as i64)) as usize;
        self.spent[i][h] = self.spent[i][h].checked_add(amount).ok_or(VaultError::Overflow)?;
        Ok(())
    }

    /// Keep usage only for the mints of a new policy, so a later policy can't reuse a stale slot.
    pub fn retain(&mut self, policy: &Policy) {
        for i in 0..MAX_TOKENS {
            if self.mints[i] != Pubkey::default() && policy.limit(&self.mints[i]).is_none() {
                self.mints[i] = Pubkey::default();
                self.spent[i] = [0; WINDOW_HOURS];
            }
        }
    }
}

/// Why a request was refused. Refusals are recorded as events, not errors, so the record shows them.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    Frozen,
    UnknownPair,
    TradeCap,
    DayCap,
    RateLimit,
    Band,
    ZeroAmount,
    /// The price is older than the policy allows.
    OracleStale,
    /// The price's confidence interval is wider than the policy allows.
    OracleConf,
    /// The price is not positive, or the amount cannot be priced without overflow.
    OraclePrice,
}

/// The checks that turn a request into a trade or a refusal; no side effects.
pub fn check_request(
    policy: &Policy,
    usage: &Usage,
    frozen: bool,
    mint_in: &Pubkey,
    mint_out: &Pubkey,
    amount_in: u64,
    min_out: u64,
) -> core::result::Result<(Pair, u64), Refusal> {
    if frozen { return Err(Refusal::Frozen); }
    if amount_in == 0 { return Err(Refusal::ZeroAmount); }
    let pair = policy.pair(mint_in, mint_out).ok_or(Refusal::UnknownPair)?.clone();
    let limit = policy.limit(mint_in).ok_or(Refusal::UnknownPair)?;
    if amount_in > limit.max_per_trade { return Err(Refusal::TradeCap); }
    if usage.spent_24h(mint_in).saturating_add(amount_in) > limit.max_per_day { return Err(Refusal::DayCap); }
    if usage.trades >= policy.max_trades_per_hour as u32 { return Err(Refusal::RateLimit); }
    let floor = pair.band_floor(amount_in).ok_or(Refusal::Band)?;
    Ok((pair, floor.max(min_out)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn k(n: u8) -> Pubkey { Pubkey::new_from_array([n; 32]) }

    fn policy() -> Policy {
        Policy {
            tokens: vec![
                TokenLimit { mint: k(1), max_per_trade: 100, max_per_day: 250, deposit_cap: 1_000, price_feed: None },
                TokenLimit { mint: k(2), max_per_trade: 10_000, max_per_day: 20_000, deposit_cap: 0, price_feed: None },
            ],
            pairs: vec![Pair { mint_in: k(1), mint_out: k(2), pool: k(9), min_price_num: 70, min_price_den: 1, max_dev_bps: 0 }],
            max_trades_per_hour: 2,
            agent_can_freeze: false,
            oracle_max_age_s: 0,
            oracle_max_conf_bps: 0,
        }
    }

    #[test]
    fn validate_rejects_bad_rules() {
        assert!(policy().validate().is_ok());
        let mut p = policy(); p.tokens[0].max_per_trade = 300; assert!(p.validate().is_err());
        let mut p = policy(); p.pairs[0].min_price_den = 0; assert!(p.validate().is_err());
        let mut p = policy(); p.pairs[0].mint_out = k(3); assert!(p.validate().is_err());
        let mut p = policy(); p.pairs.push(p.pairs[0].clone()); assert!(p.validate().is_err());
        let mut p = policy(); p.tokens.push(p.tokens[0].clone()); assert!(p.validate().is_err());
        let mut p = policy(); p.max_trades_per_hour = 13; assert!(p.validate().is_err());
    }

    #[test]
    fn a_price_check_needs_feeds_for_both_tokens_and_sane_limits() {
        let feed = |n| Some(PriceFeed { account: crate::oracle::feed_account(0, &[n; 32]), feed_id: [n; 32], shard_id: 0 });
        let with = || {
            let mut p = policy();
            p.tokens[0].price_feed = feed(20);
            p.tokens[1].price_feed = feed(21);
            p.pairs[0].max_dev_bps = 100;
            p.oracle_max_age_s = 60;
            p.oracle_max_conf_bps = 100;
            p
        };
        assert!(with().validate().is_ok());
        let mut p = with(); p.tokens[1].price_feed = None; assert!(p.validate().is_err(), "one token has no feed");
        let mut p = with(); p.pairs[0].max_dev_bps = 1_001; assert!(p.validate().is_err());
        let mut p = with(); p.oracle_max_age_s = 0; assert!(p.validate().is_err());
        let mut p = with(); p.oracle_max_age_s = 301; assert!(p.validate().is_err());
        let mut p = with(); p.oracle_max_conf_bps = 0; assert!(p.validate().is_err());
        let mut p = with(); p.oracle_max_conf_bps = 201; assert!(p.validate().is_err());
        let mut p = with(); p.tokens[0].price_feed = Some(PriceFeed { account: k(20), feed_id: [20; 32], shard_id: 0 });
        assert!(p.validate().is_err(), "an account that is not Pyth's feed account for that shard and feed");
        let mut p = with(); p.tokens[0].price_feed.as_mut().unwrap().shard_id = 1; assert!(p.validate().is_err(), "another shard's address");
        let mut p = with(); p.tokens[1].price_feed = feed(20); assert!(p.validate().is_err(), "two tokens on one feed");
        let mut p = policy(); p.tokens[0].price_feed = feed(20); assert!(p.validate().is_ok(), "a feed without a price check is allowed");
    }

    #[test]
    fn band_floor_rounds_up_and_overflow_is_none() {
        let p = Pair { mint_in: k(1), mint_out: k(2), pool: k(9), min_price_num: 7, min_price_den: 2, max_dev_bps: 0 };
        assert_eq!(p.band_floor(3), Some(11)); // 10.5 -> 11
        let big = Pair { min_price_num: u64::MAX, min_price_den: 1, ..p };
        assert_eq!(big.band_floor(2), None);
    }

    #[test]
    fn caps_rate_and_band() {
        let p = policy();
        let mut u = Usage::default();
        assert_eq!(check_request(&p, &u, true, &k(1), &k(2), 1, 0).unwrap_err(), Refusal::Frozen);
        assert_eq!(check_request(&p, &u, false, &k(2), &k(1), 1, 0).unwrap_err(), Refusal::UnknownPair);
        assert_eq!(check_request(&p, &u, false, &k(1), &k(2), 0, 0).unwrap_err(), Refusal::ZeroAmount);
        assert_eq!(check_request(&p, &u, false, &k(1), &k(2), 101, 0).unwrap_err(), Refusal::TradeCap);
        let (_, th) = check_request(&p, &u, false, &k(1), &k(2), 100, 0).unwrap();
        assert_eq!(th, 7_000, "threshold is at least the band floor");
        let (_, th) = check_request(&p, &u, false, &k(1), &k(2), 100, 9_000).unwrap();
        assert_eq!(th, 9_000, "or the agent's own min_out if higher");
        u.add(&k(1), 200).unwrap();
        assert_eq!(check_request(&p, &u, false, &k(1), &k(2), 60, 0).unwrap_err(), Refusal::DayCap);
        u.trades = 2;
        assert_eq!(check_request(&p, &u, false, &k(1), &k(2), 10, 0).unwrap_err(), Refusal::RateLimit);
    }

    #[test]
    fn usage_rolls_over_24_hours() {
        let mut u = Usage { hour: 100, ..Default::default() };
        u.add(&k(1), 50).unwrap();
        u.trades = 3;
        u.roll_to(101);
        assert_eq!(u.trades, 0);
        u.add(&k(1), 20).unwrap();
        assert_eq!(u.spent_24h(&k(1)), 70);
        u.roll_to(124); // 24 hours after hour 100: still counted
        assert_eq!(u.spent_24h(&k(1)), 70);
        u.roll_to(125); // hour 100 falls out, hour 101 is still in
        assert_eq!(u.spent_24h(&k(1)), 20);
        u.roll_to(200);
        assert_eq!(u.spent_24h(&k(1)), 0);
        // The full cap at the end of one hour cannot be spent again 23 hours and a second later.
        let mut w = Usage { hour: 300, ..Default::default() };
        w.add(&k(1), 250).unwrap();
        w.roll_to(324);
        assert_eq!(check_request(&policy(), &w, false, &k(1), &k(2), 1, 0).unwrap_err(), Refusal::DayCap);
        w.roll_to(325);
        assert!(check_request(&policy(), &w, false, &k(1), &k(2), 100, 0).is_ok());
        u.roll_to(150); // time never goes back
        assert_eq!(u.hour, 200);
    }

    #[test]
    fn usage_slots_fill_and_retain_frees_them() {
        let mut u = Usage::default();
        for n in 1..=4 { u.add(&k(n), 1).unwrap(); }
        assert!(u.add(&k(5), 1).is_err());
        u.retain(&policy()); // keeps k(1), k(2)
        assert_eq!(u.spent_24h(&k(3)), 0);
        assert!(u.add(&k(5), 1).is_ok());
        assert_eq!(u.spent_24h(&k(1)), 1);
    }
}
