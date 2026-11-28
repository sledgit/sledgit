# Sledgit vault for Solana

The Solana version of the Sledgit vault: an AI agent trades within fixed limits, and only the owner can withdraw.
It mirrors the NEAR vault in `contracts/vault`, adapted to Solana. **Status: devnet prototype, not reviewed. Do not
deposit real funds.**

## What the program enforces

- Funds sit in token accounts owned by the vault PDA (`["vault", creator, vault_id]`, token accounts
  `["token", vault, mint]`).
- **Agent key:** may only `request_swap`, `log_skip` and `freeze`.
- **Owner:** withdraws, only to token accounts it controls, also while frozen. It also sets the agent, unfreezes,
  proposes policies and transfers ownership in two steps.
- **Each swap is checked against the policy**, then executed in the same transaction:
  - per-token cap per trade, and a rolling 24-hour cap (hourly buckets)
  - trades per clock hour
  - an owner-set price band per direction
- **Venue:** the Orca Whirlpool the policy fixes for that pair. The vault measures what it received from its own
  balances and requires at least `max(band floor, agent's min_out)`.
- **Refusals are events, not errors**, so every decision is on chain: a trade, a refusal, or a hold
  (`log_skip`, with a note of at most 280 bytes). A swap that fails at the venue reverts everything. The runner then
  records the decision as a hold with the note `failed:swap`.
- **Policy changes** wait 24 hours (`propose_policy`, then anyone may `apply_policy`).
- Events: `VaultCreated`, `Deposited`, `Withdrawn`, `Frozen`, `Unfrozen`, `AgentSet`, `OwnerProposed`, `OwnerSet`,
  `PolicyProposed`, `PolicyApplied`, `PolicyCancelled`, `TradeExecuted`, `TradeRefused`, `HoldLogged`.
  - Names are prefixed so they can't collide with Orca's own `Traded` event in the same log.
  - Readers attribute log lines to the executing program.

On mainnet the program is meant to be deployed without an upgrade authority, so its code cannot change.

## Layout

| Path | What |
|---|---|
| `programs/sledgit-vault/src/lib.rs` | Instructions, accounts, events |
| `programs/sledgit-vault/src/policy.rs` | Policy rules and usage accounting (pure, unit-tested) |
| `programs/sledgit-vault/src/whirlpool.rs` | Orca Whirlpool pool reading and the swap CPI |
| `tests/` | LiteSVM tests on a mainnet snapshot of the Orca SOL/USDC pool (`fetch-fixtures.sh`) |
| `scripts/local-validator.sh` | A local validator with the program, Orca and the pool snapshot |
| `scripts/setup-vault.mts` | Create and fund a vault for an agent key |
| `scripts/e2e-local.mts`, `scripts/e2e-arena-local.mts` | End-to-end checks through the TypeScript client and the arena tick |
| `../agent/src/solana/` | Client (no SDK dependency), the arena adapter, `solana-arena` and `solana-collect` |

## Build and test

Solana CLI (Agave 3.x) and Anchor 0.32.1:

```bash
cd solana
anchor build                      # target/deploy/sledgit_vault.so
cargo test -p sledgit-vault --lib # policy unit tests
bash tests/fetch-fixtures.sh      # once: Orca's program and the SOL/USDC pool accounts from mainnet (public data)
(cd tests && cargo test)          # LiteSVM suite
```

`tests/run.sh` at the repo root runs both suites with everything else.

## Run an agent locally

```bash
bash solana/scripts/local-validator.sh                     # terminal 1
cd agent
npx tsx ../solana/scripts/e2e-local.mts                    # client checks
npx tsx ../solana/scripts/setup-vault.mts --rpc http://127.0.0.1:8899 --owner-key owner.json --agent <agent pubkey>
node bin/sledgit.mjs solana-arena --network solana-localnet --vault <vault> --agent-key agent.json \
  --provider openai-compatible --model qwen3:8b             # one tick, same prompts, receipts and attestation as NEAR
node bin/sledgit.mjs solana-collect --network solana-localnet --vault <vault>   # the vault's events, league format
```

The runner also requires every fill to be within 1% of the pool's live quote, on top of the program's band (a
guard against sandwiching).

## Devnet

1. Fund a deployer key with about 6 devnet SOL. The RPC faucet is closed, so use faucet.solana.com.
2. Deploy: `solana program deploy -ud --program-id <program keypair> target/deploy/sledgit_vault.so --keypair <deployer>`.
3. Create a vault on Orca's devnet SOL/devUSDC pool (`3KBZiL2g8C7tiJ32hTv5v3KM7aK9htpqTw4cTXz1HvPt`):
   `setup-vault.mts --rpc https://api.devnet.solana.com --pool 3KBZ…`.
4. Run `solana-arena --network solana-devnet`. That pool's price is arbitrary (it is a test pool), so devnet results
   say nothing about strategy.

`solana-mainnet` is refused by the runner until the program has been reviewed.

## Known limits

- Classic SPL tokens only (no Token-2022).
- One venue: a fixed Orca Whirlpool per pair. No aggregator routing yet.
- The band is a static owner-set price. An oracle check (Pyth) is planned.
- A vault closes (rent back to the owner) only after every token account is empty and closed.
- Events are logged with `emit!`. `emit_cpi!` would make them robust to log truncation and is planned.
