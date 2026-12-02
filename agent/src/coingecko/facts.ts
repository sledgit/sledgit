// The figures an agent may cite about a pool and its token, taken from CoinGecko's on-chain data at one moment.
// An agent's decision is graded against these (claims.ts), so nothing here is estimated or filled in: a figure
// CoinGecko did not give is absent, and a claim about it cannot be marked right.

/** Every figure is a number in the unit its name says. Percentages are 0–100. */
export const METRICS = [
  "price_usd", "liquidity_usd", "fdv_usd", "market_cap_usd",
  "volume_1h_usd", "volume_24h_usd", "price_change_1h_pct", "price_change_24h_pct",
  "buys_1h", "sells_1h", "buys_24h", "sells_24h", "traders_24h",
  "pool_age_days", "holders", "top10_holder_pct", "gt_score",
] as const;
export type Metric = (typeof METRICS)[number];

export interface Facts {
  network: string;
  pool: string;
  token: string;
  symbol: string;
  /** The pool's other token, and the base token's price in it (a decimal string, as CoinGecko gives it). */
  quote_token: string;
  quote_symbol: string;
  price_in_quote: string;
  dex: string;
  as_of_ms: number;
  /** Only the metrics CoinGecko returned a finite number for. */
  figures: Partial<Record<Metric, number>>;
  /** "yes" | "no" | "unknown", as CoinGecko reports them. */
  flags: { mint_authority: string; freeze_authority: string; honeypot: string };
  source: { pool: string; token: string; attribution: string };
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const num = (v: unknown): number | undefined => {
  if (typeof v !== "number" && typeof v !== "string") return undefined;
  if (typeof v === "string" && v.trim() === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};
const flag = (v: unknown): string => (v === "yes" || v === "no" || v === true || v === false ? (v === true ? "yes" : v === false ? "no" : v) : "unknown");

/** Facts from a pool response (`CoinGecko.pool`) and its base token's info response (`CoinGecko.tokenInfo`). */
export function poolFacts(network: string, poolJson: unknown, infoJson: unknown, asOfMs: number): Facts {
  const data = obj(obj(poolJson).data);
  const a = obj(data.attributes);
  const pool = typeof a.address === "string" ? a.address : "";
  if (!pool) throw new Error("not a CoinGecko pool response");
  const rel = obj(data.relationships);
  const id = (k: string) => { const v = obj(obj(rel[k]).data).id; return typeof v === "string" ? v : ""; };
  const token = id("base_token").replace(`${network}_`, "");
  const info = obj(obj(obj(infoJson).data).attributes);
  if (info.address !== undefined && info.address !== token) throw new Error("token info is for another token than the pool's base token");
  const included = Array.isArray(obj(poolJson).included) ? (obj(poolJson).included as unknown[]).map(obj) : [];
  const base = obj(included.find((i) => i.id === id("base_token"))?.attributes);
  const quote = obj(included.find((i) => i.id === id("quote_token"))?.attributes);
  const vol = obj(a.volume_usd), chg = obj(a.price_change_percentage), tx = obj(a.transactions);
  const h1 = obj(tx.h1), h24 = obj(tx.h24);
  const holders = obj(info.holders);
  const created = typeof a.pool_created_at === "string" ? Date.parse(a.pool_created_at) : NaN;

  const all: Record<Metric, number | undefined> = {
    price_usd: num(a.base_token_price_usd),
    liquidity_usd: num(a.reserve_in_usd),
    fdv_usd: num(a.fdv_usd),
    market_cap_usd: num(a.market_cap_usd),
    volume_1h_usd: num(vol.h1),
    volume_24h_usd: num(vol.h24),
    price_change_1h_pct: num(chg.h1),
    price_change_24h_pct: num(chg.h24),
    buys_1h: num(h1.buys),
    sells_1h: num(h1.sells),
    buys_24h: num(h24.buys),
    sells_24h: num(h24.sells),
    traders_24h: num(h24.unique_traders),
    pool_age_days: Number.isFinite(created) && created <= asOfMs ? (asOfMs - created) / 86_400_000 : undefined,
    holders: num(holders.count),
    top10_holder_pct: num(obj(holders.distribution_percentage).top_10),
    gt_score: num(info.gt_score),
  };
  const figures: Partial<Record<Metric, number>> = {};
  for (const m of METRICS) if (all[m] !== undefined) figures[m] = all[m];

  return {
    network, pool, token,
    symbol: typeof base.symbol === "string" ? base.symbol : typeof info.symbol === "string" ? info.symbol : "",
    quote_token: id("quote_token").replace(`${network}_`, ""),
    quote_symbol: typeof quote.symbol === "string" ? quote.symbol : "",
    price_in_quote: /^\d+(\.\d+)?$/.test(String(a.base_token_price_quote_token)) ? String(a.base_token_price_quote_token) : "",
    dex: id("dex"),
    as_of_ms: asOfMs,
    figures,
    flags: { mint_authority: flag(info.mint_authority), freeze_authority: flag(info.freeze_authority), honeypot: flag(info.is_honeypot) },
    source: {
      pool: `https://www.geckoterminal.com/${network}/pools/${pool}`,
      token: `https://www.geckoterminal.com/${network}/tokens/${token}`,
      attribution: "Data provided by CoinGecko",
    },
  };
}

/** The two CoinGecko calls behind a pool's facts: the pool, then its base token's info. */
export async function fetchFacts(cg: { pool(network: string, pool: string): Promise<unknown>; tokenInfo(network: string, token: string): Promise<unknown> },
  network: string, pool: string, now: () => number = Date.now): Promise<Facts> {
  const poolJson = await cg.pool(network, pool);
  const baseId = obj(obj(obj(obj(obj(poolJson).data).relationships).base_token).data).id;
  if (typeof baseId !== "string" || !baseId.startsWith(`${network}_`)) throw new Error("pool response names no base token");
  return poolFacts(network, poolJson, await cg.tokenInfo(network, baseId.slice(network.length + 1)), now());
}

/**
 * One pool as both the figures an agent is shown and the pair's reference price, from a single read per tick (the
 * two are fetched together and reused for `ttlMs`). The pool must be the one for `base` against `quote`: figures for
 * another token are never shown under this pair's name.
 */
export function pairFeed(cg: Parameters<typeof fetchFacts>[0], network: string, pool: string, base: string, quote: string,
  opts: { now?: () => number; ttlMs?: number } = {}): { facts: () => Promise<Facts>; price: () => Promise<{ source: string; symbol: string; price: string; fetched_at: string }> } {
  const now = opts.now ?? Date.now;
  let last: { at: number; facts: Promise<Facts> } | undefined;
  const facts = () => {
    if (!last || now() - last.at > (opts.ttlMs ?? 20_000)) {
      const f = fetchFacts(cg, network, pool, now).then((x) => {
        if (x.token !== base || x.quote_token !== quote) throw new Error(`CoinGecko pool ${pool} is ${x.symbol}/${x.quote_symbol}, not the vault's pair`);
        return x;
      });
      last = { at: now(), facts: f };
      f.catch(() => { if (last?.facts === f) last = undefined; });
    }
    return last.facts;
  };
  const price = async () => {
    const f = await facts();
    if (!f.price_in_quote || Number(f.price_in_quote) <= 0) throw new Error("CoinGecko gave no price for the pair");
    return { source: "coingecko", symbol: `${f.symbol}/${f.quote_symbol}`, price: f.price_in_quote, fetched_at: new Date(f.as_of_ms).toISOString() };
  };
  return { facts, price };
}
