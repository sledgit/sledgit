// `sledgit solana-paper`: an agent scouts the allowed pools on Solana mainnet with CoinGecko's live figures, picks
// one, and decides to buy, sell or hold it ON PAPER. No token moves. What is real: the figures, the limits (the same
// kinds a vault enforces, checked here before a fill), and the record: every paper decision's receipt hash is written
// to a vault's record on Solana devnet before its result exists, so a paper record cannot be rewritten afterwards.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { tick, loadPrompt, type TickResult } from "../arena.js";
import { boundedInt, redact } from "../config.js";
import { fromUnits, toUnits, clipBytes } from "../decision.js";
import { makeModel, type Model } from "../models.js";
import { nearAiModel } from "../attest/nearai.js";
import { appendLine, canonical, type Json } from "../receipt.js";
import type { Policy, Preview, TickVault, TxResult, Usage } from "../vault.js";
import { CoinGecko } from "../coingecko/client.js";
import { ALLOW_SCHEMA, USDC, WSOL, type AllowList } from "../coingecko/allowlist.js";
import { pairFeed } from "../coingecko/facts.js";
import { parsePick, rulePick, scan, type ScanRow } from "../coingecko/scan.js";
import { explorerTx, SolanaVault } from "./adapter.js";
import { DEFAULT_POOL, loadSolanaKey, SOLANA_NETS, type SolanaDeps } from "./arena.js";
import { solanaAnchor } from "./proof.js";
import { MAX_NOTE } from "./vault.js";
import { Pubkey } from "./tx.js";

const HERE = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

/** The paper desk's rules. Every agent starts with the same paper money and the same limits. */
export const PAPER = {
  network: "solana-paper",
  money: {
    [WSOL]: { symbol: "SOL", decimals: 9, start: "2", per_trade: "0.25", per_day: "1" },
    [USDC]: { symbol: "USDC", decimals: 6, start: "200", per_trade: "25", per_day: "100" },
  } as Record<string, { symbol: string; decimals: number; start: string; per_trade: string; per_day: string }>,
  trades_per_hour: 2,
  /** A paper fill is CoinGecko's pool price less this, standing in for the pool's fee and price impact. */
  haircut_bps: 100,
} as const;

export interface Fill {
  ts: string; model: string; receipt_hash: string; tx: string; pool: string;
  token_in: string; token_out: string; amount_in: string; amount_out: string; price: string;
}

/** One model's paper book: its starting money plus every fill recorded for it. The file is shared; lines are per model. */
export class PaperBook {
  constructor(readonly path: string, readonly model: string) {}

  fills(): Fill[] {
    if (!existsSync(this.path)) return [];
    const out: Fill[] = [];
    for (const l of readFileSync(this.path, "utf8").split("\n")) {
      if (!l.trim()) continue;
      try {
        const f = JSON.parse(l) as Fill;
        if (f.model === this.model && /^\d+$/.test(f.amount_in) && /^\d+$/.test(f.amount_out)) out.push(f);
      } catch { /* a partial line: ignored */ }
    }
    return out;
  }

  balance(mint: string): bigint {
    const m = PAPER.money[mint];
    let b = m ? toUnits(m.start, m.decimals) : 0n;
    for (const f of this.fills()) {
      if (f.token_out === mint) b += BigInt(f.amount_out);
      if (f.token_in === mint) b -= BigInt(f.amount_in);
    }
    return b;
  }

  /** Trades in the current clock hour, and what was spent of each token in the last 24 hours. */
  usage(nowMs: number): { trades: number; spent: Map<string, bigint> } {
    const hour = Math.floor(nowMs / 3_600_000);
    let trades = 0;
    const spent = new Map<string, bigint>();
    for (const f of this.fills()) {
      const t = Date.parse(f.ts);
      if (Math.floor(t / 3_600_000) === hour) trades++;
      if (nowMs - t < 86_400_000) spent.set(f.token_in, (spent.get(f.token_in) ?? 0n) + BigInt(f.amount_in));
    }
    return { trades, spent };
  }

