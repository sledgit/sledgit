import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { b58decode, b58encode, compileMessage, findProgramAddress, Keypair, Pubkey, signTransaction } from "../src/solana/tx.js";
import {
  encodePolicy, eventsFromLogs, foldRecords, oracleAddress, parsePool, poolPrice, PROGRAM_ID, requestSwap, tickArrays, vaultAddress, vaultTokenAddress, WHIRLPOOL_PROGRAM, WSOL,
} from "../src/solana/vault.js";
import { checkRequest, guardMinOut, rolledUsage, spotOut, type VaultState } from "../src/solana/vault.js";
import { toRaw } from "../src/solana/collect.js";

const POOL = new Pubkey("Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE");
const USDC = new Pubkey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const fixture = (n: string) => new URL(`./fixtures/${n}`, import.meta.url);
const poolData = () => Uint8Array.from(Buffer.from(JSON.parse(readFileSync(fixture("solana-orca-sol-usdc-pool.json"), "utf8")).account.data[0], "base64"));

test("base58 round-trips, keeps leading zeros and rejects bad characters", () => {
  for (const s of ["11111111111111111111111111111111", PROGRAM_ID.toString(), "So11111111111111111111111111111111111111112"]) {
    assert.equal(b58encode(b58decode(s)), s);
  }
  assert.deepEqual([...b58decode("11")], [0, 0]);
  assert.throws(() => b58decode("0OIl"), /invalid base58/);
  assert.throws(() => new Pubkey("abc"), /32 bytes/);
});

test("program addresses match the Solana CLI", () => {
  // `solana find-program-derived-address whirL... string:tick_array pubkey:<pool> string:-26752`
  const [ta] = findProgramAddress([new TextEncoder().encode("tick_array"), POOL.bytes, new TextEncoder().encode("-26752")], WHIRLPOOL_PROGRAM);
  assert.equal(ta.toString(), "4W47R82p72U1Nc2NvisATodthbCi4BFnT9cgDK8npfZF");
  assert.equal(oracleAddress(POOL).toString(), "FoKYKtRpD25TKzBMndysKpgPqbj8AdLXjfpYHXn9PGTX");
});

test("pool account parses: mints, vaults, fee, price", () => {
  const p = parsePool(poolData());
  assert.equal(p.mintA.toString(), WSOL.toString());
  assert.equal(p.mintB.toString(), USDC.toString());
  assert.equal(p.vaultA.toString(), "EUuUbDcafPrmVTD5M6qoJAoyyNbihBhugADAxRMn5he9");
  assert.equal(p.vaultB.toString(), "2WLWEuKDgkDUccTpbwYp1GToYktiSB1cXvreHUwiSUVP");
  assert.equal(p.tickSpacing, 4);
  assert.equal(p.feeRate, 400, "4 bps, in hundredths of a bp");
  const px = poolPrice(p, 9, 6);
  assert.ok(px > 50 && px < 100, `price ${px}`);
  assert.throws(() => parsePool(new Uint8Array(300)), /not a Whirlpool/);
});

test("tick arrays: the current one first, then in the swap's direction", () => {
  const p = parsePool(poolData());
  const down = tickArrays(POOL, p, true).map(String);
  const up = tickArrays(POOL, p, false).map(String);
  assert.equal(down[0], up[0]);
  assert.notEqual(down[1], up[1]);
  const span = 88 * p.tickSpacing;
  const start = Math.floor(p.tickCurrent / span) * span;
  assert.ok(p.tickCurrent >= start && p.tickCurrent < start + span);
});

