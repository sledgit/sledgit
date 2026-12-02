// Client for the Sledgit Solana vault program (solana/programs/sledgit-vault): instructions, events, accounts.
import { sha256 } from "@noble/hashes/sha2.js";
import { b58decode, concat, findProgramAddress, type Instruction, Pubkey, u32le, u64le, u8 } from "./tx.js";

export const PROGRAM_ID = new Pubkey("AfVgXnXhBR1n8XqtrxjLkuzZHvioJZJfBYjRAiwmQmw2");
export const WHIRLPOOL_PROGRAM = new Pubkey("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc");
export const TOKEN_PROGRAM = new Pubkey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const SYSTEM_PROGRAM = new Pubkey("11111111111111111111111111111111");
export const WSOL = new Pubkey("So11111111111111111111111111111111111111112");

const enc = new TextEncoder();
const disc = (prefix: string, name: string) => sha256(enc.encode(`${prefix}:${name}`)).slice(0, 8);

/** Where a token's USD price is read: Pyth's price feed account for a shard and a feed id (32 bytes). */
export interface PriceFeed { account: Pubkey; feedId: Uint8Array; shardId: number }
export interface TokenLimit { mint: Pubkey; maxPerTrade: bigint; maxPerDay: bigint; depositCap: bigint; priceFeed: PriceFeed | null }
/** `maxDevBps`: how far below the two tokens' Pyth prices a fill may land (0 = no price check for this pair). */
export interface Pair { mintIn: Pubkey; mintOut: Pubkey; pool: Pubkey; minPriceNum: bigint; minPriceDen: bigint; maxDevBps: number }
export interface Policy {
  tokens: TokenLimit[]; pairs: Pair[]; maxTradesPerHour: number; agentCanFreeze: boolean;
  /** For pairs with a price check: oldest price accepted (seconds) and widest confidence accepted (bps of the price). */
  oracleMaxAgeS: number; oracleMaxConfBps: number;
}
export const PYTH_RECEIVER = new Pubkey("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
export const PYTH_PRICE_FEED_PROGRAM = new Pubkey("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");
/** The only price account the program accepts for a feed: Pyth's own feed account for that shard. */
export function priceFeed(feedIdHex: string, shardId = 0): PriceFeed {
  if (!/^[0-9a-f]{64}$/.test(feedIdHex)) throw new Error("feed id must be 64 hex characters");
  const feedId = Uint8Array.from(Buffer.from(feedIdHex, "hex"));
  return { account: findProgramAddress([Uint8Array.of(shardId & 0xff, shardId >> 8), feedId], PYTH_PRICE_FEED_PROGRAM)[0], feedId, shardId };
}

const u16le = (n: number) => { if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new Error(`not a u16: ${n}`); return Uint8Array.of(n & 0xff, n >> 8); };
function encodeFeed(f: PriceFeed | null): Uint8Array {
  if (!f) return u8(0);
  if (f.feedId.length !== 32) throw new Error("feed id must be 32 bytes");
  return concat(u8(1), f.account.bytes, f.feedId, u16le(f.shardId));
}

export function encodePolicy(p: Policy): Uint8Array {
  return concat(
    u32le(p.tokens.length),
    ...p.tokens.map((t) => concat(t.mint.bytes, u64le(t.maxPerTrade), u64le(t.maxPerDay), u64le(t.depositCap), encodeFeed(t.priceFeed))),
    u32le(p.pairs.length),
    ...p.pairs.map((x) => concat(x.mintIn.bytes, x.mintOut.bytes, x.pool.bytes, u64le(x.minPriceNum), u64le(x.minPriceDen), u16le(x.maxDevBps))),
    u8(p.maxTradesPerHour),
    u8(p.agentCanFreeze ? 1 : 0),
    u16le(p.oracleMaxAgeS),
    u16le(p.oracleMaxConfBps),
  );
}

export const vaultAddress = (creator: Pubkey, vaultId: bigint, program = PROGRAM_ID) =>
  findProgramAddress([enc.encode("vault"), creator.bytes, u64le(vaultId)], program)[0];
export const vaultTokenAddress = (vault: Pubkey, mint: Pubkey, program = PROGRAM_ID) =>
  findProgramAddress([enc.encode("token"), vault.bytes, mint.bytes], program)[0];

const w = (pubkey: Pubkey, isSigner = false) => ({ pubkey, isSigner, isWritable: true });
const r = (pubkey: Pubkey, isSigner = false) => ({ pubkey, isSigner, isWritable: false });
/** The program signs its event calls to itself as this address; every instruction carries it and the program id last. */
export const eventAuthority = (program = PROGRAM_ID) => findProgramAddress([enc.encode("__event_authority")], program)[0];
const ix = (name: string, keys: Instruction["keys"], args: Uint8Array = new Uint8Array(), program = PROGRAM_ID): Instruction =>
  ({ programId: program, keys: [...keys, r(eventAuthority(program)), r(program)], data: concat(disc("global", name), args) });

export const initialize = (creator: Pubkey, vaultId: bigint, agent: Pubkey, policy: Policy) =>
  ix("initialize", [w(creator, true), w(vaultAddress(creator, vaultId)), r(SYSTEM_PROGRAM)],
    concat(u64le(vaultId), agent.bytes, encodePolicy(policy)));

export const openTokenAccount = (owner: Pubkey, vault: Pubkey, mint: Pubkey) =>
  ix("open_token_account", [w(owner, true), w(vault), r(mint), w(vaultTokenAddress(vault, mint)), r(TOKEN_PROGRAM), r(SYSTEM_PROGRAM)]);
export const closeTokenAccount = (owner: Pubkey, vault: Pubkey, mint: Pubkey) =>
  ix("close_token_account", [w(owner, true), w(vault), w(vaultTokenAddress(vault, mint)), r(TOKEN_PROGRAM)]);

export const deposit = (owner: Pubkey, vault: Pubkey, from: Pubkey, mint: Pubkey, amount: bigint) =>
  ix("deposit", [r(owner, true), w(vault), w(from), w(vaultTokenAddress(vault, mint)), r(TOKEN_PROGRAM)], u64le(amount));

export const withdraw = (owner: Pubkey, vault: Pubkey, mint: Pubkey, to: Pubkey, amount: bigint) =>
  ix("withdraw", [r(owner, true), w(vault), w(vaultTokenAddress(vault, mint)), w(to), r(TOKEN_PROGRAM)], u64le(amount));

const signerAndVault = (signer: Pubkey, vault: Pubkey) => [r(signer, true), w(vault)];
export const freeze = (signer: Pubkey, vault: Pubkey) => ix("freeze", signerAndVault(signer, vault));
export const unfreeze = (owner: Pubkey, vault: Pubkey) => ix("unfreeze", signerAndVault(owner, vault));
export const setAgent = (owner: Pubkey, vault: Pubkey, agent: Pubkey) => ix("set_agent", signerAndVault(owner, vault), agent.bytes);
export const proposePolicy = (owner: Pubkey, vault: Pubkey, p: Policy) => ix("propose_policy", signerAndVault(owner, vault), encodePolicy(p));
export const applyPolicy = (vault: Pubkey) => ix("apply_policy", [w(vault)]);
export const cancelPolicy = (owner: Pubkey, vault: Pubkey) => ix("cancel_policy", signerAndVault(owner, vault));
export const MAX_NOTE = 280;
export function logSkip(agent: Pubkey, vault: Pubkey, receiptHash: Uint8Array, note: string): Instruction {
  const n = enc.encode(note);
  if (n.length > MAX_NOTE) throw new Error(`note over ${MAX_NOTE} bytes`);
  return ix("log_skip", signerAndVault(agent, vault), concat(hash32(receiptHash), u32le(n.length), n));
}

function hash32(h: Uint8Array): Uint8Array {
  if (h.length !== 32) throw new Error("receipt hash must be 32 bytes");
  return h;
}

// ---------- Orca Whirlpool ----------

export interface PoolState { mintA: Pubkey; vaultA: Pubkey; mintB: Pubkey; vaultB: Pubkey; tickSpacing: number; tickCurrent: number; sqrtPrice: bigint; feeRate: number }

const WHIRLPOOL_DISC = disc("account", "Whirlpool");

export function parsePool(data: Uint8Array): PoolState {
  if (data.length < 245 || !WHIRLPOOL_DISC.every((x, i) => x === data[i])) throw new Error("not a Whirlpool account");
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const key = (o: number) => new Pubkey(data.slice(o, o + 32));
  const u128 = (o: number) => dv.getBigUint64(o, true) | (dv.getBigUint64(o + 8, true) << 64n);
  return {
    tickSpacing: dv.getUint16(41, true), feeRate: dv.getUint16(45, true), sqrtPrice: u128(65), tickCurrent: dv.getInt32(81, true),
    mintA: key(101), vaultA: key(133), mintB: key(181), vaultB: key(213),
  };
}

/** Price of A in B, in whole units, from the pool's sqrt price. */
export function poolPrice(p: PoolState, decimalsA: number, decimalsB: number): number {
  const s = Number(p.sqrtPrice) / 2 ** 64;
  return s * s * 10 ** (decimalsA - decimalsB);
}

/**
 * Output at the pool's current price after its fee, before price impact: amountIn * P for A->B, amountIn / P for B->A,
 * with P = (sqrtPrice / 2^64)^2 in raw units. feeRate is in millionths.
 */
export function spotOut(p: PoolState, aToB: boolean, amountIn: bigint): bigint {
  const afterFee = amountIn * (1_000_000n - BigInt(p.feeRate)) / 1_000_000n;
  const sq = p.sqrtPrice * p.sqrtPrice;
  if (sq === 0n) throw new Error("pool has no price");
  return aToB ? (afterFee * sq) >> 128n : (afterFee << 128n) / sq;
}

/** The least the vault should accept: `slippageBps` under the pool's own quote right now (sandwich guard). */
export function guardMinOut(p: PoolState, aToB: boolean, amountIn: bigint, slippageBps: number): bigint {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 1_000) throw new Error("slippage must be 0..1000 bps");
  return spotOut(p, aToB, amountIn) * BigInt(10_000 - slippageBps) / 10_000n;
}

