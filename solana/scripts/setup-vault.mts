// Create a vault for an agent and fund it with SOL: initialize, open both token accounts, wrap SOL, deposit.
// The owner key pays. Run from agent/:
//   npx tsx ../solana/scripts/setup-vault.mts --rpc <url> --owner-key <owner.json> --agent <pubkey> \
//     [--pool <whirlpool>] [--vault-id 1] [--deposit-sol 2] [--max-trade-sol 0.25] [--max-day-sol 1] [--trades-per-hour 2] [--band 0.2]
// The band is how far from the pool's current price a fill may land (0.2 = 20%), fixed in the policy.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { concat, findProgramAddress, Keypair, Pubkey, Rpc, signTransaction, u64le, u8, type Instruction } from "../../agent/src/solana/tx.js";
import * as V from "../../agent/src/solana/vault.js";

const { values: o } = parseArgs({ options: {
  rpc: { type: "string" }, "owner-key": { type: "string" }, agent: { type: "string" }, pool: { type: "string", default: "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE" },
  "vault-id": { type: "string", default: "1" }, "deposit-sol": { type: "string", default: "2" }, "max-trade-sol": { type: "string", default: "0.25" },
  "max-day-sol": { type: "string", default: "1" }, "trades-per-hour": { type: "string", default: "2" }, band: { type: "string", default: "0.2" },
} });
if (!o.rpc || !o["owner-key"] || !o.agent) throw new Error("--rpc, --owner-key and --agent are required");
if (/mainnet/.test(o.rpc)) throw new Error("not for mainnet");
const rpc = new Rpc(o.rpc);
const owner = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(o["owner-key"], "utf8")) as number[]));
const agent = new Pubkey(o.agent);
const pool = new Pubkey(o.pool!);
const SOL = 1_000_000_000n;
const sol = (s: string) => BigInt(Math.round(Number(s) * 1e9));

const ps = V.parsePool((await rpc.account(pool))!.data);
const mintB = (await rpc.account(ps.mintB))!;
const decB = mintB.data[44];
if (!ps.mintA.equals(V.WSOL)) throw new Error("pool's mint A must be wSOL");
const px = V.poolPrice(ps, 9, decB);
const band = Number(o.band);
const quoteUnit = 10n ** BigInt(decB);
const lo = BigInt(Math.floor(px * (1 - band) * Number(quoteUnit)));
const hi = BigInt(Math.ceil(px * (1 + band) * Number(quoteUnit)));
const maxTrade = sol(o["max-trade-sol"]!), maxDay = sol(o["max-day-sol"]!);
const policy: V.Policy = {
  tokens: [
    { mint: V.WSOL, maxPerTrade: maxTrade, maxPerDay: maxDay, depositCap: sol(o["deposit-sol"]!) * 2n, priceFeed: null },
    { mint: ps.mintB, maxPerTrade: BigInt(Math.ceil(px * Number(maxTrade))) * quoteUnit / SOL, maxPerDay: BigInt(Math.ceil(px * Number(maxDay))) * quoteUnit / SOL, depositCap: 0n, priceFeed: null },
  ],
  pairs: [
    { mintIn: V.WSOL, mintOut: ps.mintB, pool, minPriceNum: lo, minPriceDen: SOL, maxDevBps: 0 },
    { mintIn: ps.mintB, mintOut: V.WSOL, pool, minPriceNum: SOL * quoteUnit, minPriceDen: hi * quoteUnit, maxDevBps: 0 },
  ],
  maxTradesPerHour: Number(o["trades-per-hour"]),
  agentCanFreeze: false,
  oracleMaxAgeS: 0,
  oracleMaxConfBps: 0,
};

const ATA = new Pubkey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const ata = findProgramAddress([owner.publicKey.bytes, V.TOKEN_PROGRAM.bytes, V.WSOL.bytes], ATA)[0];
const createAta: Instruction = { programId: ATA, data: u8(1), keys: [
  { pubkey: owner.publicKey, isSigner: true, isWritable: true }, { pubkey: ata, isSigner: false, isWritable: true },
  { pubkey: owner.publicKey, isSigner: false, isWritable: false }, { pubkey: V.WSOL, isSigner: false, isWritable: false },
  { pubkey: V.SYSTEM_PROGRAM, isSigner: false, isWritable: false }, { pubkey: V.TOKEN_PROGRAM, isSigner: false, isWritable: false },
] };
const fund: Instruction = { programId: V.SYSTEM_PROGRAM, data: concat(Uint8Array.of(2, 0, 0, 0), u64le(sol(o["deposit-sol"]!))), keys: [
  { pubkey: owner.publicKey, isSigner: true, isWritable: true }, { pubkey: ata, isSigner: false, isWritable: true }] };
const sync: Instruction = { programId: V.TOKEN_PROGRAM, data: u8(17), keys: [{ pubkey: ata, isSigner: false, isWritable: true }] };

const send = async (ixs: Instruction[]) => (await rpc.send(signTransaction(ixs, owner, [], await rpc.blockhash()))).signature;
const id = BigInt(o["vault-id"]!);
const vault = V.vaultAddress(owner.publicKey, id);
console.log(`pool price ${px.toFixed(4)}; band ${lo} .. ${hi} quote units per SOL`);
console.log("initialize", await send([V.initialize(owner.publicKey, id, agent, policy)]));
console.log("token accounts", await send([V.openTokenAccount(owner.publicKey, vault, V.WSOL), V.openTokenAccount(owner.publicKey, vault, ps.mintB)]));
console.log("wrap", await send([createAta, fund, sync]));
console.log("deposit", await send([V.deposit(owner.publicKey, vault, ata, V.WSOL, sol(o["deposit-sol"]!))]));
console.log(JSON.stringify({ vault: vault.toString(), owner: owner.publicKey.toString(), agent: agent.toString(), pool: pool.toString() }));
