// `sledgit trials`: run cards through the trials on CoinGecko's hourly candles for the allowed pools. Read-only.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadAllowList, USDC, WSOL, type AllowList } from "../coingecko/allowlist.js";
import { ATTRIBUTION, CoinGecko } from "../coingecko/client.js";
import { type Candle, parseCandles } from "./backtest.js";
import { parseCard, rulesHash, type Card } from "./card.js";
import { board, runTrials, type Field, type TrialResult } from "./trials.js";
import { allMenuCards, MENU_SCHEMA, type MenuEntry, type MenuFile } from "./menu.js";

export const TRIALS_USAGE = `sledgit trials --cards <card.json or folder> [--cards ...] --allow <allowed-pools.json> [--hours 2000] [--cache <folder>] [--out <file>] [--menu-out <file>]
  Runs each card's rules over the last hours of CoinGecko candles for every allowed pool and prints the board.
  Every card on one day runs over the same hours, ending at the last 00:00 UTC. With --cache, a candle is fetched
  once and a card's result for the day is worked out once. Needs COINGECKO_API_KEY unless the cache has the candles.
  --menu-out writes the result of every bot the page's menu can build (once a day; results only, no prices).
  A replay of past prices, not a forecast.`;

const HOUR = 3600;
/** No hour has finished since the cache was saved, so CoinGecko has no new candle for it. */
const sameHour = (a: number, b: number) => Math.floor(a / 3_600_000) === Math.floor(b / 3_600_000);

interface Cached { saved: number; candles: Candle[]; /** The pool has no older candles than the first one here. */ complete?: boolean; /** When every candle on file was last fetched. */ full?: number }
/** Stored candles are all fetched again after this long (CoinGecko's API terms ask for a refresh at least every 24 hours). */
export const REFRESH_MS = 24 * 3_600_000;
const merge = (a: Candle[], b: Candle[]): Candle[] => [...new Map([...a, ...b].map((c) => [c[0], c])).values()].sort((x, y) => x[0] - y[0]);

/** A pool's last `hours` candles. Within a day a later call asks CoinGecko only for the hours since the newest candle
 * on file (and for older ones only if more history is wanted), at most once an hour per pool. Once a day the whole
 * window is fetched again. */
export async function candlesFor(cg: Pick<CoinGecko, "ohlcv"> | undefined, network: string, pool: string, hours: number, cache: string | undefined, now: number): Promise<Candle[]> {
  const file = cache && join(cache, `${pool}.json`);
  const had: Cached | undefined = file && existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Cached) : undefined;
  const stale = !!cg && !!had && now - (had.full ?? 0) >= REFRESH_MS;
  let all = stale ? [] : (had?.candles ?? []), complete = stale ? false : (had?.complete ?? false), full = stale || !had ? now : had.full!;
  const enough = () => all.length >= hours || complete;
  if (!cg || (had && !stale && enough() && sameHour(had.saved, now))) {
    if (all.length === 0) throw new Error(`no candles cached for ${pool} and no CoinGecko key`);
    return all.slice(-hours);
  }
  const finished = (cs: Candle[]) => cs.filter((c) => c[0] + HOUR <= now / 1000);
  if (all.length > 0) {
    // Newer hours: page back from now until the page reaches what is already on file.
    const newest = all[all.length - 1][0];
    const missing = Math.floor(now / 1000 / HOUR) - newest / HOUR - 1;
    for (let before: number | undefined, fresh: Candle[] = []; missing > 0; ) {
      const page = parseCandles(await cg.ohlcv(network, pool, { limit: Math.min(1000, missing + 2), before }));
      fresh = merge(page, fresh);
      if (page.length === 0 || page[0][0] <= newest || page.length < Math.min(1000, missing + 2)) { all = merge(all, finished(fresh)); break; }
      before = page[0][0];
    }
  }
  // Older hours, only when more history is wanted than is on file.
  while (!enough()) {
    const before = all.length > 0 ? all[0][0] : undefined;
    const page = finished(parseCandles(await cg.ohlcv(network, pool, { limit: 1000, before }))).filter((c) => before === undefined || c[0] < before);
    all = merge(page, all);
    if (page.length < 999) complete = true;
  }
  if (file) writeFileSync(file, JSON.stringify({ saved: now, full, candles: all, ...(complete ? { complete } : {}) } satisfies Cached));
  return all.slice(-hours);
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

/** The trial code's own fingerprint: a saved result is only reused by the code that produced it. Run from source it
 * is the hash of the trial files; run as one bundled file it is the hash of that file. */
let engine: string | undefined;
function engineSha(): string {
  if (engine) return engine;
  const h = createHash("sha256");
  try { h.update(["backtest.ts", "trials.ts", "card.ts", "sha256.ts"].map((f) => readFileSync(new URL(f, import.meta.url), "utf8").replace(/\r\n/g, "\n")).join("\n")); }
  catch { h.update(readFileSync(new URL(import.meta.url))); }
  return (engine = h.digest("hex"));
}
const DAY = 86_400;
export interface CacheStats { candle_calls: number; pools: number; results_reused: number; results_run: number }

/** A card's result over one day's field. The same rules over the same candles always give the same result, so it is
 * worked out once and kept; only the name and the claims come from the card in hand. */
export function cachedTrials(card: Card, fields: Field[], dir: string | undefined, stats: CacheStats): TrialResult {
  const key = createHash("sha256").update(JSON.stringify([engineSha(), rulesHash(card.rules), fields.map((f) => [f.pool, f.depth_usd, f.candles.length, f.candles[0]?.[0], f.candles.at(-1)])])).digest("hex");
  const file = dir && join(dir, `${key}.json`);
  let r: TrialResult;
  if (file && existsSync(file)) { r = JSON.parse(readFileSync(file, "utf8")) as TrialResult; stats.results_reused++; }
  else { r = runTrials(card, fields); stats.results_run++; if (file) writeFileSync(file, JSON.stringify(r)); }
  const claimed = Object.fromEntries((["builder", "engine", "model"] as const).filter((k) => card[k]).map((k) => [k, card[k]]));
  return { ...r, name: card.name, idea: card.idea, claimed };
}

