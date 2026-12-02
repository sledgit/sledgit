//! Sledgit vault for Solana.
//!
//! Funds sit in token accounts owned by the vault PDA. The agent key may only ask for swaps (and record holds);
//! each request is checked against the owner's policy and then executed in the same transaction on the Orca
//! Whirlpool the policy fixes for that pair. The vault measures what it received from its own balances, so the
//! output is known exactly. Only the owner withdraws, and only to its own token accounts. Every decision (trade,
//! refusal, hold) is an event carrying the agent's receipt hash; the public record is built from these.
//!
//! Every event is also folded into a running hash kept in the vault (`record_head`, `records`), so a reader who
//! was shown an incomplete log can tell: the events it has will not hash to the head on chain.
//!
//! Policy changes wait a 24 h timelock, so the record always shows new rules before they apply. A vault is never
//! closed, so its address and its record cannot start again.
use anchor_lang::prelude::*;
use anchor_lang::solana_program::{instruction::{AccountMeta, Instruction}, log::sol_log_data, program::invoke_signed, program_option::COption};
use solana_sha256_hasher::hashv;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

pub mod error;
pub mod oracle;
pub mod policy;
pub mod whirlpool;

use error::VaultError;
pub use policy::{Pair, Policy, PriceFeed, Refusal, TokenLimit, Usage, APPLY_WINDOW_S, HOUR_S, TIMELOCK_S};

declare_id!("AfVgXnXhBR1n8XqtrxjLkuzZHvioJZJfBYjRAiwmQmw2");

pub const VAULT_SEED: &[u8] = b"vault";
pub const TOKEN_SEED: &[u8] = b"token";
pub const MAX_NOTE: usize = 280;

/// Record an event from an instruction: `record!(ctx, Event { .. })`.
macro_rules! record {
    ($ctx:expr, $event:expr) => {{
        let event = $event;
        let authority = $ctx.accounts.event_authority.to_account_info();
        $ctx.accounts.vault.record(event, &authority, $ctx.bumps.event_authority)
    }};
}

#[program]
pub mod sledgit_vault {
    use super::*;

    pub fn initialize(ctx: Context<Initialize>, vault_id: u64, agent: Pubkey, policy: Policy) -> Result<()> {
        policy.validate()?;
        let v = &mut ctx.accounts.vault;
        let owner = ctx.accounts.creator.key();
        require!(agent != owner && agent != v.key(), VaultError::SameKey);
        v.creator = owner;
        v.vault_id = vault_id;
        v.bump = ctx.bumps.vault;
        v.owner = owner;
        v.proposed_owner = None;
        v.agent = agent;
        v.frozen = false;
        v.seq = 0;
        v.policy = policy.clone();
        v.pending = None;
        v.usage = Usage::default();
        v.records = 0;
        v.record_head = [0; 32];
        let vault = v.key();
        record!(ctx, VaultCreated { vault, owner, agent, policy })
    }

    /// A token account owned by the vault, one per mint in the policy. The owner pays its rent.
    pub fn open_token_account(ctx: Context<OpenTokenAccount>) -> Result<()> {
        let v = &ctx.accounts.vault;
        let mint = ctx.accounts.mint.key();
        let known = v.policy.limit(&mint).is_some() || v.pending.as_ref().is_some_and(|p| p.policy.limit(&mint).is_some());
        require!(known, VaultError::UnknownToken);
        let vault = v.key();
        record!(ctx, TokenAccountOpened { vault, mint })
    }

    /// Close an empty token account of the vault; its rent goes to the owner.
    pub fn close_token_account(ctx: Context<CloseTokenAccount>) -> Result<()> {
        require!(ctx.accounts.vault_token.amount == 0, VaultError::NotEmpty);
        let v = &ctx.accounts.vault;
        let seeds: &[&[u8]] = &[VAULT_SEED, v.creator.as_ref(), &v.vault_id.to_le_bytes(), &[v.bump]];
        token::close_account(CpiContext::new_with_signer(ctx.accounts.token_program.to_account_info(), token::CloseAccount {
            account: ctx.accounts.vault_token.to_account_info(),
            destination: ctx.accounts.owner.to_account_info(),
            authority: v.to_account_info(),
        }, &[seeds]))?;
        let (vault, mint) = (v.key(), ctx.accounts.vault_token.mint);
        record!(ctx, TokenAccountClosed { vault, mint })
    }

    pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
        let v = &ctx.accounts.vault;
        let mint = ctx.accounts.vault_token.mint;
        let limit = v.policy.limit(&mint).ok_or(VaultError::UnknownToken)?;
        let after = ctx.accounts.vault_token.amount.checked_add(amount).ok_or(VaultError::Overflow)?;
        require!(after <= limit.deposit_cap, VaultError::DepositCap);
        token::transfer(
            CpiContext::new(ctx.accounts.token_program.to_account_info(), Transfer {
                from: ctx.accounts.from.to_account_info(),
                to: ctx.accounts.vault_token.to_account_info(),
                authority: ctx.accounts.owner.to_account_info(),
            }),
            amount,
        )?;
        let vault = v.key();
        record!(ctx, Deposited { vault, mint, amount })
    }

    /// Owner only, to a token account the owner controls. Works while frozen.
    pub fn withdraw(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
        let v = &ctx.accounts.vault;
        let seeds: &[&[u8]] = &[VAULT_SEED, v.creator.as_ref(), &v.vault_id.to_le_bytes(), &[v.bump]];
        token::transfer(
            CpiContext::new_with_signer(ctx.accounts.token_program.to_account_info(), Transfer {
                from: ctx.accounts.vault_token.to_account_info(),
                to: ctx.accounts.to.to_account_info(),
                authority: v.to_account_info(),
            }, &[seeds]),
            amount,
        )?;
        let (vault, mint) = (v.key(), ctx.accounts.vault_token.mint);
        record!(ctx, Withdrawn { vault, mint, amount })
    }

    /// The owner may freeze, and the agent too if the policy says so; only the owner unfreezes.
    pub fn freeze(ctx: Context<Freeze>) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        let who = ctx.accounts.signer.key();
        require!(who == v.owner || (who == v.agent && v.policy.agent_can_freeze), VaultError::NotOwnerOrAgent);
        v.frozen = true;
        let vault = v.key();
        record!(ctx, Frozen { vault, by: who })
    }

    pub fn unfreeze(ctx: Context<OwnerOnly>) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        v.frozen = false;
        let vault = v.key();
        record!(ctx, Unfrozen { vault })
    }

    pub fn set_agent(ctx: Context<OwnerOnly>, agent: Pubkey) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        require!(agent != v.owner && agent != v.key() && v.proposed_owner != Some(agent), VaultError::SameKey);
        let (vault, old) = (v.key(), v.agent);
        v.agent = agent;
        record!(ctx, AgentSet { vault, old, new: agent })
    }

    /// Two-step ownership transfer: the new owner must accept.
    pub fn propose_owner(ctx: Context<OwnerOnly>, owner: Pubkey) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        require!(owner != v.agent && owner != v.key(), VaultError::SameKey);
        v.proposed_owner = Some(owner);
        let vault = v.key();
        record!(ctx, OwnerProposed { vault, owner })
    }

    pub fn accept_owner(ctx: Context<AcceptOwner>) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        let who = ctx.accounts.new_owner.key();
        require!(v.proposed_owner == Some(who), VaultError::NotProposedOwner);
        require!(who != v.agent, VaultError::SameKey);
        let (vault, old) = (v.key(), v.owner);
        v.owner = who;
        v.proposed_owner = None;
        // A policy the previous owner proposed does not carry over to the new one.
        let dropped = v.pending.take().is_some();
        record!(ctx, OwnerSet { vault, old, new: who })?;
        if dropped { record!(ctx, PolicyCancelled { vault })?; }
        Ok(())
    }

    /// New rules apply only after the timelock, so the record always shows them in advance.
    pub fn propose_policy(ctx: Context<OwnerOnly>, policy: Policy) -> Result<()> {
        policy.validate()?;
        let v = &mut ctx.accounts.vault;
        let applies_at = Clock::get()?.unix_timestamp.checked_add(TIMELOCK_S).ok_or(VaultError::Overflow)?;
        let (vault, replaced) = (v.key(), v.pending.is_some());
        v.pending = Some(Pending { policy: policy.clone(), applies_at });
        record!(ctx, PolicyProposed { vault, policy, applies_at, replaced })
    }

    /// Anyone may apply a proposed policy once its timelock has passed, for the 24 hours after that. A proposal left
    /// longer cannot be applied (so it cannot be sprung later); the owner proposes it again.
    pub fn apply_policy(ctx: Context<ApplyPolicy>) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        let now = Clock::get()?.unix_timestamp;
        let p = v.pending.take().ok_or(VaultError::NoPendingPolicy)?;
        require!(now >= p.applies_at, VaultError::Timelock);
        require!(now < p.applies_at.saturating_add(APPLY_WINDOW_S), VaultError::PolicyExpired);
        v.usage.retain(&p.policy);
        let vault = v.key();
        v.policy = p.policy.clone();
        record!(ctx, PolicyApplied { vault, policy: p.policy })
    }

    pub fn cancel_policy(ctx: Context<OwnerOnly>) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        require!(v.pending.take().is_some(), VaultError::NoPendingPolicy);
        let vault = v.key();
        record!(ctx, PolicyCancelled { vault })
    }

    /// The agent records a decision not to trade, with a short fixed note (e.g. "hold"). It moves nothing.
    pub fn log_skip(ctx: Context<AgentOnly>, receipt_hash: [u8; 32], note: String) -> Result<()> {
        require!(note.len() <= MAX_NOTE, VaultError::NoteTooLong);
        let v = &mut ctx.accounts.vault;
        let (vault, seq) = (v.key(), v.next_seq()?);
        record!(ctx, HoldLogged { vault, seq, receipt_hash, note })
    }

    /// The agent asks to sell exactly `amount_in` of the input token for at least `min_out` of the output token.
    /// A request that breaks the policy is recorded as a refusal (an event) and moves nothing.
    pub fn request_swap(ctx: Context<RequestSwap>, amount_in: u64, min_out: u64, receipt_hash: [u8; 32]) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let a = &ctx.accounts;
        let mint_in = a.vault_token_in.mint;
        let mint_out = a.vault_token_out.mint;
        require_keys_neq!(mint_in, mint_out, VaultError::BadTokenAccount);

        let vault = &mut ctx.accounts.vault;
        vault.usage.roll_to(now.div_euclid(HOUR_S));
        let checked = policy::check_request(&vault.policy, &vault.usage, vault.frozen, &mint_in, &mint_out, amount_in, min_out);
        // For a pair with a price check, the fill must also be within the policy's distance of the Pyth prices.
        let checked = match checked {
            Ok((pair, threshold)) if pair.max_dev_bps > 0 => match oracle_floor(&ctx.accounts, &pair, amount_in, now)? {
                Ok(floor) => Ok((pair, threshold.max(floor), floor)),
                Err(reason) => Err(reason),
            },
            Ok((pair, threshold)) => Ok((pair, threshold, 0)),
            Err(reason) => Err(reason),
        };
        let vault = &mut ctx.accounts.vault;
        let (pair, threshold, oracle_floor) = match checked {
            Ok(x) => x,
            Err(reason) => {
                let (key, seq) = (vault.key(), vault.next_seq()?);
                return record!(ctx, TradeRefused { vault: key, seq, receipt_hash, reason, mint_in, mint_out, amount_in, min_out });
            }
        };

        let a = &ctx.accounts;
        require_keys_eq!(a.whirlpool.key(), pair.pool, VaultError::BadPool);
        let pool = whirlpool::read_pool(&a.whirlpool)?;
        let a_to_b = if pool.mint_a == mint_in && pool.mint_b == mint_out { true }
            else if pool.mint_b == mint_in && pool.mint_a == mint_out { false }
            else { return err!(VaultError::PoolMints) };
        require_keys_eq!(a.pool_vault_a.key(), pool.vault_a, VaultError::BadPool);
        require_keys_eq!(a.pool_vault_b.key(), pool.vault_b, VaultError::BadPool);

        let (owner_a, owner_b) = if a_to_b { (&a.vault_token_in, &a.vault_token_out) } else { (&a.vault_token_out, &a.vault_token_in) };
        let before_in = a.vault_token_in.amount;
        let before_out = a.vault_token_out.amount;
        let v = &a.vault;
        let seeds: &[&[u8]] = &[VAULT_SEED, v.creator.as_ref(), &v.vault_id.to_le_bytes(), &[v.bump]];
        whirlpool::swap(&whirlpool::SwapAccounts {
            token_program: a.token_program.to_account_info(),
            authority: v.to_account_info(),
            whirlpool: a.whirlpool.to_account_info(),
            owner_a: owner_a.to_account_info(),
            vault_a: a.pool_vault_a.to_account_info(),
            owner_b: owner_b.to_account_info(),
            vault_b: a.pool_vault_b.to_account_info(),
            tick_arrays: [a.tick_array_0.to_account_info(), a.tick_array_1.to_account_info(), a.tick_array_2.to_account_info()],
            oracle: a.oracle.to_account_info(),
            program: a.whirlpool_program.to_account_info(),
        }, amount_in, threshold, a_to_b, &[seeds])?;

        ctx.accounts.vault_token_in.reload()?;
        ctx.accounts.vault_token_out.reload()?;
        let spent = before_in.checked_sub(ctx.accounts.vault_token_in.amount).ok_or(VaultError::Overspent)?;
        let got = ctx.accounts.vault_token_out.amount.checked_sub(before_out).ok_or(VaultError::Underfilled)?;
        require!(spent <= amount_in, VaultError::Overspent);
        require!(got >= threshold, VaultError::Underfilled);
        // The vault's signature went to the venue for this call. Nothing may be left behind on its accounts.
        let vault_key = ctx.accounts.vault.key();
        for t in [&ctx.accounts.vault_token_in, &ctx.accounts.vault_token_out] {
            require!(t.owner == vault_key && t.delegate == COption::None && t.close_authority == COption::None, VaultError::TokenAccountChanged);
        }

        let vault = &mut ctx.accounts.vault;
        vault.usage.add(&mint_in, spent)?;
        vault.usage.trades = vault.usage.trades.checked_add(1).ok_or(VaultError::Overflow)?;
        let seq = vault.next_seq()?;
        record!(ctx, TradeExecuted {
            vault: vault_key, seq, receipt_hash, pool: pair.pool, mint_in, mint_out,
            amount_in: spent, amount_out: got, min_out, band_floor: pair.band_floor(amount_in).unwrap_or(0), oracle_floor,
        })
    }
}