test("request_swap lists the accounts in the program's order", () => {
  const agent = Keypair.generate().publicKey;
  const creator = Keypair.generate().publicKey;
  const vault = vaultAddress(creator, 1n);
  const p = parsePool(poolData());
  const ix = requestSwap({ agent, vault, pool: POOL, poolState: p, mintIn: WSOL, mintOut: USDC, amountIn: 10n ** 9n, minOut: 60_000_000n, receiptHash: new Uint8Array(32).fill(7) });
  assert.equal(ix.keys.length, 17);
  assert.deepEqual(ix.keys.slice(13).map((k) => k.pubkey.toString()), [WSOL, USDC, PROGRAM_ID, PROGRAM_ID].map(String), "mints, then no price accounts");
  assert.ok(ix.keys[0].isSigner && !ix.keys[0].isWritable);
  assert.equal(ix.keys[2].pubkey.toString(), vaultTokenAddress(vault, WSOL).toString());
  assert.equal(ix.keys[4].pubkey.toString(), POOL.toString());
  assert.equal(ix.data.length, 8 + 8 + 8 + 32);
  assert.throws(() => requestSwap({ agent, vault, pool: POOL, poolState: p, mintIn: PROGRAM_ID, mintOut: USDC, amountIn: 1n, minOut: 0n, receiptHash: new Uint8Array(32) }), /input mint/);
  assert.throws(() => requestSwap({ agent, vault, pool: POOL, poolState: p, mintIn: WSOL, mintOut: USDC, amountIn: 1n, minOut: 0n, receiptHash: new Uint8Array(31) }), /32 bytes/);
});

test("policy encodes as borsh", () => {
  const tok = { mint: WSOL, maxPerTrade: 1n, maxPerDay: 2n, depositCap: 3n };
  const b = encodePolicy({ tokens: [{ ...tok, priceFeed: null }], pairs: [], maxTradesPerHour: 2, agentCanFreeze: true, oracleMaxAgeS: 60, oracleMaxConfBps: 258 });
  assert.equal(b.length, 4 + (32 + 24 + 1) + 4 + 1 + 1 + 2 + 2);
  assert.deepEqual([...b.slice(0, 4)], [1, 0, 0, 0]);
  assert.deepEqual([...b.slice(-6)], [2, 1, 60, 0, 2, 1], "trades per hour, agent may freeze, max age and max confidence as u16 LE");
  const withFeed = encodePolicy({ tokens: [{ ...tok, priceFeed: { account: USDC, feedId: new Uint8Array(32).fill(9) } }],
    pairs: [{ mintIn: WSOL, mintOut: USDC, pool: POOL, minPriceNum: 1n, minPriceDen: 1n, maxDevBps: 100 }], maxTradesPerHour: 2, agentCanFreeze: false, oracleMaxAgeS: 60, oracleMaxConfBps: 100 });
  assert.equal(withFeed.length, 4 + (32 + 24 + 1 + 64) + 4 + (96 + 16 + 2) + 1 + 1 + 4);
  assert.throws(() => encodePolicy({ tokens: [{ ...tok, priceFeed: { account: USDC, feedId: new Uint8Array(31) } }], pairs: [], maxTradesPerHour: 2, agentCanFreeze: false, oracleMaxAgeS: 0, oracleMaxConfBps: 0 }), /32 bytes/);
});

test("events come only from the vault program's own log lines", () => {
  const logs: string[] = JSON.parse(readFileSync(fixture("solana-swap-logs.json"), "utf8"));
  const ev = eventsFromLogs(logs);
  assert.equal(ev.length, 1, "Orca's own events in the same log are ignored");
  const t = ev[0];
  assert.equal(t.event, "trade");
  if (t.event !== "trade") return;
  assert.equal(t.seq, 1n);
  assert.equal(t.receiptHash, "07".repeat(32));
  assert.equal(t.amountIn, 10n ** 9n);
  assert.equal(t.bandFloor, 60_000_000n);
  assert.ok(t.amountOut > 60_000_000n && t.amountOut < 90_000_000n);
  assert.equal(eventsFromLogs(logs, WHIRLPOOL_PROGRAM).length, 0);
});

test("the record hash changes if any event is missing or out of order", () => {
  const a = Uint8Array.of(1, 2, 3), b = Uint8Array.of(4, 5), c = Uint8Array.of(6);
  const hex = (x: { head: Uint8Array }) => Buffer.from(x.head).toString("hex");
  const all = foldRecords([a, b, c]);
  assert.equal(all.records, 3n);
  assert.equal(hex(foldRecords([c], foldRecords([a, b]))), hex(all), "folding can continue from an earlier head");
  assert.notEqual(hex(foldRecords([a, c])), hex(all));
  assert.notEqual(hex(foldRecords([b, a, c])), hex(all));
  assert.equal(hex(foldRecords([])), "00".repeat(32));
  // sha256(32 zero bytes, 1 as u64 LE, 01 02 03), worked out independently with `shasum -a 256`
  assert.equal(hex(foldRecords([a])), "6e333b7ef96bf3982c742392e93043b150f8f69f3177432bb29b7f2bb45c14d6");
});

