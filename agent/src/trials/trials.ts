// The trials: every card runs the same events on the same tokens and hours. An event is passed or failed, and a
// failure says why in a sentence. Results are a replay of past prices, not a forecast.
import { createHash } from "node:crypto";
import { type Card, rulesHash } from "./card.js";
import { type Candle, type Run, deepestFall, holdBot, POOL_FEE, randomBot, ruleBot, simulate, START_USD, total, WARMUP } from "./backtest.js";

export const TRIALS_SCHEMA = "sledgit.trials/1";
export interface Field { pool: string; symbol: string; money: string; depth_usd: number; candles: Candle[] }
export interface Event { id: "starts" | "costs" | "holding" | "unseen" | "falls" | "luck"; name: string; pass: boolean; why: string }
export interface TokenResult { symbol: string; pool: string; candles_sha256: string; bot: number; hold: number; buys: number; sells: number; costs_usd: number; deepest_fall: number; hold_deepest_fall: number }
export interface TrialResult {
  schema: typeof TRIALS_SCHEMA; name: string; idea: string; rules_sha256: string;
  claimed: { builder?: string; engine?: string; model?: string };
  window: { from: string; to: string; hours: number; unseen_from: string };
  tokens: TokenResult[]; events: Event[]; passed: number; of: number;
  /** Average over the tokens: what $1,000 became, and the same for simply holding. */
  bot_usd: number; hold_usd: number;
}

/** The last third of the hours is kept out of a builder's practice view and scored separately. */
export const UNSEEN_SHARE = 1 / 3;
export const RANDOM_BOTS = 200, LUCK_BAR = 0.9, MIN_TRADES = 3, MIN_HOURS = WARMUP + 240;
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const pct = (x: number) => `${x >= 0 ? "+" : "-"}${Math.abs(x * 100).toFixed(1)}%`;
const usd = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;
const iso = (t: number) => new Date(t * 1000).toISOString();
const sha = (c: Candle[]) => createHash("sha256").update(JSON.stringify(c)).digest("hex");

/** Fields cut to the stretch of time they all cover, so every token is replayed over the same days. A pool with
 * missing hours simply has fewer candles in that stretch. */
export function align(fields: Field[]): Field[] {
  const ok = fields.filter((f) => f.candles.length >= MIN_HOURS);
  if (ok.length === 0) return [];
  const from = Math.max(...ok.map((f) => f.candles[0][0]));
  return ok.map((f) => ({ ...f, candles: f.candles.filter((c) => c[0] >= from) })).filter((f) => f.candles.length >= MIN_HOURS);
}