/// The least output Pyth's prices allow for this request, or the reason the prices cannot be used.
fn oracle_floor(a: &RequestSwap, pair: &Pair, amount_in: u64, now: i64) -> Result<core::result::Result<u64, Refusal>> {
    let policy = &a.vault.policy;
    let feed_in = policy.feed(&pair.mint_in).ok_or(VaultError::BadPolicy)?;
    let feed_out = policy.feed(&pair.mint_out).ok_or(VaultError::BadPolicy)?;
    let p_in = oracle::read(a.price_in.as_ref().ok_or(VaultError::BadPriceAccount)?, feed_in)?;
    let p_out = oracle::read(a.price_out.as_ref().ok_or(VaultError::BadPriceAccount)?, feed_out)?;
    for p in [&p_in, &p_out] {
        if let Err(reason) = oracle::usable(p, now, policy.oracle_max_age_s, policy.oracle_max_conf_bps) { return Ok(Err(reason)); }
    }
    Ok(oracle::floor(amount_in, &p_in, a.mint_in.decimals, &p_out, a.mint_out.decimals, pair.max_dev_bps))
}

#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub creator: Pubkey,
    pub vault_id: u64,
    pub bump: u8,
    pub owner: Pubkey,
    pub proposed_owner: Option<Pubkey>,
    pub agent: Pubkey,
    pub frozen: bool,
    /// One number per decision (trade, refusal, hold), in order.
    pub seq: u64,
    pub policy: Policy,
    pub pending: Option<Pending>,
    pub usage: Usage,
    /// Events recorded so far, and their running hash:
    /// head = sha256(previous head, number of this event as u64 LE, the event's bytes as logged).
    pub records: u64,
    pub record_head: [u8; 32],
}

