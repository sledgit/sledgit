// COPY of agent/src/trials/menu.ts so the browser runs the same code. Do not edit: run scripts/sync-trials.mjs.
// The bot maker's menu: every choice on the page is a fixed step, so every bot it can build is known in advance.
// The trials are run for all of them once a day, and the page looks a bot up by its rules fingerprint. That way the
// page shows results without ever being sent CoinGecko's prices.
import { CARD_SCHEMA, type Card, type Cond } from "./card";

export const MENU_SCHEMA = "sledgit.trials-menu/1";
export interface MenuOpt { id: string; label: string; unit: string; steps: number[]; cond: (v: number) => Cond | null }
export const BUY_MENU: MenuOpt[] = [
  { id: "dip", label: "After a drop", unit: "% in a day", steps: [4, 8, 12, 20], cond: (v) => ({ signal: "change", hours: 24, op: "below", value: -v }) },
  { id: "rise", label: "After a rise", unit: "% in 4 hours", steps: [2, 3, 5, 10], cond: (v) => ({ signal: "change", hours: 4, op: "above", value: v }) },
  { id: "cheap", label: "Below its weekly average", unit: "% under", steps: [3, 6, 10, 15], cond: (v) => ({ signal: "vs_average", hours: 168, op: "below", value: -v }) },
  { id: "busy", label: "On a volume spike", unit: "× usual", steps: [2, 3, 5], cond: (v) => ({ signal: "volume_surge", hours: 24, op: "above", value: v }) },
  { id: "now", label: "Right away", unit: "", steps: [0], cond: () => null },
];
export const SELL_MENU: MenuOpt[] = [
  { id: "win", label: "Take the win", unit: "% up", steps: [3, 6, 10, 20], cond: (v) => ({ signal: "gain", op: "above", value: v }) },
  { id: "stop", label: "Cut the loss", unit: "% down", steps: [5, 10, 15, 25], cond: (v) => ({ signal: "gain", op: "below", value: -v }) },
  { id: "time", label: "Time's up", unit: " hours", steps: [24, 72, 168], cond: (v) => ({ signal: "held", op: "above", value: v }) },
];
/** A choice: the buy option and its step, and for each sell option a step or null (off). */
export interface Choice { buy: string; buyStep: number; sell: Record<string, number | null> }

const show = (o: MenuOpt, v: number) => `${o.label.toLowerCase()}${o.unit ? ` (${v}${o.unit})` : ""}`;
export function menuCard(c: Choice, name = "My Bot"): Card {
  const b = BUY_MENU.find((o) => o.id === c.buy);
  if (!b || !b.steps.includes(c.buyStep)) throw new Error("not on the menu");
  const sells = SELL_MENU.filter((o) => c.sell[o.id] !== null && c.sell[o.id] !== undefined);
  if (sells.some((o) => !o.steps.includes(c.sell[o.id]!))) throw new Error("not on the menu");
  return {
    schema: CARD_SCHEMA, name: name.trim().slice(0, 24) || "My Bot",
    idea: `Buy: ${show(b, c.buyStep)}. Sell: ${sells.map((o) => show(o, c.sell[o.id]!)).join(", ") || "never"}.`,
    rules: { stake: 1, buy_when: [b.cond(c.buyStep)].filter((x) => x !== null), sell_when: sells.map((o) => o.cond(c.sell[o.id]!)!) },
  };
}

/** Every bot the menu can build. */
export function allMenuCards(): Card[] {
  const sells: Record<string, number | null>[] = [{}];
  for (const o of SELL_MENU) sells.splice(0, sells.length, ...sells.flatMap((s) => [null, ...o.steps].map((v) => ({ ...s, [o.id]: v }))));
  return BUY_MENU.flatMap((b) => b.steps.flatMap((v) => sells.map((sell) => menuCard({ buy: b.id, buyStep: v, sell }, "Menu"))));
}

/** One bot's result, kept small: events passed as a string of 1s and 0s, in the menu file's event order. */
export interface MenuEntry { passed: number; bot_usd: number; hold_usd: number; trades: number; pass: string; why: string[] }
export interface MenuFile { schema: typeof MENU_SCHEMA; field_until: string; attribution: string; days: number; tokens: number; events: string[]; results: Record<string, MenuEntry> }
