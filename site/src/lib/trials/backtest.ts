// COPY of agent/src/trials/backtest.ts so the browser runs the same code. Do not edit: run scripts/sync-trials.mjs.
// Replay a card's rules over hourly candles. The bot decides at each hour's close and is filled at the next hour's
// open, so it never trades on a price it could not have seen. Every fill pays the pool fee and price impact.
import type { Cond, Rules } from "./card";
import { MAX_HOURS } from "./card";

/** [time (s), open, high, low, close, volume in USD], oldest first. */
export type Candle = [number, number, number, number, number, number];
export interface Costs { start_usd: number; fee: number; /** One side of the pool in USD: price impact = trade / depth. */ depth_usd: number }
export const START_USD = 1_000, POOL_FEE = 0.003;
/** Every card starts after the same warm-up, so cards with short and long look-backs are scored on the same hours. */
export const WARMUP = MAX_HOURS;

export interface Run { t: number[]; equity: number[]; buys: number; sells: number; costs_usd: number; hours_held: number }
/** What a bot does this hour, given whether it holds the token. */
export type Decide = (i: number, pos: { held: boolean; gain: number; hours: number }) => "buy" | "sell" | null;

type Obj = Record<string, unknown>;
/** CoinGecko's answer (newest first) as clean candles, oldest first. Rows that are not six finite numbers are dropped. */
export function parseCandles(json: unknown): Candle[] {
  const a = ((json as Obj)?.data as Obj)?.attributes as Obj | undefined;
  const list = Array.isArray(a?.ohlcv_list) ? (a!.ohlcv_list as unknown[]) : [];
  const rows = list.filter((r): r is Candle => Array.isArray(r) && r.length === 6 && r.every((x) => typeof x === "number" && Number.isFinite(x)) && r[1] > 0 && r[4] > 0);
  return [...new Map(rows.map((r) => [r[0], r])).values()].sort((x, y) => x[0] - y[0]);
}

const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
function signal(c: Cond, candles: Candle[], i: number, pos: { gain: number; hours: number }): number {
  const h = c.hours ?? 1, close = candles[i][4];
  switch (c.signal) {
    case "change": return (close / candles[i - h][4] - 1) * 100;
    case "vs_average": return (close / avg(candles.slice(i - h + 1, i + 1).map((x) => x[4])) - 1) * 100;
    case "volume_surge": { const m = avg(candles.slice(i - h, i).map((x) => x[5])); return m > 0 ? candles[i][5] / m : 0; }
    case "gain": return pos.gain;
    case "held": return pos.hours;
  }
}
const holds = (c: Cond, v: number) => (c.op === "above" ? v > c.value : v < c.value);

/** The card's rules as a decision per hour. */
export const ruleBot = (r: Rules, candles: Candle[]): Decide => (i, pos) => {
  if (!pos.held) return r.buy_when.every((c) => holds(c, signal(c, candles, i, pos))) ? "buy" : null;
  return r.sell_when.some((c) => holds(c, signal(c, candles, i, pos))) ? "sell" : null;
};
/** Buy at the start and never sell: the bar every card is measured against. */
export const holdBot: Decide = (_i, pos) => (pos.held ? null : "buy");

/** Seeded uniform numbers (mulberry32), so a random bot is the same bot every run. */
export function rng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}
/** A bot that buys and sells at random, as often as `like` did and holding about as long. */
export function randomBot(like: Pick<Run, "buys" | "sells" | "hours_held" | "t">, seed: number): Decide {
  const r = rng(seed), hours = like.t.length;
  const pBuy = Math.min(1, like.buys / Math.max(1, hours - like.hours_held)), pSell = Math.min(1, like.sells / Math.max(1, like.hours_held));
  return (_i, pos) => (pos.held ? (r() < pSell ? "sell" : null) : r() < pBuy ? "buy" : null);
}

export function simulate(bot: Decide, stake: number, candles: Candle[], c: Costs, from = WARMUP, to = candles.length): Run {
  let cash = c.start_usd, tokens = 0, paid = 0, since = 0, order: "buy" | "sell" | null = null;
  const out: Run = { t: [], equity: [], buys: 0, sells: 0, costs_usd: 0, hours_held: 0 };
  for (let i = from; i < to; i++) {
    const open = candles[i][1], close = candles[i][4];
    if (order === "buy" && cash > 1) {
      const usd = cash * stake, cost = usd * (c.fee + usd / c.depth_usd);
      cash -= usd; tokens += (usd - cost) / open; paid = usd; since = i; out.buys++; out.costs_usd += cost;
    } else if (order === "sell" && tokens > 0) {
      const usd = tokens * open, cost = usd * (c.fee + usd / c.depth_usd);
      cash += usd - cost; tokens = 0; out.sells++; out.costs_usd += cost;
    }
    const held = tokens > 0;
    if (held) out.hours_held++;
    out.t.push(candles[i][0]);
    out.equity.push(cash + tokens * close);
    order = bot(i, { held, gain: held ? (tokens * close / paid - 1) * 100 : 0, hours: held ? i - since : 0 });
  }
  return out;
}

export const total = (r: Run, lo = 0, hi = r.equity.length): number => r.equity[hi - 1] / (lo === 0 ? START_USD : r.equity[lo - 1]) - 1;
/** The deepest fall from a high, as a negative share. */
export function deepestFall(r: Run): number {
  let peak = START_USD, dd = 0;
  for (const v of r.equity) { peak = Math.max(peak, v); dd = Math.min(dd, v / peak - 1); }
  return dd;
}