impl Vault {
    fn next_seq(&mut self) -> Result<u64> {
        self.seq = self.seq.checked_add(1).ok_or(VaultError::Overflow)?;
        Ok(self.seq)
    }

    /// Fold an event into the running hash and publish it twice: as a call from the program to itself, whose data
    /// stays in the transaction's inner instructions whatever happens to the log, and as a log line for convenience.
    /// Only this program can sign as the event authority, so no one else can produce such a call.
    fn record<E: anchor_lang::Event>(&mut self, e: E, event_authority: &AccountInfo, bump: u8) -> Result<()> {
        let data = e.data();
        self.records = self.records.checked_add(1).ok_or(VaultError::Overflow)?;
        self.record_head = hashv(&[&self.record_head[..], &self.records.to_le_bytes()[..], &data[..]]).to_bytes();
        sol_log_data(&[&data]);
        let ix = Instruction {
            program_id: crate::ID,
            accounts: vec![AccountMeta::new_readonly(*event_authority.key, true)],
            data: [anchor_lang::event::EVENT_IX_TAG_LE, &data[..]].concat(),
        };
        invoke_signed(&ix, &[event_authority.clone()], &[&[b"__event_authority", &[bump]]])?;
        Ok(())
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq, InitSpace)]
pub struct Pending {
    pub policy: Policy,
    pub applies_at: i64,
}

