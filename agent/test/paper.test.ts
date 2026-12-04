import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ALLOW_SCHEMA, DEFAULT_RULES, USDC, WSOL, type AllowList } from "../src/coingecko/allowlist.js";
import { parsePick, rulePick, scan, scanRows, type ScanRow } from "../src/coingecko/scan.js";
import { buildReportCard, readOutcomes } from "../src/coingecko/report.js";
import { convert, PAPER, PaperBook, PaperVault, paperOut, solanaPaper, type Recorder } from "../src/solana/paper.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import type { Model } from "../src/models.js";
import type { TxResult } from "../src/vault.js";

const fixture = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8"));
const POOL = "5zpyutJu9ee6jFymDGoK7F6S5Kczqtc9FomP3ueKuyA9";
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const OTHER_POOL = "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE";
const JUP = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
const JUP_POOL = "C1MgLoNLs9kY4iXbDbcDDEDjvqXtnKoXLyNdZC2eSyJ2";
const poolJson = fixture("coingecko-pool-bonk-sol.json");
const infoJson = fixture("coingecko-token-info-bonk.json");

const allowed = (pool: string, base: string, quote: string, bs: string, qs: string) =>
  ({ pool, base, quote, base_symbol: bs, quote_symbol: qs, reserve_usd: 500_000, volume_24h_usd: 90_000, created_at: "2026-01-01T00:00:00Z", money: (quote === WSOL || base === WSOL ? "SOL" : "USDC") as "SOL" | "USDC" });
const allow: AllowList = { schema: ALLOW_SCHEMA, generated_at: "2026-12-04T00:00:00Z", attribution: "Data provided by CoinGecko", rules: DEFAULT_RULES, dropped: [],
  pools: [allowed(POOL, BONK, WSOL, "Bonk", "SOL"), allowed(JUP_POOL, JUP, WSOL, "JUP", "SOL"), allowed("4fuUiYxTQ6QCrdSq9ouBYcTM7bqSwYTSyLueGZLTy4T4", USDC, "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", "USDC", "USDT")] };
const row = (address: string, base: string, quote: string, h1: string, vol: string) => ({
  attributes: { address, reserve_in_usd: "500000.5", volume_usd: { h1: "1200", h24: vol }, price_change_percentage: { h1, h24: "3.1" }, transactions: { h1: { buys: 12, sells: 30 } } },
  relationships: { base_token: { data: { id: `solana_${base}` } }, quote_token: { data: { id: `solana_${quote}` } } },
});
const token = (address: string, decimals: unknown) => ({ id: `solana_${address}`, type: "token", attributes: { address, decimals } });
const filterPage = {
  data: [row(POOL, BONK, WSOL, "-4.2", "90000"), row(JUP_POOL, JUP, WSOL, "0.3", "250000"), row(OTHER_POOL, WSOL, USDC, "9.9", "9000000"),
    row("4fuUiYxTQ6QCrdSq9ouBYcTM7bqSwYTSyLueGZLTy4T4", USDC, "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", "0", "600000")],
  included: [token(BONK, 5), token(JUP, 6), token(WSOL, 9), token(USDC, 6)],
};

test("scan: only allowed pools whose token is bought with SOL or USDC are listed, with CoinGecko's figures", async () => {
  const rows = scanRows(filterPage, allow);
  assert.deepEqual(rows.map((r) => r.symbol), ["Bonk", "JUP"]); // SOL/USDC is not on the list; USDC/USDT has money as its token
  assert.deepEqual({ ...rows[0] }, { pool: POOL, token: BONK, symbol: "Bonk", decimals: 5, money: "SOL", money_mint: WSOL, money_decimals: 9,
    liquidity_usd: 500000.5, volume_24h_usd: 90000, volume_1h_usd: 1200, price_change_1h_pct: -4.2, price_change_24h_pct: 3.1, buys_1h: 12, sells_1h: 30 });
  const listed = await scan({ pools: async () => filterPage }, allow);
  assert.deepEqual(listed.map((r) => [r.n, r.symbol]), [[1, "JUP"], [2, "Bonk"]]); // largest 24-hour volume first
});

test("scan: a token with no usable decimals, or a pool listed the other way round, is left out", () => {
  assert.equal(scanRows({ ...filterPage, included: [token(BONK, "5"), token(JUP, 40)] }, allow).length, 0);
  assert.equal(scanRows({ data: [row(POOL, WSOL, BONK, "1", "90000")], included: filterPage.included }, allow).length, 0);
});