export function runTrials(card: Card, fields: Field[]): TrialResult {
  const fs = align(fields);
  if (fs.length === 0) throw new Error(`no token has ${MIN_HOURS} hours of candles`);
  const t0 = Math.max(...fs.map((f) => f.candles[WARMUP][0])), t1 = Math.max(...fs.map((f) => f.candles[f.candles.length - 1][0]));
  const scored = Math.round((t1 - t0) / 3600), cutAt = t0 + Math.floor(scored * (1 - UNSEEN_SHARE)) * 3600;
  const cut = (r: Run) => Math.max(1, r.t.findIndex((t) => t >= cutAt));
  const runs = fs.map((f) => {
    const c = { start_usd: START_USD, fee: POOL_FEE, depth_usd: f.depth_usd };
    return { f, c, bot: simulate(ruleBot(card.rules, f.candles), card.rules.stake, f.candles, c), hold: simulate(holdBot, 1, f.candles, c) };
  });
  const tokens: TokenResult[] = runs.map(({ f, bot, hold }) => ({
    symbol: f.symbol, pool: f.pool, candles_sha256: sha(f.candles), bot: total(bot), hold: total(hold), buys: bot.buys, sells: bot.sells,
    costs_usd: bot.costs_usd, deepest_fall: deepestFall(bot), hold_deepest_fall: deepestFall(hold),
  }));
  const trades = tokens.reduce((s, t) => s + t.buys + t.sells, 0), costs = mean(tokens.map((t) => t.costs_usd));
  const bot = mean(tokens.map((t) => t.bot)), hold = mean(tokens.map((t) => t.hold));
  const beat = tokens.filter((t) => t.bot > t.hold).length;
  const late = (r: Run) => total(r, cut(r)), early = (r: Run) => total(r, 0, cut(r));
  const lateBot = mean(runs.map((r) => late(r.bot))), lateHold = mean(runs.map((r) => late(r.hold)));
  const earlyBot = mean(runs.map((r) => early(r.bot))), earlyHold = mean(runs.map((r) => early(r.hold)));
  const fall = mean(tokens.map((t) => t.deepest_fall)), holdFall = mean(tokens.map((t) => t.hold_deepest_fall));
  // Random bots: each trades as often as the card did on that token and holds about as long.
  const random: number[] = [];
  for (let k = 0; k < RANDOM_BOTS; k++) random.push(mean(runs.map((r, j) => total(simulate(randomBot(r.bot, 1 + k * 1000 + j), card.rules.stake, r.f.candles, r.c)))));
  const beaten = random.filter((x) => bot > x).length / RANDOM_BOTS;
  const started = trades >= MIN_TRADES;

  const events: Event[] = [
    { id: "starts", name: "Shows up", pass: started,
      why: started ? `Made ${trades} trades across ${tokens.length} tokens.` : `Made ${trades} trades in ${Math.round(scored / 24)} days. A bot that does not trade cannot be judged.` },
    { id: "costs", name: "Keeps money after costs", pass: bot > 0,
      why: `${usd(START_USD)} became ${usd(START_USD * (1 + bot))} on average, after ${usd(costs)} in fees and price impact.` },
    { id: "holding", name: "Beats doing nothing", pass: beat * 2 > tokens.length,
      why: `Beat simply buying and holding on ${beat} of ${tokens.length} tokens (bot ${pct(bot)}, holding ${pct(hold)}).` },
    { id: "unseen", name: "Works on weeks it never saw", pass: lateBot > lateHold,
      why: `Practice weeks: bot ${pct(earlyBot)}, holding ${pct(earlyHold)}. Unseen weeks: bot ${pct(lateBot)}, holding ${pct(lateHold)}.` },
    { id: "falls", name: "Survives the bad days", pass: fall > holdFall,
      why: `Its deepest fall averaged ${pct(fall)}; holding's was ${pct(holdFall)}.` },
    { id: "luck", name: "Is not just luck", pass: started && beaten >= LUCK_BAR,
      why: started ? `Did better than ${Math.round(beaten * 100)}% of ${RANDOM_BOTS} bots trading at random as often. The bar is ${LUCK_BAR * 100}%.` : "Nothing to compare: it did not trade." },
  ];
  const claimed = Object.fromEntries((["builder", "engine", "model"] as const).filter((k) => card[k]).map((k) => [k, card[k]]));
  return {
    schema: TRIALS_SCHEMA, name: card.name, idea: card.idea, rules_sha256: rulesHash(card.rules), claimed,
    window: { from: iso(t0), to: iso(t1), hours: scored, unseen_from: iso(cutAt) },
    tokens, events, passed: events.filter((e) => e.pass).length, of: events.length, bot_usd: START_USD * (1 + bot), hold_usd: START_USD * (1 + hold),
  };
}

/** The board: most events passed first; ties go to the better result against holding. Same rules under two names is one bot. */
export function board(results: TrialResult[]): TrialResult[] {
  const seen = new Set<string>();
  return [...results].sort((a, b) => b.passed - a.passed || (b.bot_usd - b.hold_usd) - (a.bot_usd - a.hold_usd) || a.name.localeCompare(b.name))
    .filter((r) => !seen.has(r.rules_sha256) && seen.add(r.rules_sha256));
}
