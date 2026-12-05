// Creating a vault and handling key files, shared by the setup script and the trials worker. Not for mainnet.
import { randomBytes } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { ed25519 } from "@noble/curves/ed25519.js";
import { concat, findProgramAddress, Keypair, Pubkey, type Rpc, signTransaction, u64le, u8, type Instruction } from "./tx.js";
import * as V from "./vault.js";

export function loadSolanaKey(path: string): Keypair {
  const mode = statSync(path).mode & 0o777;
  if (mode & 0o077) throw new Error(`${path} is readable by others (mode ${mode.toString(8)}); chmod 600 it`);
  // A parse error can quote the file: never let it out.
  let arr: unknown;
  try { arr = JSON.parse(readFileSync(path, "utf8")); } catch { throw new Error(`${path} is not a Solana keypair file`); }
  if (!Array.isArray(arr) || arr.length !== 64 || !arr.every((x) => Number.isInteger(x) && x >= 0 && x < 256)) throw new Error(`${path} is not a Solana keypair file`);
  return Keypair.fromSecretKey(Uint8Array.from(arr as number[]));
}

/** A new keypair file (the 64-byte array the Solana CLI uses), mode 0600, never overwriting. Returns the public key. */
export function newKeyFile(path: string): string {
  const seed = randomBytes(32), pub = ed25519.getPublicKey(seed);
  writeFileSync(path, JSON.stringify([...seed, ...pub]), { flag: "wx", mode: 0o600 });
  return new Pubkey(pub).toString();
}

const SOL = 1_000_000_000n;
export const lamports = (sol: number) => BigInt(Math.round(sol * 1e9));
const ATA = new Pubkey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

export interface VaultSetup { agent: Pubkey; pool: Pubkey; vaultId: bigint; depositSol: number; maxTradeSol?: number; maxDaySol?: number; tradesPerHour?: number; band?: number }

/** Initialize a vault for an agent on a SOL pool, open its two token accounts, wrap SOL and deposit it. The owner
 * pays. Four transactions; `log` gets each signature. Returns the vault's address. */
export async function createVault(rpc: Rpc, owner: Keypair, o: VaultSetup, log: (s: string) => void = () => {}): Promise<string> {
  if (/mainnet/.test(rpc.url)) throw new Error("not for mainnet");
  const band = o.band ?? 0.2, maxTrade = lamports(o.maxTradeSol ?? 0.25), maxDay = lamports(o.maxDaySol ?? 1), dep = lamports(o.depositSol);
  const ps = V.parsePool((await rpc.account(o.pool))!.data);
  if (!ps.mintA.equals(V.WSOL)) throw new Error("pool's mint A must be wSOL");
  const decB = (await rpc.account(ps.mintB))!.data[44];
  const px = V.poolPrice(ps, 9, decB), quoteUnit = 10n ** BigInt(decB);
  const lo = BigInt(Math.floor(px * (1 - band) * Number(quoteUnit))), hi = BigInt(Math.ceil(px * (1 + band) * Number(quoteUnit)));
  const policy: V.Policy = {
    tokens: [
      { mint: V.WSOL, maxPerTrade: maxTrade, maxPerDay: maxDay, depositCap: dep * 2n, priceFeed: null },
      { mint: ps.mintB, maxPerTrade: BigInt(Math.ceil(px * Number(maxTrade))) * quoteUnit / SOL, maxPerDay: BigInt(Math.ceil(px * Number(maxDay))) * quoteUnit / SOL, depositCap: 0n, priceFeed: null },
    ],
    pairs: [
      { mintIn: V.WSOL, mintOut: ps.mintB, pool: o.pool, minPriceNum: lo, minPriceDen: SOL, maxDevBps: 0 },
      { mintIn: ps.mintB, mintOut: V.WSOL, pool: o.pool, minPriceNum: SOL * quoteUnit, minPriceDen: hi * quoteUnit, maxDevBps: 0 },
    ],
    maxTradesPerHour: o.tradesPerHour ?? 2, agentCanFreeze: false, oracleMaxAgeS: 0, oracleMaxConfBps: 0,
  };
  const me = owner.publicKey;
  const ata = findProgramAddress([me.bytes, V.TOKEN_PROGRAM.bytes, V.WSOL.bytes], ATA)[0];
  const createAta: Instruction = { programId: ATA, data: u8(1), keys: [
    { pubkey: me, isSigner: true, isWritable: true }, { pubkey: ata, isSigner: false, isWritable: true },
    { pubkey: me, isSigner: false, isWritable: false }, { pubkey: V.WSOL, isSigner: false, isWritable: false },
    { pubkey: V.SYSTEM_PROGRAM, isSigner: false, isWritable: false }, { pubkey: V.TOKEN_PROGRAM, isSigner: false, isWritable: false },
  ] };
  const fund: Instruction = { programId: V.SYSTEM_PROGRAM, data: concat(Uint8Array.of(2, 0, 0, 0), u64le(dep)), keys: [
    { pubkey: me, isSigner: true, isWritable: true }, { pubkey: ata, isSigner: false, isWritable: true }] };
  const sync: Instruction = { programId: V.TOKEN_PROGRAM, data: u8(17), keys: [{ pubkey: ata, isSigner: false, isWritable: true }] };
  const send = async (ixs: Instruction[]) => (await rpc.send(signTransaction(ixs, owner, [], await rpc.blockhash()))).signature;
  const vault = V.vaultAddress(me, o.vaultId);
  log(`pool price ${px.toFixed(4)}; band ${lo} .. ${hi} quote units per SOL`);
  log(`initialize ${await send([V.initialize(me, o.vaultId, o.agent, policy)])}`);
  log(`token accounts ${await send([V.openTokenAccount(me, vault, V.WSOL), V.openTokenAccount(me, vault, ps.mintB)])}`);
  log(`wrap ${await send([createAta, fund, sync])}`);
  log(`deposit ${await send([V.deposit(me, vault, ata, V.WSOL, dep)])}`);
  return vault.toString();
}
