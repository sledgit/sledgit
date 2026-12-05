// `sledgit trials`: run cards through the trials on CoinGecko's hourly candles for the allowed pools. Read-only.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { USDC, WSOL, type AllowList } from "../coingecko/allowlist.js";
import { ATTRIBUTION, CoinGecko } from "../coingecko/client.js";
import { loadAllowList } from "../solana/paper.js";
import { type Candle, parseCandles } from "./backtest.js";
import { parseCard, type Card } from "./card.js";
import { board, runTrials, type Field, type TrialResult } from "./trials.js";

export const TRIALS_USAGE = `sledgit trials --cards <card.json or folder> --allow <allowed-pools.json> [--hours 2000] [--cache <folder>] [--out <file>]
  Runs each card's rules over the last hours of CoinGecko candles for every allowed pool and prints the board.
  Needs COINGECKO_API_KEY unless every pool is already in the cache. A replay of past prices, not a forecast.`;

const HOUR = 3600, FRESH_MS = 3_600_000;

/** A pool's last `hours` candles, from the cache when it is under an hour old. */
export async function candlesFor(cg: Pick<CoinGecko, "ohlcv"> | undefined, network: string, pool: string, hours: number, cache: string | undefined, now: number): Promise<Candle[]> {
  const file = cache && join(cache, `${pool}.json`);
  if (file && existsSync(file)) {
    const c = JSON.parse(readFileSync(file, "utf8")) as { saved: number; hours: number; candles: Candle[] };
    if (c.hours >= hours && (now - c.saved < FRESH_MS || !cg)) return c.candles.slice(-hours);
  }
  if (!cg) throw new Error(`no candles cached for ${pool} and no CoinGecko key`);
  let all: Candle[] = [], before: number | undefined;
  while (all.length < hours) {
    const page = parseCandles(await cg.ohlcv(network, pool, { limit: 1000, before }));
    const older = page.filter((c) => before === undefined || c[0] < before);
    if (older.length === 0) break;
    all = [...older, ...all];
    before = older[0][0];
    if (page.length < 1000) break;
  }
  // The hour still open is not a finished candle.
  all = all.filter((c) => c[0] + HOUR <= now / 1000).slice(-hours);
  if (file) writeFileSync(file, JSON.stringify({ saved: now, hours, candles: all }));
  return all;
}

export function loadCards(path: string): Card[] {
  const files = statSync(path).isDirectory() ? readdirSync(path).filter((f) => f.endsWith(".json")).sort().map((f) => join(path, f)) : [path];
  return files.map((f) => { try { return parseCard(JSON.parse(readFileSync(f, "utf8"))); } catch (e) { throw new Error(`${f}: ${(e as Error).message}`); } });
}

/** Tokens bought with SOL or USDC, one pool per token (its deepest), so no token is counted twice. */
export function fieldPools(allow: AllowList): AllowList["pools"] {
  const best = new Map<string, AllowList["pools"][number]>();
  for (const p of allow.pools) {
    if ((p.quote !== WSOL && p.quote !== USDC) || p.base === WSOL || p.base === USDC) continue;
    const cur = best.get(p.base);
    if (!cur || p.reserve_usd > cur.reserve_usd) best.set(p.base, p);
  }
  return [...best.values()];
}

export function printBoard(rs: TrialResult[], log: (s: string) => void): void {
  rs.forEach((r, i) => {
    log(`${String(i + 1).padStart(2)}. ${r.name}  ${r.passed}/${r.of}  $1,000 -> $${Math.round(r.bot_usd)} (holding: $${Math.round(r.hold_usd)})${r.claimed.engine ? `  [claims: ${r.claimed.engine}]` : ""}`);
    for (const e of r.events) log(`      ${e.pass ? "PASS" : "FAIL"}  ${e.name}: ${e.why}`);
  });
}

export async function trials(argv: string[], env: NodeJS.ProcessEnv, deps: { log?: (s: string) => void; now?: () => number; cg?: Pick<CoinGecko, "ohlcv"> } = {}): Promise<number> {
  const log = deps.log ?? console.log;
  const { values: v } = parseArgs({ args: argv, options: { cards: { type: "string" }, allow: { type: "string" }, hours: { type: "string", default: "2000" }, cache: { type: "string" }, out: { type: "string" }, help: { type: "boolean" } } });
  if (v.help || !v.cards || !v.allow) { log(TRIALS_USAGE); return v.help ? 0 : 2; }
  const hours = Number(v.hours);
  if (!Number.isInteger(hours) || hours < 500 || hours > 4000) throw new Error("--hours must be a whole number from 500 to 4000");
  const allow = loadAllowList(v.allow), now = (deps.now ?? Date.now)();
  const cg = deps.cg ?? (env.COINGECKO_API_KEY ? new CoinGecko(env.COINGECKO_API_KEY) : undefined);
  if (v.cache) mkdirSync(v.cache, { recursive: true });
  const fields: Field[] = [];
  for (const p of fieldPools(allow)) {
    const candles = await candlesFor(cg, allow.rules.network, p.pool, hours, v.cache, now);
    fields.push({ pool: p.pool, symbol: `${p.base_symbol}/${p.quote_symbol}`, money: p.money, depth_usd: p.reserve_usd / 2, candles });
  }
  const results = board(loadCards(v.cards).map((c) => runTrials(c, fields)));
  printBoard(results, log);
  log(ATTRIBUTION);
  if (v.out) writeFileSync(v.out, JSON.stringify({ schema: "sledgit.trials-board/1", generated_at: new Date(now).toISOString(), attribution: ATTRIBUTION, results }, null, 1));
  return 0;
}