const TICKS_PER_ARRAY = 88;

/** The three tick arrays a swap walks through, starting at the current one, in the swap's direction. */
export function tickArrays(pool: Pubkey, p: PoolState, aToB: boolean): Pubkey[] {
  const span = TICKS_PER_ARRAY * p.tickSpacing;
  const start = Math.floor(p.tickCurrent / span) * span;
  return [0, 1, 2].map((k) => {
    const s = aToB ? start - k * span : start + k * span;
    return findProgramAddress([enc.encode("tick_array"), pool.bytes, enc.encode(String(s))], WHIRLPOOL_PROGRAM)[0];
  });
}

export const oracleAddress = (pool: Pubkey) => findProgramAddress([enc.encode("oracle"), pool.bytes], WHIRLPOOL_PROGRAM)[0];

export function requestSwap(o: {
  agent: Pubkey; vault: Pubkey; pool: Pubkey; poolState: PoolState; mintIn: Pubkey; mintOut: Pubkey;
  amountIn: bigint; minOut: bigint; receiptHash: Uint8Array;
  /** The two tokens' Pyth price accounts from the policy, for a pair with a price check. */
  priceIn?: Pubkey; priceOut?: Pubkey;
}): Instruction {
  const aToB = o.poolState.mintA.equals(o.mintIn);
  if (!aToB && !o.poolState.mintB.equals(o.mintIn)) throw new Error("pool does not hold the input mint");
  const t = tickArrays(o.pool, o.poolState, aToB);
  return ix("request_swap", [
    r(o.agent, true), w(o.vault), w(vaultTokenAddress(o.vault, o.mintIn)), w(vaultTokenAddress(o.vault, o.mintOut)),
    w(o.pool), w(o.poolState.vaultA), w(o.poolState.vaultB), w(t[0]), w(t[1]), w(t[2]), w(oracleAddress(o.pool)),
    r(WHIRLPOOL_PROGRAM), r(TOKEN_PROGRAM), r(o.mintIn), r(o.mintOut),
    // An optional account that is left out is passed as the program's own id.
    r(o.priceIn ?? PROGRAM_ID), r(o.priceOut ?? PROGRAM_ID),
  ], concat(u64le(o.amountIn), u64le(o.minOut), hash32(o.receiptHash)));
}

