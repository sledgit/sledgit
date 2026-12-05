// `sledgit trials-live`: the command around live-core.ts.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { loadAllowList } from "../coingecko/allowlist.js";
import { ATTRIBUTION, CoinGecko } from "../coingecko/client.js";
import { DEFAULT_POOL, SOLANA_NETS, SolanaVault } from "../solana/adapter.js";
import { loadSolanaKey } from "../solana/setup.js";
import { Pubkey } from "../solana/tx.js";
import { rulesHash } from "./card.js";
import { candlesFor, fieldPools, loadCards } from "./cli.js";
import { liveRound, type LiveCard, type Record1, type VaultMap } from "./live-core.js";
import type { Field } from "./trials.js";
export * from "./live-core.js";

export const LIVE_USAGE = `sledgit trials-live --cards <folder> [--cards ...] --allow <allowed-pools.json> --vaults <vaults.json> --agent-key <keypair.json> --cache <folder> [--dir receipts/trials-live] [--out <file>] [--rpc <devnet rpc>]
  For every card with a vault in vaults.json: writes this hour's decisions to its devnet vault, then reports its paper
  result since it went live. Devnet only. No token moves: the decisions are recorded, not traded.`;

export async function trialsLive(argv: string[], env: NodeJS.ProcessEnv, deps: { log?: (s: string) => void; now?: () => number; cg?: Pick<CoinGecko, "ohlcv">; record?: Record1 } = {}): Promise<number> {
  const log = deps.log ?? console.log;
  const { values: v } = parseArgs({ args: argv, options: { cards: { type: "string", multiple: true }, allow: { type: "string" }, vaults: { type: "string" }, "agent-key": { type: "string" }, cache: { type: "string" },
    dir: { type: "string", default: "receipts/trials-live" }, out: { type: "string" }, rpc: { type: "string" }, help: { type: "boolean" } } });
  if (v.help || !v.cards?.length || !v.allow || !v.vaults || !v.cache || (!v["agent-key"] && !deps.record)) { log(LIVE_USAGE); return v.help ? 0 : 2; }
  const now = (deps.now ?? Date.now)(), allow = loadAllowList(v.allow), map = JSON.parse(readFileSync(v.vaults, "utf8")) as VaultMap;
  const cg = deps.cg ?? (env.COINGECKO_API_KEY ? new CoinGecko(env.COINGECKO_API_KEY) : undefined);
  mkdirSync(v.cache, { recursive: true }); mkdirSync(v.dir!, { recursive: true });
  const fields: Field[] = [];
  for (const p of fieldPools(allow)) fields.push({ pool: p.pool, symbol: `${p.base_symbol}/${p.quote_symbol}`, money: p.money, depth_usd: Math.round(p.reserve_usd / 2), candles: await candlesFor(cg, allow.rules.network, p.pool, 2000, v.cache, now) });
  const net = { ...SOLANA_NETS["solana-devnet"], rpc: v.rpc ?? env.SLEDGIT_SOLANA_RPC ?? SOLANA_NETS["solana-devnet"].rpc };
  if (/mainnet/.test(net.rpc)) throw new Error("devnet only");
  const key = deps.record ? undefined : loadSolanaKey(v["agent-key"]!);
  const record: Record1 = deps.record ?? (async (vault, hash, note) => {
    const sv = new SolanaVault(net, new Pubkey(vault).toString(), new Pubkey(DEFAULT_POOL["solana-devnet"]), key!);
    await sv.assertChain();
    return sv.logSkip(hash, note);
  });
  const cards: LiveCard[] = [];
  for (const card of v.cards.flatMap(loadCards)) {
    const entry = map[rulesHash(card.rules)];
    if (!entry) continue;
    try {
      const c = await liveRound(card, entry, fields, v.dir!, record, log);
      cards.push(c);
      log(`${c.name}: ${c.recorded} hours on chain, $1,000 -> $${Math.round(c.bot_usd)} (holding $${Math.round(c.hold_usd)})${c.last ? `, last ${c.last.hour.slice(0, 13)}h ${c.last.buys} buys ${c.last.sells} sells` : ""}`);
    } catch (e) { log(`${card.name}: ${(e as Error).message.split("\n")[0].slice(0, 200)}`); }
  }
  if (v.out) writeFileSync(v.out, JSON.stringify({ schema: "sledgit.trials-live/1", generated_at: new Date(now).toISOString(), network: "solana-devnet", attribution: ATTRIBUTION, cards }, null, 1));
  return 0;
}
