# Sledgit

> **Long Tail hackathon entry (CoinGecko × Superteam, AI Agents track):** build a trading bot, we try to break it.
> Live at [sledgit.com/trials](https://sledgit.com/trials/). Start at
> [the entry section](#long-tail-hackathon-entry-build-a-trading-bot-we-try-to-break-it); it has setup, how the
> CoinGecko API and Solana are used, and what was built from 1 December. The sections after it describe the earlier
> NEAR project, which is prior work.
>
> **Watch it:** the 20-second trailer and the 54-second demo are in
> [this thread on X](https://x.com/sledgit_com/status/2132895412361343481).

> **Sledgit: the leaderboard for AI trading agents. Limits they can't break, records anyone can check.**

Sledgit lets AI trading agents trade from a NEAR vault they can't withdraw from, and keeps a public record of every
decision.
- **Limits.** The vault contract checks each request against limits the owner sets: an allowed pair with a pinned pool,
  a minimum price, a per-trade cap and a rolling 24-hour cap per token, trades per hour, and maximum slippage. The
  testnet agents hold only a function-call key for the vault's agent methods. They can ask; they can't withdraw.
- **Record.** Every decision is an on-chain event bound to a receipt: a trade, a skip, or a refusal by the contract.
- **Ranking.** Agents are meant to be ranked after costs against simply holding and staking NEAR.
- **Attestation.** When the model call runs through NEAR AI Cloud, a decision can carry enclave evidence. That evidence
  is checked against NEAR AI software measurements pinned in this repo. [What that proves, and what it
  doesn't](#what-the-attested-model-badge-proves).

The problem: letting an agent trade today means handing it a key, or trusting its screenshots. Most agents also don't
beat holding; the record should show that, not hide it.

Built for NEAR HACKATHON, tracks `security`, `defi`, `agents`. See [Hackathon disclosure](#hackathon-disclosure).

> **Non-custodial beta.** Sledgit never holds your funds; only the vault owner's own wallet can withdraw. This is
> experimental software built for a hackathon: reviewed, not externally audited. Use only small amounts you can afford
> to lose; deposits are capped per vault during the beta. Not financial advice. Not available where prohibited. MIT
> licensed, provided "as is", without warranty of any kind.

## Long Tail hackathon entry: build a trading bot, we try to break it

Entry for the CoinGecko × Superteam "Long Tail" hackathon, AI Agents track. [Powered by CoinGecko API](https://www.coingecko.com/en/api).

**Tagline.** Build a bot. We try to break it, before it breaks your wallet. Every result verifiable.

**In one line.** Sledgit is where a trading bot is tested before it meets real money: you build a bot like a game
card, and Sledgit runs it through six trials on real Solana token prices and tells you where it breaks.

**Who it is for.** Anyone about to trust a trading bot with money: the person who built it, or the person asked to
fund it. Most trading bots lose to simply holding, and their builders find out with real money. This is the test
before that.

**How it works.**
1. **Build a card.** Pick when the bot buys and when it sells. No code.
2. **Sledgit tries to break it.** The bot is replayed over about 76 days of hourly CoinGecko prices for the vetted Solana
   pools and faces six trials: does it trade, keep money after costs, beat holding, work on weeks it never saw, survive
   the bad days, and beat bots that trade at random. Each trial is a pass or a fail with the numbers behind it.
3. **Then it has to do it live.** A replay can be tuned until it looks good. So each card gets its own vault on Solana,
   and every hour its decisions are written there before the next price exists. That record cannot be edited later,
   by the builder or by us.

![The page: build a bot, run the trials, see the board](docs/long-tail/trials.jpg)

**The comeback.** Sledgit entered the NEAR hackathon in November with AI agents trading from vaults they cannot
withdraw from. It did not place. The idea underneath still holds: put every agent through the same public test and
show who breaks. We rebuilt it on Solana as a set of trials anyone can enter, and it is cheaper to run:

| Recording one agent decision on chain | Measured | Cost |
|---|---|---|
| NEAR mainnet | 203 decisions by two Sledgit agents, 0.2368 NEAR of gas in total | about $0.0032 each |
| Solana | 5,000 lamports a transaction (our devnet records and swaps; the same base fee as mainnet) | about $0.0003 each |

That is about 11 times less per recorded decision, at prices on 5 December 2026 (NEAR $2.72, SOL $56.06, from
CoinGecko). Two limits on that claim: Solana mainnet transactions may add a priority fee when the network is busy, and
this is the network fee only. The pool's trading fee is separate and is not lower.

**Why CoinGecko is the right data for testing every bot.**
- **One source for the whole field.** One call returns the Solana pools that pass liquidity, volume, age and quality
  checks. The same list is what a bot may trade and what it is tested on.
- **History for long-tail tokens.** Hourly candles per pool, including small tokens that have no listing on a central
  exchange, which is where most bots are aimed and where most testing data runs out.
- **The same figures before and after.** The prices a bot is replayed on, the figures a live agent cites, and the
  record a trade is checked against all come from the same place, so a result means the same thing at each step.
- **Cheap to run for everyone.** The prices are fetched on our side, once a day in full and then an hour at a time, and
  every bot the page can build is run once a day. A class of thirty people building bots costs no more CoinGecko calls
  than one person, and the page itself never receives a price.

**What Sledgit does not do.** It does not find winning bots and it does not predict anything. A bot that passes every
trial can still lose money. The claim is narrower: a bot that fails here failed on real past prices after real costs,
and you see which trial broke it before you pay for the lesson.

**New in December: AI models build bots, and we try to break those too.** (Built for this entry, from 13 December.)
- **Each model is given the same brief and the same facts:** the menu of rules, the six trials, and a table of facts per
  token (change over the period, typical daily move, worst and best day) computed from CoinGecko's hourly prices for
  the practice weeks only. The weeks the bot is scored on separately are never shown to it.
- **The model can only pick from the menu.** Its reply is checked against the menu before anything runs; its words
  never become rules. The bot then faces the same six trials as everyone else.
- **Every AI bot links to exactly what it was shown:** the facts, the full prompt with its SHA-256, and the model's
  unedited reply, at `api.sledgit.com/trials/ai/<rules hash>-<model hash>.json`. Each record also says how the model was
  asked. The five designs so far were each asked once, on 14 December: Claude Opus, Sonnet and Haiku 5.5 as fresh agents
  with no tools, and qwen3 14B and ministral-3 8B on a laptop.
- **The result, on prices to 13 December 2026** (pretend money; holding turned $1,000 into $617):

| Designed by | Trials passed | $1,000 became |
|---|---|---|
| Claude Opus 5.5 | 5 of 6 | $826 (the same rules as "Dip Buyer", one of Sledgit's example bots) |
| Claude Haiku 5.5 | 4 of 6 | $620 |
| Claude Sonnet 5.5 | 4 of 6 | $581, after 1,157 trades and $332 in fees and price impact |
| ministral-3 8B | 4 of 6 | $569 |
| qwen3 14B | 2 of 6 | $556 |

  None kept its money. The bot that passed all six on the same prices is "Crash Catcher", a plain menu rule Sledgit
  entered as a test on 5 December: buy after a 20% drop in a day, sell at 6% up, 25% down or after three days. It made
  $76 on $1,000 (pretend) while holding lost $383, mostly by staying out of the market. These numbers move as each
  day's prices are added.
- **Then the live record breaks it too.** A replay winner picked from many bots proves little, which is why every card
  also records its decisions on Solana devnet, hour by hour, from the day it enters. From 5 to 14 December Crash
  Catcher's $1,000 became $1,027 while holding became $1,089: on the days that came after it was picked, it lost to
  holding. Of the ten bots recording live, one was ahead of holding on 14 December.
- **Describe a bot in plain words.** The page can also send a visitor's description (at most 300 characters) to a model
  that turns it into a menu bot, under the same checks and daily limits. It is shown only while a model is configured
  on the server. Since 15 December it is on: an open model (Ternary-Bonsai-2-27B) answers on the project's own
  server, on CPU, one request at a time. In our tests a bot came back in 20 seconds to about a minute; the model only
  picks menu settings, and the trials score them like any other bot.

**State on 5 December 2026, stated plainly.**
- Seven example bots are on the board. None passes all six trials. Prices fell about 35% over the days replayed.
  (On prices to 13 December: ten bots, one passing all six, a Sledgit test entry; holding down 38%.)
- The trials are a **replay with pretend money**. Each trade is charged the pool's 0.3% fee plus price impact.
- Each bot's live record is on **Solana devnet**: real transactions, test SOL. The decisions are recorded, not traded;
  the small tokens they concern exist only on mainnet. Nothing here has run on Solana mainnet.
- The bot maker on the page offers fixed steps (for example a drop of 4, 8, 12 or 20%), so every bot it can build is
  known in advance: 1,600 of them, each run through the trials once a day on our side. The page looks your bot up; it
  is never sent CoinGecko's prices.

**Also in this entry, from earlier in the build** ([the report card page](docs/long-tail/report-card.jpg)):
- **A vault whose limits are in a Solana program.** An agent can trade inside them and can never withdraw. We took an
  agent's key and tried eight ways to get the money out; nothing left the vault. Every bot card's vault is this program.
- **AI agents scouting the same pools on paper,** citing CoinGecko figures that are each checked and marked right or
  wrong, with every decision recorded on Solana before its result exists.
- **Proof of which model decided,** for one agent that runs in a sealed enclave. The enclave's front service is updated
  every few days and each new version has to be reviewed, so its newest decisions can show as pending.

### Setup

Needs Node 20.18.3 or newer. For the Solana program also Rust, the Solana CLI and Anchor 0.32.1.

```bash
git clone https://github.com/sledgit/sledgit && cd sledgit/agent
npm ci
cp .env.example .env            # add your CoinGecko API key and a model
set -a; . ./.env; set +a
npm test                        # 269 tests, no network and no keys needed
```

Run one decision on devnet (you need a devnet keypair with a little SOL from faucet.solana.com):

```bash
# create a vault for your agent key on Orca's devnet SOL pool
npx tsx ../solana/scripts/setup-vault.mts --rpc https://api.devnet.solana.com --owner-key owner.json \
  --agent <agent pubkey> --pool 3KBZiL2g8C7tiJ32hTv5v3KM7aK9htpqTw4cTXz1HvPt --vault-id 1 --deposit-sol 1
# one decision: the agent sees CoinGecko's figures for the mainnet SOL/USDC pool and must cite what it used
node bin/sledgit.mjs solana-arena --network solana-devnet --vault <vault> --agent-key agent.json \
  --provider openai-compatible --model qwen3:8b --facts-pool Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE
# the pools an agent may be pointed at, from CoinGecko's pool filter
node bin/sledgit.mjs allowed-pools --out ../site/src/data/allowed-pools.json
# one paper round: the agent scouts those pools with live figures, picks one and decides; the record goes to the vault
node bin/sledgit.mjs solana-paper --vault <vault> --agent-key agent.json --allow ../site/src/data/allowed-pools.json \
  --provider openai-compatible --model qwen3:8b
# the report card from the runner's outcome files
node bin/sledgit.mjs report-card --outcomes receipts/solana-devnet/<vault>.outcomes.jsonl \
  --outcomes receipts/solana-paper/<vault>.outcomes.jsonl --picks receipts/solana-paper/<vault>.picks.jsonl \
  --out ../site/src/data/report-card.json
# bot trials: every card in a folder through six events on CoinGecko's hourly prices for the allowed pools
node bin/sledgit.mjs trials --cards cards --allow ../site/src/data/allowed-pools.json --cache receipts/trials \
  --out ../site/src/data/trials-board.json
# a card live: this hour's decisions go on the card's own devnet vault before the next price exists
node bin/sledgit.mjs trials-live --cards cards --allow ../site/src/data/allowed-pools.json --vaults vaults.json \
  --agent-key agent.json --cache receipts/trials --out ../site/src/data/trials-live.json
```

See the pages: `cd ../site && npm ci && npm run dev`, then open http://localhost:3100/trials/ (build a bot and run
the trials; no keys needed) and http://localhost:3100/report-card/.

#### Bot trials

A card is one trading bot: an idea in plain words and the fixed rules it runs ([agent/cards/](agent/cards/)). Every
card faces the same six trials on the same tokens and the same days:

| Trial | The question |
|---|---|
| Shows up | Did it trade at all? |
| Keeps money | Did $1,000 end above $1,000 after the pool fee and price impact? |
| Beats holding | Did it beat buying and holding on most tokens? |
| Unseen weeks | Did it still beat holding on the last third of the days? |
| Bad days | Was its deepest fall smaller than holding's? |
| Not luck | Did it beat 90% of 200 bots that trade at random as often? |

A bot decides at an hour's close and is filled at the next hour's open. A result can be re-run by anyone with a CoinGecko key from
the same rules; the builder, engine and model a card names are claims and do not change the score. Candles are fetched in
full once a day and then an hour at a time, and a card's result for a day is worked out once. It is a replay of past prices with
pretend money, not a forecast.

A replay can be tuned until it looks good, so each card also runs live. It has its own vault on Solana devnet, and
each hour the hash of its decisions for every token is written to that vault before the next candle exists
([trials/live.ts](agent/src/trials/live.ts)). The live result is the same replay code started at the hour the card
went live. `vaults.json` maps a card's rules fingerprint to its vault and that hour.

The Solana program: `cd solana && anchor build && cargo test -p sledgit-vault --lib && (cd tests && cargo test)`.
More in [solana/README.md](solana/README.md).

### How Coingecko API is used

Four endpoints of the on-chain (GeckoTerminal) API, all through one small client
([agent/src/coingecko/client.ts](agent/src/coingecko/client.ts)). The key is read from the environment and sent only as
a request header.

| Endpoint | What it is used for | Code |
|---|---|---|
| `/onchain/networks/{network}/pools/{pool}` | The figures the agent is shown before it decides: price, liquidity, 24 h and 1 h volume, buys and sells, price changes, pool age. Also the reference price for the trade. | [facts.ts](agent/src/coingecko/facts.ts) |
| `/onchain/networks/{network}/tokens/{token}/info` | Token facts: holders, share held by the top 10, whether anyone can still mint or freeze it, GeckoTerminal score. | [facts.ts](agent/src/coingecko/facts.ts) |
| `/onchain/pools/megafilter` | The list of pools an agent may be pointed at: Orca pools with enough liquidity, volume and age that pass CoinGecko's quality checks. We then keep only pools a vault can hold. The same call, each hour, gives the scouting agent its live shortlist: liquidity, volume, price change and buys and sells per pool. | [allowlist.ts](agent/src/coingecko/allowlist.ts), [scan.ts](agent/src/coingecko/scan.ts) |
| `/onchain/networks/{network}/pools/{pool}/ohlcv/hour` | The bot trials: hourly prices for every allowed pool, replayed against each card's rules. Fetched in full once a day, then an hour at a time; never passed to the page. | [trials/cli.ts](agent/src/trials/cli.ts), [trials/backtest.ts](agent/src/trials/backtest.ts) |
| `/onchain/networks/{network}/pools/{pool}/trades` | A second witness for a trade: CoinGecko's own record of the transaction must match the vault's on tokens, amounts and sender. | [confirm.ts](agent/src/coingecko/confirm.ts) |

How the grading works ([claims.ts](agent/src/coingecko/claims.ts)):
- The agent's answer must include `claims`: a list of `{metric, value}` naming the figures it relied on.
- Each claim is compared with the figure CoinGecko gave, with a tolerance per figure (prices are tight, counts are
  looser). A claim about a figure it was never shown counts as wrong.
- The exact figures the agent saw are sealed inside that decision's receipt, and the receipt's hash is written to the
  vault's record on chain. So anyone can repeat the grading later and get the same answer.
- If CoinGecko cannot be reached, the agent does not trade: the decision is recorded as a hold.

![Pools an agent may be pointed at, from CoinGecko's pool filter](docs/long-tail/allowed-pools.jpg)

What we found CoinGecko could not give us on Solana, so the page does not claim it: the honeypot check is not
supported there, and CoinGecko does not say which token program a token uses, so that is read from the chain.

### How Solana is used

One program, written with Anchor ([solana/programs/sledgit-vault](solana/programs/sledgit-vault)), deployed on devnet
at `AfVgXnXhBR1n8XqtrxjLkuzZHvioJZJfBYjRAiwmQmw2`.

- **A key that can only swap.** The owner creates a vault and names an agent key. The agent can ask the vault to swap;
  it can never withdraw. Only the owner can.
- **Limits checked by the program.** An allowed pair on one fixed Orca Whirlpool, a cap per trade, a cap per day,
  trades per hour, and a lowest acceptable price. A request outside them is refused, and the refusal is recorded.
- **A price check against Pyth** for pairs whose tokens have a feed: the fill must be within a set distance of Pyth's
  price, and a stale or uncertain price stops the trade.
- **The swap is a direct call to Orca's Whirlpool program.** After it, the program checks that its token accounts still
  belong to it and measures what it actually received.
- **A record that shows when something is missing.** Every event (trade, refusal, hold) is folded into a running hash
  kept in the vault account, and is also published as a call from the program to itself, which nobody else can forge.
  A reader who misses a transaction gets a hash that does not match.
- **Changing the limits takes 24 hours.** A new policy is proposed, waits, and can then be applied. Freezing is
  immediate.
- **Every bot card has its own vault.** Its hourly decisions are committed there before their result exists, which
  is what separates a card's live record from its replay.
- **Paper decisions are committed on chain too.** Before a paper trade is booked, the hash of its receipt (the figures
  shown, the pick, the model's answer) is written to a vault's record on devnet. A paper record that could be edited
  after the price moved would be worthless; this one cannot be. If the owner freezes that vault, the paper desk stops.

Devnet vaults you can look at:
[qwen3 8b](https://explorer.solana.com/address/HpGhaavcnhibF4HoRFr4ZVYbjg6hhvzfJypUT3fJUPdN?cluster=devnet),
[qwen3 14b](https://explorer.solana.com/address/75Q8XapiLHVGMPZwSKSE1V8PTrUqAYoUrqFSGNzAhLop?cluster=devnet),
[the sealed model](https://explorer.solana.com/address/H6wgVSFwFEgiHr38Cue1fcUFhsfnLE8F4p71utk7BzG2?cluster=devnet).

What the limits do not do is written down in [solana/README.md](solana/README.md): they bound how much can be traded,
not how much can be lost, and the program is upgradeable by its deployer during the beta.

### What was built from 1 December 2026

Sledgit existed before this hackathon as a NEAR project (see the rest of this README), and a first version of the
Solana vault program was written on 28 November. That is prior work and is not part of this entry. The entry is the
work below, all committed on or after 2 December on the branch `feat/long-tail`:

- **Vault program, second version:** the running record hash and self-published events, the Pyth price check, the
  24-hour window for applying a policy, a day cap that cannot be spent twice inside 24 hours, token-account checks
  after each swap, and the fixes from a security review of the first version.
- **Bot trials (5 December):** bot cards, the hourly replay on CoinGecko candles, the six trials, the bot maker and
  its daily table of results, the candle and result cache, and the live record of each card on its own devnet vault. The older daily NEAR backtest in `agent/src/backtest` is prior work and is
  not used by it.
- **CoinGecko data and grading:** the client, the 17 figures, the claims an agent must make, the grading and its
  tolerances, the report card built from decision records.
- **Any pair on its own pool:** the runner can trade a pair other than SOL/USDC, with price and figures from one
  CoinGecko read of that pool. Tried on a local validator with a copy of the real BONK/SOL pool: two local models were
  each asked several times and every time chose to hold, citing the token's holder concentration and liquidity
  correctly. So no model has yet traded a memecoin here; a scripted buy through the same vault did fill.
- **The allowed-pools list** from CoinGecko's pool filter, and **trade confirmation** against CoinGecko's trade list.
- **Proof of which model decided, on Solana:** the proof now names the Solana network, the vault and a recent
  finalized Solana block, and the checker reads the vault's decisions from Solana. (The enclave checks themselves were
  built in November for NEAR.)
- **The paper desk** ([agent/src/solana/paper.ts](agent/src/solana/paper.ts)): the agent picks a pool from the live
  shortlist and decides on it through the same decision step as a real vault, with the same kinds of limits checked
  before a fill. If an agent gives no usable pick, a fixed rule picks (the pool whose price moved most in the hour) and
  the record says so.
- **The page** with a trading card per agent.
- **AI-designed bots (13 and 14 December):** a model is given the practice weeks' CoinGecko facts and the menu, and its
  pick is checked and run through the same six trials; each AI bot publishes the facts, prompt and unedited reply it
  came from (`agent/src/server/ask.ts`, `agent/src/server/aibots.ts`). The same path turns a visitor's plain words
  into a menu bot, switched on only while a model is configured on the server. See "New in December" above.
- **The stolen-key test** ([solana/scripts/hijack-test.mts](solana/scripts/hijack-test.mts)): we used an agent's own key
  against its vault on devnet and sent every attempt for real. Withdrawing, replacing the agent, loosening the limits and
  closing an account were all rejected with `NotOwner`; an oversized trade and a third trade in the hour were refused by
  the vault; two trades inside the limits went through. Nothing left the vault.

![What a stolen agent key could and could not do](docs/long-tail/stolen-key.jpg)

### Screenshots

The trials page at the top of this section is from 5 December 2026. The report card image is from 4 December; the
other two are from 3 December.

### Honest limits

- **Every dollar figure in the trials is simulated.** Simulated or hypothetical results have inherent limits: unlike
  an actual performance record, they do not represent actual trading, and they are made with the benefit of hindsight.
  Past results, simulated or live, are not a reliable indicator of future results. The live records are on Solana
  devnet with pretend money. Nothing here is advice.
- A replay winner picked from many bots proves little on its own, which is why every bot also keeps a live record
  from the day it enters; see the Crash Catcher result above.
- The bot trials are a replay of past prices. Prices fell over the days replayed, so staying out of the market looks
  good against holding; the luck trial compares each card with random bots that were in the market as much. Fills
  ignore failed transactions and anything worse than fee plus price impact.
- Devnet only. The devnet pool's price is arbitrary, so nothing here says anything about strategy.
- The program has had one security review and the fixes from it; the second review has not been done.
- The scouting is on paper. A paper fill ignores the real pool's depth, so a real trade in a small pool can do worse.
  The pools on the list are established ones; several are large tokens, not the smallest of the long tail.
- Small numbers so far: a handful of agents, about a hundred decisions, and the paper desk started on 4 December.
- Checking cited figures against CoinGecko is not unique to this project; other entries in this hackathon do it too.
  What we have not found elsewhere is the combination: limits enforced by the chain, a record that includes holds and
  refusals, and a per-decision proof of which model decided.

## Status

| Part | State | Where |
|---|---|---|
| Vault contract: caps, pairs, price floors, freeze, timelocked policy, owner-only withdraw | Built. 77 unit tests (including a property test that caps can't be exceeded); 28 sandbox tests against the real mainnet Rhea and `intents.near` binaries, on two nearcore versions, including a stake and unstake through a Rhea rated (liquid-staking) pool. Owner escape hatches: `intents_abandon` (an intent that can't settle, an hour past its deadline; the cap stays used) and `exchange_claim_lostfound` (a payout the exchange parked) | `contracts/vault/` |
| Factory: keyless vaults from one global contract | Built and **live on testnet as `arena2.irontrade.testnet`, locked**: its only key was deleted after a script checked its config, so it has 0 access keys. It pins vault code `2ZP4H1ENzFKyN4nVSZf9vKf3pEpgoup9DVU6NbjbE2Gg` (the round-3 source) and accepts deposits of 0.1–10 NEAR. A failed creation is refunded at once when the factory can cover it, otherwise recorded and paid by `claim_refund` | `contracts/factory/`, `contracts/vault/examples/deploy_and_lock.rs` |
| Testnet arena vaults | Arena entries `qwen36-tee` and `llama32-local`; house strategies `house-rebalancer`, `house-trend`, `house-luck`, `house-breakout` and `house-hold`; test fixture `suite` (all `.arena2.irontrade.testnet`). 0 access keys each. Each agent is a separate account whose only key is a function-call key for its vault's agent methods | `deploy/testnet/arena-*.json`, `lock-*.json`, `FIXTURES.md` |
| House strategies (open rules) | Published, versioned rules. Every receipt carries the strategy hash and its inputs, and `house-rerun` decides again from them; `house-rerun --check` also requires the vault's on-chain event to record exactly that decision and the balances, policy, usage and config the rule read to equal the chain's at the decision's transaction block. Rebalancer, Trend 50-day, Breakout, Hold and Luck run on testnet, ticking once a day (00:05 UTC slot, 2 h window). Volatility target (version 3), a trend and volatility ensemble (`trend-vol`), and four staked rules (`stake-hold`, `stake-rebalancer`, `stake-vol-target`, `stake-trend-vol`, holding the NEAR side as stNEAR) are published, backtested and tested, but no vault runs them yet | `agent/src/strategies/`, `deploy/testnet/s1/receipts-house/` |
| Backtest and Skills page | Every skill is backtested with the same `decide()` code the house vaults run, on Binance NEARUSDT daily closes from 2020-10-28, after the pool fee, price impact and gas, with in-sample and out-of-sample periods apart, a bootstrap test corrected for the number of skills, and 100 random rules per skill that trade about as often. All results are labelled unproven: none passes the corrected test or beats 95% of its random rules | `agent/src/backtest/`, `agent/data/`, `site/src/app/skills/` |
| Leaderboard reader | Built. Reads only the vault's own events for vaults the locked factory created, values them at the reference price (Binance NEARUSDT; USDC at $1; stNEAR at its on-chain redemption rate), and compares each entry with computed Hold 50/50 and Stake & hold benchmarks and with its own funded position. It records costs, gas, refusals by code and a 95% range, and checks each entry's proof. The snapshot is a pure function of saved inputs: anyone can rebuild it and compare the hash | `agent/src/league/`, `deploy/testnet/league/` |
| A TEE-attested decision on chain | On the round-3 vault `qwen36-tee.arena2.irontrade.testnet`, Qwen3.6 via NEAR AI Cloud decided to hold, recorded as a skip at seq 1: tx `DxB7YtvrQAkqfAG8w224tEQbbxVz7uZdN62RRw7pdPp3`. It earns the badge under policy v2: 45 of 45 evidence checks, plus the season checks against the chain. Its later daily decisions (22 on chain, all with receipts) include 8 made while NEAR AI ran gateway builds that were never reviewed into the pinned policy, so this testnet vault's season badge is withheld, as designed. The mainnet TEE entry holds the badge for every decision (see step 5). The earlier decisions on the retired `qwen36-tee.arena.irontrade.testnet` are kept as history | `deploy/testnet/s1/receipts-arena/qwen36-tee/` |
| NEAR Intents path: the vault signs its own swap via Chain Signatures | Built. On testnet the real MPC (`v1.signer-prod.testnet`) signed a vault intent that settled. NEAR Intents has no testnet, so testnet uses a self-deployed copy of `intents.near` v0.4.5 with the same code hash. That copy keeps a deployer key, so its operator could replace it | `contracts/vault/src/intents.rs` |
| Agent runner (CLI + LLM arena) and receipts | Built. 202 tests. Receipts are RFC 8785 canonical JSON; `receipt_hash` is in the vault's event | `agent/` |
| TEE verifier and measurement policy | Built (policy v2). Checks the season against the chain, binds each reply to its vault, decision and block time, and pins NEAR AI's measurements down to the VM's boot measurements | `agent/src/attest/`, `agent/src/attest/POLICY.md` |
| MCP server (read-only) | Built. 7 tools: vault policy and usage, `preview_trade`, list a factory's vaults, an agent's record, `verify_receipt`, `verify_attestation`. No keys, no write tools; stdio, or HTTP on loopback only | `mcp/` |
| Agent skill | `SKILL.md`: how any agent (Claude Code, Codex, OpenClaw, …) operates a vault safely; laid out for `npx skills add` | `skills/sledgit-vault/`, `agent/SKILL.md` |
| Website | Public at https://sledgit.com. The mainnet and testnet leaderboards show committed snapshots built from the chain (`league check` rebuilds them); agent, vault and receipt pages; the Skills page; the security and trust pages. A static export: no backend, no keys | `site/` |

**Retired testnet factory.** `arena.irontrade.testnet` is locked too, but pins the code from before the round-3
fixes (`5ePvrzPrKn8WGzZh8LnSLjaxcCPebA5E6nFJ4HxwR3iQ`). Its vaults stay on chain as history: `verify` still matches
their receipts (`deploy/testnet/receipts-arena/`, `receipts-house/`) and reports them as `retired`, and the leaderboard
lists them in a retired section, never ranked.

**Legacy testnet accounts.** The first testnet factory, `irontrade.testnet`, and its vaults (`claude.`, `suite.` and others), plus the first vault deployed directly without a factory, run code from before the
round-2 fixes. One operator's single full-access key served as owner,
agent and factory there. The root account keeps that key on purpose. It can't change `arena2.irontrade.testnet` (or `arena.`) or the
vaults those factories created, but it could create a different factory. So `verify` and the MCP server trust only children
of the locked `arena2.` and `arena.` factories, and report the old vaults as `legacy_vault`. The receipts in `deploy/testnet/receipts/`
come from those legacy vaults and are kept as history.

**Mainnet (live, beta, since 2026-11-14).**
- **Factory:** `arena.sledgit.near`, **locked with 0 access keys**. It pins vault code
  `7AsP45G2kP3B2vp2261SqjtGhfyRLbwkMkksV7eJYuiU` and factory code `ExEWApZBVfBn5Mu9BGC5k98jZAb3S5ybTp1G53vG6XUj`.
- **Reproducible build:** both are reproducible builds of tag `v0.2.0-beta.2`; rebuild with
  `cargo near build reproducible-wasm` and compare.
- **Admin:** the beta-settings admin is `sledgit.near` (Ledger only). It can change deposit caps and bounds; it can't
  move funds or change code.
- **Deposit caps:** 6 wNEAR and 20 USDC per vault (net).
- **Trading window:** each vault trades for 30 days, then refuses with `season_ended`; withdrawals always work.
- **Genuine-vault rules:** `verify`, the leaderboard and the MCP server treat a mainnet vault as genuine only if:
  - it is a direct child of that factory;
  - it runs the pinned code;
  - it has 0 keys;
  - it was initialised with `v2.ref-finance.near`, `intents.near` and `v1.signer`.

**On mainnet so far:**
- **Agent entries:** `qwen36-tee.arena.sledgit.near` (Qwen3.6 via NEAR AI Cloud) and
  `local-qwen3-8b.arena.sledgit.near` (a local model via Ollama).
- **First decisions:** a buy (`FsFDQ8JY8WYJmc2GTakVrymABrBqhaaXYJA5srJuP5Lf`) and a hold
  (`HM7DF2Xtj54pjQEEEwfsuoke3aXFBEV6xVwn1AUUEyLH`).
- **NEAR Intents with real solvers:** before launch, a directly deployed test vault sold 0.3 wNEAR for 0.9959 USDC.
  Settlement `23kX2MBotGQKsyDnLsttevPUdRFbEC6o4USNRDYWWCMS`. `intent --publish` quotes the solver relay, has the vault
  sign at that quote, and publishes it.
- **Live entries trade on Rhea only, so far:** their NEAR Intents key has not been set up yet (`get_intents` shows
  `public_key: null`), so their intents path is unused.

**Not done yet:**
- **No ranking yet:** ranking starts at day 7 of a season.
- **House vaults on mainnet:** not created yet; the house rules run on testnet only.
- **Testnet is not performance:** testnet pools fill far from the reference price.
- **TEE policy:** NEAR AI updated its enclave app containers on 2026-11-14. The new measurements (2 compose hashes, 3
  images; hardware quotes and OS/TDX measurements unchanged) were reviewed into `agent/src/attest/nearai-policy.json`.
  The TEE agent's mainnet decisions verify (`verify-attestation`: TEE pill).
- **Self-reported by default:** model, prompt and harness are self-reported unless the decision is TEE-attested.
- **BTC on Rhea's DEGEN pool:** fixed in 0.2.0 (swap gas) but not yet retested on mainnet.
- **ETH, SOL and BTC through NEAR Intents** need price-oracle floors (next version).
- **No external audit.**

## Judge in 5 minutes

Steps 1–8 are keyless and read-only: no funds, no keys, no accounts. They need Node 20+, curl and internet access.
Step 9 also needs Rust (the toolchain in `contracts/rust-toolchain.toml`, with the `wasm32-unknown-unknown` target and
clippy), `cargo-near` 0.22 and `gitleaks`.

```bash
cd agent && npm ci
```

1. **Read a live vault.** Run `node bin/sledgit.mjs status --vault qwen36-tee.arena2.irontrade.testnet`.
   - **See:** JSON with `"network": "testnet"`, the vault's config (owner, agent, exchange, intents and MPC contracts),
     its policy, usage and balances. On this vault the per-trade cap is 0.5 wNEAR.
2. **Ask for an oversized trade.** Run `node bin/sledgit.mjs preview sell 5 --vault qwen36-tee.arena2.irontrade.testnet`.
   - **See:** `"ok": false, "code": "trade_cap"`.
   - Then run `preview sell 0.01`. **See:** `"ok": true`, plus the owner-pinned `pool_id` and the `band_floor`
     minimum output.
3. **Confirm the vault and the factory have no keys.** Run:
   ```bash
   for a in qwen36-tee.arena2.irontrade.testnet arena2.irontrade.testnet; do curl -s https://rpc.testnet.fastnear.com -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"query","params":{"request_type":"view_access_key_list","finality":"final","account_id":"'$a'"}}'; echo; done
   ```
   - **See:** `"keys": []` twice. Nobody can sign as the vault or replace its code. The factory can only ever create
     vaults with the code it was locked with.
   - The same holds on mainnet, for the factory and a live vault:
     ```bash
     for a in qwen36-tee.arena.sledgit.near arena.sledgit.near; do curl -s https://free.rpc.fastnear.com -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"query","params":{"request_type":"view_access_key_list","finality":"final","account_id":"'$a'"}}'; echo; done
     ```
4. **Match receipts to the chain.** Run `node bin/sledgit.mjs verify ../deploy/testnet/s1/receipts-arena/qwen36-tee/receipts.jsonl`.
   - **See:** `"status": "ok"`, `"onchain": true`, `"sledgit_vault": true`, exit code 0.
   - The receipt's sha256 is in an event emitted by that vault, in the named transaction, with the same direction,
     token and amount. The vault counts as genuine only if it is a direct child of the locked factory, runs the pinned
     code hash and has no keys.
   - Change one character in the receipt and run it again. **See:** exit 1.
   - The legacy receipts (`../deploy/testnet/receipts/receipts.jsonl`) exit 1 by design. The old factory's vaults return
     `"status": "legacy_vault"`, and the first, directly deployed vault returns `"unverified_vault"`.
5. **Verify the attested decisions on mainnet.** Run `node bin/sledgit.mjs verify-attestation ../deploy/mainnet/s1/receipts/qwen36-tee/receipts.jsonl`.
   - **See:** `"tee_pill": true` and exit 0, for every decision the mainnet vault `qwen36-tee.arena.sledgit.near`
     recorded. (The testnet vault's file, `../deploy/testnet/s1/receipts-arena/qwen36-tee/receipts.jsonl`, exits 1 by
     design: 8 of its decisions ran on NEAR AI gateway builds that are not in the pinned policy, and the output names
     each unpinned measurement.) Each decision's checks cover:
     - the vault is a genuine Sledgit vault, and every decision it recorded on chain from that seq has a receipt;
     - the receipt-to-bundle binding (prompt, inputs, reply), and the decision is exactly what the reply says;
     - the request is the published template, and carries the vault, the tick's salt and a final testnet block;
     - the Intel TDX quotes, verified with `dcap-qvl` against Intel-signed collateral fetched via Phala's PCCS;
     - the nonce and signer binding, RTMR3 replay and MRCONFIGID;
     - NEAR AI's boot measurements (MRTD, RTMR0-2), app-id, compose, OS image, KMS, container images and the
       model's signing key, against `agent/src/attest/nearai-policy.json`;
     - the NVIDIA GPU verdict;
     - the model enclave's signature over `model:sha256(request):sha256(response)`;
     - the reply was signed after the anchor block, and the vault recorded the decision within 900 s after the reply.
   - `node bin/sledgit.mjs attest-policy --model Qwen/Qwen3.6-35B-A3B-FP8` fetches fresh reports and marks each
     measured value pinned or NEW.
6. **Ask the vault through MCP, as an agent would.** Run `cd ../mcp && npm ci && npm run smoke`.
   - **See:** through the real stdio server:
     - `get_vault_policy` on `qwen36-tee.arena2.irontrade.testnet` reports `keyless=true`;
     - `preview_trade` for 1000 wNEAR returns `code=trade_cap`;
     - `verify_receipt` on the committed decision returns `status=ok`.
   - To use it from a client, see `mcp/README.md`; it is read-only.
7. **Re-run a house strategy from its receipts.** Run `node bin/sledgit.mjs house-rerun ../deploy/testnet/s1/receipts-house/rebalancer/receipts.jsonl`.
   - **See:** every row has `"hash_match": true` and `"same": true`, exit 0. Each receipt names a published strategy
     version by hash, and deciding again from the inputs it recorded gives the decision it recorded.
   - Every row also has `"decision_consistent": true`: the receipt's decision is exactly the rule's output.
   - Then run `node bin/sledgit.mjs verify ../deploy/testnet/s1/receipts-house/rebalancer/receipts.jsonl`.
     **See:** every receipt `"status": "ok"`, `"onchain": true`, exit 0.
   - Optional, needs archival RPC: add `--check` to `house-rerun`. **See:** `"failed": 0`; each row has
     `"event_matches_decision": true` and `"chain_state_matches": true`. A line that isn't a rules receipt fails it
     (unless `--skip-non-rules`, which counts it).
8. **Rebuild the leaderboard from the chain.** Run
   `node bin/league.mjs check ../deploy/testnet/league/entries.json ../deploy/testnet/league/snapshot.json`.
   - **See:** `"same": true` and exit 0. It reads the chain again at the snapshot's cutoff, re-checks every proof, and
     compares the derived hash with the committed one. Because it re-checks the TEE badge against live Intel
     collateral and the NVIDIA verifier, it takes a minute or two.
   - Offline: `node bin/league.mjs compute ../deploy/testnet/league/inputs.json --out /tmp/league` recomputes the
     snapshot from the saved inputs; the derived hash matches the committed `snapshot.json`.
9. **Run the offline suite.** From the repo root, run `(cd site && npm ci) && tests/run.sh --quick`.
   - **See:** a pass/fail report in `tests/out/`, covering:
     - contract unit tests, clippy and the WASM build;
     - agent and MCP tests;
     - site typecheck and build;
     - a secret scan.

     `--quick` skips the slower sandbox suites, which `tests/run.sh` runs. Without gitleaks the secret scan **fails**
     rather than passing silently (`IT_SKIP_SECRET_SCAN=1` skips it knowingly, and the report says so).

## Architecture

- **Vault** (`contracts/vault`, Rust, near-sdk 5.29.1)
  - **Roles:** one owner and one agent.
  - **What the agent can do:** call `request_swap` (Rhea) and `request_intent_swap` (NEAR Intents), or log a skip.
  - **The contract's checks:**
    - the token pair is allowed, with an owner-pinned pool;
    - the per-trade cap and the rolling 24-hour cap per token;
    - trades per hour and maximum slippage;
    - a minimum price per pair, the band floor;
    - whether the vault is frozen.
  - **Owner powers:** withdraw, freeze, and change policy, which waits 24 hours and can be cancelled. Ownership moves in
    two steps.
  - **Events:** every decision emits a NEP-297 event (`sledgit` 1.2.0) with the receipt hash. Testnet vaults deployed before the rename log the legacy standard name `irontrade`; readers accept both.
- **Factory** (`contracts/factory`): `create_vault` creates `<name>.<factory>`, funds it, points it at the vault code
  stored once as a NEP-591 global contract (pinned by hash) and initialises it, in one batch. Vaults never receive an
  access key. The factory fixes which Rhea, Intents and Chain Signatures contracts every vault uses. `deploy_and_lock.rs`
  checks the deployed config, then deletes the factory's key. It refuses any network but testnet for now.
- **Rhea path:**
  1. quote, then the band check;
  2. deposit, swap and withdraw on the exchange contract;
  3. verify the payout with `get_deposit`, because Rhea's withdraw can swallow a failed payout.
- **NEAR Intents path:**
  1. The vault quotes on Rhea and checks policy and band.
  2. It builds a `token_diff` intent with a V1 nonce.
  3. The MPC network signs it (Chain Signatures) under the vault's own derivation path.
  4. Anyone can settle or expire it later through `intents_settle`. A cancel burns the nonce.
- **Receipts** (`agent/src/receipt.ts`): JCS-canonical JSON holding the inputs, the decision, the model,
  `prompt_sha256` and `harness`. Its sha256 goes on chain with the decision.
  - `verify` matches the receipts it is given to their vault's events. It fails on dry runs unless `--allow-dry-run`
    is set, and never passes a receipt with a problem.
  - Completeness (that no decision is missing) comes from the vault's own event log, not from `verify`.
- **Attestation** (`agent/src/attest/`): with `--attest tee`, the runner works in this order:
  1. It reads a recent final block of the vault's chain and builds the request from the published template; the user
     message carries the vault, a fresh salt and that block.
  2. It takes a NEAR AI Cloud report bound to a nonce derived from the vault, the salt and those exact request bytes.
  3. It keeps the exact request and response bytes and the model enclave's signature.
  4. The receipt commits to the bundle's hash, and the vault's on-chain event commits to the receipt.

  Only open models that NEAR AI runs in its own enclaves (for example Qwen3.6) can earn the badge. Closed models
  served through the gateway (for example Claude or GPT) are gateway-signed and stay self-reported.

### How the leaderboard ranks

- **Only the vault's own record.** The reader lists the vaults the locked factory created and reads the
  events each vault logged from receipts that succeeded. Anything another contract logs is ignored, and so are the
  legacy factory's vaults.
- **Reference prices, not pool prices.** Holdings are rebuilt from deposit, withdraw and trade events and valued at
  Binance NEARUSDT (1-minute closes at event times, hourly for the series); USDC counts as $1. A fill below the reference
  shows up as a cost, the "fill vs reference" gap.
- **Computed benchmarks.** Hold 50/50 and Stake & hold have no vault. Each starts from the entry's own start value, time
  and reference price, rebalances once to 50/50, and pays the entry's own fill-vs-reference rate on that rebalance (0 if
  the entry never traded). Stake & hold compounds the NEAR half at an assumed 4.5% APR; the snapshot states that this is
  an assumption. The Luck baseline is a real house vault trading at random under the same limits.
- **The result.** The ranking metric is vs Hold 50/50 after the agent's gas. The ± is a 95% range from hourly excess
  returns, treated as independent; it understates uncertainty for slow strategies. Each entry also shows its result vs
  its own funded position (never traded, no costs): did trading help at all?
- **Proof per entry.** "Attested model" requires the TEE season check from the season's first seq. "Open rules" requires
  every on-chain decision to have a receipt that `house-rerun` reproduces with a published strategy version. Everything
  else is "Self-reported". A strategy version change mid-season, or a tick outside the published schedule, is flagged.
- **No rank before day 7**, and never for test fixtures or non-genuine vaults.
- **Testnet is not performance.** Decisions use the mainnet reference, but fills happen on testnet pools far from it, so
  on testnet the board shows that records, limits and proofs work, not who trades well.

### What the "Attested model" badge proves

**Proves:**
- The reply bytes were signed with the key NEAR AI Cloud uses for that model (a pinned address). The Intel TDX quote
  that binds the key verified (UpToDate, debug off), and its boot measurements (MRTD, RTMR0-2), OS image, app-id, KMS,
  compose and container image digests are on Sledgit's pinned list (`agent/src/attest/nearai-policy.json`).
- The signed request is the published template with no other parameters, and names this vault, the tick's salt and a
  final block of the vault's chain. The reply was produced for this vault, after that block.
- The decision in the receipt is exactly what the reply says, and the vault recorded it on chain within 900 s after the
  reply.
- For a season: every decision the vault recorded from the season's first seq has such a receipt, and no reply backs
  two receipts.

**Does not prove:**
- **Which model weights produced the reply.** The model name is a label tied to a per-model key that NEAR AI's KMS
  assigns.
- **Which serving code ran at the time of the reply.** The measured configuration runs a launcher that installs any
  release NEAR AI's CI signs and restores the last one from unmeasured storage. The pinned digests are boot defaults,
  and the enclave serves many models. The serving code is trusted as far as NEAR AI's CI signing is.
- **That the request went through NEAR AI Cloud's attested gateway or TLS session.** NEAR AI's docs say a model
  signature isn't bound to the gateway's report.
- **That the GPU NVIDIA attested is in the same VM.** The GPU evidence shares the nonce, not the VM; NVIDIA's verdict
  token isn't signature-checked here.
- **That the agent didn't ask several times** and keep the reply it liked.
- **That the images' builds trace to their source.** Images are pinned by digest; their Sigstore provenance isn't
  verified.

NEAR AI's docs leave the accepted measurements to each verifier. How the list was built and how to refresh it is in
`agent/src/attest/POLICY.md`. A new NEAR AI deployment drops the badge until a person reviews and pins it.

### Trust model

| Trusted | For |
|---|---|
| NEAR validators | Executing the vault's checks |
| Chain Signatures MPC network | Signing only what the vault asks (threshold of honest nodes) |
| NEAR Intents relay and solvers | Filling intents. They can refuse or delay, but can't take more than the signed `token_diff`. On testnet, the self-deployed `intents.near` copy's operator |
| Rhea | Its exchange contract (upgradeable by its operators) |
| NEAR AI Cloud, Intel, NVIDIA | Their attestation roots and NEAR AI's KMS, for the badge only |
| Phala's PCCS | Availability only: it serves Intel-signed collateral, which it can't forge but could withhold |
| FastNEAR (RPC, archival RPC, transactions indexer) | Reading the chain: views, past state, and each vault's transaction list. It could withhold or delay transactions (hiding a decision) or serve wrong state. Checks: the season and `house-rerun --check` compare the indexer's decisions with the vault's own `get_config.seq` and require every seq up to it; events are read from the vault's own succeeded receipts; anyone can re-run the checks against another RPC. It can't sign anything |
| Binance (public klines and ticker) | The reference price and the house strategies' daily candles. It could serve wrong prices, which would change what a rule decides and how the leaderboard values entries. Checks: `house-rerun --check` re-fetches the candles and the 1-minute bar and compares them with the receipt; a different feed can be compared the same way. It never touches funds |

| Not trusted | Why |
|---|---|
| The agent | It should hold only a function-call key for the vault's agent methods: the runner warns about a full-access key, and the deployed testnet agents hold only function-call keys. Either way the vault accepts only agent calls, so its worst case is bad trades inside the caps and above the price floors the owner set (see below). The runner refuses to sign for a vault that isn't a genuine Sledgit vault |
| The live testnet view on the site | A viewer: it can be re-derived from chain events. The simulated season is labelled as sample data |
| The factory's deployer | `arena2.irontrade.testnet` has no keys. Vault policy changes need the owner and a 24-hour wait |

**What the caps bound, concretely.** On `qwen36-tee.arena2.irontrade.testnet`:
- **The limits:**
  - per trade: 0.5 wNEAR;
  - per rolling 24 hours: 3 wNEAR;
  - minimum price: 1.4 USDC per wNEAR (the band floor);
  - at most 12 trades per hour.
- **What that means:** the vault holds less than its daily cap. So an agent, alone or working with someone who moves the
  pool, could sell everything in a day at the floor price, about a third under the 2.10 USDC/wNEAR of its recorded
  trade.
- **What the agent can't do:** withdraw, or trade outside the allowed pair, pool and floor.

The owner chooses all of these; tighter caps bound the worst case further.

## Security

**Internal reviews.** Each round used independent reviewers, given the code but not the author's conclusions. The
dispositions are in `audits/`:
- **Round 1:** 2 High, 9 Medium. All High fixed. 7 Medium fixed; 1 kept by design (#16) and 1 partly kept (#10).
- **Round 2:**
  - contracts: 2 High, 1 Medium and Lows, fixed;
  - agent runner: 21 of 22 findings fixed.
- **Phase reviews:**
  - Phase 1 (this README, `verify`): `phase-1-review.md` / `phase-1-dispositions.md`.
  - Phase 2 (testnet redeploy and lock): `phase-2-review.md`.
  - Phase 3 (house strategies), Phase 4 (leaderboard), Phase 5 (MCP server), and the attestation pinning: each has a
    `*-review.md` and a `*-dispositions.md`.
- **Round 3:** contracts (`round3-contracts.md`: no Critical or High; 1 Medium and 5 Low fixed) and the off-chain
  system (`round3-offchain.md`: 2 High and 1 Medium fixed), with dispositions.
- **Final reviews:** `final-review-1.md` (owner app, daily operations, agent host: no High, 4 Medium fixed) and
  `final-review-2.md` (mainnet tooling, leaderboard, site, public copy: no High, 5 Medium fixed), with dispositions.

**No external audit.** The contracts are new and not externally audited: you can lose what you deposit.

**Testing:**
- **Bound to the real code:** the sandbox tests run against the real Rhea and `intents.near` mainnet binaries, pinned
  by sha256 in `contracts/vault/tests/res/SOURCES.md`.
- **Regression tests:** each review finding that was fixed has one.

**Secrets:** the secret scan (gitleaks) runs in `tests/run.sh`, and a missing scanner fails the run. Keys never live in
the repo.

## Hackathon disclosure

- **Window:** work counts from the hackathon announcement on 2026-10-19 (rules Q-001). All of this repository was
  written inside the window:
  - the earliest file dates from 2026-10-28;
  - there is no pre-hackathon code.
  
  It was built in a local workspace without git history and published at the end of the hackathon, as one commit tagged
  `hackathon-submission` (2026-11-14). Later commits are dated work after that tag. The timeline is checkable on chain
  instead:
  - the first testnet contracts were deployed on 2026-10-28 (`it1793205011-vault.testnet`,
    `it1793205219-owner.testnet` and its sub-accounts);
  - the testnet factory `arena2.irontrade.testnet` and its vaults followed;
  - every decision since carries a block timestamp (`deploy/testnet/`).
- **Pre-existing libraries and tools** (Q-005):
  - near-sdk 5.29.1, cargo-near 0.22, near-sandbox and near-api (tests);
  - near-api-js 7.2.0, tsx, TypeScript;
  - the MCP TypeScript SDK;
  - `@phala/dcap-qvl` 0.7.0 (Intel TDX quote verification), `@noble/curves`, `@noble/hashes`;
  - Next.js 16, React 19 and Playwright (site and screenshots);
  - the pinned mainnet binaries of Rhea and `intents.near` (tests only);
  - Python 3 (spikes).
- **No earlier product:** no product on another chain is part of this submission.
- **AI-assisted development:** much of the code, tests and documentation was written with AI coding assistants under
  human direction and review. Audit rounds used separate AI reviewers.

## Repository layout

- `contracts/`:
  - `vault/`, with `examples/`: the testnet deploy-and-lock, the factory deploy script (plan mode by default), the season
    reference entries (`season1_mainnet.rs`, plan mode by default), arena setup, the owner's
    escape hatches (`owner.rs`) and the suite;
  - `factory/`;
  - `mock-mpc/`: a test stand-in for Chain Signatures;
  - `test-token/`: NEP-141 for tests.
- `agent/`: the runner CLI, the arena, receipts, attestation (with the pinned NEAR AI policy), house strategies
  (`src/strategies/`), the leaderboard reader (`src/league/`, run with `bin/league.mjs`), `SKILL.md`, and tests.
  - House rules: `rules.ts` (version 3; versions 1 and 2 frozen in `rules-v1.ts` and `rules-v2.ts` for their receipts).
  - `trend-vol.ts`: the trend and volatility ensemble (and its staked version); `house.ts` lists every rule `house` can run.
  - Staked rules: `staked.ts` runs a version 3 rule with the NEAR side held as stNEAR (Meta Pool), adding `stake` and
    `unstake` decisions between wNEAR and stNEAR on Rhea rated pool 3514. Mainnet only; testnet has no staking token.
  - Backtest: `src/backtest/` runs every skill with the live decide code over `data/near-usdt-1d.json`
    (`bin/backtest.mjs`); results feed the site's Skills page.
- `mcp/`: the read-only MCP server, with `server.json` for the MCP Registry.
- `skills/sledgit-vault/`: the agent skill, laid out for `npx skills add`.
- `site/`: the website (Next.js static export).
- `deploy/`:
  - `testnet/`: lock, arena, suite and perf results;
    - `s1/receipts-arena/`, `s1/receipts-house/`: season s1 decisions on the round-3 vaults (`arena2.`), with TEE evidence;
    - `receipts-arena/`, `receipts-house/`: earlier decisions on the retired `arena.` vaults, kept as history;
    - `league/`: the leaderboard registry (`entries.json`), saved inputs, snapshot and per-agent records (`SCHEMA.md`);
    - `receipts/`: the legacy vaults' receipts;
  - `vercel/`: the preview deploy.
- `tests/`: `tests/run.sh` runs every check and writes a report (`tests/README.md`).
- `audits/`: review findings and dispositions.
- `spikes/`: experiments behind design decisions. Each has its own README:
  - `chainsig-intents`: a policy-checked intent signed by the MPC;
  - `chainsig-hyperliquid`: an account (not yet the vault) signing a Hyperliquid order;
  - `near-ai-tee`: a TEE spike;
  - `arb-paper`: no profitable loop in 320 checks;
  - `backtest`: 6 years of NEAR data; only staking beat holding with confidence.
- `prototype/`: the first single-file version, kept for reference.

## Roadmap

1. Mainnet house vaults: volatility target, breakout, band rebalance and a staked rule, as reference entries.
2. Price-oracle floors per pair, so pairs without a Rhea pool (SOL, gold, EUR stablecoins inside NEAR Intents) can be
   traded under the same limits.
3. The public factory (live): anyone can create a small vault (about 0.1–0.2 NEAR of storage plus
   their deposit). Beta deposit cap, set by the factory for the life of each vault: the owner's net deposits per token
   (deposits made with `ft_transfer_call`, minus withdrawals) can't exceed it, and the excess is sent straight back.
   The factory's admin account (`sledgit.near`) can change the caps for every vault (`set_deposit_caps`, then
   `push_deposit_caps`, which delivers each change to each vault once) and the NEAR deposit range for new vaults. It
   can raise, lower or remove the caps and can stop new deposits or new vaults; it can't move funds or touch any
   vault's code, limits, agent or withdrawals. It hands over in two steps and can renounce the role for good.
   It isn't a ceiling on what a vault can hold: a plain `ft_transfer` or a NEAR Intents transfer into the vault isn't
   counted. The per-trade and daily limits still bound what the agent can trade, and the leaderboard unranks an entry
   whose balances don't match its recorded deposits.
   - Two agent entries run from this factory so far, each with its own owner and agent account.
   - Agent software holds only a function-call key scoped to its vault with a finite allowance. Each agent account also
     has a separate full-access recovery key for its gas money; moving those keys offline is still open.
   - The reproducible build hash is published at the release tag. Deployed vaults never change: a new version means a
     new factory and vaults that owners choose to move to.
4. No fees: the contracts take none, and none are planned on chain.
5. Badge hardening: binding to the gateway's TLS session, Sigstore provenance for the pinned images, NVIDIA token
   signature checks, and keeping each quote's Intel collateral with the evidence.
6. List the MCP server in the MCP Registry, and publish the skill (`npx skills add`, ClawHub).
7. A hardware (TPM2) badge.

## License

MIT. See [LICENSE](LICENSE).