test("messages put the payer first, then signers, then writable accounts", () => {
  const payer = Keypair.generate();
  const other = Keypair.generate();
  const ro = Keypair.generate().publicKey;
  const wr = Keypair.generate().publicKey;
  const ixs = [{ programId: PROGRAM_ID, keys: [{ pubkey: ro, isSigner: false, isWritable: false }, { pubkey: other.publicKey, isSigner: true, isWritable: false }, { pubkey: wr, isSigner: false, isWritable: true }], data: Uint8Array.of(1, 2) }];
  const bh = "11111111111111111111111111111111";
  const { message, signers } = compileMessage(ixs, payer.publicKey, bh);
  assert.deepEqual([...message.slice(0, 3)], [2, 1, 2], "2 signers, 1 read-only signer, 2 read-only non-signers (ro + program)");
  assert.equal(message[3], 5, "5 accounts");
  const keys = [0, 1, 2, 3, 4].map((i) => new Pubkey(message.slice(4 + 32 * i, 36 + 32 * i)).toString());
  assert.deepEqual(keys, [payer.publicKey, other.publicKey, wr, ro, PROGRAM_ID].map(String));
  assert.deepEqual(signers.map(String), [payer.publicKey, other.publicKey].map(String));
  const tx = signTransaction(ixs, payer, [other], bh);
  assert.equal(tx[0], 2);
  assert.equal(tx.length, 1 + 64 * 2 + message.length);
  assert.throws(() => signTransaction(ixs, payer, [], bh), /missing signer/);
});

test("keypair files must hold the matching public key", () => {
  const sk = new Uint8Array(64);
  assert.throws(() => Keypair.fromSecretKey(sk), /does not match/);
  assert.throws(() => Keypair.fromSecretKey(new Uint8Array(10)), /64 bytes/);
});

// ---------- the program's checks, mirrored (same cases as policy.rs) ----------

const k = (n: number) => new Pubkey(new Uint8Array(32).fill(n));
const EMPTY = new Pubkey(new Uint8Array(32)).toString();
function state(over: Partial<VaultState> = {}): VaultState {
  return {
    creator: k(7).toString(), vaultId: 1n, owner: k(7).toString(), proposedOwner: null, agent: k(8).toString(), frozen: false, seq: 0n,
    policy: {
      tokens: [{ mint: k(1), maxPerTrade: 100n, maxPerDay: 250n, depositCap: 1_000n, priceFeed: null }, { mint: k(2), maxPerTrade: 10_000n, maxPerDay: 20_000n, depositCap: 0n, priceFeed: null }],
      pairs: [{ mintIn: k(1), mintOut: k(2), pool: k(9), minPriceNum: 70n, minPriceDen: 1n, maxDevBps: 0 }],
      maxTradesPerHour: 2, agentCanFreeze: false, oracleMaxAgeS: 0, oracleMaxConfBps: 0,
    },
    pending: null,
    records: 0n, recordHead: "00".repeat(32),
    usage: { hour: 100n, mints: [EMPTY, EMPTY, EMPTY, EMPTY], spent: Array.from({ length: 4 }, () => new Array(24).fill(0n)), trades: 0 },
    ...over,
  };
}