// ---------- events ----------

export const REFUSALS = ["frozen", "unknown_pair", "trade_cap", "day_cap", "rate_limit", "band", "zero_amount", "oracle_stale", "oracle_conf", "oracle_price"] as const;

export type VaultEvent =
  | { event: "trade"; seq: bigint; receiptHash: string; pool: string; mintIn: string; mintOut: string; amountIn: bigint; amountOut: bigint; minOut: bigint; bandFloor: bigint; oracleFloor: bigint }
  | { event: "refused"; seq: bigint; receiptHash: string; reason: (typeof REFUSALS)[number]; mintIn: string; mintOut: string; amountIn: bigint; minOut: bigint }
  | { event: "skip"; seq: bigint; receiptHash: string; note: string }
  | { event: "init"; owner: string; agent: string; policy: Policy }
  | { event: "deposit" | "withdraw"; mint: string; amount: bigint }
  | { event: "freeze"; by: string }
  | { event: "unfreeze" }
  | { event: "agent_set" | "owner_set"; old: string; new: string }
  | { event: "policy_proposed"; policy: Policy; appliesAt: bigint }
  | { event: "policy_applied"; policy: Policy };

class Reader {
  private o = 0;
  constructor(private readonly b: Uint8Array) {}
  bytes(n: number) { if (this.o + n > this.b.length) throw new Error("event too short"); const x = this.b.slice(this.o, this.o + n); this.o += n; return x; }
  key() { return new Pubkey(this.bytes(32)).toString(); }
  hex32() { return Buffer.from(this.bytes(32)).toString("hex"); }
  u64() { return new DataView(this.bytes(8).buffer).getBigUint64(0, true); }
  i64() { return new DataView(this.bytes(8).buffer).getBigInt64(0, true); }
  u8() { return this.bytes(1)[0]; }
  u32() { return new DataView(this.bytes(4).buffer).getUint32(0, true); }
  u16() { return new DataView(this.bytes(2).buffer).getUint16(0, true); }
  str() { return new TextDecoder("utf-8", { fatal: true }).decode(this.bytes(this.u32())); }
}