  add(f: Fill): void { appendLine(this.path, canonical(f as unknown as Json)); }
}

/** "0.01519" -> [1519n, 100000n]. */
function ratio(decimal: string): [bigint, bigint] {
  if (!/^\d+(\.\d+)?$/.test(decimal)) throw new Error("price is not a decimal");
  const [w, f = ""] = decimal.split(".");
  return [BigInt(w + f), 10n ** BigInt(f.length)];
}

/** `amountIn` converted at `price` (the base token's price in the quote token): quote to base for a buy, base to quote for a sell. */
export function convert(buy: boolean, amountIn: bigint, price: string, decBase: number, decQuote: number): bigint {
  const [num, den] = ratio(price);
  if (num === 0n) throw new Error("price is zero");
  const b = 10n ** BigInt(decBase), q = 10n ** BigInt(decQuote);
  return buy ? (amountIn * b * den) / (num * q) : (amountIn * num * q) / (den * b);
}

/** What a paper trade gets: the conversion at CoinGecko's price, less the haircut. */
export const paperOut = (buy: boolean, amountIn: bigint, price: string, decBase: number, decQuote: number): bigint =>
  (convert(buy, amountIn, price, decBase, decQuote) * BigInt(10_000 - PAPER.haircut_bps)) / 10_000n;

/** The part of a devnet vault the paper desk uses: its brake (frozen, agent replaced) and its record. */
export type Recorder = Pick<TickVault, "id" | "agentId" | "chainId" | "config" | "logSkip">;

/**
 * A paper vault for one token against SOL or USDC, behind the interface the arena tick uses. Limits are checked the
 * way a vault checks them (per trade, per 24 hours, trades per hour). A decision is recorded on chain first and the
 * book is changed only if that record landed: there is no paper trade without its on-chain record.
 */
export class PaperVault implements TickVault {
  readonly net: { id: string; base: string; quote: string };
  constructor(private readonly rec: Recorder, private readonly book: PaperBook, private readonly row: ScanRow,
    private readonly price: () => Promise<string>, private readonly now: () => number = Date.now) {
    if (!PAPER.money[row.money_mint]) throw new Error("paper money is SOL or USDC");
    this.net = { id: PAPER.network, base: row.token, quote: row.money_mint };
  }
  get id() { return this.rec.id; }
  get agentId() { return this.rec.agentId; }
  get chainId() { return this.rec.chainId; }
  config() { return this.rec.config(); }

  /** Caps are set in money. The token's own caps are the same value at the current price, so an agent can always sell in steps. */
  private async caps(): Promise<Record<string, { trade: bigint; day: bigint }>> {
    const m = PAPER.money[this.row.money_mint];
    const trade = toUnits(m.per_trade, m.decimals), day = toUnits(m.per_day, m.decimals);
    const p = await this.price();
    const inToken = (v: bigint) => convert(true, v, p, this.row.decimals, m.decimals);
    return { [this.row.money_mint]: { trade, day }, [this.row.token]: { trade: inToken(trade), day: inToken(day) } };
  }

  async policy(): Promise<Policy> {
    const c = await this.caps();
    const { base, quote } = this.net;
    return {
      tokens: [quote, base].map((t) => ({ token: t, max_per_trade: c[t].trade.toString(), max_per_day: c[t].day.toString() })),
      pairs: [[quote, base], [base, quote]].map(([i, o]) => ({ token_in: i, token_out: o, pool_id: 0, min_price_num: "0", min_price_den: "1" })),
      max_trades_per_hour: PAPER.trades_per_hour, max_slippage_bps: PAPER.haircut_bps,
    };
  }

  async usage(): Promise<Usage> {
    const u = this.book.usage(this.now());
    return { hour: Math.floor(this.now() / 3_600_000).toString(), trades: u.trades, spent: [...u.spent].map(([t, v]) => [t, v.toString()]) };
  }
  async inFlight(): Promise<null> { return null; }
  async intents(): Promise<{ open_intent: null }> { return { open_intent: null }; }
  async decimals(token: string): Promise<number> {
    if (token === this.row.token) return this.row.decimals;
    if (token === this.row.money_mint) return this.row.money_decimals;
    throw new Error(`no decimals for ${token}`);
  }
  async balance(token: string): Promise<bigint> { return this.book.balance(token); }
  async view<T>(method: string): Promise<T> { throw new Error(`view ${method}: not available on a paper vault`); }

