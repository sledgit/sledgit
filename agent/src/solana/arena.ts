// `sledgit solana-arena`: the arena tick on a Solana vault. Same tick, receipts and attestation as NEAR; localnet and
// devnet only until the program has had its security review.
import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { tick, loadPrompt } from "../arena.js";
import { boundedInt, redact } from "../config.js";
import { makeModel, type Model } from "../models.js";
import { nearAiModel } from "../attest/nearai.js";
import { solanaAnchor } from "./proof.js";
import { solUsdt, type RefPrice } from "../price.js";
import { explorerTx, SolanaVault, type SolanaNet } from "./adapter.js";
import { Keypair, Pubkey } from "./tx.js";
import { WSOL } from "./vault.js";
import { collectVault } from "./collect.js";
import { CoinGecko } from "../coingecko/client.js";
import { fetchFacts, pairFeed } from "../coingecko/facts.js";
import { writeFileSync } from "node:fs";

const HERE = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

export const SOLANA_NETS: Record<"solana-localnet" | "solana-devnet", Omit<SolanaNet, "rpc"> & { rpc: string }> = {
  "solana-localnet": { id: "solana-localnet", rpc: "http://127.0.0.1:8899", base: WSOL.toString(), quote: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", explorer: "?cluster=custom&customUrl=http://127.0.0.1:8899" },
  // Orca's devnet SOL/devUSDC pool and its devUSDC mint.
  "solana-devnet": { id: "solana-devnet", rpc: "https://api.devnet.solana.com", base: WSOL.toString(), quote: "BRjpCHtyQLNCo8gqRUr8jtdAj5AjPYQaoqbvcZiHok1k", explorer: "?cluster=devnet" },
};
export const DEFAULT_POOL: Record<keyof typeof SOLANA_NETS, string> = {
  "solana-localnet": "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE",
  "solana-devnet": "3KBZiL2g8C7tiJ32hTv5v3KM7aK9htpqTw4cTXz1HvPt",
};

export const SOLANA_USAGE = `sledgit solana-arena --network solana-localnet|solana-devnet --vault <address> --agent-key <keypair.json>
    [--pool <whirlpool>] [--rpc <url>] [--provider anthropic|ollama|... --model <id> | --attest tee --model <id>]
    [--prompt <file>] [--ticks N] [--interval S] [--receipts <file>] [--outcomes <file>] [--dry-run]
    [--facts-pool <Solana mainnet pool address>] [--base <mint> --quote <mint>]
  One arena tick per interval on a Solana vault. The agent key is a Solana CLI keypair file (mode 0600).
  With --facts-pool, the agent is given CoinGecko's figures for that pool (COINGECKO_API_KEY in the environment),
  must cite the ones it relied on, and every decision is graded against them. Data provided by CoinGecko.
  --base and --quote trade another pair than SOL against the stablecoin (for example a memecoin against wrapped SOL).
  They need --pool and --facts-pool; the pair's reference price then comes from CoinGecko's figures for that pool.`;

export interface SolanaDeps {
  env?: NodeJS.ProcessEnv;
  log?: (s: string) => void;
  warn?: (s: string) => void;
  makeModel?: (provider: string, model: string, env: NodeJS.ProcessEnv) => Model;
  makeAttested?: (model: string, env: NodeJS.ProcessEnv) => Model;
  price?: () => Promise<RefPrice>;
  makeCoinGecko?: (env: NodeJS.ProcessEnv) => Pick<CoinGecko, "pool" | "tokenInfo">;
  sleep?: (ms: number) => Promise<void>;
  makeVault?: (net: SolanaNet, id: string, pool: Pubkey, key: Keypair) => SolanaVault;
}

/** A Solana CLI keypair file: a JSON array of 64 bytes, readable only by its owner. */
export function loadSolanaKey(path: string): Keypair {
  const mode = statSync(path).mode & 0o777;
  if (mode & 0o077) throw new Error(`${path} is readable by others (mode ${mode.toString(8)}); chmod 600 it`);
  const arr = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!Array.isArray(arr) || arr.length !== 64 || !arr.every((x) => Number.isInteger(x) && x >= 0 && x < 256)) throw new Error(`${path} is not a Solana keypair file`);
  return Keypair.fromSecretKey(Uint8Array.from(arr as number[]));
}