const EVENTS: [Uint8Array, (r: Reader) => VaultEvent][] = [
  [disc("event", "TradeExecuted"), (r) => {
    r.key(); const seq = r.u64(); const receiptHash = r.hex32(); const pool = r.key(); const mintIn = r.key(); const mintOut = r.key();
    return { event: "trade", seq, receiptHash, pool, mintIn, mintOut, amountIn: r.u64(), amountOut: r.u64(), minOut: r.u64(), bandFloor: r.u64(), oracleFloor: r.u64() };
  }],
  [disc("event", "TradeRefused"), (r) => {
    r.key(); const seq = r.u64(); const receiptHash = r.hex32(); const code = r.u8();
    const reason = REFUSALS[code];
    if (!reason) throw new Error(`unknown refusal code ${code}`);
    return { event: "refused", seq, receiptHash, reason, mintIn: r.key(), mintOut: r.key(), amountIn: r.u64(), minOut: r.u64() };
  }],
  [disc("event", "VaultCreated"), (r) => { r.key(); const owner = r.key(); const agent = r.key(); return { event: "init", owner, agent, policy: readPolicy(r) }; }],
  [disc("event", "Deposited"), (r) => { r.key(); return { event: "deposit", mint: r.key(), amount: r.u64() }; }],
  [disc("event", "Withdrawn"), (r) => { r.key(); return { event: "withdraw", mint: r.key(), amount: r.u64() }; }],
  [disc("event", "Frozen"), (r) => { r.key(); return { event: "freeze", by: r.key() }; }],
  [disc("event", "Unfrozen"), () => ({ event: "unfreeze" })],
  [disc("event", "AgentSet"), (r) => { r.key(); return { event: "agent_set", old: r.key(), new: r.key() }; }],
  [disc("event", "OwnerSet"), (r) => { r.key(); return { event: "owner_set", old: r.key(), new: r.key() }; }],
  [disc("event", "PolicyProposed"), (r) => { r.key(); const policy = readPolicy(r); return { event: "policy_proposed", policy, appliesAt: r.i64() }; }],
  [disc("event", "PolicyApplied"), (r) => { r.key(); return { event: "policy_applied", policy: readPolicy(r) }; }],
  [disc("event", "HoldLogged"), (r) => { r.key(); const seq = r.u64(); const receiptHash = r.hex32(); return { event: "skip", seq, receiptHash, note: r.str() }; }],
];

