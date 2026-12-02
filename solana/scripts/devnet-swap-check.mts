// One small sell through a devnet vault, then the record check from chain. Run from agent/:
//   npx tsx ../solana/scripts/devnet-swap-check.mts --vault <address> --agent-key <agent.json> [--sol 0.05]
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createHash } from "node:crypto";
import { Keypair, Pubkey, Rpc, signTransaction } from "../../agent/src/solana/tx.js";
import * as V from "../../agent/src/solana/vault.js";
import { collectVault } from "../../agent/src/solana/collect.js";

const { values: o } = parseArgs({ options: { vault: { type: "string" }, "agent-key": { type: "string" }, sol: { type: "string", default: "0.05" } } });
if (!o.vault || !o["agent-key"]) throw new Error("--vault and --agent-key are required");
const rpc = new Rpc("https://api.devnet.solana.com");
const agent = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(o["agent-key"], "utf8")) as number[]));
const vault = new Pubkey(o.vault);
const state = V.parseVault((await rpc.account(vault))!.data);
const pair = state.policy.pairs.find((p) => p.mintIn.equals(V.WSOL));
if (!pair) throw new Error("the vault has no pair that sells SOL");
const poolState = V.parsePool((await rpc.account(pair.pool))!.data);
const amountIn = BigInt(Math.round(Number(o.sol) * 1e9));
const minOut = V.guardMinOut(poolState, poolState.mintA.equals(V.WSOL), amountIn, 100);
const receiptHash = Uint8Array.from(createHash("sha256").update(`devnet-swap-check ${Date.now()}`).digest());
const sent = await rpc.send(signTransaction([V.requestSwap({ agent: agent.publicKey, vault, pool: pair.pool, poolState, mintIn: V.WSOL, mintOut: pair.mintOut, amountIn, minOut, receiptHash })], agent, [], await rpc.blockhash()));
const str = (_: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
console.log(JSON.stringify({ tx: sent.signature, events: V.eventsFromLogs(sent.logs) }, str, 2));
const c = await collectVault(rpc, vault, { pauseMs: 300 });
console.log(JSON.stringify({ txs: c.txs, failed: c.failed, record: c.record }));