/** Results for every bot the page's menu can build, keyed by rules fingerprint. Results only: no prices. */
export function buildMenu(cards: Card[], fields: Field[], dir: string | undefined, stats: CacheStats, field_until: string): MenuFile {
  const results: Record<string, MenuEntry> = {};
  let first: TrialResult | undefined;
  for (const c of cards) {
    const r = cachedTrials(c, fields, dir, stats);
    first ??= r;
    results[r.rules_sha256] = { passed: r.passed, bot_usd: Math.round(r.bot_usd * 100) / 100, hold_usd: Math.round(r.hold_usd * 100) / 100,
      trades: r.tokens.reduce((n, t) => n + t.buys + t.sells, 0), pass: r.events.map((e) => (e.pass ? "1" : "0")).join(""), why: r.events.map((e) => e.why) };
  }
  return { schema: MENU_SCHEMA, field_until, attribution: ATTRIBUTION, days: first ? Math.round(first.window.hours / 24) : 0, tokens: first?.tokens.length ?? 0,
    events: first?.events.map((e) => e.name) ?? [], results };
}

/** One field a day: every card that day runs over the same hours, ending at the last 00:00 UTC. `live` is the same
 * tokens with every finished candle up to now, for the live record. */
export async function dayFields(cg: Pick<CoinGecko, "ohlcv"> | undefined, allow: AllowList, hours: number, cache: string | undefined, now: number): Promise<{ fields: Field[]; live: Field[]; until: number }> {
  const until = Math.floor(now / 1000 / DAY) * DAY;
  const fields: Field[] = [], live: Field[] = [];
  for (const p of fieldPools(allow)) {
    const all = await candlesFor(cg, allow.rules.network, p.pool, hours + 24, cache, now);
    const f = { pool: p.pool, symbol: `${p.base_symbol}/${p.quote_symbol}`, money: p.money, depth_usd: Math.round(p.reserve_usd / 2) };
    fields.push({ ...f, candles: all.filter((c) => c[0] < until).slice(-hours) });
    live.push({ ...f, candles: all });
  }
  return { fields, live, until };
}

export async function trials(argv: string[], env: NodeJS.ProcessEnv, deps: { log?: (s: string) => void; now?: () => number; cg?: Pick<CoinGecko, "ohlcv"> } = {}): Promise<number> {
  const log = deps.log ?? console.log;
  const { values: v } = parseArgs({ args: argv, options: { cards: { type: "string", multiple: true }, allow: { type: "string" }, hours: { type: "string", default: "2000" }, cache: { type: "string" }, out: { type: "string" }, "menu-out": { type: "string" }, help: { type: "boolean" } } });
  if (v.help || !v.cards?.length || !v.allow) { log(TRIALS_USAGE); return v.help ? 0 : 2; }
  const hours = Number(v.hours);
  if (!Number.isInteger(hours) || hours < 500 || hours > 4000) throw new Error("--hours must be a whole number from 500 to 4000");
  const allow = loadAllowList(v.allow), now = (deps.now ?? Date.now)();
  const stats: CacheStats = { candle_calls: 0, pools: 0, results_reused: 0, results_run: 0 };
  const real = deps.cg ?? (env.COINGECKO_API_KEY ? new CoinGecko(env.COINGECKO_API_KEY) : undefined);
  const cg = real && { ohlcv: (...a: Parameters<CoinGecko["ohlcv"]>) => { stats.candle_calls++; return real.ohlcv(...a); } };
  const results_dir = v.cache && join(v.cache, "results");
  if (results_dir) mkdirSync(results_dir, { recursive: true });
  const { fields, until } = await dayFields(cg, allow, hours, v.cache, now);
  stats.pools = fields.length;
  const results = board(v.cards.flatMap(loadCards).map((c) => cachedTrials(c, fields, results_dir, stats)));
  printBoard(results, log);
  log(`Field: ${fields.length} tokens to ${new Date(until * 1000).toISOString().slice(0, 10)} 00:00 UTC. CoinGecko calls: ${stats.candle_calls}. Results reused: ${stats.results_reused}, worked out: ${stats.results_run}.`);
  log(ATTRIBUTION);
  if (v.cache) {
    const f = join(v.cache, "stats.jsonl");
    writeFileSync(f, (existsSync(f) ? readFileSync(f, "utf8") : "") + JSON.stringify({ at: new Date(now).toISOString(), ...stats }) + "\n");
  }
  if (v["menu-out"]) {
    const field_until = new Date(until * 1000).toISOString();
    const had = existsSync(v["menu-out"]) ? (JSON.parse(readFileSync(v["menu-out"], "utf8")) as MenuFile) : undefined;
    if (had?.field_until === field_until) log(`Menu: already built for ${field_until.slice(0, 10)}.`);
    else { const m = buildMenu(allMenuCards(), fields, results_dir, stats, field_until); writeFileSync(v["menu-out"], JSON.stringify(m)); log(`Menu: ${Object.keys(m.results).length} bots.`); }
  }
  if (v.out) writeFileSync(v.out, JSON.stringify({ schema: "sledgit.trials-board/1", generated_at: new Date(now).toISOString(), field_until: new Date(until * 1000).toISOString(), attribution: ATTRIBUTION, results }, null, 1));
  return 0;
}
