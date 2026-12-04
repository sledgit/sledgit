import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { b58decode, b58encode, compileMessage, findProgramAddress, Keypair, Pubkey, signTransaction } from "../src/solana/tx.js";
import {
  decodeEvents, encodePolicy, eventAuthority, eventsFromLogs, foldRecords, oracleAddress, priceFeed, rawEventsFromInner, rawEventsFromLogs, parsePool, poolPrice, PROGRAM_ID, requestSwap, tickArrays, vaultAddress, vaultTokenAddress, WHIRLPOOL_PROGRAM, WSOL,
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
  assert.equal(ix.keys.length, 19);
  assert.deepEqual(ix.keys.slice(13).map((k) => k.pubkey.toString()), [WSOL, USDC, PROGRAM_ID, PROGRAM_ID, eventAuthority(), PROGRAM_ID].map(String), "mints, no price accounts, then the event authority and the program");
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
  const withFeed = encodePolicy({ tokens: [{ ...tok, priceFeed: { account: USDC, feedId: new Uint8Array(32).fill(9), shardId: 0 } }],
    pairs: [{ mintIn: WSOL, mintOut: USDC, pool: POOL, minPriceNum: 1n, minPriceDen: 1n, maxDevBps: 100 }], maxTradesPerHour: 2, agentCanFreeze: false, oracleMaxAgeS: 60, oracleMaxConfBps: 100 });
  assert.equal(withFeed.length, 4 + (32 + 24 + 1 + 64 + 2) + 4 + (96 + 16 + 2) + 1 + 1 + 4);
  assert.throws(() => encodePolicy({ tokens: [{ ...tok, priceFeed: { account: USDC, feedId: new Uint8Array(31), shardId: 0 } }], pairs: [], maxTradesPerHour: 2, agentCanFreeze: false, oracleMaxAgeS: 0, oracleMaxConfBps: 0 }), /32 bytes/);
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

test("a price feed's account is Pyth's own feed account for that shard and feed", () => {
  // SOL/USD and USDC/USD on Solana mainnet, read from chain on 2 Dec 2026.
  assert.equal(priceFeed("ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d").account.toString(), "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
  assert.equal(priceFeed("eaa020c61cc479712813461ce153894a96a6c00b21ed0cfc2798d1f9a9e9c94a").account.toString(), "Dpw1EAVrSB1ibxiDQyTAW6Zip3J4Btk2x4SgApQCeFbX");
  assert.notEqual(priceFeed("ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", 1).account.toString(), "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
  assert.throws(() => priceFeed("ef0d"), /64 hex/);
});

test("the record is read from the program's calls to itself, in order, and from nothing else", () => {
  const tag = Uint8Array.of(0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d);
  const logs: string[] = JSON.parse(readFileSync(fixture("solana-swap-logs.json"), "utf8"));
  const [event] = rawEventsFromLogs(logs);
  const data = (prefix: Uint8Array, body: Uint8Array) => b58encode(Uint8Array.from([...prefix, ...body]));
  const other = Uint8Array.of(9, 9, 9);
  const tx = {
    transaction: { message: { accountKeys: ["payer", PROGRAM_ID.toString(), WHIRLPOOL_PROGRAM.toString()] } },
    meta: { loadedAddresses: { writable: [], readonly: ["lookup"] }, innerInstructions: [
      { index: 1, instructions: [{ programIdIndex: 1, data: data(tag, other) }] },
      { index: 0, instructions: [
        { programIdIndex: 2, data: data(tag, event) },                 // another program using the same tag
        { programIdIndex: 1, data: data(Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8), event) }, // the vault, but not an event call
        { programIdIndex: 1, data: data(tag, event) },
      ] },
    ] },
  };
  const raw = rawEventsFromInner(tx);
  assert.deepEqual(raw.map((r) => r.length), [event.length, 3], "the vault's two event calls, by instruction index");
  assert.deepEqual(decodeEvents(raw).map((e) => e.event), ["trade"], "an unknown event is kept in the record but not decoded");
  assert.deepEqual(rawEventsFromInner({ transaction: tx.transaction, meta: {} }), []);
});

test("a program's own log text cannot move the reader's call stack", () => {
  const logs: string[] = JSON.parse(readFileSync(fixture("solana-swap-logs.json"), "utf8"));
  const id = PROGRAM_ID.toString();
  // Text another program could print before the vault runs, shaped like the runtime's lines.
  const forged = [`Program log: ${id} invoke [1]`, "Program log: success", `Program ${id} invoke`, `Program x success`, "Program data: AAAA"];
  assert.equal(eventsFromLogs([...forged, ...logs]).length, 1);
  assert.equal(rawEventsFromLogs(forged).length, 0, "none of it counts as the vault executing");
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
    usage: { hour: 100n, mints: [EMPTY, EMPTY, EMPTY, EMPTY], spent: Array.from({ length: 4 }, () => new Array(25).fill(0n)), trades: 0 },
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
  const used = state({ usage: { ...s.usage, mints: [k(1).toString(), EMPTY, EMPTY, EMPTY], spent: [[...new Array(4).fill(0n), 200n, ...new Array(20).fill(0n)], ...s.usage.spent.slice(1)] } });
  assert.deepEqual(checkRequest(used, 100n, k(1), k(2), 60n, 0n), { ok: false, reason: "day_cap" });
  assert.deepEqual(checkRequest(state({ usage: { ...s.usage, trades: 2 } }), 100n, k(1), k(2), 10n, 0n), { ok: false, reason: "rate_limit" });
  assert.ok(checkRequest(state({ usage: { ...s.usage, trades: 2 } }), 101n, k(1), k(2), 10n, 0n).ok, "the trade count resets each clock hour");
});

test("rolledUsage: a 24-hour window of hourly buckets", () => {
  const spent = Array.from({ length: 4 }, () => new Array(25).fill(0n));
  spent[0][100 % 25] = 50n;
  spent[0][101 % 25] = 20n;
  const u = { hour: 101n, mints: [k(1).toString(), EMPTY, EMPTY, EMPTY], spent, trades: 3 };
  assert.equal(rolledUsage(u, 101n).spent24h.get(k(1).toString()), 70n);
  assert.equal(rolledUsage(u, 101n).trades, 3);
  assert.equal(rolledUsage(u, 124n).spent24h.get(k(1).toString()), 70n, "hour 100 still counts 24 hours on");
  assert.equal(rolledUsage(u, 125n).spent24h.get(k(1).toString()), 20n, "hour 100 has left the window");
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

// ---- the model-proof checker's view of Solana (src/solana/proof.ts)
test("proof: the anchor is the newest finalized slot that has a block, and an empty slot is not a block", async () => {
  const { solanaAnchor, solanaBlockAt } = await import("../src/solana/proof.js");
  const blocks: Record<number, { blockhash: string; blockTime: number | null }> = { 98: { blockhash: "hash98", blockTime: 1_000 }, 97: { blockhash: "hash97", blockTime: null } };
  const rpc = { call: async (method: string, params: unknown[]) => {
    if (method === "getSlot") return 100;
    const slot = params[0] as number;
    if (slot === 100) throw new Error("RPC getBlock: -32007 Slot 100 was skipped, or missing due to ledger jump to recent snapshot");
    return blocks[slot] ?? null;
  } } as never;
  assert.deepEqual(await solanaAnchor(rpc), { block_height: 98, block_hash: "hash98" });
  assert.deepEqual(await solanaBlockAt(rpc, 98), { hash: "hash98", time_secs: 1_000 });
  await assert.rejects(solanaBlockAt(rpc, 99), /no block at slot 99/);
  await assert.rejects(solanaBlockAt(rpc, 97), /has no time/);
});

test("proof: an account the vault program does not own is not a vault", async () => {
  const { solanaSeasonChain } = await import("../src/solana/proof.js");
  const chain = solanaSeasonChain({ account: async () => ({ owner: "11111111111111111111111111111111", lamports: 1, data: new Uint8Array(0) }) } as never);
  const p = await chain.provenance("H6wgVSFwFEgiHr38Cue1fcUFhsfnLE8F4p71utk7BzG2");
  assert.equal(p.sledgit_vault, false);
  assert.match(p.reason, /not the vault program/);
  const none = solanaSeasonChain({ account: async () => null } as never);
  assert.equal((await none.provenance("H6wgVSFwFEgiHr38Cue1fcUFhsfnLE8F4p71utk7BzG2")).sledgit_vault, false);
});

test("rpc: a rate-limited request is asked again, and gives up after a bounded number of tries", async () => {
  const { Rpc } = await import("../src/solana/tx.js");
  const real = globalThis.fetch, wait = Rpc.backoffMs;
  Rpc.backoffMs = 0;
  let calls = 0, limitFor = 2;
  globalThis.fetch = (async () => { calls++; return calls <= limitFor ? new Response("", { status: 429 }) : new Response(JSON.stringify({ result: 7 }), { status: 200 }); }) as typeof fetch;
  try {
    assert.equal(await new Rpc("http://rpc.invalid").call<number>("getSlot", []), 7);
    assert.equal(calls, 3);
    calls = 0; limitFor = 1_000;
    await assert.rejects(new Rpc("http://rpc.invalid").call("getSlot", []), /HTTP 429/);
    assert.equal(calls, Rpc.RETRIES + 1);
  } finally { globalThis.fetch = real; Rpc.backoffMs = wait; }
});
