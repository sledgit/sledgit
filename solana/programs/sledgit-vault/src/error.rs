use anchor_lang::prelude::*;

#[error_code]
pub enum VaultError {
    #[msg("owner only")]
    NotOwner,
    #[msg("agent only")]
    NotAgent,
    #[msg("owner or agent only")]
    NotOwnerOrAgent,
    #[msg("owner and agent must be separate keys")]
    SameKey,
    #[msg("policy has too many tokens or pairs")]
    PolicyTooLarge,
    #[msg("policy is invalid")]
    BadPolicy,
    #[msg("no pending policy")]
    NoPendingPolicy,
    #[msg("timelock not over")]
    Timelock,
    #[msg("not the proposed owner")]
    NotProposedOwner,
    #[msg("token not in the policy")]
    UnknownToken,
    #[msg("deposit over the cap")]
    DepositCap,
    #[msg("pool account is not the policy's Orca Whirlpool")]
    BadPool,
    #[msg("pool does not hold the pair's mints")]
    PoolMints,
    #[msg("vault token accounts do not match the pair")]
    BadTokenAccount,
    #[msg("swap spent more than requested")]
    Overspent,
    #[msg("swap returned less than the threshold")]
    Underfilled,
    #[msg("usage table full")]
    UsageFull,
    #[msg("account still holds tokens")]
    NotEmpty,
    #[msg("note longer than 280 bytes")]
    NoteTooLong,
    #[msg("arithmetic overflow")]
    Overflow,
    #[msg("a vault token account came back from the venue with a new owner, delegate or close authority")]
    TokenAccountChanged,
    #[msg("price account is missing, or is not the policy's fully verified Pyth price for this token")]
    BadPriceAccount,
    #[msg("the proposed policy was not applied in time; propose it again")]
    PolicyExpired,
}
