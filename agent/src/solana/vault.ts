// Client for the Sledgit Solana vault program (solana/programs/sledgit-vault): instructions, events, accounts.
import { sha256 } from "@noble/hashes/sha2.js";
import { concat, findProgramAddress, type Instruction, Pubkey, u32le, u64le, u8 } from "./tx.js";

export const PROGRAM_ID = new Pubkey("AfVgXnXhBR1n8XqtrxjLkuzZHvioJZJfBYjRAiwmQmw2");
export const WHIRLPOOL_PROGRAM = new Pubkey("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc");
export const TOKEN_PROGRAM = new Pubkey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const SYSTEM_PROGRAM = new Pubkey("11111111111111111111111111111111");
export const WSOL = new Pubkey("So11111111111111111111111111111111111111112");

const enc = new TextEncoder();
const disc = (prefix: string, name: string) => sha256(enc.encode(`${prefix}:${name}`)).slice(0, 8);

export interface TokenLimit { mint: Pubkey; maxPerTrade: bigint; maxPerDay: bigint; depositCap: bigint }
export interface Pair { mintIn: Pubkey; mintOut: Pubkey; pool: Pubkey; minPriceNum: bigint; minPriceDen: bigint }
export interface Policy { tokens: TokenLimit[]; pairs: Pair[]; maxTradesPerHour: number }

export function encodePolicy(p: Policy): Uint8Array {
  return concat(
    u32le(p.tokens.length),
    ...p.tokens.map((t) => concat(t.mint.bytes, u64le(t.maxPerTrade), u64le(t.maxPerDay), u64le(t.depositCap))),
    u32le(p.pairs.length),
    ...p.pairs.map((x) => concat(x.mintIn.bytes, x.mintOut.bytes, x.pool.bytes, u64le(x.minPriceNum), u64le(x.minPriceDen))),
    u8(p.maxTradesPerHour),
  );
}

export const vaultAddress = (creator: Pubkey, vaultId: bigint, program = PROGRAM_ID) =>
  findProgramAddress([enc.encode("vault"), creator.bytes, u64le(vaultId)], program)[0];
export const vaultTokenAddress = (vault: Pubkey, mint: Pubkey, program = PROGRAM_ID) =>
  findProgramAddress([enc.encode("token"), vault.bytes, mint.bytes], program)[0];

const w = (pubkey: Pubkey, isSigner = false) => ({ pubkey, isSigner, isWritable: true });
const r = (pubkey: Pubkey, isSigner = false) => ({ pubkey, isSigner, isWritable: false });
const ix = (name: string, keys: Instruction["keys"], args: Uint8Array = new Uint8Array(), program = PROGRAM_ID): Instruction =>
  ({ programId: program, keys, data: concat(disc("global", name), args) });

export const initialize = (creator: Pubkey, vaultId: bigint, agent: Pubkey, policy: Policy) =>
  ix("initialize", [w(creator, true), w(vaultAddress(creator, vaultId)), r(SYSTEM_PROGRAM)],
    concat(u64le(vaultId), agent.bytes, encodePolicy(policy)));

export const openTokenAccount = (owner: Pubkey, vault: Pubkey, mint: Pubkey) =>
  ix("open_token_account", [w(owner, true), r(vault), r(mint), w(vaultTokenAddress(vault, mint)), r(TOKEN_PROGRAM), r(SYSTEM_PROGRAM)]);

export const deposit = (owner: Pubkey, vault: Pubkey, from: Pubkey, mint: Pubkey, amount: bigint) =>
  ix("deposit", [r(owner, true), r(vault), w(from), w(vaultTokenAddress(vault, mint)), r(TOKEN_PROGRAM)], u64le(amount));

export const withdraw = (owner: Pubkey, vault: Pubkey, mint: Pubkey, to: Pubkey, amount: bigint) =>
  ix("withdraw", [r(owner, true), r(vault), w(vaultTokenAddress(vault, mint)), w(to), r(TOKEN_PROGRAM)], u64le(amount));

