// Which pools an agent may be pointed at. The list comes from CoinGecko's pool filter (size, age and CoinGecko's own
// quality checks) and is then cut to what the vault can hold: both tokens under the classic token program, one side
// SOL or USDC. It is a list of pools, not advice: it says a pool is established, not that its token is a good buy.
import { parseArgs } from "node:util";
import { readFileSync, writeFileSync } from "node:fs";
import { ATTRIBUTION, CoinGecko } from "./client.js";

export const ALLOW_SCHEMA = "sledgit.allowed-pools/1";
export const WSOL = "So11111111111111111111111111111111111111112";
export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const CLASSIC_TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SYMBOL = /^[A-Za-z0-9$._-]{1,16}$/;

export interface AllowRules { network: string; dex: string; minReserveUsd: number; minVolume24hUsd: number; minAgeHours: number; maxPages: number }
export const DEFAULT_RULES: AllowRules = { network: "solana", dex: "orca", minReserveUsd: 100_000, minVolume24hUsd: 50_000, minAgeHours: 30 * 24, maxPages: 3 };

export interface AllowedPool {
  pool: string; base: string; quote: string; base_symbol: string; quote_symbol: string;
  reserve_usd: number; volume_24h_usd: number; created_at: string;
  /** The side the vault spends to buy the other: SOL or USDC. */
  money: "SOL" | "USDC";
}
export interface Dropped { pool: string; pair: string; why: "no_sol_or_usdc_side" | "both_sides_money" | "token_program" | "below_threshold" | "malformed" }
export interface AllowList { schema: typeof ALLOW_SCHEMA; generated_at: string; attribution: string; rules: AllowRules; pools: AllowedPool[]; dropped: Dropped[] }

type Row = Record<string, unknown>;
const obj = (v: unknown): Row => (v && typeof v === "object" && !Array.isArray(v) ? (v as Row) : {});
const num = (v: unknown): number => (typeof v === "string" || typeof v === "number" ? Number(v) : NaN);
const mintOf = (rel: unknown, network: string): string => {
  const id = String(obj(obj(rel).data).id ?? "");
  return id.startsWith(`${network}_`) ? id.slice(network.length + 1) : "";
};

/** One page of the filter's answer as candidate pools. Text from the API is kept only if it has the expected shape. */
export function parsePools(json: unknown, network: string): { pools: Omit<AllowedPool, "money">[]; malformed: number } {
  const d = obj(json);
  const symbols = new Map<string, string>();
  for (const i of Array.isArray(d.included) ? d.included.map(obj) : []) {
    const a = obj(i.attributes);
    if (typeof a.address === "string" && typeof a.symbol === "string" && SYMBOL.test(a.symbol)) symbols.set(a.address, a.symbol);
  }
  const pools: Omit<AllowedPool, "money">[] = [];
  let malformed = 0;
  for (const p of Array.isArray(d.data) ? d.data.map(obj) : []) {
    const a = obj(p.attributes), rel = obj(p.relationships);
    const pool = String(a.address ?? ""), base = mintOf(rel.base_token, network), quote = mintOf(rel.quote_token, network);
    const reserve = num(a.reserve_in_usd), volume = num(obj(a.volume_usd).h24), created = String(a.pool_created_at ?? "");
    if (![pool, base, quote].every((x) => ADDRESS.test(x)) || !Number.isFinite(reserve) || !Number.isFinite(volume) || Number.isNaN(Date.parse(created))) { malformed++; continue; }
    pools.push({ pool, base, quote, base_symbol: symbols.get(base) ?? "?", quote_symbol: symbols.get(quote) ?? "?", reserve_usd: reserve, volume_24h_usd: volume, created_at: created });
  }
  return { pools, malformed };
}

/**
 * The allow list. `tokenProgram` reads a mint's owner program from the chain: CoinGecko does not say which token program
 * a token uses, and the vault holds only classic tokens. The filter's thresholds are checked again here, so a wrong
 * answer from the API cannot widen the list.
 */
