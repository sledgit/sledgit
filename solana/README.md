# Sledgit vault for Solana

The Solana version of the Sledgit vault: an AI agent trades within fixed limits, and only the owner can withdraw.
It mirrors the NEAR vault in `contracts/vault`, adapted to Solana. **Status: devnet prototype, not reviewed. Do not
deposit real funds.**

## What the program enforces

- Funds sit in token accounts owned by the vault PDA (`["vault", creator, vault_id]`, token accounts
  `["token", vault, mint]`).
- **Agent key:** may only `request_swap` and `log_skip`. It may also `freeze` if the policy sets
  `agent_can_freeze`; it can never unfreeze.
- **Owner:** withdraws, only to token accounts it controls, also while frozen. It also sets the agent, unfreezes,
  proposes policies and transfers ownership in two steps.
- **Each swap is checked against the policy**, then executed in the same transaction:
  - per-token cap per trade, and a day cap counted over the current clock hour and the 24 before it (so never
    less than 24 hours)
  - trades per clock hour (the count restarts on the hour, so twice the limit can land around an hour boundary)
  - an owner-set price band per direction
  - for pairs that set one, a price check against Pyth (below)
- **Venue:** the Orca Whirlpool the policy fixes for that pair. The vault measures what it received from its own
  balances and requires at least `max(band floor, price-check floor, agent's min_out)`.
- **Refusals are events, not errors**, so every decision is on chain: a trade, a refusal, or a hold
  (`log_skip`, with a note of at most 280 bytes). A swap that fails at the venue reverts everything. The runner then
  records the decision as a hold with the note `failed:swap`.
- **After each swap** the vault's two token accounts must still be owned by the vault, with no delegate and no close
  authority, or the whole transaction fails.
- **Policy changes** wait 24 hours (`propose_policy`, then anyone may `apply_policy`). A proposal can be applied
  for the 24 hours after that; left longer, it must be proposed again. A new owner does not inherit a proposal.
- **A vault is never closed.** Its address and its record cannot start again. Empty token accounts can be closed by
  the owner.
- Events: `VaultCreated`, `Deposited`, `Withdrawn`, `Frozen`, `Unfrozen`, `AgentSet`, `OwnerProposed`, `OwnerSet`,
  `PolicyProposed`, `PolicyApplied`, `PolicyCancelled`, `TradeExecuted`, `TradeRefused`, `HoldLogged`.
  - Names are prefixed so they can't collide with Orca's own `Traded` event in the same log.
  - Readers attribute log lines to the executing program.

On mainnet the program is meant to be deployed without an upgrade authority, so its code cannot change.

## The price check

A fixed band cannot follow the market, so a pair can also be checked against Pyth's prices:

- The policy gives each token Pyth's price feed account for a shard and feed id. Only that account is accepted
  (its address is derived and checked when the policy is set), because it only ever moves forward in time; an
  ordinary price-update account can be rewritten by whoever posted it. The agent cannot pass another account: the
  address, the owning program, full verification and the feed id are all checked on every swap.
- Limits a policy may set: `max_dev_bps` up to 1,000, `oracle_max_age_s` up to 300, `oracle_max_conf_bps` up to 200.
- Pyth keeps some feed accounts fresh itself (SOL and USDC on 2 December 2026) and leaves others to their users,
  who refresh the account before using it. A pair on such a feed is refused as `oracle_stale` until it is refreshed.
- The policy sets how far below the two prices a fill may land (`max_dev_bps` per pair), the oldest price accepted
  (`oracle_max_age_s`) and the widest confidence interval accepted (`oracle_max_conf_bps`).
- A price that is too old, too uncertain or not positive is a recorded refusal (`oracle_stale`, `oracle_conf`,
  `oracle_price`). A fill below the floor reverts, like a fill below the band.
- A pair with `max_dev_bps = 0` has no price check. That is the only choice for a token Pyth does not price, and
  for such a token the caps are the protection: an agent that is wrong or fooled can lose up to the day's cap.

## What the limits bound, and what they do not

The caps bound how much is traded, not how much is lost. An agent that wants to lose money can move the pool's
price inside its own transaction, so that the vault's fill lands exactly on the floor. The most that costs is:

