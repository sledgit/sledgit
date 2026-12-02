// Read a Solana vault's history from chain into the league's RawEvent format (the same shape as the NEAR agent files),
// so one league can rank entries on both chains. Only successful transactions count; events come from the vault
// program's own log lines.
import type { RawEvent } from "../league/types.js";
import { Pubkey, type Rpc } from "./tx.js";
import { decodeEvents, foldRecords, parseVault, rawEventsFromInner, REFUSALS, type Policy, type TxInner, type VaultEvent } from "./vault.js";

const REFUSE_CODE: Record<(typeof REFUSALS)[number], string> = {
  frozen: "frozen", unknown_pair: "pair_not_allowed", trade_cap: "trade_cap", day_cap: "daily_cap",
  rate_limit: "rate_limit", band: "unpriceable", zero_amount: "zero_amount",
  // The league knows one code for "no usable price"; the event's `reason` keeps which of the three it was.
  oracle_stale: "unpriceable", oracle_conf: "unpriceable", oracle_price: "unpriceable",
};

const str = (v: unknown): unknown => (typeof v === "bigint" ? v.toString() : v);
const policyJson = (p: Policy) => ({
  tokens: p.tokens.map((t) => ({ token: t.mint.toString(), max_per_trade: str(t.maxPerTrade), max_per_day: str(t.maxPerDay), deposit_cap: str(t.depositCap),
    ...(t.priceFeed ? { price_feed: { account: t.priceFeed.account.toString(), feed_id: Buffer.from(t.priceFeed.feedId).toString("hex") } } : {}) })),
  pairs: p.pairs.map((x) => ({ token_in: x.mintIn.toString(), token_out: x.mintOut.toString(), pool: x.pool.toString(), min_price_num: str(x.minPriceNum), min_price_den: str(x.minPriceDen), max_dev_bps: x.maxDevBps })),
  max_trades_per_hour: p.maxTradesPerHour,
  agent_can_freeze: p.agentCanFreeze,
  oracle_max_age_s: p.oracleMaxAgeS,
  oracle_max_conf_bps: p.oracleMaxConfBps,
});

/** One vault event as league events. A Solana trade is a request and its fill in one instruction, so it becomes both. */
export function toRaw(e: VaultEvent, at: { tx: string; slot: number; timeMs: number }): RawEvent[] {
  const base = { tx: at.tx, receipt_id: "", block_height: at.slot, block_time_ms: at.timeMs };
  switch (e.event) {
    case "trade": {
      const common = { seq: Number(e.seq), receipt_hash: e.receiptHash, token_in: e.mintIn, token_out: e.mintOut, pool: e.pool, venue: "orca", amount_in: str(e.amountIn) };
      return [
        { ...base, event: "request", data: { ...common, min_amount_out: str([e.minOut, e.bandFloor, e.oracleFloor].reduce((a, b) => (a > b ? a : b))) } },
        { ...base, event: "trade", data: { ...common, amount_out: str(e.amountOut), min_amount_out: str(e.minOut), band_floor: str(e.bandFloor), oracle_floor: str(e.oracleFloor) } },
      ];
    }
    case "refused":
      return [{ ...base, event: "refuse", data: { seq: Number(e.seq), receipt_hash: e.receiptHash, code: REFUSE_CODE[e.reason], reason: e.reason, token_in: e.mintIn, token_out: e.mintOut, amount_in: str(e.amountIn) } }];
    case "skip":
      return [{ ...base, event: "skip", data: { seq: Number(e.seq), receipt_hash: e.receiptHash, note: e.note } }];
    case "deposit": case "withdraw":
      return [{ ...base, event: e.event, data: { token: e.mint, amount: str(e.amount) } }];
    case "init":
      return [{ ...base, event: "init", data: { owner_id: e.owner, agent_id: e.agent, policy: policyJson(e.policy) } }];
    case "policy_proposed":
      return [{ ...base, event: e.event, data: { policy: policyJson(e.policy), applies_at_ms: Number(e.appliesAt) * 1000 } }];
    case "policy_applied":
      return [{ ...base, event: e.event, data: { policy: policyJson(e.policy) } }];
    case "freeze":
      return [{ ...base, event: "freeze", data: { by: e.by } }];
    case "unfreeze":
      return [{ ...base, event: e.event, data: {} }];
    case "agent_set": case "owner_set":
      return [{ ...base, event: e.event, data: { old: e.old, new: e.new } }];
  }
}

interface SigRow { signature: string; slot: number; err: unknown; blockTime: number | null }

/** Whether the events read from logs are all the events the vault recorded, by its running hash. */
export interface RecordCheck { on_chain: number; seen: number; complete: boolean }

/**
 * Every successful transaction that touched the vault account, oldest first, as league events. The vault's event
 * count and running hash are read first; the events found must hash to that head at that count, or `record.complete`
 * is false (a transaction is missing). Events are read from the program's calls to itself, not from logs.
 */
export async function collectVault(rpc: Rpc, vault: Pubkey, opts: { untilMs?: number; pauseMs?: number } = {}): Promise<{ events: RawEvent[]; txs: number; failed: number; record: RecordCheck }> {
  const acc = await rpc.account(vault);
  if (!acc) throw new Error(`no vault account ${vault}`);
  const state = parseVault(acc.data);
  let fold = foldRecords([]);
  let complete = state.records === 0n;
  const sigs: SigRow[] = [];
  let before: string | undefined;
  for (;;) {
    const page = await rpc.call<SigRow[]>("getSignaturesForAddress", [vault.toString(), { limit: 1000, commitment: "confirmed", ...(before ? { before } : {}) }]);
    sigs.push(...page);
    if (page.length < 1000) break;
    before = page[page.length - 1].signature;
  }
  sigs.reverse();
  const events: RawEvent[] = [];
  let failed = 0;
  for (const s of sigs) {
    if (s.err) { failed++; continue; }
    const t = await rpc.call<(TxInner & { slot: number; blockTime: number | null; meta: { err: unknown } }) | null>(
      "getTransaction", [s.signature, { encoding: "json", commitment: "confirmed", maxSupportedTransactionVersion: 0 }]);
    if (!t || t.meta.err) { failed++; continue; }
    const timeMs = (t.blockTime ?? s.blockTime ?? 0) * 1000;
    if (opts.untilMs !== undefined && timeMs > opts.untilMs) break;
    const raw = rawEventsFromInner(t);
    for (const one of raw) {
      fold = foldRecords([one], fold);
      if (fold.records === state.records) complete = Buffer.from(fold.head).toString("hex") === state.recordHead;
    }
    for (const e of decodeEvents(raw)) events.push(...toRaw(e, { tx: s.signature, slot: t.slot, timeMs }));
    if (opts.pauseMs) await new Promise((r) => setTimeout(r, opts.pauseMs));
  }
  return { events, txs: sigs.length, failed, record: { on_chain: Number(state.records), seen: Number(fold.records), complete } };
}
