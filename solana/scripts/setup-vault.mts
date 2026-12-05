// Create a vault for an agent and fund it with SOL: initialize, open both token accounts, wrap SOL, deposit.
// The owner key pays. Run from agent/:
//   npx tsx ../solana/scripts/setup-vault.mts --rpc <url> --owner-key <owner.json> --agent <pubkey> \
//     [--pool <whirlpool>] [--vault-id 1] [--deposit-sol 2] [--max-trade-sol 0.25] [--max-day-sol 1] [--trades-per-hour 2] [--band 0.2]
// The band is how far from the pool's current price a fill may land (0.2 = 20%), fixed in the policy.
import { parseArgs } from "node:util";
import { createVault, loadSolanaKey } from "../../agent/src/solana/setup.js";
import { Pubkey, Rpc } from "../../agent/src/solana/tx.js";

const { values: o } = parseArgs({ options: {
  rpc: { type: "string" }, "owner-key": { type: "string" }, agent: { type: "string" }, pool: { type: "string", default: "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE" },
  "vault-id": { type: "string", default: "1" }, "deposit-sol": { type: "string", default: "2" }, "max-trade-sol": { type: "string", default: "0.25" },
  "max-day-sol": { type: "string", default: "1" }, "trades-per-hour": { type: "string", default: "2" }, band: { type: "string", default: "0.2" },
} });
if (!o.rpc || !o["owner-key"] || !o.agent) throw new Error("--rpc, --owner-key and --agent are required");
const owner = loadSolanaKey(o["owner-key"]);
const vault = await createVault(new Rpc(o.rpc), owner, {
  agent: new Pubkey(o.agent), pool: new Pubkey(o.pool!), vaultId: BigInt(o["vault-id"]!), depositSol: Number(o["deposit-sol"]),
  maxTradeSol: Number(o["max-trade-sol"]), maxDaySol: Number(o["max-day-sol"]), tradesPerHour: Number(o["trades-per-hour"]), band: Number(o.band),
}, console.log);
console.log(JSON.stringify({ vault, owner: owner.publicKey.toString(), agent: o.agent, pool: o.pool }));
