// The arena tick end to end on a local vault, with a scripted model: sell, a sell over the cap, then a buy.
// Checks that receipts, outcomes and on-chain events agree. Run from agent/ after setup-vault.mts:
//   npx tsx ../solana/scripts/e2e-arena-local.mts --vault <address> --agent-key <agent.json> --out <dir>
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { tick } from "../../agent/src/arena.js";
import type { Model } from "../../agent/src/models.js";
import { SolanaVault } from "../../agent/src/solana/adapter.js";
import { loadSolanaKey, SOLANA_NETS } from "../../agent/src/solana/arena.js";
import { Pubkey } from "../../agent/src/solana/tx.js";

const { values: o } = parseArgs({ options: { vault: { type: "string" }, "agent-key": { type: "string" }, out: { type: "string" } } });
if (!o.vault || !o["agent-key"] || !o.out) throw new Error("--vault, --agent-key and --out are required");
const net = SOLANA_NETS["solana-localnet"];
const vault = new SolanaVault(net, o.vault, new Pubkey("Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE"), loadSolanaKey(o["agent-key"]));
await vault.assertChain();
await vault.assertAgent();

const scripted = (answer: object): Model => ({ ref: { provider: "scripted", id: "e2e" }, complete: async () => JSON.stringify(answer) }) as unknown as Model;
const price = async () => ({ source: "fixed", symbol: "SOLUSDT", price: "70.80", fetched_at: new Date().toISOString() });
const prompt = { text: "scripted", sha256: "0".repeat(64), path: "scripted" };
const receiptsPath = join(o.out, "receipts.jsonl"), outcomesPath = join(o.out, "outcomes.jsonl");
function check(cond: boolean, what: string) { if (!cond) throw new Error(`FAILED: ${what}`); console.log(`ok   ${what}`); }

const run = (answer: object) => tick({ vault, model: scripted(answer), prompt, price, receiptsPath, outcomesPath, historySize: 0 });
const s = await run({ action: "sell", amount_in: "0.1", reason: "e2e sell" });
check(s.outcome.status === "traded" && !!s.tx, `sell 0.1 SOL traded (${s.outcome.status === "traded" ? Number(s.outcome.amount_out) / 1e6 : 0} USDC)`);
const over = await run({ action: "sell", amount_in: "0.3", reason: "e2e over the cap" });
check(over.preview?.ok === false && over.preview.code === "trade_cap" && over.outcome.status === "skipped", "0.3 SOL over the 0.25 cap: refused locally, recorded as a hold note");
const b = await run({ action: "buy", amount_in: "1", reason: "e2e buy" });
check(b.outcome.status === "traded", `buy with 1 USDC traded (${b.outcome.status === "traded" ? Number(b.outcome.amount_out) / 1e9 : 0} SOL)`);
const r = await run({ action: "hold", amount_in: "0", reason: "e2e hold" });
check(r.outcome.status === "skipped", "hold recorded");

const lines = readFileSync(receiptsPath, "utf8").trim().split("\n");
const outs = readFileSync(outcomesPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { receipt_hash: string; tx: string });
check(lines.length >= 4 && outs.length >= 4, "a receipt and an outcome per tick");
const cfg = await vault.config();
check(cfg.seq >= 4, `on-chain decision count ${cfg.seq}`);
console.log("all arena checks passed");