  async preview(tokenIn: string, tokenOut: string, amountIn: bigint): Promise<Preview> {
    const no = (code: Extract<Preview, { ok: false }>["code"]): Preview => ({ ok: false, code, reason: code });
    const { base, quote } = this.net;
    if (!((tokenIn === quote && tokenOut === base) || (tokenIn === base && tokenOut === quote))) return no("pair_not_allowed");
    if (amountIn <= 0n) return no("zero_amount");
    const c = (await this.caps())[tokenIn], u = this.book.usage(this.now());
    if (amountIn > c.trade) return no("trade_cap");
    if ((u.spent.get(tokenIn) ?? 0n) + amountIn > c.day) return no("daily_cap");
    if (u.trades >= PAPER.trades_per_hour) return no("rate_limit");
    return { ok: true, pool_id: 0, band_floor: "0" };
  }

  async requestSwap(tokenIn: string, tokenOut: string, amountIn: bigint, _minOut: bigint, receiptHash: string): Promise<TxResult> {
    const buy = tokenIn === this.net.quote;
    // The price is read again here, after the model answered: a slow decision fills at the later price.
    const price = await this.price();
    const out = paperOut(buy, amountIn, price, this.row.decimals, this.row.money_decimals);
    if (out <= 0n) return { tx: "", ok: false, events: [], failure: "paper fill rounds to nothing", outcome: { status: "failed", reason: "paper fill rounds to nothing" } };
    const r = await this.rec.logSkip(receiptHash, `paper:${buy ? "buy" : "sell"}`);
    if (!r.ok || !r.tx) return { ...r, ok: false, outcome: { status: "failed", reason: r.failure ?? "the decision was not recorded on chain" } };
    this.book.add({ ts: new Date(this.now()).toISOString(), model: this.book.model, receipt_hash: receiptHash, tx: r.tx, pool: this.row.pool,
      token_in: tokenIn, token_out: tokenOut, amount_in: amountIn.toString(), amount_out: out.toString(), price });
    return { ...r, outcome: { status: "traded", amount_out: out.toString(), venue: "paper" } };
  }

  logSkip(receiptHash: string, note: string): Promise<TxResult> {
    return this.rec.logSkip(receiptHash, clipBytes(`paper:${note}`, MAX_NOTE));
  }
}

/** What the agent is shown to pick from: the numbered pools and what its paper book holds. */
export function pickInput(rows: ScanRow[], book: PaperBook): Json {
  const held = (mint: string, dec: number) => fromUnits(book.balance(mint), dec);
  return {
    pools: rows.map(({ pool: _p, token, money_mint: _m, money_decimals: _d, decimals, ...r }) => ({ ...r, you_hold: held(token, decimals) })),
    paper_money: Object.fromEntries(Object.entries(PAPER.money).map(([mint, m]) => [m.symbol, held(mint, m.decimals)])),
  } as unknown as Json;
}

/** The book in words, for the report: paper money, then every token held. Symbols come from the rows seen so far. */
export function holdings(book: PaperBook, symbols: Map<string, { symbol: string; decimals: number }>): { symbol: string; amount: string }[] {
  const out = Object.entries(PAPER.money).map(([mint, m]) => ({ symbol: m.symbol, amount: fromUnits(book.balance(mint), m.decimals) }));
  for (const [mint, s] of symbols) {
    const b = book.balance(mint);
    if (b > 0n && !PAPER.money[mint]) out.push({ symbol: s.symbol, amount: fromUnits(b, s.decimals) });
  }
  return out;
}

