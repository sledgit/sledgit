// The hourly worker of the bot trials. It holds the keys (CoinGecko, and two devnet keys: one that creates vaults,
// one that records decisions) and has no open port. One round:
//   1. entries waiting in queue/ get a vault (a few per round),
//   2. every bot's decisions for the hour just finished go on its vault,
//   3. the board is rebuilt, and once a day the table of every bot the page's menu can build,
//   4. the results are published to public/ for the web process to serve. Prices never leave this process.
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadAllowList, type AllowList } from "../coingecko/allowlist.js";
import { ATTRIBUTION, CoinGecko } from "../coingecko/client.js";
import { DEFAULT_POOL, SOLANA_NETS, SolanaVault } from "../solana/adapter.js";
import { createVault, lamports, loadSolanaKey, newKeyFile } from "../solana/setup.js";
import { type Keypair, Pubkey, Rpc } from "../solana/tx.js";
import type { TxResult } from "../vault.js";
import { type Card, rulesHash } from "../trials/card.js";
import { buildMenu, cachedTrials, dayFields, loadCards, type CacheStats } from "../trials/cli.js";
import { liveRound, type LiveCard, type Record1, type VaultMap } from "../trials/live-core.js";
import { allMenuCards, menuCard, type Choice, type MenuFile } from "../trials/menu.js";
import { board } from "../trials/trials.js";
import { cleanEntry, LOG_NAMES, nameKey } from "./web.js";
import { aiQueue, answerAsks, designBots } from "./aibots.js";
import { makeModel, type Model } from "../models.js";

export const WORKER = { hours: 2000, perRound: 5, minOwnerSol: 0.2, minAgentSol: 0.02, vaultSol: 0.02, firstVaultId: 1000, keepLogDays: 30, keepResultDays: 3, maxEntries: 400 };
/** `model`, `how` and `why` are set for AI-built bots: claims shown with the bot, never part of its rules. */
export interface Entry { name: string; choice: Choice; vault: string; vault_id: number; since: string; day: string; model?: string; how?: "ai" | "words"; why?: string; record?: string }
export interface WorkerDeps {
  dir: string; cards: string; allow: AllowList; now: number; log: (s: string) => void;
  cg?: Pick<CoinGecko, "ohlcv">;
  /** Create a vault for an entry; resolves to its address. */
  makeVault: (vaultId: number) => Promise<string>;
  record: Record1;
  ownerSol: () => Promise<number>;
  /** Balance of the key that pays for the hourly records. */
  agentSol?: () => Promise<number>;
  /** The bots the page's menu can build; all of them unless a test passes fewer. */
  menuCards?: Card[];
}

const readJson = <T>(f: string, empty: T): T => (existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as T) : empty);
/** Replace a file in one step, so a reader never sees half of it. */
function put(f: string, v: unknown, mode = 0o640): void { writeFileSync(`${f}.tmp`, JSON.stringify(v), { mode }); renameSync(`${f}.tmp`, f); }
/** A file the web process wrote, read without trusting it: it must be a plain file (not a link, folder or device) and
 * no larger than `max`. Anything else reads as null. */