export async function buildAllowList(cg: Pick<CoinGecko, "pools">, tokenProgram: (mint: string) => Promise<string | undefined>, rules: AllowRules, now: Date): Promise<AllowList> {
  const seen = new Set<string>(), pools: AllowedPool[] = [], dropped: Dropped[] = [];
  const programs = new Map<string, Promise<string | undefined>>();
  const programOf = (m: string) => programs.get(m) ?? (programs.set(m, tokenProgram(m)), programs.get(m)!);
  for (let page = 1; page <= rules.maxPages; page++) {
    const { pools: got, malformed } = parsePools(await cg.pools({ ...rules, page }), rules.network);
    for (let i = 0; i < malformed; i++) dropped.push({ pool: "", pair: "", why: "malformed" });
    for (const p of got) {
      if (seen.has(p.pool)) continue;
      seen.add(p.pool);
      const pair = `${p.base_symbol}/${p.quote_symbol}`;
      const ageH = (now.getTime() - Date.parse(p.created_at)) / 3_600_000;
      if (p.reserve_usd < rules.minReserveUsd || p.volume_24h_usd < rules.minVolume24hUsd || ageH < rules.minAgeHours) { dropped.push({ pool: p.pool, pair, why: "below_threshold" }); continue; }
      const money = [p.base, p.quote].filter((m) => m === WSOL || m === USDC);
      if (money.length === 0) { dropped.push({ pool: p.pool, pair, why: "no_sol_or_usdc_side" }); continue; }
      if (money.length === 2) { dropped.push({ pool: p.pool, pair, why: "both_sides_money" }); continue; }
      const owners = await Promise.all([programOf(p.base), programOf(p.quote)]);
      if (!owners.every((o) => o === CLASSIC_TOKEN_PROGRAM)) { dropped.push({ pool: p.pool, pair, why: "token_program" }); continue; }
      pools.push({ ...p, money: money[0] === WSOL ? "SOL" : "USDC" });
    }
    if (got.length + malformed < 20) break;
  }
  return { schema: ALLOW_SCHEMA, generated_at: now.toISOString(), attribution: ATTRIBUTION, rules, pools, dropped };
}

export const ALLOW_USAGE = `sledgit allowed-pools [--min-liquidity 100000] [--min-volume 50000] [--min-age-days 30] [--rpc <solana mainnet rpc>] [--out <file>]
  Orca pools on Solana that pass CoinGecko's pool filter and that a vault can hold (classic tokens, one side SOL or USDC).`;

export async function allowedPools(argv: string[], env: NodeJS.ProcessEnv, deps: { log?: (s: string) => void; now?: () => Date; cg?: Pick<CoinGecko, "pools">; tokenProgram?: (mint: string) => Promise<string | undefined> } = {}): Promise<number> {
  const log = deps.log ?? ((s: string) => console.log(s));
  const { values: o } = parseArgs({ args: argv, options: { "min-liquidity": { type: "string", default: "100000" }, "min-volume": { type: "string", default: "50000" },
    "min-age-days": { type: "string", default: "30" }, rpc: { type: "string", default: "https://api.mainnet-beta.solana.com" }, out: { type: "string" }, help: { type: "boolean", short: "h" } } });
  if (o.help) { log(ALLOW_USAGE); return 0; }
  const rules: AllowRules = { ...DEFAULT_RULES, minReserveUsd: Number(o["min-liquidity"]), minVolume24hUsd: Number(o["min-volume"]), minAgeHours: Number(o["min-age-days"]) * 24 };
  if (![rules.minReserveUsd, rules.minVolume24hUsd, rules.minAgeHours].every((v) => Number.isFinite(v) && v >= 0)) throw new Error(`bad threshold\n${ALLOW_USAGE}`);
  const tokenProgram = deps.tokenProgram ?? (async (mint: string) => {
    const res = await fetch(o.rpc!, { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(20_000),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [mint, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }] }) });
    const owner = ((await res.json()) as { result?: { value?: { owner?: string } | null } }).result?.value?.owner;
    return typeof owner === "string" ? owner : undefined;
  });
  const list = await buildAllowList(deps.cg ?? new CoinGecko(env.COINGECKO_API_KEY), tokenProgram, rules, (deps.now ?? (() => new Date()))());
  const text = JSON.stringify(list, null, 2) + "\n";
  if (o.out) { writeFileSync(o.out, text); log(`${list.pools.length} pools allowed, ${list.dropped.length} dropped -> ${o.out}`); } else log(text);
  return 0;
}

export function loadAllowList(path: string): AllowList {
  const a = JSON.parse(readFileSync(path, "utf8")) as AllowList;
  if (a?.schema !== ALLOW_SCHEMA || !Array.isArray(a.pools) || !a.rules) throw new Error(`${path} is not an allowed-pools file`);
  return a;
}
