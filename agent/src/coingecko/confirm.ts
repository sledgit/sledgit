// A second witness for a trade: CoinGecko's own record of it. The vault's event says what the vault did; CoinGecko read
// the same transaction from the pool independently. If the two agree on the tokens and amounts, the trade is confirmed
// by a party that is not us. CoinGecko keeps a pool's last 300 trades of 24 hours, so this is checked soon after.
import type { CoinGecko } from "./client.js";

export interface OurTrade { tx: string; sender?: string; token_in: string; token_out: string; amount_in: string; amount_out: string }
export type Confirmation =
  | { status: "confirmed"; volume_usd: number | null; block_time: string }
  | { status: "mismatch"; field: "tokens" | "amount_in" | "amount_out" | "sender"; theirs: string }
  | { status: "not_listed"; trades_seen: number };

type Row = Record<string, unknown>;
const obj = (v: unknown): Row => (v && typeof v === "object" && !Array.isArray(v) ? (v as Row) : {});
/** Decimal strings compared as numbers to 9 significant digits: CoinGecko prints amounts at its own precision. */
const same = (a: string, b: unknown): boolean => {
  const x = Number(a), y = Number(b);
  return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) <= Math.max(Math.abs(x), Math.abs(y)) * 1e-9;
};

export function confirmTrade(ours: OurTrade, tradesJson: unknown): Confirmation {
  const rows = Array.isArray(obj(tradesJson).data) ? (obj(tradesJson).data as unknown[]).map((r) => obj(obj(r).attributes)) : [];
  const hit = rows.filter((r) => r.tx_hash === ours.tx);
  if (!hit.length) return { status: "not_listed", trades_seen: rows.length };
  // One transaction can hold several swaps on a pool; ours is the one with our tokens and amounts.
  const t = hit.find((r) => r.from_token_address === ours.token_in && r.to_token_address === ours.token_out && same(ours.amount_in, r.from_token_amount)) ?? hit[0];
  if (t.from_token_address !== ours.token_in || t.to_token_address !== ours.token_out) return { status: "mismatch", field: "tokens", theirs: `${String(t.from_token_address)} -> ${String(t.to_token_address)}`.slice(0, 120) };
  if (!same(ours.amount_in, t.from_token_amount)) return { status: "mismatch", field: "amount_in", theirs: String(t.from_token_amount).slice(0, 40) };
  if (!same(ours.amount_out, t.to_token_amount)) return { status: "mismatch", field: "amount_out", theirs: String(t.to_token_amount).slice(0, 40) };
  if (ours.sender !== undefined && t.tx_from_address !== ours.sender) return { status: "mismatch", field: "sender", theirs: String(t.tx_from_address).slice(0, 60) };
  const usd = Number(t.volume_in_usd);
  return { status: "confirmed", volume_usd: Number.isFinite(usd) ? usd : null, block_time: String(t.block_timestamp ?? "").slice(0, 30) };
}

export async function fetchConfirmation(cg: Pick<CoinGecko, "trades">, network: string, pool: string, ours: OurTrade): Promise<Confirmation> {
  return confirmTrade(ours, await cg.trades(network, pool));
}