export const PAPER_USAGE = `sledgit solana-paper --vault <devnet vault that records the decisions> --agent-key <keypair.json> --allow <allowed-pools.json>
    [--provider openai-compatible --model <id> | --attest tee --model <id>] [--rpc <devnet url>]
    [--receipts <file>] [--outcomes <file>] [--book <file>] [--picks <file>] [--harness <text>]
  One paper round for one agent: it is shown the allowed pools with CoinGecko's live figures (COINGECKO_API_KEY in the
  environment), picks one, and decides to buy, sell or hold it on paper, inside paper limits. Nothing is traded. Each
  decision's receipt hash is recorded in the vault's record on Solana devnet. Data provided by CoinGecko.`;

export interface PaperDeps extends SolanaDeps {
  makeRecorder?: (vault: string, key: ReturnType<typeof loadSolanaKey>, rpc: string) => Promise<Recorder>;
  makeScanClient?: (env: NodeJS.ProcessEnv) => Pick<CoinGecko, "pool" | "tokenInfo" | "pools">;
  now?: () => number;
}

export function loadAllowList(path: string): AllowList {
  const a = JSON.parse(readFileSync(path, "utf8")) as AllowList;
  if (a?.schema !== ALLOW_SCHEMA || !Array.isArray(a.pools) || !a.rules) throw new Error(`${path} is not an allowed-pools file`);
  return a;
}