test("checkRequest: caps, rate, band and refusal order match the program", () => {
  const s = state();
  assert.deepEqual(checkRequest({ ...s, frozen: true }, 100n, k(1), k(2), 1n, 0n), { ok: false, reason: "frozen" });
  assert.deepEqual(checkRequest(s, 100n, k(2), k(1), 1n, 0n), { ok: false, reason: "unknown_pair" });
  assert.deepEqual(checkRequest(s, 100n, k(1), k(2), 0n, 0n), { ok: false, reason: "zero_amount" });
  assert.deepEqual(checkRequest(s, 100n, k(1), k(2), 101n, 0n), { ok: false, reason: "trade_cap" });
  const ok = checkRequest(s, 100n, k(1), k(2), 100n, 0n);
  assert.ok(ok.ok && ok.threshold === 7_000n && ok.bandFloor === 7_000n);
  const mine = checkRequest(s, 100n, k(1), k(2), 100n, 9_000n);
  assert.ok(mine.ok && mine.threshold === 9_000n, "the agent's min_out wins when higher");
  const used = state({ usage: { ...s.usage, mints: [k(1).toString(), EMPTY, EMPTY, EMPTY], spent: [[...new Array(4).fill(0n), 200n, ...new Array(19).fill(0n)], ...s.usage.spent.slice(1)] } });
  assert.deepEqual(checkRequest(used, 100n, k(1), k(2), 60n, 0n), { ok: false, reason: "day_cap" });
  assert.deepEqual(checkRequest(state({ usage: { ...s.usage, trades: 2 } }), 100n, k(1), k(2), 10n, 0n), { ok: false, reason: "rate_limit" });
  assert.ok(checkRequest(state({ usage: { ...s.usage, trades: 2 } }), 101n, k(1), k(2), 10n, 0n).ok, "the trade count resets each clock hour");
});

test("rolledUsage: a 24-hour window of hourly buckets", () => {
  const spent = Array.from({ length: 4 }, () => new Array(24).fill(0n));
  spent[0][100 % 24] = 50n;
  spent[0][101 % 24] = 20n;
  const u = { hour: 101n, mints: [k(1).toString(), EMPTY, EMPTY, EMPTY], spent, trades: 3 };
  assert.equal(rolledUsage(u, 101n).spent24h.get(k(1).toString()), 70n);
  assert.equal(rolledUsage(u, 101n).trades, 3);
  assert.equal(rolledUsage(u, 124n).spent24h.get(k(1).toString()), 20n, "hour 100 has left the window");
  assert.equal(rolledUsage(u, 124n).trades, 0);
  assert.equal(rolledUsage(u, 200n).spent24h.get(k(1).toString()), 0n);
});

test("league events: a Solana trade is a request and its fill; refusals keep NEAR's codes", () => {
  const at = { tx: "sig", slot: 9, timeMs: 1_000 };
  const logs: string[] = JSON.parse(readFileSync(fixture("solana-swap-logs.json"), "utf8"));
  const [t] = eventsFromLogs(logs);
  const raw = toRaw(t, at);
  assert.deepEqual(raw.map((e) => e.event), ["request", "trade"]);
  assert.equal(raw[1].data.amount_in, "1000000000");
  assert.equal(raw[0].data.min_amount_out, "60000000", "the request carries the threshold the program enforced");
  assert.equal(raw[1].block_time_ms, 1_000);
  const r = toRaw({ event: "refused", seq: 3n, receiptHash: "ab".repeat(32), reason: "day_cap", mintIn: "a", mintOut: "b", amountIn: 5n, minOut: 0n }, at);
  assert.equal(r[0].event, "refuse");
  assert.equal(r[0].data.code, "daily_cap");
});

test("sandwich guard: the pool's own quote less the slippage, in both directions", () => {
  const p = parsePool(poolData());
  const px = poolPrice(p, 9, 6);
  const sell = Number(spotOut(p, true, 10n ** 9n)) / 1e6;
  assert.ok(Math.abs(sell - px * (1 - 0.0004)) < 0.01, `1 SOL -> ${sell} USDC at ${px}`);
  const buy = Number(spotOut(p, false, 70_000_000n)) / 1e9;
  assert.ok(Math.abs(buy - 70 / px * (1 - 0.0004)) < 1e-6, `70 USDC -> ${buy} SOL`);
  assert.equal(guardMinOut(p, true, 10n ** 9n, 100), spotOut(p, true, 10n ** 9n) * 9_900n / 10_000n);
  assert.throws(() => guardMinOut(p, true, 1n, 1_001), /slippage/);
});