export function readPlain(path: string, max: number): string | null {
  let fd: number | undefined;
  try {
    if (!lstatSync(path).isFile()) return null;
    // O_NONBLOCK: if the name is swapped for a pipe after the check, the open returns instead of waiting.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > max) return null;
    // Read at most max + 1 bytes, in case the file grows after the size was checked.
    const buf = Buffer.alloc(max + 1);
    let n = 0, got = 0;
    while (n <= max && (got = readSync(fd, buf, n, max + 1 - n, null)) > 0) n += got;
    return n > max ? null : buf.subarray(0, n).toString("utf8");
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}
/** Remove whatever is at a path in a shared folder, without following a link and without failing the round. */
const drop = (path: string) => { try { rmSync(path, { recursive: true, force: true }); } catch { /* left for the next round */ } };
const lastHour = (now: number) => new Date((Math.floor(now / 3_600_000) - 1) * 3_600_000).toISOString();

/** Step 1: give waiting entries a vault. An entry is checked again here: the queue is written by the web process. */
export async function admit(d: WorkerDeps, entries: Record<string, Entry>, taken: Set<string>, names: Set<string> = new Set()): Promise<number> {
  const queue = join(d.dir, "queue"), state = join(d.dir, "state");
  type Pending = { path: string; sha: string; name: string; choice: Choice; extra: Partial<Entry> };
  const pending: Pending[] = [];
  // The worker's own AI designs first: it wrote them, so their model claim stands. Name and choice are checked again.
  for (const { sha, path, e } of aiQueue(d.dir)) {
    const c = cleanEntry({ name: e.name, choice: e.choice });
    if ("error" in c || c.sha !== sha || typeof e.model !== "string") { d.log(`ai design ${sha.slice(0, 8)} refused`); drop(path); continue; }
    pending.push({ path, sha, name: c.name, choice: c.choice, extra: { model: e.model.slice(0, 60), how: "ai", why: String(e.why ?? "").slice(0, 220), ...(typeof e.record === "string" && /^[0-9a-f]{64}-[0-9a-f]{8}$/.test(e.record) ? { record: e.record } : {}) } });
  }
  const files = existsSync(queue) ? readdirSync(queue).filter((f) => /^[0-9a-f]{64}\.json$/.test(f)).map((f) => { try { return { f, t: lstatSync(join(queue, f)).mtimeMs }; } catch { return null; } })
    .filter((x) => x !== null).sort((a, b) => a.t - b.t) : [];
  for (const { f } of files.slice(0, WORKER.perRound)) {
    const path = join(queue, f), sha = f.slice(0, 64);
    let e: ReturnType<typeof cleanEntry>;
    const text = readPlain(path, 4096);
    try { e = text === null ? { error: "not a plain small file" } : cleanEntry(JSON.parse(text)); } catch { e = { error: "unreadable" }; }
    if ("error" in e || e.sha !== sha) { d.log(`entry ${sha.slice(0, 8)} refused: ${"error" in e ? e.error : "its name does not match its rules"}`); drop(path); continue; }
    // A bot from plain words keeps its model claim only if this worker's own answer gave these exact rules.
    let extra: Partial<Entry> = {};
    if (e.ask) {
      const a = readJson<{ status?: string; rules_sha256?: string; model?: string; why?: string } | null>(join(d.dir, "public", "asks", `${e.ask}.json`), null);
      // The model's "why" is not kept: a visitor's words can steer it, and the board is public.
      if (a?.status === "ok" && a.rules_sha256 === sha && typeof a.model === "string") extra = { model: a.model, how: "words" };
    }
    pending.push({ path, sha, name: e.name, choice: e.choice, extra });
  }
  let done = 0;
  for (const { path, sha, name, choice, extra } of pending.slice(0, WORKER.perRound)) {
    if (entries[sha] || taken.has(sha)) { drop(path); continue; }
    if (names.has(nameKey(name))) { d.log(`entry ${sha.slice(0, 8)} refused: its name is already on the board`); drop(path); continue; }
    if (Object.keys(entries).length >= WORKER.maxEntries) { d.log("entries are full; the queue waits"); break; }
    // Each bot adds a transaction an hour from the recording key, for good: no new bots while that key is low.
    const fee = d.agentSol ? await d.agentSol() : Infinity;
    if (fee < WORKER.minAgentSol) { d.log(`recording key has ${fee} SOL, under ${WORKER.minAgentSol}: no new bots until it is topped up`); break; }
    const sol = await d.ownerSol();
    if (sol < WORKER.minOwnerSol) { d.log(`owner key has ${sol} SOL, under ${WORKER.minOwnerSol}: no vaults created until it is topped up`); break; }
    const id = WORKER.firstVaultId + readJson<number>(join(state, "next-vault.json"), 0);
    // The counter moves first: a vault that was half created is never retried under the same id.
    put(join(state, "next-vault.json"), id - WORKER.firstVaultId + 1);
    try {
      const vault = await d.makeVault(id);
      entries[sha] = { name, choice, vault, vault_id: id, since: lastHour(d.now), day: new Date(d.now).toISOString().slice(0, 10), ...extra };
      put(join(state, "entries.json"), entries);
      names.add(nameKey(name));
      drop(path);
      done++;
      d.log(`entry ${sha.slice(0, 8)} "${name}"${extra.model ? ` (${extra.how === "ai" ? "designed by" : "words to bot by"} ${extra.model})` : ""}: vault ${vault} (id ${id})`);
    } catch (err) { d.log(`entry ${sha.slice(0, 8)}: vault not created (${(err as Error).message.split("\n")[0].slice(0, 160)}); it stays queued`); break; }
  }
  return done;
}

/** Yesterday's and today's visitor events as counts: what the daily check reads. Private. */
export function summarise(dir: string, day: string): Record<string, unknown> {
  const f = join(dir, "logs", `events-${day}.jsonl`);
  const by: Record<string, number> = Object.fromEntries(LOG_NAMES.map((n) => [n, 0])), pages: Record<string, number> = {}, errors: Record<string, number> = {};
  let lines = 0;
  const text = readPlain(f, 30_000_000);
  // The web process caps a day at 20 MB. A larger or odd file is said so, not shown as a quiet day.
  if (text === null && existsSync(f)) return { day, unreadable: "the day's event file is not a plain file under 30 MB" };
  for (const l of (text ?? "").split("\n")) {
    if (!l) continue;
    try {
      const e = JSON.parse(l) as { e: string; p: string; d?: { why?: string } };
      lines++; by[e.e] = (by[e.e] ?? 0) + 1;
      if (e.e === "view") pages[e.p] = (pages[e.p] ?? 0) + 1;
      if (e.d?.why) { const k = `${e.e}: ${String(e.d.why).replace(/\d+/g, "#").slice(0, 100)}`; errors[k] = (errors[k] ?? 0) + 1; }
    } catch { /* a torn line is skipped */ }
  }
  const top = (m: Record<string, number>, n: number) => Object.fromEntries(Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, n));
  return { day, lines, events: by, pages: top(pages, 20), problems: top(errors, 20) };
}

