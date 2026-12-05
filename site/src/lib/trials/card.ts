// COPY of agent/src/trials/card.ts so the browser runs the same code. Do not edit: run scripts/sync-trials.mjs.
// A card is one trading bot: an idea in plain words and the fixed rules it runs. The rules are the whole bot as far as
// the trials go, so anyone can re-run them. Who built it, and which engine or model wrote the rules, is only a claim.
import { sha256Hex } from "./sha256";

export const CARD_SCHEMA = "sledgit.card/1";
/** change: % price move over `hours`. vs_average: % above (+) or below (-) the `hours` average. volume_surge: the
 * last hour's volume divided by the `hours` average. gain: % up or down on what the bot holds. held: hours since it bought. */
export const SIGNALS = ["change", "vs_average", "volume_surge", "gain", "held"] as const;
export type Signal = (typeof SIGNALS)[number];
export interface Cond { signal: Signal; hours?: number; op: "above" | "below"; value: number }
/** Buys when every buy condition holds (none: buys at the start). Sells everything when any sell condition holds (none: never sells). */
export interface Rules { buy_when: Cond[]; sell_when: Cond[]; stake: number }
export interface Card { schema: typeof CARD_SCHEMA; name: string; idea: string; builder?: string; engine?: string; model?: string; rules: Rules }

export const MAX_HOURS = 168, MAX_CONDS = 4;
const NEEDS_HOURS: Signal[] = ["change", "vs_average", "volume_surge"];
const POSITION: Signal[] = ["gain", "held"];
type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const text = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);

function conds(v: unknown, side: "buy_when" | "sell_when"): Cond[] {
  if (!Array.isArray(v) || v.length > MAX_CONDS) throw new Error(`${side}: a list of at most ${MAX_CONDS} conditions`);
  return v.map((raw, i) => {
    const c = obj(raw), where = `${side}[${i}]`;
    const signal = c.signal as Signal;
    if (!SIGNALS.includes(signal)) throw new Error(`${where}: signal must be one of ${SIGNALS.join(", ")}`);
    if (side === "buy_when" && POSITION.includes(signal)) throw new Error(`${where}: ${signal} only makes sense for selling`);
    if (c.op !== "above" && c.op !== "below") throw new Error(`${where}: op must be above or below`);
    if (typeof c.value !== "number" || !Number.isFinite(c.value) || Math.abs(c.value) > 10_000) throw new Error(`${where}: value must be a number`);
    const out: Cond = { signal, op: c.op, value: c.value };
    if (NEEDS_HOURS.includes(signal)) {
      if (!Number.isInteger(c.hours) || (c.hours as number) < 1 || (c.hours as number) > MAX_HOURS) throw new Error(`${where}: hours must be a whole number from 1 to ${MAX_HOURS}`);
      if (signal !== "change" && (c.hours as number) < 2) throw new Error(`${where}: an average needs at least 2 hours`);
      out.hours = c.hours as number;
    }
    return out;
  });
}

/** A card from untrusted JSON. Anything it does not understand is an error, never a guess. */
export function parseCard(json: unknown): Card {
  const o = obj(json), r = obj(o.rules);
  if (o.schema !== CARD_SCHEMA) throw new Error(`schema must be ${CARD_SCHEMA}`);
  const name = text(o.name, 40), idea = text(o.idea, 280);
  if (!name || !idea) throw new Error("a card needs a name and an idea in plain words");
  if (typeof r.stake !== "number" || !(r.stake >= 0.05 && r.stake <= 1)) throw new Error("stake: the share of its cash it spends per buy, from 0.05 to 1");
  const card: Card = { schema: CARD_SCHEMA, name, idea, rules: { buy_when: conds(r.buy_when, "buy_when"), sell_when: conds(r.sell_when, "sell_when"), stake: r.stake } };
  for (const k of ["builder", "engine", "model"] as const) { const v = text(o[k], 60); if (v) card[k] = v; }
  return card;
}

/** The rules' fingerprint: two cards with the same rules are the same bot, whatever they are called. */
export const rulesHash = (r: Rules): string => sha256Hex(JSON.stringify([r.buy_when, r.sell_when, r.stake].map((x) =>
  Array.isArray(x) ? x.map((c) => [c.signal, c.hours ?? null, c.op, c.value]) : x)));
