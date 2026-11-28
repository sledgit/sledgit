//! Sledgit vault for Solana.
//!
//! Funds sit in token accounts owned by the vault PDA. The agent key may only ask for swaps (and record holds);
//! each request is checked against the owner's policy and then executed in the same transaction on the Orca
//! Whirlpool the policy fixes for that pair. The vault measures what it received from its own balances, so the
//! output is known exactly. Only the owner withdraws, and only to its own token accounts. Every decision (trade,
//! refusal, hold) is an event carrying the agent's receipt hash; the public record is built from these.
//!
//! Policy changes wait a 24 h timelock, so the record always shows new rules before they apply. On mainnet the
//! program is meant to be deployed immutable (no upgrade authority), so the code cannot change either.
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

pub mod error;
pub mod policy;
pub mod whirlpool;

use error::VaultError;
pub use policy::{Pair, Policy, Refusal, TokenLimit, Usage, HOUR_S, TIMELOCK_S};

declare_id!("AfVgXnXhBR1n8XqtrxjLkuzZHvioJZJfBYjRAiwmQmw2");

pub const VAULT_SEED: &[u8] = b"vault";
pub const TOKEN_SEED: &[u8] = b"token";
pub const MAX_NOTE: usize = 280;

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
        v.open_token_accounts = 0;
        emit!(VaultCreated { vault: v.key(), owner, agent, policy });
        Ok(())
    }

    /// A token account owned by the vault, one per mint in the policy. The owner pays its rent.
    pub fn open_token_account(ctx: Context<OpenTokenAccount>) -> Result<()> {
        let v = &ctx.accounts.vault;
        let mint = ctx.accounts.mint.key();
        let known = v.policy.limit(&mint).is_some() || v.pending.as_ref().is_some_and(|p| p.policy.limit(&mint).is_some());
        require!(known, VaultError::UnknownToken);
        let v = &mut ctx.accounts.vault;
        v.open_token_accounts = v.open_token_accounts.checked_add(1).ok_or(VaultError::Overflow)?;
        Ok(())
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
        let v = &mut ctx.accounts.vault;
        v.open_token_accounts = v.open_token_accounts.checked_sub(1).ok_or(VaultError::Overflow)?;
        Ok(())
    }

    /// Close the vault once every token account is closed (so nothing can be stranded); its rent goes to the owner.
    pub fn close_vault(ctx: Context<CloseVault>) -> Result<()> {
        require!(ctx.accounts.vault.open_token_accounts == 0, VaultError::NotEmpty);
        emit!(VaultClosed { vault: ctx.accounts.vault.key() });
        Ok(())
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
        emit!(Deposited { vault: v.key(), mint, amount });
        Ok(())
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
        emit!(Withdrawn { vault: v.key(), mint: ctx.accounts.vault_token.mint, amount });
        Ok(())
    }

    /// The owner or the agent may freeze; only the owner unfreezes.
    pub fn freeze(ctx: Context<Freeze>) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        let who = ctx.accounts.signer.key();
        require!(who == v.owner || who == v.agent, VaultError::NotOwnerOrAgent);
        v.frozen = true;
        emit!(Frozen { vault: v.key(), by: who });
        Ok(())
    }

    pub fn unfreeze(ctx: Context<OwnerOnly>) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        v.frozen = false;
        emit!(Unfrozen { vault: v.key() });
        Ok(())
    }

    pub fn set_agent(ctx: Context<OwnerOnly>, agent: Pubkey) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        require!(agent != v.owner && agent != v.key() && v.proposed_owner != Some(agent), VaultError::SameKey);
        emit!(AgentSet { vault: v.key(), old: v.agent, new: agent });
        v.agent = agent;
        Ok(())
    }

    /// Two-step ownership transfer: the new owner must accept.
    pub fn propose_owner(ctx: Context<OwnerOnly>, owner: Pubkey) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        require!(owner != v.agent && owner != v.key(), VaultError::SameKey);
        v.proposed_owner = Some(owner);
        emit!(OwnerProposed { vault: v.key(), owner });
        Ok(())
    }

    pub fn accept_owner(ctx: Context<AcceptOwner>) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        let who = ctx.accounts.new_owner.key();
        require!(v.proposed_owner == Some(who), VaultError::NotProposedOwner);
        require!(who != v.agent, VaultError::SameKey);
        emit!(OwnerSet { vault: v.key(), old: v.owner, new: who });
        v.owner = who;
        v.proposed_owner = None;
        Ok(())
    }

    /// New rules apply only after the timelock, so the record always shows them in advance.
    pub fn propose_policy(ctx: Context<OwnerOnly>, policy: Policy) -> Result<()> {
        policy.validate()?;
        let v = &mut ctx.accounts.vault;
        let applies_at = Clock::get()?.unix_timestamp.checked_add(TIMELOCK_S).ok_or(VaultError::Overflow)?;
        emit!(PolicyProposed { vault: v.key(), policy: policy.clone(), applies_at, replaced: v.pending.is_some() });
        v.pending = Some(Pending { policy, applies_at });
        Ok(())
    }

    /// Anyone may apply a proposed policy once its timelock has passed.
    pub fn apply_policy(ctx: Context<ApplyPolicy>) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        let p = v.pending.take().ok_or(VaultError::NoPendingPolicy)?;
        require!(Clock::get()?.unix_timestamp >= p.applies_at, VaultError::Timelock);
        v.usage.retain(&p.policy);
        emit!(PolicyApplied { vault: v.key(), policy: p.policy.clone() });
        v.policy = p.policy;
        Ok(())
    }

    pub fn cancel_policy(ctx: Context<OwnerOnly>) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        require!(v.pending.take().is_some(), VaultError::NoPendingPolicy);
        emit!(PolicyCancelled { vault: v.key() });
        Ok(())
    }

    /// The agent records a decision not to trade, with a short fixed note (e.g. "hold"). It moves nothing.
    pub fn log_skip(ctx: Context<AgentOnly>, receipt_hash: [u8; 32], note: String) -> Result<()> {
        require!(note.len() <= MAX_NOTE, VaultError::NoteTooLong);
        let v = &mut ctx.accounts.vault;
        let seq = v.next_seq()?;
        emit!(HoldLogged { vault: v.key(), seq, receipt_hash, note });
        Ok(())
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
        let (pair, threshold) = match checked {
            Ok(x) => x,
            Err(reason) => {
                let seq = vault.next_seq()?;
                emit!(TradeRefused { vault: vault.key(), seq, receipt_hash, reason, mint_in, mint_out, amount_in, min_out });
                return Ok(());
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

        let vault = &mut ctx.accounts.vault;
        vault.usage.add(&mint_in, spent)?;
        vault.usage.trades = vault.usage.trades.checked_add(1).ok_or(VaultError::Overflow)?;
        let seq = vault.next_seq()?;
        emit!(TradeExecuted {
            vault: vault.key(), seq, receipt_hash, pool: pair.pool, mint_in, mint_out,
            amount_in: spent, amount_out: got, min_out, band_floor: pair.band_floor(amount_in).unwrap_or(0),
        });
        Ok(())
    }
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
    /// Token accounts opened and not yet closed; the vault can close only at 0.
    pub open_token_accounts: u8,
}

impl Vault {
    fn next_seq(&mut self) -> Result<u64> {
        self.seq = self.seq.checked_add(1).ok_or(VaultError::Overflow)?;
        Ok(self.seq)
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq, InitSpace)]
pub struct Pending {
    pub policy: Policy,
    pub applies_at: i64,
}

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

#[derive(Accounts)]
pub struct CloseVault<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner @ VaultError::NotOwner, close = owner)]
    pub vault: Box<Account<'info, Vault>>,
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    pub owner: Signer<'info>,
    #[account(has_one = owner @ VaultError::NotOwner)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, token::authority = owner, token::mint = vault_token.mint)]
    pub from: Account<'info, TokenAccount>,
    #[account(mut, seeds = [TOKEN_SEED, vault.key().as_ref(), vault_token.mint.as_ref()], bump)]
    pub vault_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    pub owner: Signer<'info>,
    #[account(has_one = owner @ VaultError::NotOwner)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [TOKEN_SEED, vault.key().as_ref(), vault_token.mint.as_ref()], bump)]
    pub vault_token: Account<'info, TokenAccount>,
    #[account(mut, token::authority = owner, token::mint = vault_token.mint)]
    pub to: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Freeze<'info> {
    pub signer: Signer<'info>,
    #[account(mut)]
    pub vault: Box<Account<'info, Vault>>,
}

#[derive(Accounts)]
pub struct OwnerOnly<'info> {
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner @ VaultError::NotOwner)]
    pub vault: Box<Account<'info, Vault>>,
}

#[derive(Accounts)]
pub struct AcceptOwner<'info> {
    pub new_owner: Signer<'info>,
    #[account(mut)]
    pub vault: Box<Account<'info, Vault>>,
}

#[derive(Accounts)]
pub struct ApplyPolicy<'info> {
    #[account(mut)]
    pub vault: Box<Account<'info, Vault>>,
}

#[derive(Accounts)]
pub struct AgentOnly<'info> {
    pub agent: Signer<'info>,
    #[account(mut, has_one = agent @ VaultError::NotAgent)]
    pub vault: Box<Account<'info, Vault>>,
}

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
}

#[event]
pub struct VaultCreated { pub vault: Pubkey, pub owner: Pubkey, pub agent: Pubkey, pub policy: Policy }
#[event]
pub struct VaultClosed { pub vault: Pubkey }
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
}
