// Grading: an agent states the figures it relied on, and each one is compared with CoinGecko's figure at that
// moment. A claim is right only if the figure exists and the claim is within that figure's tolerance. An unknown
// metric, a figure CoinGecko did not give, or a non-number is wrong: the agent cited something it could not have read.
import { METRICS, type Facts, type Metric } from "./facts.js";

export interface Claim { metric: string; value: number }

/** How far a claim may be from the figure. `rel` is a fraction of the figure; `abs` is in the figure's own unit. */
export const TOLERANCE: Record<Metric, { rel?: number; abs?: number }> = {
  price_usd: { rel: 0.02 },
  liquidity_usd: { rel: 0.1 },
  fdv_usd: { rel: 0.1 },
  market_cap_usd: { rel: 0.1 },
  volume_1h_usd: { rel: 0.25 },
  volume_24h_usd: { rel: 0.15 },
  price_change_1h_pct: { abs: 1 },
  price_change_24h_pct: { abs: 2 },
  buys_1h: { rel: 0.25, abs: 5 },
  sells_1h: { rel: 0.25, abs: 5 },
  buys_24h: { rel: 0.15, abs: 5 },
  sells_24h: { rel: 0.15, abs: 5 },
  traders_24h: { rel: 0.15, abs: 5 },
  pool_age_days: { rel: 0.05, abs: 1 },
  holders: { rel: 0.05 },
  top10_holder_pct: { abs: 2 },
  gt_score: { abs: 3 },
};

export type Why = "ok" | "off" | "unknown_metric" | "no_figure" | "not_a_number";
export interface Checked { metric: string; claimed: number | null; actual: number | null; allowed: number | null; ok: boolean; why: Why }
export interface Grade { checked: Checked[]; right: number; total: number; grounded: number | null }

const isMetric = (m: string): m is Metric => (METRICS as readonly string[]).includes(m);

export function checkClaim(c: Claim, facts: Facts): Checked {
  const claimed = typeof c.value === "number" && Number.isFinite(c.value) ? c.value : null;
  if (!isMetric(c.metric)) return { metric: String(c.metric), claimed, actual: null, allowed: null, ok: false, why: "unknown_metric" };
  const actual = facts.figures[c.metric];
  if (actual === undefined) return { metric: c.metric, claimed, actual: null, allowed: null, ok: false, why: "no_figure" };
  if (claimed === null) return { metric: c.metric, claimed, actual, allowed: null, ok: false, why: "not_a_number" };
  const t = TOLERANCE[c.metric];
  const allowed = Math.max(t.rel !== undefined ? Math.abs(actual) * t.rel : 0, t.abs ?? 0);
  const ok = Math.abs(claimed - actual) <= allowed;
  return { metric: c.metric, claimed, actual, allowed, ok, why: ok ? "ok" : "off" };
}

/** `grounded` is the share of claims that were right; null when the agent cited nothing (nothing to grade). */
export function grade(claims: Claim[], facts: Facts): Grade {
  const checked = claims.map((c) => checkClaim(c, facts));
  const right = checked.filter((c) => c.ok).length;
  return { checked, right, total: checked.length, grounded: checked.length ? right / checked.length : null };
}

export const MAX_CLAIMS = 12;

/** The `claims` array of a model's decision: at most 12 `{ metric, value }` objects, one per metric. Anything else throws. */
export function parseClaims(v: unknown): Claim[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new Error("claims must be an array");
  if (v.length > MAX_CLAIMS) throw new Error(`at most ${MAX_CLAIMS} claims`);
  const seen = new Set<string>();
  return v.map((c) => {
    if (!c || typeof c !== "object" || Array.isArray(c)) throw new Error("a claim must be an object");
    const { metric, value, ...rest } = c as Record<string, unknown>;
    if (Object.keys(rest).length) throw new Error("a claim has only metric and value");
    if (typeof metric !== "string" || metric.length > 40) throw new Error("claim metric must be a short string");
    if (seen.has(metric)) throw new Error(`metric ${metric} claimed twice`);
    seen.add(metric);
    return { metric, value: typeof value === "number" ? value : NaN };
  });
}
