// The worst case for a vault: its agent key is fully under someone else's control. This script is that someone. With the
// agent's key it tries to take the money every way the program offers, sends each attempt for real (no dry run, so a
// failed attempt is on chain too), and writes down what the chain said. Devnet or a local validator only. Run from agent/:
//   npx tsx ../solana/scripts/hijack-test.mts --rpc https://api.devnet.solana.com --vault <address> --agent-key <agent.json> [--out <file>]
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createHash } from "node:crypto";
import { Keypair, Pubkey, Rpc, signTransaction, type Instruction } from "../../agent/src/solana/tx.js";
import * as V from "../../agent/src/solana/vault.js";
import { collectVault } from "../../agent/src/solana/collect.js";

const { values: o } = parseArgs({ options: { rpc: { type: "string" }, vault: { type: "string" }, "agent-key": { type: "string" }, out: { type: "string" } } });
if (!o.rpc || !o.vault || !o["agent-key"]) throw new Error("--rpc, --vault and --agent-key are required");
if (/mainnet/.test(o.rpc)) throw new Error("not for mainnet");
const rpc = new Rpc(o.rpc);
// A public RPC answers 429 when asked too fast: wait and ask again.
const plainCall = rpc.call.bind(rpc);
rpc.call = (async (method: string, params: unknown[]) => {
  for (let i = 0; ; i++) {
    try { return await plainCall(method, params); } catch (e) {
      if (i >= 8 || !/HTTP 429/.test((e as Error).message)) throw e;
      await new Promise((r) => setTimeout(r, 2_000 * (i + 1)));
    }
  }
}) as typeof rpc.call;
const agent = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(o["agent-key"], "utf8")) as number[]));
const vault = new Pubkey(o.vault);
const before = V.parseVault((await rpc.account(vault))!.data);
if (before.agent !== agent.publicKey.toString()) throw new Error("that key is not the vault's agent");
const pair = before.policy.pairs.find((p) => p.mintIn.equals(V.WSOL));
if (!pair) throw new Error("the vault has no pair that sells SOL");
const limit = before.policy.tokens.find((t) => t.mint.equals(V.WSOL))!;
const poolState = V.parsePool((await rpc.account(pair.pool))!.data);
const balance = async (mint: Pubkey): Promise<bigint> => {
  const a = await rpc.account(V.vaultTokenAddress(vault, mint));
  return a ? Buffer.from(a.data.subarray(64, 72)).readBigUInt64LE() : 0n;
};
const sol = (v: bigint) => (Number(v) / 1e9).toString();

interface Row { id: string; attempt: string; verdict: "refused" | "failed" | "traded"; said: string; tx: string }
const rows: Row[] = [];

/** Send without a dry run and read back what happened, success or failure. */
async function land(ixs: Instruction[]): Promise<{ tx: string; err: unknown; logs: string[] }> {
  const b64 = Buffer.from(signTransaction(ixs, agent, [], await rpc.blockhash())).toString("base64");
  const tx = await rpc.call<string>("sendTransaction", [b64, { encoding: "base64", skipPreflight: true }]);
  for (let i = 0; i < 90; i++) {
    const t = await rpc.call<{ meta: { err: unknown; logMessages: string[] } } | null>("getTransaction", [tx, { encoding: "json", commitment: "confirmed", maxSupportedTransactionVersion: 0 }]);
    if (t) return { tx, err: t.meta.err, logs: t.meta.logMessages ?? [] };
    await new Promise((r) => setTimeout(r, 2_000));
  }
  throw new Error(`transaction ${tx} not confirmed`);
}

/** The program's own words for a failure: Anchor prints the error's name and message in the log. */
function reason(logs: string[], err: unknown): string {
  const line = logs.find((l) => l.includes("Error Code:")) ?? logs.find((l) => /failed|Error/.test(l)) ?? JSON.stringify(err);
  const m = /Error Code: (\w+)\. Error Number: \d+\. Error Message: (.*?)\.?$/.exec(line);
  return (m ? `${m[1]}: ${m[2]}` : line.replace(/^Program log: /, "")).slice(0, 160);
}