export async function round(d: WorkerDeps): Promise<{ admitted: number; recorded: number; cards: number; calls: number }> {
  const state = join(d.dir, "state"), pub = join(d.dir, "public"), cache = join(d.dir, "cache");
  for (const x of [state, pub, cache, join(cache, "results"), join(state, "live")]) mkdirSync(x, { recursive: true });
  const examples = loadCards(d.cards);
  const seeds = readJson<VaultMap>(join(state, "vaults.json"), {});
  const entries = readJson<Record<string, Entry>>(join(state, "entries.json"), {});
  // A queue the worker cannot read must not stop the records and the board.
  let admitted = 0;
  try { admitted = await admit(d, entries, new Set(examples.map((c) => rulesHash(c.rules))), new Set([...examples.map((c) => c.name), ...Object.values(entries).map((e) => e.name)].map(nameKey))); }
  catch (err) { d.log(`queue not processed (${(err as Error).message.split("\n")[0].slice(0, 120)})`); }

  const stats: CacheStats = { candle_calls: 0, pools: 0, results_reused: 0, results_run: 0 };
  const cg = d.cg && { ohlcv: (...a: Parameters<CoinGecko["ohlcv"]>) => { stats.candle_calls++; return d.cg!.ohlcv(...a); } };
  const { fields, live, until } = await dayFields(cg, d.allow, WORKER.hours, cache, d.now);

  // Entered bots are rebuilt from their menu choice: the name is the only text an entrant supplied.
  const cards: { card: Card; where?: VaultMap[string] }[] = [
    ...examples.map((card) => ({ card, where: seeds[rulesHash(card.rules)] })),
    ...Object.entries(entries).map(([, e]) => ({ card: { ...menuCard(e.choice, e.name), ...(e.model ? { model: e.model, builder: e.how === "ai" ? "the AI, on its own" : "a visitor, in plain words" } : {}) }, where: { vault: e.vault, since: e.since } })),
  ];
  const lives: LiveCard[] = [];
  let recorded = 0;
  for (const { card, where } of cards) {
    if (!where) continue;
    try {
      const c = await liveRound(card, where, live, join(state, "live"), async (v, h, n) => { const r = await d.record(v, h, n); if (r.ok) recorded++; return r; }, d.log);
      lives.push(c);
    } catch (err) { d.log(`${card.name}: live record failed (${(err as Error).message.split("\n")[0].slice(0, 160)})`); }
  }
  // Published per-token figures are rounded: results to read, not a way to rebuild the prices behind them.
  const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
  const results = board(cards.map(({ card }) => cachedTrials(card, fields, join(cache, "results"), stats)))
    .map((r) => ({ ...r, tokens: r.tokens.map((t) => ({ ...t, bot: r4(t.bot), hold: r4(t.hold), deepest_fall: r4(t.deepest_fall), hold_deepest_fall: r4(t.hold_deepest_fall), costs_usd: Math.round(t.costs_usd * 100) / 100 })) }));
  const field_until = new Date(until * 1000).toISOString(), generated_at = new Date(d.now).toISOString();
  put(join(pub, "board.json"), { schema: "sledgit.trials-board/1", generated_at, field_until, attribution: ATTRIBUTION, results });
  put(join(pub, "live.json"), { schema: "sledgit.trials-live/1", generated_at, network: "solana-devnet", attribution: ATTRIBUTION, cards: lives });
  // Every bot on the board by its rules fingerprint, the example bots included: the web process refuses these as entries.
  const byRules = new Map(Object.entries(entries));
  put(join(pub, "entries.json"), Object.fromEntries(cards.map(({ card, where }) => { const sha = rulesHash(card.rules), e = byRules.get(sha); return [sha, { name: card.name, ...(where ? { vault: where.vault, since: where.since } : {}), ...(e?.model ? { model: e.model, how: e.how, why: e.why, record: e.record } : {}) }]; })));
  const menuFile = join(pub, "menu.json");
  if (readJson<MenuFile | null>(menuFile, null)?.field_until !== field_until) {
    put(menuFile, buildMenu(d.menuCards ?? allMenuCards(), fields, join(cache, "results"), stats, field_until));
    d.log("menu rebuilt for the day");
  }
  // Private: counts for the daily check, and how the round went.
  const today = generated_at.slice(0, 10), yesterday = new Date(d.now - 86_400_000).toISOString().slice(0, 10);
  put(join(state, "events-summary.json"), { today: summarise(d.dir, today), yesterday: summarise(d.dir, yesterday) });
  put(join(state, "last-round.json"), { at: generated_at, admitted, recorded, cards: cards.length, live: lives.length, entries: Object.keys(entries).length, ...stats });
  prune(join(d.dir, "logs"), WORKER.keepLogDays, d.now);
  prune(join(cache, "results"), WORKER.keepResultDays, d.now);
  d.log(`round: ${cards.length} bots, ${recorded} recorded, ${admitted} admitted, CoinGecko calls ${stats.candle_calls}, results reused ${stats.results_reused}, worked out ${stats.results_run}`);
  return { admitted, recorded, cards: cards.length, calls: stats.candle_calls };
}

