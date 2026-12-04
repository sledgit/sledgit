// The scout's view: the pools on the allow list with CoinGecko's live figures, numbered, for an agent to pick one from.
// The allow list is the gate. A pool CoinGecko returns that is not on it is never shown, and a pick that names
// anything else is no pick.
import type { CoinGecko } from "./client.js";
import { USDC, WSOL, type AllowList } from "./allowlist.js";
import { extractJson } from "../decision.js";

export const MAX_ROWS = 12;

export interface ScanRow {
  n: number;
  pool: string;
  /** The token being scouted (the pool's base token) and the money it trades against (SOL or USDC). */
  token: string; symbol: string; decimals: number;
  money: "SOL" | "USDC"; money_mint: string; money_decimals: number;
  liquidity_usd: number; volume_24h_usd: number;
  volume_1h_usd?: number; price_change_1h_pct?: number; price_change_24h_pct?: number; buys_1h?: number; sells_1h?: number;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const num = (v: unknown): number | undefined => {
  if (typeof v !== "number" && !(typeof v === "string" && v.trim() !== "")) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};
const MONEY: Record<string, { name: "SOL" | "USDC"; decimals: number }> = { [WSOL]: { name: "SOL", decimals: 9 }, [USDC]: { name: "USDC", decimals: 6 } };

/** One page of the pool filter's answer, cut to allowed pools whose base token is bought with SOL or USDC. Unnumbered. */
export function scanRows(json: unknown, allow: AllowList): Omit<ScanRow, "n">[] {
  const network = allow.rules.network;
  const allowed = new Map(allow.pools.map((p) => [p.pool, p]));
  const decimals = new Map<string, number>();
  for (const i of Array.isArray(obj(json).included) ? (obj(json).included as unknown[]).map(obj) : []) {
    const a = obj(i.attributes);
    if (typeof a.address === "string" && Number.isInteger(a.decimals) && (a.decimals as number) >= 0 && (a.decimals as number) <= 18) decimals.set(a.address, a.decimals as number);
  }
  const out: Omit<ScanRow, "n">[] = [];
  for (const p of Array.isArray(obj(json).data) ? (obj(json).data as unknown[]).map(obj) : []) {
    const a = obj(p.attributes);
    const al = allowed.get(String(a.address ?? ""));
    if (!al) continue;
    const baseId = String(obj(obj(obj(p.relationships).base_token).data).id ?? "");
    // The token must be the pool's base and the money its quote: the pair's price and figures are then the token's.
    const money = MONEY[al.quote];
    const dec = decimals.get(al.base);
    if (baseId !== `${network}_${al.base}` || !money || MONEY[al.base] || dec === undefined) continue;
    const liquidity = num(a.reserve_in_usd), volume = num(obj(a.volume_usd).h24);
    if (liquidity === undefined || volume === undefined) continue;
    const chg = obj(a.price_change_percentage), h1 = obj(obj(a.transactions).h1);
    const opt = { volume_1h_usd: num(obj(a.volume_usd).h1), price_change_1h_pct: num(chg.h1), price_change_24h_pct: num(chg.h24), buys_1h: num(h1.buys), sells_1h: num(h1.sells) };
    out.push({
      pool: al.pool, token: al.base, symbol: al.base_symbol, decimals: dec, money: money.name, money_mint: al.quote, money_decimals: money.decimals,
      liquidity_usd: liquidity, volume_24h_usd: volume,
      ...Object.fromEntries(Object.entries(opt).filter(([, v]) => v !== undefined)),
    });
  }
  return out;
}

/** The live shortlist: every allowed pool the filter still returns, largest 24-hour volume first, numbered from 1. */
export async function scan(cg: Pick<CoinGecko, "pools">, allow: AllowList, max = MAX_ROWS): Promise<ScanRow[]> {
  const seen = new Set<string>(), rows: Omit<ScanRow, "n">[] = [];
  for (let page = 1; page <= allow.rules.maxPages; page++) {
    const json = await cg.pools({ ...allow.rules, page });
    for (const r of scanRows(json, allow)) if (!seen.has(r.pool)) { seen.add(r.pool); rows.push(r); }
    const n = Array.isArray(obj(json).data) ? (obj(json).data as unknown[]).length : 0;
    if (n < 20) break;
  }
  return rows.sort((a, b) => b.volume_24h_usd - a.volume_24h_usd).slice(0, max).map((r, i) => ({ n: i + 1, ...r }));
}

export type PoolPick = { ok: true; row: ScanRow; reason: string } | { ok: false; code: "no_json" | "bad_pick" | "not_listed" };

/** The agent's pick: `{"pick": <number from the list>, "reason": "..."}`. Anything else is no pick. */
export function parsePick(text: string, rows: ScanRow[]): PoolPick {
  const raw = extractJson(text);
  if (raw === null) return { ok: false, code: "no_json" };
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return { ok: false, code: "no_json" }; }
  const o = obj(v);
  if (!Number.isInteger(o.pick)) return { ok: false, code: "bad_pick" };
  const row = rows.find((r) => r.n === o.pick);
  if (!row) return { ok: false, code: "not_listed" };
  return { ok: true, row, reason: typeof o.reason === "string" ? o.reason.slice(0, 200) : "" };
}

/** The fallback when an agent gives no usable pick: the pool whose price moved most in the last hour (ties: the list's order). */
export function rulePick(rows: ScanRow[]): ScanRow {
  if (rows.length === 0) throw new Error("nothing to pick from");
  return rows.reduce((best, r) => (Math.abs(r.price_change_1h_pct ?? 0) > Math.abs(best.price_change_1h_pct ?? 0) ? r : best));
}
