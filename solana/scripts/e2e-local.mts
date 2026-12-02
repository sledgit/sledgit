// End-to-end on a local validator (solana-test-validator with the vault, Orca and the mainnet pool snapshot loaded;
// see solana/README.md): the TypeScript client creates a vault, deposits, trades both ways, records a hold and a
// refusal, and checks every event against the balances. Run from agent/: `npx tsx ../solana/scripts/e2e-local.mts`.
import { createHash } from "node:crypto";
import { concat, findProgramAddress, Keypair, Pubkey, Rpc, signTransaction, u64le, u8, type Instruction } from "../../agent/src/solana/tx.js";
import * as V from "../../agent/src/solana/vault.js";

const RPC = process.env.SOLANA_RPC ?? "http://127.0.0.1:8899";
const POOL = new Pubkey("Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE");
const USDC = new Pubkey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const ATA_PROGRAM = new Pubkey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const SOL = 1_000_000_000n;
const USD = 1_000_000n;

const rpc = new Rpc(RPC);
if (!/^http:\/\/(127\.0\.0\.1|localhost):/.test(RPC)) throw new Error(`refusing to run against ${RPC}: this script is for a local validator`);

const ata = (owner: Pubkey, mint: Pubkey) => findProgramAddress([owner.bytes, V.TOKEN_PROGRAM.bytes, mint.bytes], ATA_PROGRAM)[0];
const createAta = (payer: Pubkey, owner: Pubkey, mint: Pubkey): Instruction => ({
  programId: ATA_PROGRAM, data: u8(1), // CreateIdempotent
  keys: [
    { pubkey: payer, isSigner: true, isWritable: true }, { pubkey: ata(owner, mint), isSigner: false, isWritable: true },
    { pubkey: owner, isSigner: false, isWritable: false }, { pubkey: mint, isSigner: false, isWritable: false },
    { pubkey: V.SYSTEM_PROGRAM, isSigner: false, isWritable: false }, { pubkey: V.TOKEN_PROGRAM, isSigner: false, isWritable: false },
  ],
});
const transferLamports = (from: Pubkey, to: Pubkey, lamports: bigint): Instruction => ({
  programId: V.SYSTEM_PROGRAM, data: concat(Uint8Array.of(2, 0, 0, 0), u64le(lamports)),
  keys: [{ pubkey: from, isSigner: true, isWritable: true }, { pubkey: to, isSigner: false, isWritable: true }],
});
const syncNative = (account: Pubkey): Instruction => ({ programId: V.TOKEN_PROGRAM, data: u8(17), keys: [{ pubkey: account, isSigner: false, isWritable: true }] });