function prune(dir: string, days: number, now: number): void {
  if (!existsSync(dir)) return;
  for (const f of readdirSync(dir)) { const p = join(dir, f); try { if (now - lstatSync(p).mtimeMs > days * 86_400_000) drop(p); } catch { /* gone already */ } }
}

/** `node worker.mjs round` or `node worker.mjs keygen <file>`. Devnet only.
 * Env: SLEDGIT_DIR, SLEDGIT_CARDS, SLEDGIT_FIELD, SLEDGIT_OWNER_KEY, SLEDGIT_AGENT_KEY, COINGECKO_API_KEY, [SLEDGIT_SOLANA_RPC]. */
export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const log = (s: string) => console.log(s);
  if (argv[0] === "keygen" && argv[1]) { log(newKeyFile(argv[1])); return 0; }
  if (argv[0] === "ask" || argv[0] === "design") return aiMain(argv, env, log);
  if (argv[0] !== "round") { log("usage: worker round | worker ask | worker design <model,model,...> | worker keygen <file>"); return 2; }
  for (const k of ["SLEDGIT_DIR", "SLEDGIT_CARDS", "SLEDGIT_FIELD", "SLEDGIT_OWNER_KEY", "SLEDGIT_AGENT_KEY"]) if (!env[k]) throw new Error(`${k} is required`);
  const net = { ...SOLANA_NETS["solana-devnet"], rpc: env.SLEDGIT_SOLANA_RPC ?? SOLANA_NETS["solana-devnet"].rpc };
  if (/mainnet/.test(net.rpc)) throw new Error("devnet only");
  const owner: Keypair = loadSolanaKey(env.SLEDGIT_OWNER_KEY!), agent: Keypair = loadSolanaKey(env.SLEDGIT_AGENT_KEY!);
  const rpc = new Rpc(net.rpc), pool = new Pubkey(DEFAULT_POOL["solana-devnet"]);
  // The genesis hash is checked once, so a wrong RPC address can never turn this into mainnet signing.
  await new SolanaVault(net, owner.publicKey.toString(), pool, agent).assertChain();
  await round({
    dir: env.SLEDGIT_DIR!, cards: env.SLEDGIT_CARDS!, allow: loadAllowList(env.SLEDGIT_FIELD!), now: Date.now(), log,
    cg: env.COINGECKO_API_KEY ? new CoinGecko(env.COINGECKO_API_KEY) : undefined,
    makeVault: (id) => createVault(rpc, owner, { agent: agent.publicKey, pool, vaultId: BigInt(id), depositSol: WORKER.vaultSol }, log),
    record: (vault, hash, note): Promise<TxResult> => new SolanaVault(net, new Pubkey(vault).toString(), pool, agent).logSkip(hash, note),
    ownerSol: async () => ((await rpc.account(owner.publicKey))?.lamports ?? 0) / Number(lamports(1)),
    agentSol: async () => ((await rpc.account(agent.publicKey))?.lamports ?? 0) / Number(lamports(1)),
  });
  return 0;
}