/** The vault program's event lines from a transaction's logs, as logged: only lines written while it was executing. */
export function rawEventsFromLogs(logs: string[], program = PROGRAM_ID): Uint8Array[] {
  const id = program.toString();
  const stack: string[] = [];
  const out: Uint8Array[] = [];
  for (const l of logs) {
    // Only the runtime's own lines move the stack: "Program <address> invoke [n]", "... success", "... failed: ...".
    // A program's own text is always "Program log: ..." or "Program data: ...", which an address cannot match.
    const m = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) (?:(invoke) \[\d+\]|(success)|(failed): .*)$/.exec(l);
    if (m) { if (m[2]) stack.push(m[1]); else stack.pop(); continue; }
    if (stack.at(-1) !== id || !l.startsWith("Program data: ")) continue;
    out.push(Uint8Array.from(Buffer.from(l.slice(14), "base64")));
  }
  return out;
}

/** Events from a log: convenient for a transaction just sent, but a log can be cut short. The record uses `rawEventsFromInner`. */
export function eventsFromLogs(logs: string[], program = PROGRAM_ID): VaultEvent[] {
  return decodeEvents(rawEventsFromLogs(logs, program));
}

/** Anchor's tag for a program's event call to itself (first 8 bytes of the instruction data). */
const EVENT_TAG = Uint8Array.of(0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d);

/** The parts of a `getTransaction` result (json encoding) that hold the program's event calls. */
export interface TxInner {
  transaction: { message: { accountKeys: string[] } };
  meta: { innerInstructions?: { index: number; instructions: { programIdIndex: number; data: string }[] }[] | null; loadedAddresses?: { writable: string[]; readonly: string[] } | null };
}

/**
 * The vault program's events from a transaction's inner instructions, in order. This is the complete record: the
 * program publishes each event as a call to itself signed by its event authority, which only it can do, and inner
 * instruction data is never cut short (a log is, after 10 KB).
 */
export function rawEventsFromInner(tx: TxInner, program = PROGRAM_ID): Uint8Array[] {
  const keys = [...tx.transaction.message.accountKeys, ...(tx.meta.loadedAddresses?.writable ?? []), ...(tx.meta.loadedAddresses?.readonly ?? [])];
  const id = program.toString();
  const out: Uint8Array[] = [];
  for (const group of [...(tx.meta.innerInstructions ?? [])].sort((a, b) => a.index - b.index)) {
    for (const i of group.instructions) {
      if (keys[i.programIdIndex] !== id) continue;
      const d = b58decode(i.data);
      if (d.length > 8 && EVENT_TAG.every((x, k) => x === d[k])) out.push(d.slice(8));
    }
  }
  return out;
}

export function decodeEvents(raw: Uint8Array[]): VaultEvent[] {
  const out: VaultEvent[] = [];
  for (const b of raw) {
    const hit = EVENTS.find(([d]) => d.every((x, i) => x === b[i]));
    if (hit) out.push(hit[1](new Reader(b.slice(8))));
  }
  return out;
}

/**
 * The vault's running hash over its events (`record_head`): each event is folded in as
 * sha256(previous head, its number as u64 LE, its bytes as logged), starting from 32 zero bytes at number 1.
 */
export function foldRecords(events: Uint8Array[], from: { head: Uint8Array; records: bigint } = { head: new Uint8Array(32), records: 0n }): { head: Uint8Array; records: bigint } {
  let { head, records } = from;
  for (const e of events) {
    records += 1n;
    head = sha256(concat(head, u64le(records), e));
  }
  return { head, records };
}

// ---------- vault account ----------

export interface UsageState { hour: bigint; mints: string[]; spent: bigint[][]; trades: number }
export interface VaultState {
  creator: string; vaultId: bigint; owner: string; proposedOwner: string | null; agent: string; frozen: boolean; seq: bigint;
  policy: Policy; pending: { policy: Policy; appliesAt: bigint } | null; usage: UsageState; records: bigint; recordHead: string;
}

const MAX_TOKENS = 4;
/** Hour buckets per token: the current clock hour and the 24 before it. */
const WINDOW_HOURS = 25;