async function send(payer: Keypair, ixs: Instruction[], others: Keypair[] = []) {
  return rpc.send(signTransaction(ixs, payer, others, await rpc.blockhash()));
}
async function tokenBalance(k: Pubkey): Promise<bigint> {
  const a = await rpc.account(k);
  if (!a) throw new Error(`no account ${k}`);
  return new DataView(a.data.buffer, a.data.byteOffset).getBigUint64(64, true);
}
async function airdrop(k: Pubkey, lamports: bigint) {
  const sig = await rpc.call<string>("requestAirdrop", [k.toString(), Number(lamports)]);
  for (let i = 0; i < 30; i++) {
    const s = await rpc.call<{ value: ({ confirmationStatus?: string } | null)[] }>("getSignatureStatuses", [[sig]]);
    if (s.value[0]?.confirmationStatus === "confirmed" || s.value[0]?.confirmationStatus === "finalized") return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("airdrop not confirmed");
}
const receipt = (text: string) => createHash("sha256").update(text).digest();
function check(cond: boolean, what: string) { if (!cond) throw new Error(`FAILED: ${what}`); console.log(`ok   ${what}`); }

const owner = Keypair.generate();
const agent = Keypair.generate();
await airdrop(owner.publicKey, 20n * SOL);
await airdrop(agent.publicKey, SOL);

const pool = V.parsePool((await rpc.account(POOL))!.data);
const px = V.poolPrice(pool, 9, 6);
console.log(`pool price ${px.toFixed(4)} USDC per SOL, fee ${pool.feeRate / 100} bps`);
const lo = BigInt(Math.floor(px * 0.9 * 1e6)); // band: within 10% of the pool's current price
const hi = BigInt(Math.ceil(px * 1.1 * 1e6));
const policy: V.Policy = {
  tokens: [
    { mint: V.WSOL, maxPerTrade: 2n * SOL, maxPerDay: 5n * SOL, depositCap: 10n * SOL, priceFeed: null },
    { mint: USDC, maxPerTrade: 200n * USD, maxPerDay: 500n * USD, depositCap: 1_000n * USD, priceFeed: null },
  ],
  pairs: [
    { mintIn: V.WSOL, mintOut: USDC, pool: POOL, minPriceNum: lo, minPriceDen: SOL, maxDevBps: 0 },     // micro-USDC per lamport
    { mintIn: USDC, mintOut: V.WSOL, pool: POOL, minPriceNum: SOL * USD, minPriceDen: hi * USD, maxDevBps: 0 }, // lamports per micro-USDC
  ],
  maxTradesPerHour: 3,
  agentCanFreeze: false,
  oracleMaxAgeS: 0,
  oracleMaxConfBps: 0,
};

const vault = V.vaultAddress(owner.publicKey, 1n);
await send(owner, [V.initialize(owner.publicKey, 1n, agent.publicKey, policy)]);
await send(owner, [V.openTokenAccount(owner.publicKey, vault, V.WSOL), V.openTokenAccount(owner.publicKey, vault, USDC)]);
const ownerSol = ata(owner.publicKey, V.WSOL);
await send(owner, [createAta(owner.publicKey, owner.publicKey, V.WSOL), transferLamports(owner.publicKey, ownerSol, 6n * SOL), syncNative(ownerSol)]);
await send(owner, [V.deposit(owner.publicKey, vault, ownerSol, V.WSOL, 5n * SOL)]);
const vSol = V.vaultTokenAddress(vault, V.WSOL);
const vUsd = V.vaultTokenAddress(vault, USDC);
check(await tokenBalance(vSol) === 5n * SOL, "deposit: 5 SOL in the vault");

const sell = await send(agent, [V.requestSwap({ agent: agent.publicKey, vault, pool: POOL, poolState: pool, mintIn: V.WSOL, mintOut: USDC, amountIn: SOL, minOut: 0n, receiptHash: receipt("sell") })]);
const t = V.eventsFromLogs(sell.logs);
check(t.length === 1 && t[0].event === "trade" && t[0].seq === 1n && t[0].amountIn === SOL, "sell 1 SOL: one trade event, seq 1");
const got = t[0].event === "trade" ? t[0].amountOut : 0n;
check(await tokenBalance(vUsd) === got && await tokenBalance(vSol) === 4n * SOL, `balances match the event (${Number(got) / 1e6} USDC)`);
check(t[0].event === "trade" && t[0].receiptHash === receipt("sell").toString("hex"), "the receipt hash is on chain");

const buy = await send(agent, [V.requestSwap({ agent: agent.publicKey, vault, pool: POOL, poolState: V.parsePool((await rpc.account(POOL))!.data), mintIn: USDC, mintOut: V.WSOL, amountIn: 20n * USD, minOut: 0n, receiptHash: receipt("buy") })]);
const b = V.eventsFromLogs(buy.logs);
check(b.length === 1 && b[0].event === "trade" && b[0].seq === 2n, `buy with 20 USDC: seq 2 (${b[0].event === "trade" ? Number(b[0].amountOut) / 1e9 : 0} SOL)`);

const over = await send(agent, [V.requestSwap({ agent: agent.publicKey, vault, pool: POOL, poolState: pool, mintIn: V.WSOL, mintOut: USDC, amountIn: 3n * SOL, minOut: 0n, receiptHash: receipt("over") })]);
const r = V.eventsFromLogs(over.logs);
check(r.length === 1 && r[0].event === "refused" && r[0].reason === "trade_cap" && r[0].seq === 3n, "3 SOL over the 2 SOL cap: refusal recorded, seq 3");

const hold = await send(agent, [V.logSkip(agent.publicKey, vault, receipt("hold"), "hold")]);
const h = V.eventsFromLogs(hold.logs);
check(h.length === 1 && h[0].event === "skip" && h[0].seq === 4n && h[0].note === "hold", "hold recorded with its note, seq 4");

const state = V.parseVault((await rpc.account(vault))!.data);
check(state.seq === 4n && state.owner === owner.publicKey.toString() && state.agent === agent.publicKey.toString() && !state.frozen, "vault account: seq 4, owner and agent as set");

let stolen = false;
try { await send(agent, [V.withdraw(agent.publicKey, vault, V.WSOL, ata(agent.publicKey, V.WSOL), SOL)]); stolen = true; }
catch (e) { if (!(e instanceof Error) || !/simulation failed/.test(e.message)) throw e; }
check(!stolen, "the agent cannot withdraw");

await send(owner, [V.withdraw(owner.publicKey, vault, V.WSOL, ownerSol, SOL)]);
check(await tokenBalance(vSol) < 4n * SOL, "the owner withdraws to itself");

let froze = false;
try { await send(agent, [V.freeze(agent.publicKey, vault)]); froze = true; }
catch (e) { if (!(e instanceof Error) || !/simulation failed/.test(e.message)) throw e; }
check(!froze, "the agent cannot freeze when the policy does not allow it");

const { collectVault } = await import("../../agent/src/solana/collect.ts");
const rec = (await collectVault(rpc, vault)).record;
check(rec.complete && rec.on_chain === rec.seen && rec.on_chain >= 7, `the events read from the program's calls to itself hash to the vault's record head (${rec.seen} events)`);
console.log(`\nvault ${vault}\nall checks passed against ${RPC}`);