const signerAndVault = (signer: Pubkey, vault: Pubkey) => [r(signer, true), w(vault)];
export const freeze = (signer: Pubkey, vault: Pubkey) => ix("freeze", signerAndVault(signer, vault));
export const unfreeze = (owner: Pubkey, vault: Pubkey) => ix("unfreeze", signerAndVault(owner, vault));
export const setAgent = (owner: Pubkey, vault: Pubkey, agent: Pubkey) => ix("set_agent", signerAndVault(owner, vault), agent.bytes);
export const proposePolicy = (owner: Pubkey, vault: Pubkey, p: Policy) => ix("propose_policy", signerAndVault(owner, vault), encodePolicy(p));
export const applyPolicy = (vault: Pubkey) => ix("apply_policy", [w(vault)]);
export const cancelPolicy = (owner: Pubkey, vault: Pubkey) => ix("cancel_policy", signerAndVault(owner, vault));
export const logSkip = (agent: Pubkey, vault: Pubkey, receiptHash: Uint8Array) => ix("log_skip", signerAndVault(agent, vault), hash32(receiptHash));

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
}): Instruction {
  const aToB = o.poolState.mintA.equals(o.mintIn);
  if (!aToB && !o.poolState.mintB.equals(o.mintIn)) throw new Error("pool does not hold the input mint");
  const t = tickArrays(o.pool, o.poolState, aToB);
  return ix("request_swap", [
    r(o.agent, true), w(o.vault), w(vaultTokenAddress(o.vault, o.mintIn)), w(vaultTokenAddress(o.vault, o.mintOut)),
    w(o.pool), w(o.poolState.vaultA), w(o.poolState.vaultB), w(t[0]), w(t[1]), w(t[2]), w(oracleAddress(o.pool)),
    r(WHIRLPOOL_PROGRAM), r(TOKEN_PROGRAM),
  ], concat(u64le(o.amountIn), u64le(o.minOut), hash32(o.receiptHash)));
}

// ---------- events ----------

export const REFUSALS = ["frozen", "unknown_pair", "trade_cap", "day_cap", "rate_limit", "band", "zero_amount"] as const;

export type VaultEvent =
  | { event: "trade"; seq: bigint; receiptHash: string; pool: string; mintIn: string; mintOut: string; amountIn: bigint; amountOut: bigint; minOut: bigint; bandFloor: bigint }
  | { event: "refused"; seq: bigint; receiptHash: string; reason: (typeof REFUSALS)[number]; mintIn: string; mintOut: string; amountIn: bigint; minOut: bigint }
  | { event: "skip"; seq: bigint; receiptHash: string };

class Reader {
  private o = 0;
  constructor(private readonly b: Uint8Array) {}
  bytes(n: number) { if (this.o + n > this.b.length) throw new Error("event too short"); const x = this.b.slice(this.o, this.o + n); this.o += n; return x; }
  key() { return new Pubkey(this.bytes(32)).toString(); }
  hex32() { return Buffer.from(this.bytes(32)).toString("hex"); }
  u64() { return new DataView(this.bytes(8).buffer).getBigUint64(0, true); }
  u8() { return this.bytes(1)[0]; }
}

const EVENTS: [Uint8Array, (r: Reader) => VaultEvent][] = [
  [disc("event", "TradeExecuted"), (r) => {
    r.key(); const seq = r.u64(); const receiptHash = r.hex32(); const pool = r.key(); const mintIn = r.key(); const mintOut = r.key();
    return { event: "trade", seq, receiptHash, pool, mintIn, mintOut, amountIn: r.u64(), amountOut: r.u64(), minOut: r.u64(), bandFloor: r.u64() };
  }],
  [disc("event", "TradeRefused"), (r) => {
    r.key(); const seq = r.u64(); const receiptHash = r.hex32(); const code = r.u8();
    const reason = REFUSALS[code];
    if (!reason) throw new Error(`unknown refusal code ${code}`);
    return { event: "refused", seq, receiptHash, reason, mintIn: r.key(), mintOut: r.key(), amountIn: r.u64(), minOut: r.u64() };
  }],
  [disc("event", "HoldLogged"), (r) => { r.key(); return { event: "skip", seq: r.u64(), receiptHash: r.hex32() }; }],
];

/** Vault events from a transaction's logs, counting only lines written while the vault program was executing. */
export function eventsFromLogs(logs: string[], program = PROGRAM_ID): VaultEvent[] {
  const id = program.toString();
  const stack: string[] = [];
  const out: VaultEvent[] = [];
  for (const l of logs) {
    const m = /^Program (\S+) (invoke|success|failed:)/.exec(l);
    if (m) { if (m[2] === "invoke") stack.push(m[1]); else stack.pop(); continue; }
    if (stack.at(-1) !== id || !l.startsWith("Program data: ")) continue;
    const b = Uint8Array.from(Buffer.from(l.slice(14), "base64"));
    const hit = EVENTS.find(([d]) => d.every((x, i) => x === b[i]));
    if (hit) out.push(hit[1](new Reader(b.slice(8))));
  }
  return out;
}

// ---------- vault account ----------

export interface VaultState { owner: string; agent: string; frozen: boolean; seq: bigint; vaultId: bigint; creator: string }

export function parseVault(data: Uint8Array): VaultState {
  const d = disc("account", "Vault");
  if (!d.every((x, i) => x === data[i])) throw new Error("not a vault account");
  const r = new Reader(data.slice(8));
  const creator = r.key(); const vaultId = r.u64(); r.u8(); const owner = r.key();
  if (r.u8() === 1) r.key(); // proposed_owner
  const agent = r.key(); const frozen = r.u8() === 1; const seq = r.u64();
  return { creator, vaultId, owner, agent, frozen, seq };
}
