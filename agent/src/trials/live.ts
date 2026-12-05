// A card live: each hour its rules decide on the newest finished candle of every token, and the decisions are written
// to the card's own Solana vault before the next candle exists. A replay can be tuned until it looks good; a record
// made before the result cannot. The live result is the same replay code, started at the hour the card went live.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ATTRIBUTION, CoinGecko } from "../coingecko/client.js";
import { appendLine, canonical, type Json } from "../receipt.js";
import { SolanaVault } from "../solana/adapter.js";
import { DEFAULT_POOL, loadSolanaKey, SOLANA_NETS } from "../solana/arena.js";
import { loadAllowList } from "../solana/paper.js";
import { Pubkey } from "../solana/tx.js";
import type { TxResult } from "../vault.js";
import { type Candle, holdBot, POOL_FEE, ruleBot, simulate, START_USD, total, WARMUP } from "./backtest.js";
import { type Card, rulesHash } from "./card.js";
import { candlesFor, fieldPools, loadCards } from "./cli.js";
import type { Field } from "./trials.js";

export const LIVE_SCHEMA = "sledgit.card-live/1";
const HOUR = 3600;
export interface LiveDecision { pool: string; symbol: string; action: "buy" | "sell" | "wait" | "keep"; close: number }
export interface LiveRow { schema: typeof LIVE_SCHEMA; rules_sha256: string; hour: string; decisions: LiveDecision[]; receipt_hash: string; tx: string }
export interface LiveCard {
  name: string; rules_sha256: string; vault: string; since: string; hours: number; recorded: number;
  bot_usd: number; hold_usd: number; trades: number; last?: { hour: string; tx: string; url: string; buys: number; sells: number };
}
/** rules fingerprint -> the vault that records the card, and the hour it went live. */
export type VaultMap = Record<string, { vault: string; since: string }>;
export type Record1 = (vault: string, receiptHash: string, note: string) => Promise<TxResult>;

/** The first candle of the live stretch; past the end when the card is not live yet. */
const start = (candles: Candle[], since: number) => { const i = candles.findIndex((c) => c[0] >= since); return i < 0 ? candles.length : Math.max(WARMUP, i); };

/** What the card orders after the candle that opened at `hour`, for every token that has that candle. */
export function decideAt(card: Card, fields: Field[], since: number, hour: number): LiveDecision[] {
  const out: LiveDecision[] = [];
  for (const f of fields) {
    const to = f.candles.findIndex((c) => c[0] === hour) + 1, from = start(f.candles, since);
    if (to === 0 || from < 0 || from >= to) continue;
    const bot = ruleBot(card.rules, f.candles);
    let last: LiveDecision["action"] = "wait";
    simulate((i, pos) => { const o = bot(i, pos); if (i === to - 1) last = o ?? (pos.held ? "keep" : "wait"); return o; }, card.rules.stake, f.candles, { start_usd: START_USD, fee: POOL_FEE, depth_usd: f.depth_usd }, from, to);
    out.push({ pool: f.pool, symbol: f.symbol, action: last, close: f.candles[to - 1][4] });
  }
  return out;
}

export const liveHash = (rules_sha256: string, hour: string, decisions: LiveDecision[]): string =>
  createHash("sha256").update(canonical({ schema: LIVE_SCHEMA, rules_sha256, hour, decisions } as unknown as Json)).digest("hex");

/** Paper result since the card went live: $1,000 a token, the average of what each became. */
export function liveResult(card: Card, fields: Field[], since: number): { bot_usd: number; hold_usd: number; trades: number; hours: number } {
  const rs = fields.map((f) => {
    const from = start(f.candles, since), c = { start_usd: START_USD, fee: POOL_FEE, depth_usd: f.depth_usd };
    if (from < 0 || from >= f.candles.length) return null;
    return { bot: simulate(ruleBot(card.rules, f.candles), card.rules.stake, f.candles, c, from), hold: simulate(holdBot, 1, f.candles, c, from) };
  }).filter((r) => r !== null);
  if (rs.length === 0) return { bot_usd: START_USD, hold_usd: START_USD, trades: 0, hours: 0 };
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  return { bot_usd: START_USD * (1 + mean(rs.map((r) => total(r.bot)))), hold_usd: START_USD * (1 + mean(rs.map((r) => total(r.hold)))),
    trades: rs.reduce((n, r) => n + r.bot.buys + r.bot.sells, 0), hours: Math.max(...rs.map((r) => r.bot.t.length)) };
}

const rows = (file: string): LiveRow[] => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as LiveRow) : []);