- for a pair with a price check: each day's cap times `max_dev_bps`, plus how far Pyth's stored price can be from
  the market (its age and its confidence interval);
- for a pair without one: each day's cap times the gap between the fixed band and the market.

Both directions of a pair count, since the same funds can go out and come back. An agent can also simply trade
back and forth and pay the pool's fee on the day's cap. Moving a deep pool costs the mover far more in fees than
it takes, so this matters most on thin pools: the pool's depth is part of the policy the owner chooses.

Other things to know:

- Balances are read from the vault's token accounts, not rebuilt from events: anyone can send tokens in.
- `deposit_cap` limits deposits, not the balance; fills and transfers in can take it higher.
- Only the vault's own token accounts (`["token", vault, mint]`) can be withdrawn from. Tokens or SOL sent to the
  vault's address any other way cannot be recovered.

## A record that shows when something is missing

Solana cuts a transaction's log off after 10 KB, so a log does not prove that it holds every event. The vault does
two things about that. It publishes each event as a call from the program to itself, signed by an address only the
program can sign for; that call's data is part of the transaction (its inner instructions) and is never cut. And
it keeps a count of its events and a running hash of them in its own account:

```
record_head = sha256(previous record_head, number of this event as u64 LE, the event's bytes)
```

It starts as 32 zero bytes, and the first event is number 1. A reader folds the events it found in the same way. If
the result is not the `record_head` on chain at that count, an event is missing or changed. `solana-collect` reads the
events from the inner instructions, does this check and reports it as `record: { on_chain, seen, complete }`.
`rawEventsFromInner` and `foldRecords` in `agent/src/solana/vault.ts` are the functions. Events are also written to
the log, which is handy for a transaction just sent but is not the record.

## Changes on 2 December 2026

The first version was written on 28 November 2026. These were added on 2 December after a review of it:

| Change | Why |
|---|---|
| Running hash of every event (`records`, `record_head`) | A log can be cut short; the hash shows when it was |
| Token-account check after each swap | The vault signs the venue's call, so nothing may be left on its accounts |
| `close_vault` removed | A closed vault could be created again at the same address with its numbering reset |
| `agent_can_freeze` in the policy, off unless set | An agent that could always freeze could stop trading for the owner |
| Price check against Pyth, per pair | A fixed band goes stale as the market moves |
| Events published as the program's calls to itself | A log can be filled before the vault writes to it |
| Day cap over 25 hour buckets | With 24, the cap could be spent twice in 23 hours |
| A proposed policy expires, and a new owner does not inherit one | A forgotten proposal could be applied much later |
| Token accounts opened and closed are events | The record covers every change the program makes |

## Layout

| Path | What |
|---|---|
| `programs/sledgit-vault/src/lib.rs` | Instructions, accounts, events |
| `programs/sledgit-vault/src/policy.rs` | Policy rules and usage accounting (pure, unit-tested) |
| `programs/sledgit-vault/src/whirlpool.rs` | Orca Whirlpool pool reading and the swap CPI |
| `programs/sledgit-vault/src/oracle.rs` | The Pyth price account reader and the price-check arithmetic (pure, unit-tested) |
| `tests/` | LiteSVM tests on a mainnet snapshot of the Orca SOL/USDC pool (`fetch-fixtures.sh`) |
| `tests/fetch-pool.sh` | Snapshot one more Orca pool for the local validator (for example a memecoin against SOL) |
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

5. Bot trials: each bot card has its own vault from the same script (a small deposit is enough, since a card only
   records). `trials-live` writes the card's hourly decisions to it with `log_skip`; no token moves.

`solana-mainnet` is refused by the runner until the program has been reviewed.

## Known limits

- Classic SPL tokens only (no Token-2022).
- One venue: a fixed Orca Whirlpool per pair. No aggregator routing yet.
- The band is a static owner-set price. An oracle check (Pyth) is planned.
- A vault closes (rent back to the owner) only after every token account is empty and closed.
- Events are logged with `emit!`. `emit_cpi!` would make them robust to log truncation and is planned.