export async function solanaPaper(argv: string[], deps: PaperDeps & { defaultModel?: (provider: string) => string } = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((s: string) => console.log(s));
  const { values: o } = parseArgs({
    args: argv,
    options: {
      vault: { type: "string" }, "agent-key": { type: "string" }, allow: { type: "string" }, rpc: { type: "string" },
      provider: { type: "string", default: "openai-compatible" }, model: { type: "string" }, attest: { type: "string" },
      receipts: { type: "string" }, outcomes: { type: "string" }, book: { type: "string" }, picks: { type: "string" },
      harness: { type: "string" }, "max-pools": { type: "string", default: "12" }, help: { type: "boolean", short: "h" },
    },
  });
  if (o.help) { log(PAPER_USAGE); return 0; }
  if (!o.vault || !o["agent-key"] || !o.allow) throw new Error(`--vault, --agent-key and --allow are required\n${PAPER_USAGE}`);
  if (o.attest !== undefined && o.attest !== "tee") throw new Error("--attest must be tee");
  if (!o.model) throw new Error("--model is required");
  const now = deps.now ?? Date.now;
  const net = { ...SOLANA_NETS["solana-devnet"], rpc: o.rpc ?? env.SLEDGIT_SOLANA_RPC ?? SOLANA_NETS["solana-devnet"].rpc };
  const key = loadSolanaKey(o["agent-key"]);
  let anchorRpc: SolanaVault["rpc"] | undefined;
  const rec = await (deps.makeRecorder ?? (async (id: string, k: typeof key) => {
    const v = new SolanaVault(net, new Pubkey(id).toString(), new Pubkey(DEFAULT_POOL["solana-devnet"]), k);
    await v.assertChain();
    const s = await v.state();
    if (s.agent !== v.agentId) throw new Error(`vault agent is ${s.agent}, not this key`);
    anchorRpc = v.rpc;
    return v;
  }))(o.vault, key, net.rpc);

  const model: Model = o.attest === "tee"
    ? (deps.makeAttested ?? ((m: string, e: NodeJS.ProcessEnv) => nearAiModel(m, e, { network: "solana-devnet", anchor: () => solanaAnchor(anchorRpc!) })))(o.model, env)
    : (deps.makeModel ?? makeModel)(o.provider!, o.model, env);
  const modelKey = `${model.ref.provider}:${model.ref.id}`;
  const cg = (deps.makeScanClient ?? ((e) => new CoinGecko(e.COINGECKO_API_KEY)))(env);
  const allow = loadAllowList(o.allow);
  const rows = await scan(cg, allow, boundedInt(o["max-pools"]!, "--max-pools", 1, 20));
  if (rows.length === 0) throw new Error("CoinGecko returned none of the allowed pools");

  const dir = join(HERE, "receipts", PAPER.network);
  const book = new PaperBook(o.book ?? join(dir, `${rec.id}.book.jsonl`), modelKey);
  const picksPath = o.picks ?? join(dir, `${rec.id}.picks.jsonl`);

  // Step 1: the pick. The agent chooses; if it gives no usable answer, a fixed rule chooses and the record says so.
  const pickPrompt = loadPrompt(join(HERE, "prompts", "scout-solana-pick-v1.md"));
  const shown = pickInput(rows, book);
  let pickOutput = "", picked: { row: ScanRow; by: "agent" | "rule"; reason: string };
  try {
    pickOutput = redact(await model.complete(pickPrompt.text, canonical(shown), { vault: rec.id }));
    const p = parsePick(pickOutput, rows);
    picked = p.ok ? { row: p.row, by: "agent", reason: redact(p.reason) } : { row: rulePick(rows), by: "rule", reason: `no usable pick (${p.code})` };
  } catch {
    picked = { row: rulePick(rows), by: "rule", reason: "no usable pick (model error)" };
  }
  // The pick is not the proven call: only the decision below carries evidence into its receipt.
  if ("takeEvidence" in model) (model as { takeEvidence(): unknown }).takeEvidence();

  // Step 2: the decision on the picked pool, through the same tick as a real vault.
  const row = picked.row;
  const feed = pairFeed(cg, "solana", row.pool, row.token, row.money_mint, { now });
  const vault = new PaperVault(rec, book, row, async () => (await feed.price()).price, now);
  const scout = { shown, pick: { n: row.n, symbol: row.symbol, pool: row.pool, by: picked.by, reason: picked.reason }, pick_prompt_sha256: pickPrompt.sha256, pick_output: pickOutput } as unknown as Json;
  const r: TickResult = await tick({
    vault, model, prompt: loadPrompt(join(HERE, "prompts", "scout-solana-decide-v1.md")), price: feed.price, facts: feed.facts,
    market: async () => scout, historySize: 0,
    receiptsPath: o.receipts ?? join(dir, `${rec.id}.jsonl`), outcomesPath: o.outcomes ?? join(dir, `${rec.id}.outcomes.jsonl`),
    ...(o.harness ? { harness: o.harness } : {}),
  });

  // The pick and the book after this decision, for the report. Symbols of everything this desk has ever listed.
  const symbols = new Map<string, { symbol: string; decimals: number }>();
  if (existsSync(picksPath)) for (const l of readFileSync(picksPath, "utf8").split("\n")) {
    try { const p = JSON.parse(l) as { token?: string; symbol?: string; decimals?: number }; if (p.token && p.symbol && Number.isInteger(p.decimals)) symbols.set(p.token, { symbol: p.symbol, decimals: p.decimals! }); } catch { /* blank or partial */ }
  }
  for (const x of rows) symbols.set(x.token, { symbol: x.symbol, decimals: x.decimals });
  const fill = r.outcome.status === "traded" ? book.fills().find((f) => f.receipt_hash === r.receipt_hash) : undefined;
  appendLine(picksPath, canonical({
    ts: new Date(now()).toISOString(), vault: rec.id, model: modelKey, receipt_hash: r.receipt_hash, pool: row.pool, token: row.token, symbol: row.symbol,
    decimals: row.decimals, money: row.money, picked_by: picked.by, pick_reason: picked.reason, listed: rows.length,
    ...(fill ? { fill: { got: fromUnits(BigInt(fill.amount_out), fill.token_out === row.token ? row.decimals : row.money_decimals), of: fill.token_out === row.token ? row.symbol : row.money, price: fill.price } } : {}),
    holdings: holdings(book, symbols),
  } as unknown as Json));
  log(redact(JSON.stringify({ network: PAPER.network, model: model.ref, pick: { symbol: row.symbol, money: row.money, by: picked.by }, receipt_hash: r.receipt_hash,
    decision: r.decision, decision_error: r.decision_error, grade: r.grade && { right: r.grade.right, total: r.grade.total }, outcome: r.outcome,
    ...(r.tx ? { tx: r.tx, explorer: explorerTx(net, r.tx) } : {}) }, null, 2)));
  return 0;
}