export async function solanaArena(argv: string[], deps: SolanaDeps & { defaultModel?: (provider: string) => string } = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((s: string) => console.log(s));
  const warn = deps.warn ?? ((s: string) => console.error(s));
  const out = (v: unknown) => log(redact(JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2)));
  const { values: o } = parseArgs({
    args: argv,
    options: {
      network: { type: "string" }, rpc: { type: "string" }, vault: { type: "string" }, pool: { type: "string" }, "agent-key": { type: "string" },
      provider: { type: "string", default: "anthropic" }, model: { type: "string" }, attest: { type: "string" }, prompt: { type: "string" },
      ticks: { type: "string", default: "1" }, interval: { type: "string", default: "3600" }, receipts: { type: "string" }, outcomes: { type: "string" },
      "dry-run": { type: "boolean", default: false }, harness: { type: "string" }, help: { type: "boolean", short: "h" },
      "facts-pool": { type: "string" }, base: { type: "string" }, quote: { type: "string" },
    },
  });
  if (o.help) { log(SOLANA_USAGE); return 0; }
  if (o.network === "solana-mainnet") throw new Error("solana-mainnet is not enabled: the Solana program has not had its security review");
  if (o.network !== "solana-localnet" && o.network !== "solana-devnet") throw new Error(`--network must be solana-localnet or solana-devnet\n${SOLANA_USAGE}`);
  if (!o.vault || !o["agent-key"]) throw new Error(`--vault and --agent-key are required\n${SOLANA_USAGE}`);
  if (o.attest !== undefined && o.attest !== "tee") throw new Error("--attest must be tee");
  if (o.attest === "tee" && !o.model) throw new Error("--attest tee needs --model <canonical NEAR AI Cloud id>");
  const ticks = boundedInt(o.ticks!, "--ticks", 1, 1000);
  const intervalS = boundedInt(o.interval!, "--interval", 30, 86_400);

  const base = SOLANA_NETS[o.network];
  const custom = o.base !== undefined || o.quote !== undefined;
  if (custom && !(o.base && o.quote && o.pool && o["facts-pool"])) throw new Error("--base and --quote go together and need --pool and --facts-pool");
  const net: SolanaNet = { ...base, rpc: o.rpc ?? env.SLEDGIT_SOLANA_RPC ?? base.rpc,
    ...(custom ? { base: new Pubkey(o.base!).toString(), quote: new Pubkey(o.quote!).toString() } : {}) };
  if (net.base === net.quote) throw new Error("--base and --quote must differ");
  const pool = new Pubkey(o.pool ?? DEFAULT_POOL[o.network]);
  const key = loadSolanaKey(o["agent-key"]);
  const vault = (deps.makeVault ?? ((n, id, p, k) => new SolanaVault(n, id, p, k)))(net, new Pubkey(o.vault).toString(), pool, key);
  await vault.assertChain();
  await vault.assertAgent();

  // A proof names the network and a recent finalized block of it; a local validator has no block anyone else can check.
  if (o.attest === "tee" && o.network !== "solana-devnet" && !deps.makeAttested) throw new Error("--attest tee needs --network solana-devnet");
  const attested = deps.makeAttested ?? ((m: string, e: NodeJS.ProcessEnv) => nearAiModel(m, e, { network: "solana-devnet", anchor: () => solanaAnchor(vault.rpc) }));
  const model = o.attest === "tee" ? attested(o.model!, env)
    : (deps.makeModel ?? makeModel)(o.provider!, o.model ?? (deps.defaultModel ?? ((p: string) => { throw new Error(`--model is required for ${p}`); }))(o.provider!), env);
  // CoinGecko's data is for mainnet pools. On devnet or a local validator the trades happen on a test pool, and the
  // figures describe the mainnet pool named here.
  const cg = o["facts-pool"] ? (deps.makeCoinGecko ?? ((e) => new CoinGecko(e.COINGECKO_API_KEY)))(env) : undefined;
  const factsPool = o["facts-pool"];
  // A custom pair takes its figures and its reference price from the same CoinGecko read of its own pool.
  const feed = cg && factsPool && custom ? pairFeed(cg, "solana", new Pubkey(factsPool).toString(), net.base, net.quote) : undefined;
  const facts = feed ? feed.facts : cg && factsPool ? () => fetchFacts(cg, "solana", new Pubkey(factsPool).toString()) : undefined;
  const prompt = loadPrompt(o.prompt ?? join(HERE, "prompts", feed ? "arena-solana-pair-v1.md" : facts ? "arena-solana-v2.md" : "arena-solana-v1.md"));
  const dir = join(HERE, "receipts", net.id);
  const receiptsPath = o.receipts ?? join(dir, `${vault.id}.jsonl`);
  const outcomesPath = o.outcomes ?? join(dir, `${vault.id}.outcomes.jsonl`);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let i = 0; i < ticks; i++) {
    if (i > 0) await sleep(intervalS * 1000);
    const r = await tick({ vault, model, prompt, price: deps.price ?? feed?.price ?? solUsdt, receiptsPath, outcomesPath, dryRun: o["dry-run"],
      ...(o.harness ? { harness: o.harness } : {}), ...(facts ? { facts } : {}) });
    out({ tick: i + 1, network: net.id, model: model.ref, prompt_sha256: prompt.sha256, ...r, ...(r.tx ? { explorer: explorerTx(net, r.tx) } : {}) });
    if (r.stopped) { warn(`solana-arena: stopped at tick ${i + 1}: ${r.stopped}`); return 1; }
  }
  return 0;
}

/** `sledgit solana-collect --network <n> --vault <address> [--rpc <url>] [--out <file>]`: the vault's events as league JSON. */
export async function solanaCollect(argv: string[], deps: SolanaDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((s: string) => console.log(s));
  const { values: o } = parseArgs({ args: argv, options: { network: { type: "string" }, rpc: { type: "string" }, vault: { type: "string" }, out: { type: "string" }, pause: { type: "string", default: "0" } } });
  if (o.network !== "solana-localnet" && o.network !== "solana-devnet") throw new Error("--network must be solana-localnet or solana-devnet");
  if (!o.vault) throw new Error("--vault is required");
  const base = SOLANA_NETS[o.network];
  const v = new SolanaVault({ ...base, rpc: o.rpc ?? env.SLEDGIT_SOLANA_RPC ?? base.rpc }, new Pubkey(o.vault).toString(), new Pubkey(DEFAULT_POOL[o.network]));
  await v.assertChain();
  const asOf = Date.now();
  const r = await collectVault(v.rpc, v.vault, { untilMs: asOf, pauseMs: boundedInt(o.pause!, "--pause", 0, 10_000) });
  const doc = { schema: "sledgit.solana.vault-events/1", network: o.network, chain_id: v.chainId, vault: o.vault, as_of_ms: asOf, txs: r.txs, failed_txs: r.failed, record: r.record, events: r.events };
  const text = JSON.stringify(doc, null, 2) + "\n";
  if (o.out) writeFileSync(o.out, text); else log(text);
  return 0;
}
