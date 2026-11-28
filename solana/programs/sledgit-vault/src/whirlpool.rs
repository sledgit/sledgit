//! The one venue in v0: an Orca Whirlpool, called directly (no aggregator). The pool is fixed per pair by the
//! owner's policy; Orca checks its own accounts (token vaults, tick arrays, oracle) and the vault measures what it
//! actually received from its own token balances.
use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::invoke_signed;

use crate::error::VaultError;

pub const WHIRLPOOL_PROGRAM: Pubkey = pubkey!("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc");
const WHIRLPOOL_DISCRIMINATOR: [u8; 8] = [63, 149, 209, 12, 225, 128, 99, 9];
const SWAP_DISCRIMINATOR: [u8; 8] = [248, 198, 158, 145, 225, 117, 135, 200];
pub const MIN_SQRT_PRICE: u128 = 4_295_048_016;
pub const MAX_SQRT_PRICE: u128 = 79_226_673_515_401_279_992_447_579_055;

// Byte offsets in the Whirlpool account (checked against the mainnet SOL/USDC pool, 28 Nov 2026).
const OFF_MINT_A: usize = 101;
const OFF_VAULT_A: usize = 133;
const OFF_MINT_B: usize = 181;
const OFF_VAULT_B: usize = 213;
const MIN_LEN: usize = OFF_VAULT_B + 32;

pub struct PoolMints {
    pub mint_a: Pubkey,
    pub vault_a: Pubkey,
    pub mint_b: Pubkey,
    pub vault_b: Pubkey,
}

fn key_at(d: &[u8], o: usize) -> Pubkey {
    Pubkey::new_from_array(d[o..o + 32].try_into().unwrap())
}

pub fn read_pool(pool: &AccountInfo) -> Result<PoolMints> {
    require_keys_eq!(*pool.owner, WHIRLPOOL_PROGRAM, VaultError::BadPool);
    let d = pool.try_borrow_data()?;
    require!(d.len() >= MIN_LEN && d[..8] == WHIRLPOOL_DISCRIMINATOR, VaultError::BadPool);
    Ok(PoolMints { mint_a: key_at(&d, OFF_MINT_A), vault_a: key_at(&d, OFF_VAULT_A), mint_b: key_at(&d, OFF_MINT_B), vault_b: key_at(&d, OFF_VAULT_B) })
}

pub struct SwapAccounts<'info> {
    pub token_program: AccountInfo<'info>,
    pub authority: AccountInfo<'info>,
    pub whirlpool: AccountInfo<'info>,
    pub owner_a: AccountInfo<'info>,
    pub vault_a: AccountInfo<'info>,
    pub owner_b: AccountInfo<'info>,
    pub vault_b: AccountInfo<'info>,
    pub tick_arrays: [AccountInfo<'info>; 3],
    pub oracle: AccountInfo<'info>,
    pub program: AccountInfo<'info>,
}

/// Exact-input swap. `min_out` is Orca's `other_amount_threshold`; the vault checks it again afterwards.
pub fn swap(a: &SwapAccounts, amount_in: u64, min_out: u64, a_to_b: bool, signer: &[&[&[u8]]]) -> Result<()> {
    require_keys_eq!(*a.program.key, WHIRLPOOL_PROGRAM, VaultError::BadPool);
    let limit = if a_to_b { MIN_SQRT_PRICE } else { MAX_SQRT_PRICE };
    let mut data = Vec::with_capacity(8 + 8 + 8 + 16 + 2);
    data.extend_from_slice(&SWAP_DISCRIMINATOR);
    data.extend_from_slice(&amount_in.to_le_bytes());
    data.extend_from_slice(&min_out.to_le_bytes());
    data.extend_from_slice(&limit.to_le_bytes());
    data.push(1); // amount_specified_is_input
    data.push(a_to_b as u8);
    let [t0, t1, t2] = &a.tick_arrays;
    let ix = Instruction {
        program_id: WHIRLPOOL_PROGRAM,
        accounts: vec![
            AccountMeta::new_readonly(*a.token_program.key, false),
            AccountMeta::new_readonly(*a.authority.key, true),
            AccountMeta::new(*a.whirlpool.key, false),
            AccountMeta::new(*a.owner_a.key, false),
            AccountMeta::new(*a.vault_a.key, false),
            AccountMeta::new(*a.owner_b.key, false),
            AccountMeta::new(*a.vault_b.key, false),
            AccountMeta::new(*t0.key, false),
            AccountMeta::new(*t1.key, false),
            AccountMeta::new(*t2.key, false),
            AccountMeta::new(*a.oracle.key, false),
        ],
        data,
    };
    let infos = [
        a.token_program.clone(), a.authority.clone(), a.whirlpool.clone(), a.owner_a.clone(), a.vault_a.clone(),
        a.owner_b.clone(), a.vault_b.clone(), t0.clone(), t1.clone(), t2.clone(), a.oracle.clone(), a.program.clone(),
    ];
    invoke_signed(&ix, &infos, signer)?;
    Ok(())
}