function readPolicy(r: Reader): Policy {
  const tokens = Array.from({ length: r.u32() }, () => ({ mint: new Pubkey(r.bytes(32)), maxPerTrade: r.u64(), maxPerDay: r.u64(), depositCap: r.u64(),
    priceFeed: r.u8() === 1 ? { account: new Pubkey(r.bytes(32)), feedId: r.bytes(32), shardId: r.u16() } : null }));
  const pairs = Array.from({ length: r.u32() }, () => ({ mintIn: new Pubkey(r.bytes(32)), mintOut: new Pubkey(r.bytes(32)), pool: new Pubkey(r.bytes(32)), minPriceNum: r.u64(), minPriceDen: r.u64(), maxDevBps: r.u16() }));
  return { tokens, pairs, maxTradesPerHour: r.u8(), agentCanFreeze: r.u8() === 1, oracleMaxAgeS: r.u16(), oracleMaxConfBps: r.u16() };
}

export function parseVault(data: Uint8Array): VaultState {
  const d = disc("account", "Vault");
  if (!d.every((x, i) => x === data[i])) throw new Error("not a vault account");
  const r = new Reader(data.slice(8));
  const creator = r.key(); const vaultId = r.u64(); r.u8(); const owner = r.key();
  const proposedOwner = r.u8() === 1 ? r.key() : null;
  const agent = r.key(); const frozen = r.u8() === 1; const seq = r.u64();
  const policy = readPolicy(r);
  const pending = r.u8() === 1 ? { policy: readPolicy(r), appliesAt: r.i64() } : null;
  const hour = r.i64();
  const mints = Array.from({ length: MAX_TOKENS }, () => r.key());
  const spent = Array.from({ length: MAX_TOKENS }, () => Array.from({ length: WINDOW_HOURS }, () => r.u64()));
  const usage = { hour, mints, spent, trades: r.u32() };
  return { creator, vaultId, owner, proposedOwner, agent, frozen, seq, policy, pending, usage, records: r.u64(), recordHead: r.hex32() };
}

/** Usage as the program will see it at `nowHour` (its rollover, done here without writing). */
export function rolledUsage(u: UsageState, nowHour: bigint): { trades: number; spent24h: Map<string, bigint> } {
  const W = BigInt(WINDOW_HOURS);
  const spent = u.spent.map((b) => [...b]);
  let trades = u.trades;
  if (nowHour > u.hour) {
    const gap = nowHour - u.hour;
    for (const b of spent) {
      if (gap >= BigInt(WINDOW_HOURS)) b.fill(0n);
      else for (let h = u.hour + 1n; h <= nowHour; h++) b[Number(((h % W) + W) % W)] = 0n;
    }
    trades = 0;
  }
  const empty = new Pubkey(new Uint8Array(32)).toString();
  const spent24h = new Map<string, bigint>();
  u.mints.forEach((m, i) => { if (m !== empty) spent24h.set(m, spent[i].reduce((a, x) => a + x, 0n)); });
  return { trades, spent24h };
}

export type Refusal = (typeof REFUSALS)[number];

/**
 * The program's own checks (policy::check_request), run locally: a refusal here would be a refusal on chain.
 * The Pyth price check is not repeated here: only the program reads the price accounts.
 */
export function checkRequest(v: VaultState, nowHour: bigint, mintIn: Pubkey, mintOut: Pubkey, amountIn: bigint, minOut: bigint):
  { ok: true; pair: Pair; threshold: bigint; bandFloor: bigint } | { ok: false; reason: Refusal } {
  if (v.frozen) return { ok: false, reason: "frozen" };
  if (amountIn === 0n) return { ok: false, reason: "zero_amount" };
  const pair = v.policy.pairs.find((p) => p.mintIn.equals(mintIn) && p.mintOut.equals(mintOut));
  const limit = v.policy.tokens.find((t) => t.mint.equals(mintIn));
  if (!pair || !limit) return { ok: false, reason: "unknown_pair" };
  if (amountIn > limit.maxPerTrade) return { ok: false, reason: "trade_cap" };
  const u = rolledUsage(v.usage, nowHour);
  if ((u.spent24h.get(mintIn.toString()) ?? 0n) + amountIn > limit.maxPerDay) return { ok: false, reason: "day_cap" };
  if (u.trades >= v.policy.maxTradesPerHour) return { ok: false, reason: "rate_limit" };
  const n = amountIn * pair.minPriceNum;
  const bandFloor = (n + pair.minPriceDen - 1n) / pair.minPriceDen;
  if (bandFloor >= 1n << 64n) return { ok: false, reason: "band" };
  return { ok: true, pair, threshold: bandFloor > minOut ? bandFloor : minOut, bandFloor };
}