/** One live round for one card: record the newest finished hour if it is not on file, then report the card's live state. */
export async function liveRound(card: Card, entry: VaultMap[string], fields: Field[], dir: string, record: Record1, log: (s: string) => void = () => {}): Promise<LiveCard> {
  const sha = rulesHash(card.rules), since = Date.parse(entry.since) / 1000, file = join(dir, `${entry.vault}.live.jsonl`);
  const newest = Math.max(...fields.map((f) => f.candles[f.candles.length - 1][0]));
  let done = rows(file).filter((r) => r.rules_sha256 === sha);
  const hour = new Date(newest * 1000).toISOString();
  if (newest >= since && !done.some((r) => r.hour === hour)) {
    const decisions = decideAt(card, fields, since, newest);
    if (decisions.length > 0) {
      const receipt_hash = liveHash(sha, hour, decisions);
      const n = (a: string) => decisions.filter((d) => d.action === a).length;
      // The record goes on chain first. If it does not land, nothing is written here and the hour stays unrecorded.
      const r = await record(entry.vault, receipt_hash, `card:${n("buy")}b${n("sell")}s`);
      if (r.ok) { const row: LiveRow = { schema: LIVE_SCHEMA, rules_sha256: sha, hour, decisions, receipt_hash, tx: r.tx }; appendLine(file, JSON.stringify(row)); done = [...done, row]; }
      else log(`${card.name}: record not accepted (${r.failure ?? "unknown"})`);
    }
  }
  const last = done[done.length - 1];
  return { name: card.name, rules_sha256: sha, vault: entry.vault, since: entry.since, recorded: done.length, ...liveResult(card, fields, since),
    ...(last ? { last: { hour: last.hour, tx: last.tx, url: `https://explorer.solana.com/tx/${last.tx}?cluster=devnet`, buys: last.decisions.filter((d) => d.action === "buy").length, sells: last.decisions.filter((d) => d.action === "sell").length } } : {}) };
}

export const LIVE_USAGE = `sledgit trials-live --cards <folder> [--cards ...] --allow <allowed-pools.json> --vaults <vaults.json> --agent-key <keypair.json> --cache <folder> [--dir receipts/trials-live] [--out <file>] [--rpc <devnet rpc>]
  For every card with a vault in vaults.json: writes this hour's decisions to its devnet vault, then reports its paper
  result since it went live. Devnet only. No token moves: the decisions are recorded, not traded.`;

export async function trialsLive(argv: string[], env: NodeJS.ProcessEnv, deps: { log?: (s: string) => void; now?: () => number; cg?: Pick<CoinGecko, "ohlcv">; record?: Record1 } = {}): Promise<number> {
  const log = deps.log ?? console.log;
  const { values: v } = parseArgs({ args: argv, options: { cards: { type: "string", multiple: true }, allow: { type: "string" }, vaults: { type: "string" }, "agent-key": { type: "string" }, cache: { type: "string" },
    dir: { type: "string", default: "receipts/trials-live" }, out: { type: "string" }, rpc: { type: "string" }, help: { type: "boolean" } } });
  if (v.help || !v.cards?.length || !v.allow || !v.vaults || !v.cache || (!v["agent-key"] && !deps.record)) { log(LIVE_USAGE); return v.help ? 0 : 2; }
  const now = (deps.now ?? Date.now)(), allow = loadAllowList(v.allow), map = JSON.parse(readFileSync(v.vaults, "utf8")) as VaultMap;
  const cg = deps.cg ?? (env.COINGECKO_API_KEY ? new CoinGecko(env.COINGECKO_API_KEY) : undefined);
  mkdirSync(v.cache, { recursive: true }); mkdirSync(v.dir!, { recursive: true });
  const fields: Field[] = [];
  for (const p of fieldPools(allow)) fields.push({ pool: p.pool, symbol: `${p.base_symbol}/${p.quote_symbol}`, money: p.money, depth_usd: Math.round(p.reserve_usd / 2), candles: await candlesFor(cg, allow.rules.network, p.pool, 2000, v.cache, now) });
  const net = { ...SOLANA_NETS["solana-devnet"], rpc: v.rpc ?? env.SLEDGIT_SOLANA_RPC ?? SOLANA_NETS["solana-devnet"].rpc };
  if (/mainnet/.test(net.rpc)) throw new Error("devnet only");
  const key = deps.record ? undefined : loadSolanaKey(v["agent-key"]!);
  const record: Record1 = deps.record ?? (async (vault, hash, note) => {
    const sv = new SolanaVault(net, new Pubkey(vault).toString(), new Pubkey(DEFAULT_POOL["solana-devnet"]), key!);
    await sv.assertChain();
    return sv.logSkip(hash, note);
  });
  const cards: LiveCard[] = [];
  for (const card of v.cards.flatMap(loadCards)) {
    const entry = map[rulesHash(card.rules)];
    if (!entry) continue;
    try {
      const c = await liveRound(card, entry, fields, v.dir!, record, log);
      cards.push(c);
      log(`${c.name}: ${c.recorded} hours on chain, $1,000 -> $${Math.round(c.bot_usd)} (holding $${Math.round(c.hold_usd)})${c.last ? `, last ${c.last.hour.slice(0, 13)}h ${c.last.buys} buys ${c.last.sells} sells` : ""}`);
    } catch (e) { log(`${card.name}: ${(e as Error).message.split("\n")[0].slice(0, 200)}`); }
  }
  if (v.out) writeFileSync(v.out, JSON.stringify({ schema: "sledgit.trials-live/1", generated_at: new Date(now).toISOString(), network: "solana-devnet", attribution: ATTRIBUTION, cards }, null, 1));
  return 0;
}