test("pick: a number from the list is a pick; anything else falls back to the rule", () => {
  const rows = scanRows(filterPage, allow).map((r, i) => ({ n: i + 1, ...r })) as ScanRow[];
  const p = parsePick('<think>hm</think>{"pick": 2, "reason": "volume"}', rows);
  assert.ok(p.ok && p.row.symbol === "JUP" && p.reason === "volume");
  assert.deepEqual(parsePick('{"pick": 7}', rows), { ok: false, code: "not_listed" });
  assert.deepEqual(parsePick('{"pick": "JUP"}', rows), { ok: false, code: "bad_pick" });
  assert.deepEqual(parsePick("no idea", rows), { ok: false, code: "no_json" });
  assert.equal(rulePick(rows).symbol, "Bonk"); // moved 4.2% in the hour against 0.3%
});

test("paper fill: the conversion at CoinGecko's price, less the haircut, in both directions", () => {
  // 0.25 SOL buys a 5-decimal token priced at 0.0000001 SOL: 2,500,000 tokens.
  assert.equal(convert(true, 250_000_000n, "0.0000001", 5, 9), 250_000_000_000n);
  assert.equal(paperOut(true, 250_000_000n, "0.0000001", 5, 9), 247_500_000_000n);
  assert.equal(convert(false, 250_000_000_000n, "0.0000001", 5, 9), 250_000_000n);
  assert.equal(paperOut(false, 250_000_000_000n, "0.0000001", 5, 9), 247_500_000n);
  assert.throws(() => convert(true, 1n, "0", 5, 9), /zero/);
  assert.throws(() => convert(true, 1n, "1e-7", 5, 9), /decimal/);
});

const scanRow: ScanRow = { n: 1, pool: POOL, token: BONK, symbol: "Bonk", decimals: 5, money: "SOL", money_mint: WSOL, money_decimals: 9, liquidity_usd: 1, volume_24h_usd: 1 };
function recorder(fail = false): Recorder & { notes: string[] } {
  const notes: string[] = [];
  return {
    notes, id: "PaperDeskVault1111111111111111111111111111111", agentId: "Agent", chainId: "solana-devnet:test",
    config: async () => ({ agent_id: "Agent", frozen: false }),
    logSkip: async (_h: string, note: string): Promise<TxResult> => {
      if (fail) return { tx: "", ok: false, events: [], failure: "rpc down", outcome: { status: "failed", reason: "rpc down" } };
      notes.push(note);
      return { tx: `sig${notes.length}`, ok: true, events: [], outcome: { status: "skipped" } };
    },
  };
}
const HASH = "ab".repeat(32);

test("paper vault: the limits refuse like a vault's, and a trade is booked only with its on-chain record", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paper-"));
  const t0 = Date.parse("2026-12-04T10:10:00Z");
  let now = t0;
  const book = new PaperBook(join(dir, "book.jsonl"), "m");
  const rec = recorder();
  const v = new PaperVault(rec, book, scanRow, async () => "0.0000001", () => now);
  assert.equal(await v.balance(WSOL), 2_000_000_000n);
  assert.equal(await v.balance(BONK), 0n);
  const code = async (i: string, o: string, a: bigint) => { const p = await v.preview(i, o, a); return p.ok ? "ok" : p.code; };
  assert.equal(await code(WSOL, BONK, 250_000_001n), "trade_cap");
  assert.equal(await code(WSOL, BONK, 0n), "zero_amount");
  assert.equal(await code(WSOL, USDC, 1n), "pair_not_allowed");
  assert.equal(await code(WSOL, BONK, 250_000_000n), "ok");
  // The token's cap is the money cap at the current price.
  assert.equal((await v.policy()).tokens.find((t) => t.token === BONK)!.max_per_trade, "250000000000");

  const r = await v.requestSwap(WSOL, BONK, 250_000_000n, 0n, HASH);
  assert.deepEqual(r.outcome, { status: "traded", amount_out: "247500000000", venue: "paper" });
  assert.deepEqual(rec.notes, ["paper:buy"]);
  assert.equal(await v.balance(WSOL), 1_750_000_000n);
  assert.equal(await v.balance(BONK), 247_500_000_000n);

  await v.requestSwap(WSOL, BONK, 250_000_000n, 0n, HASH);
  assert.equal(await code(WSOL, BONK, 1n), "rate_limit"); // two trades this hour
  now = t0 + 3_600_000;
  await v.requestSwap(WSOL, BONK, 250_000_000n, 0n, HASH);
  await v.requestSwap(WSOL, BONK, 250_000_000n, 0n, HASH);
  now = t0 + 2 * 3_600_000;
  assert.equal(await code(WSOL, BONK, 1n), "daily_cap"); // 1 SOL spent in 24 hours
  assert.equal(await code(BONK, WSOL, 1000n), "ok"); // selling is its own allowance
  now = t0 + 26 * 3_600_000;
  assert.equal(await code(WSOL, BONK, 250_000_000n), "ok");

  await v.logSkip(HASH, "refused:trade_cap buy 5");
  assert.equal(rec.notes.at(-1), "paper:refused:trade_cap buy 5");

  // Another model's book is its own, in the same file.
  assert.equal(new PaperBook(join(dir, "book.jsonl"), "other").balance(WSOL), 2_000_000_000n);

  const failing = new PaperVault(recorder(true), new PaperBook(join(dir, "b2.jsonl"), "m"), scanRow, async () => "0.0000001", () => now);
  const f = await failing.requestSwap(WSOL, BONK, 250_000_000n, 0n, HASH);
  assert.equal(f.outcome.status, "failed");
  assert.equal(await failing.balance(WSOL), 2_000_000_000n);
});