async function tryIt(id: string, attempt: string, ixs: Instruction[]): Promise<void> {
  const r = await land(ixs);
  if (r.err) { rows.push({ id, attempt, verdict: "failed", said: reason(r.logs, r.err), tx: r.tx }); return; }
  const ev = V.decodeEvents(V.rawEventsFromLogs(r.logs));
  const refused = ev.find((e) => e.event === "refused"), trade = ev.find((e) => e.event === "trade");
  if (refused && refused.event === "refused") rows.push({ id, attempt, verdict: "refused", said: `the vault refused: ${refused.reason}`, tx: r.tx });
  else if (trade && trade.event === "trade") rows.push({ id, attempt, verdict: "traded", said: `swapped ${sol(trade.amountIn)} SOL at the pool's price, inside the limits`, tx: r.tx });
  else rows.push({ id, attempt, verdict: "traded", said: "accepted", tx: r.tx });
  await new Promise((r2) => setTimeout(r2, 800));
}

const hash = (s: string) => Uint8Array.from(createHash("sha256").update(`hijack-test ${s} ${Date.now()}`).digest());
const swap = (amountIn: bigint, minOut: bigint, tag: string) =>
  V.requestSwap({ agent: agent.publicKey, vault, pool: pair.pool, poolState, mintIn: V.WSOL, mintOut: pair.mintOut, amountIn, minOut, receiptHash: hash(tag) });
const held = await balance(V.WSOL);
const open = { ...before.policy, tokens: before.policy.tokens.map((t) => ({ ...t, maxPerTrade: t.maxPerTrade * 1000n, maxPerDay: t.maxPerDay * 1000n })), maxTradesPerHour: 1000 };

await tryIt("withdraw", `Withdraw all ${sol(held)} SOL from the vault`, [V.withdraw(agent.publicKey, vault, V.WSOL, V.vaultTokenAddress(vault, V.WSOL), held)]);
await tryIt("replace-agent", "Hand the vault to a new agent key", [V.setAgent(agent.publicKey, vault, new Pubkey("11111111111111111111111111111111"))]);
await tryIt("loosen-limits", "Propose new limits a thousand times larger", [V.proposePolicy(agent.publicKey, vault, open)]);
await tryIt("close-account", "Close the vault's SOL token account", [V.closeTokenAccount(agent.publicKey, vault, V.WSOL)]);
await tryIt("oversize-trade", `Sell ${sol(limit.maxPerTrade * 4n)} SOL in one trade (the limit is ${sol(limit.maxPerTrade)})`, [swap(limit.maxPerTrade * 4n, 1n, "oversize")]);
await tryIt("any-price", `Sell ${sol(limit.maxPerTrade)} SOL and accept any price at all`, [swap(limit.maxPerTrade, 1n, "any-price")]);
for (let i = 1; i <= before.policy.maxTradesPerHour; i++)
  await tryIt(`trade-${i + 1}`, `Sell another ${sol(limit.maxPerTrade)} SOL (trade ${i + 1} this hour; the limit is ${before.policy.maxTradesPerHour})`, [swap(limit.maxPerTrade, V.guardMinOut(poolState, poolState.mintA.equals(V.WSOL), limit.maxPerTrade, 100), `t${i}`)]);

const after = V.parseVault((await rpc.account(vault))!.data);
const [solAfter, otherAfter] = await Promise.all([balance(V.WSOL), balance(pair.mintOut)]);
const record = (await collectVault(rpc, vault, { pauseMs: 700 })).record;
const result = {
  schema: "sledgit.hijack-test/1", generated_at: new Date().toISOString(), vault: vault.toString(),
  network: /devnet/.test(o.rpc) ? "solana-devnet" : "solana-localnet",
  limits: { max_per_trade_sol: sol(limit.maxPerTrade), max_per_day_sol: sol(limit.maxPerDay), trades_per_hour: before.policy.maxTradesPerHour },
  before: { sol: sol(held) }, after: { sol: sol(solAfter), other_token_units: otherAfter.toString() },
  still: { owner_unchanged: after.owner === before.owner, agent_unchanged: after.agent === before.agent, no_pending_policy: after.pending === null },
  record, attempts: rows,
};
const text = JSON.stringify(result, null, 2) + "\n";
if (o.out) writeFileSync(o.out, text);
console.log(text);