#[event_cpi]
#[derive(Accounts)]
#[instruction(vault_id: u64)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(init, payer = creator, space = 8 + Vault::INIT_SPACE,
        seeds = [VAULT_SEED, creator.key().as_ref(), &vault_id.to_le_bytes()], bump)]
    pub vault: Box<Account<'info, Vault>>,
    pub system_program: Program<'info, System>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct OpenTokenAccount<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner @ VaultError::NotOwner)]
    pub vault: Box<Account<'info, Vault>>,
    pub mint: Account<'info, Mint>,
    #[account(init, payer = owner, seeds = [TOKEN_SEED, vault.key().as_ref(), mint.key().as_ref()], bump,
        token::mint = mint, token::authority = vault)]
    pub vault_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct CloseTokenAccount<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner @ VaultError::NotOwner)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [TOKEN_SEED, vault.key().as_ref(), vault_token.mint.as_ref()], bump)]
    pub vault_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct Deposit<'info> {
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner @ VaultError::NotOwner)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, token::authority = owner, token::mint = vault_token.mint)]
    pub from: Account<'info, TokenAccount>,
    #[account(mut, seeds = [TOKEN_SEED, vault.key().as_ref(), vault_token.mint.as_ref()], bump)]
    pub vault_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct Withdraw<'info> {
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner @ VaultError::NotOwner)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [TOKEN_SEED, vault.key().as_ref(), vault_token.mint.as_ref()], bump)]
    pub vault_token: Account<'info, TokenAccount>,
    #[account(mut, token::authority = owner, token::mint = vault_token.mint)]
    pub to: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct Freeze<'info> {
    pub signer: Signer<'info>,
    #[account(mut)]
    pub vault: Box<Account<'info, Vault>>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct OwnerOnly<'info> {
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner @ VaultError::NotOwner)]
    pub vault: Box<Account<'info, Vault>>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct AcceptOwner<'info> {
    pub new_owner: Signer<'info>,
    #[account(mut)]
    pub vault: Box<Account<'info, Vault>>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct ApplyPolicy<'info> {
    #[account(mut)]
    pub vault: Box<Account<'info, Vault>>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct AgentOnly<'info> {
    pub agent: Signer<'info>,
    #[account(mut, has_one = agent @ VaultError::NotAgent)]
    pub vault: Box<Account<'info, Vault>>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct RequestSwap<'info> {
    pub agent: Signer<'info>,
    #[account(mut, has_one = agent @ VaultError::NotAgent)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [TOKEN_SEED, vault.key().as_ref(), vault_token_in.mint.as_ref()], bump)]
    pub vault_token_in: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [TOKEN_SEED, vault.key().as_ref(), vault_token_out.mint.as_ref()], bump)]
    pub vault_token_out: Box<Account<'info, TokenAccount>>,
    /// CHECK: must equal the pair's pool in the policy; owner and layout checked in `whirlpool::read_pool`.
    #[account(mut)]
    pub whirlpool: UncheckedAccount<'info>,
    /// CHECK: must equal the pool's token vault A; Orca checks it too.
    #[account(mut)]
    pub pool_vault_a: UncheckedAccount<'info>,
    /// CHECK: must equal the pool's token vault B; Orca checks it too.
    #[account(mut)]
    pub pool_vault_b: UncheckedAccount<'info>,
    /// CHECK: Orca checks its tick arrays.
    #[account(mut)]
    pub tick_array_0: UncheckedAccount<'info>,
    /// CHECK: Orca checks its tick arrays.
    #[account(mut)]
    pub tick_array_1: UncheckedAccount<'info>,
    /// CHECK: Orca checks its tick arrays.
    #[account(mut)]
    pub tick_array_2: UncheckedAccount<'info>,
    /// CHECK: Orca checks its oracle PDA.
    #[account(mut)]
    pub oracle: UncheckedAccount<'info>,
    /// CHECK: fixed program ID.
    #[account(address = whirlpool::WHIRLPOOL_PROGRAM)]
    pub whirlpool_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    /// The two mints, for their decimals.
    #[account(address = vault_token_in.mint @ VaultError::BadTokenAccount)]
    pub mint_in: Box<Account<'info, Mint>>,
    #[account(address = vault_token_out.mint @ VaultError::BadTokenAccount)]
    pub mint_out: Box<Account<'info, Mint>>,
    /// CHECK: the input token's Pyth price account; address, owner and contents checked in `oracle::read`.
    /// Only needed for a pair with a price check.
    pub price_in: Option<UncheckedAccount<'info>>,
    /// CHECK: the output token's Pyth price account, checked the same way.
    pub price_out: Option<UncheckedAccount<'info>>,
}

#[event]
pub struct VaultCreated { pub vault: Pubkey, pub owner: Pubkey, pub agent: Pubkey, pub policy: Policy }
#[event]
pub struct TokenAccountOpened { pub vault: Pubkey, pub mint: Pubkey }
#[event]
pub struct TokenAccountClosed { pub vault: Pubkey, pub mint: Pubkey }
#[event]
pub struct Deposited { pub vault: Pubkey, pub mint: Pubkey, pub amount: u64 }
#[event]
pub struct Withdrawn { pub vault: Pubkey, pub mint: Pubkey, pub amount: u64 }
#[event]
pub struct Frozen { pub vault: Pubkey, pub by: Pubkey }
#[event]
pub struct Unfrozen { pub vault: Pubkey }
#[event]
pub struct AgentSet { pub vault: Pubkey, pub old: Pubkey, pub new: Pubkey }
#[event]
pub struct OwnerProposed { pub vault: Pubkey, pub owner: Pubkey }
#[event]
pub struct OwnerSet { pub vault: Pubkey, pub old: Pubkey, pub new: Pubkey }
#[event]
pub struct PolicyProposed { pub vault: Pubkey, pub policy: Policy, pub applies_at: i64, pub replaced: bool }
#[event]
pub struct PolicyApplied { pub vault: Pubkey, pub policy: Policy }
#[event]
pub struct PolicyCancelled { pub vault: Pubkey }
#[event]
pub struct HoldLogged { pub vault: Pubkey, pub seq: u64, pub receipt_hash: [u8; 32], pub note: String }
#[event]
pub struct TradeRefused {
    pub vault: Pubkey, pub seq: u64, pub receipt_hash: [u8; 32], pub reason: Refusal,
    pub mint_in: Pubkey, pub mint_out: Pubkey, pub amount_in: u64, pub min_out: u64,
}
#[event]
pub struct TradeExecuted {
    pub vault: Pubkey, pub seq: u64, pub receipt_hash: [u8; 32], pub pool: Pubkey, pub mint_in: Pubkey, pub mint_out: Pubkey,
    pub amount_in: u64, pub amount_out: u64, pub min_out: u64, pub band_floor: u64,
    /// The least output the Pyth prices allowed (0 when the pair has no price check).
    pub oracle_floor: u64,
}