/** The AI jobs need no Solana key. Env: SLEDGIT_DIR, SLEDGIT_OPENAI_BASE_URL, SLEDGIT_OPENAI_API_KEY, SLEDGIT_ASK_MODEL;
 * `design` also SLEDGIT_CARDS, SLEDGIT_FIELD and COINGECKO_API_KEY (the cached hours are reused; new ones are fetched). */
async function aiMain(argv: string[], env: NodeJS.ProcessEnv, log: (s: string) => void): Promise<number> {
  if (!env.SLEDGIT_DIR) throw new Error("SLEDGIT_DIR is required");
  const dir = env.SLEDGIT_DIR, model = (id: string): Model => makeModel("openai-compatible", id, env);
  if (argv[0] === "ask") {
    const n = await answerAsks({ dir, model: model(env.SLEDGIT_ASK_MODEL ?? "Qwen/Qwen3.6-35B-A3B-FP8"), now: Date.now(), log, readPlain });
    if (n) log(`asks answered: ${n}`);
    return 0;
  }
  const ids = (argv[1] ?? "").split(",").map((s) => s.trim()).filter((s) => /^[A-Za-z0-9._/-]{3,80}$/.test(s));
  if (!ids.length || !env.SLEDGIT_CARDS || !env.SLEDGIT_FIELD) { log("usage: worker design <model,model,...> (needs SLEDGIT_CARDS and SLEDGIT_FIELD)"); return 2; }
  const now = Date.now(), cache = join(dir, "cache");
  const { fields } = await dayFields(env.COINGECKO_API_KEY ? new CoinGecko(env.COINGECKO_API_KEY) : undefined, loadAllowList(env.SLEDGIT_FIELD), WORKER.hours, cache, now);
  const entries = readJson<Record<string, Entry>>(join(dir, "state", "entries.json"), {});
  const taken = new Set([...loadCards(env.SLEDGIT_CARDS).map((c) => rulesHash(c.rules)), ...Object.keys(entries)]);
  const n = await designBots({ dir, models: ids.map(model), fields, taken, now, log });
  log(`designs queued: ${n} of ${ids.length} (they join the board at the next hourly round)`);
  return 0;
}