test("solana-paper: scout, pick, decide and record, and the report card shows the pick and the book", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paper-run-"));
  const allowPath = join(dir, "allow.json"), keyPath = join(dir, "key.json");
  writeFileSync(allowPath, JSON.stringify(allow));
  const seed = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
  writeFileSync(keyPath, JSON.stringify([...seed, ...ed25519.getPublicKey(seed)]), { mode: 0o600 });
  const price = Number(poolJson.data.attributes.base_token_price_usd);
  const replies = ['{"pick": 2, "reason": "sold off in the last hour"}',
    JSON.stringify({ action: "buy", amount_in: "0.2", reason: "small test position", claims: [{ metric: "price_usd", value: price }] })];
  const seen: string[] = [];
  const model: Model = { ref: { provider: "openai-compatible", id: "test-model" }, complete: async (_s, user) => { seen.push(user); return replies.shift()!; } };
  const rec = recorder();
  const files = { receipts: join(dir, "r.jsonl"), outcomes: join(dir, "o.jsonl"), book: join(dir, "b.jsonl"), picks: join(dir, "p.jsonl") };
  const out: string[] = [];
  const run = () => solanaPaper(["--vault", rec.id, "--agent-key", keyPath, "--allow", allowPath, "--model", "test-model",
    "--receipts", files.receipts, "--outcomes", files.outcomes, "--book", files.book, "--picks", files.picks], {
    env: {}, log: (s) => out.push(s), makeModel: () => model, makeRecorder: async () => rec,
    makeScanClient: () => ({ pools: async () => filterPage, pool: async () => poolJson, tokenInfo: async () => infoJson }),
  });
  assert.equal(await run(), 0);

  assert.match(seen[0], /"pools":\[\{"buys_1h":12/); // the pick saw the numbered list
  assert.match(seen[0], /"paper_money":\{"SOL":"2","USDC":"200"\}/);
  const receipt = JSON.parse(readFileSync(files.receipts, "utf8").trim());
  assert.equal(receipt.network, "solana-paper");
  assert.equal(receipt.inputs.market.pick.symbol, "Bonk");
  assert.equal(receipt.inputs.market.pick.by, "agent");
  assert.equal(receipt.inputs.coingecko.pool, POOL);
  assert.deepEqual(rec.notes, ["paper:buy"]);
  const pick = JSON.parse(readFileSync(files.picks, "utf8").trim());
  assert.equal(pick.picked_by, "agent");
  assert.equal(pick.fill.of, "Bonk");
  assert.deepEqual(pick.holdings.map((h: { symbol: string }) => h.symbol), ["SOL", "USDC", "Bonk"]);
  assert.equal(pick.holdings[0].amount, "1.8");

  // No usable pick: the rule picks, the record says so, and a hold is recorded as a paper hold.
  replies.push("I cannot choose", '{"action": "hold", "amount_in": "0", "reason": "thin", "claims": []}');
  assert.equal(await run(), 0);
  assert.equal(JSON.parse(readFileSync(files.picks, "utf8").trim().split("\n")[1]).picked_by, "rule");
  assert.equal(rec.notes.at(-1), "paper:hold");

  const card = buildReportCard(readOutcomes([files.outcomes]), "2026-12-04T00:00:00Z", [], readOutcomes([files.picks]));
  const a = card.agents[0];
  assert.equal(a.network, "solana-paper");
  assert.equal(a.trades, 1);
  assert.equal(a.claims_right, 1);
  assert.deepEqual(a.holdings!.map((h) => h.symbol), ["SOL", "USDC", "Bonk"]);
  assert.equal(a.recent[0].picked_by, "rule");
  assert.equal(a.recent[1].pair, "Bonk/SOL");
  assert.match(a.recent[1].got!, /^\d+(\.\d+)? Bonk$/);
});

test("paper desk rules are the published ones", () => {
  assert.equal(PAPER.trades_per_hour, 2);
  assert.equal(PAPER.haircut_bps, 100);
  assert.equal(PAPER.money[WSOL].per_trade, "0.25");
});
