import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CoinGecko, CoinGeckoError, COINGECKO_API, type Fetch } from "../src/coingecko/client.js";
import { METRICS, poolFacts } from "../src/coingecko/facts.js";
import { checkClaim, grade, parseClaims, TOLERANCE } from "../src/coingecko/claims.js";
import { fetchFacts, pairFeed } from "../src/coingecko/facts.js";
import { buildReportCard } from "../src/coingecko/report.js";
import { mkdtempSync, readFileSync as read } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tick, type TickDeps } from "../src/arena.js";
import { parseDecision } from "../src/decision.js";
import { sha256Hex } from "../src/receipt.js";
import { NETWORKS } from "../src/config.js";
import type { Model } from "../src/models.js";
import type { TickVault } from "../src/vault.js";

const fixture = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8"));
const POOL = "5zpyutJu9ee6jFymDGoK7F6S5Kczqtc9FomP3ueKuyA9";
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
// Recorded from CoinGecko on 2 Dec 2026 (public data).
const pool = fixture("coingecko-pool-bonk-sol.json");
const info = fixture("coingecko-token-info-bonk.json");
const AS_OF = Date.parse("2026-12-02T14:00:00Z");
const facts = () => poolFacts("solana", pool, info, AS_OF);

test("facts: figures come straight from CoinGecko's pool and token responses", () => {
  const f = facts();
  assert.equal(f.pool, POOL);
  assert.equal(f.token, BONK);
  assert.equal(f.symbol, "Bonk");
  assert.equal(f.dex, "orca");
  const a = pool.data.attributes;
  assert.equal(f.figures.price_usd, Number(a.base_token_price_usd));
  assert.equal(f.figures.liquidity_usd, Number(a.reserve_in_usd));
  assert.equal(f.figures.volume_24h_usd, Number(a.volume_usd.h24));
  assert.equal(f.figures.buys_1h, a.transactions.h1.buys);
  assert.equal(f.figures.holders, info.data.attributes.holders.count);
  assert.equal(f.figures.top10_holder_pct, Number(info.data.attributes.holders.distribution_percentage.top_10));
  assert.ok(Math.abs(f.figures.pool_age_days! - (AS_OF - Date.parse(a.pool_created_at)) / 86_400_000) < 1e-9);
  assert.deepEqual(f.flags, { mint_authority: "no", freeze_authority: "no", honeypot: "unknown" });
  assert.equal(f.source.pool, `https://www.geckoterminal.com/solana/pools/${POOL}`);
  assert.match(f.source.attribution, /CoinGecko/);
});

test("facts: a figure CoinGecko did not give is absent, never zero", () => {
  const p = structuredClone(pool);
  p.data.attributes.reserve_in_usd = null;
  p.data.attributes.volume_usd.h1 = "";
  delete p.data.attributes.pool_created_at;
  const f = poolFacts("solana", p, {}, AS_OF);
  for (const m of ["liquidity_usd", "volume_1h_usd", "pool_age_days", "holders", "top10_holder_pct", "gt_score"] as const) assert.ok(!(m in f.figures), m);
  assert.deepEqual(f.flags, { mint_authority: "unknown", freeze_authority: "unknown", honeypot: "unknown" });
  assert.throws(() => poolFacts("solana", {}, info, AS_OF), /not a CoinGecko pool/);
  const other = structuredClone(info);
  other.data.attributes.address = "So11111111111111111111111111111111111111112";
  assert.throws(() => poolFacts("solana", pool, other, AS_OF), /another token/);
});

test("grading: a claim is right only within its tolerance of the real figure", () => {
  const f = facts();
  const price = f.figures.price_usd!;
  assert.equal(checkClaim({ metric: "price_usd", value: price * 1.019 }, f).why, "ok");
  assert.equal(checkClaim({ metric: "price_usd", value: price * 1.021 }, f).why, "off");
  assert.equal(checkClaim({ metric: "price_usd", value: price * 10 }, f).ok, false, "a wrong order of magnitude");
  const top = f.figures.top10_holder_pct!;
  assert.ok(checkClaim({ metric: "top10_holder_pct", value: top + 1.9 }, f).ok);
  assert.ok(!checkClaim({ metric: "top10_holder_pct", value: top + 2.1 }, f).ok);
  const c = checkClaim({ metric: "liquidity_usd", value: 1 }, f);
  assert.deepEqual([c.ok, c.why, c.actual, c.allowed], [false, "off", f.figures.liquidity_usd, f.figures.liquidity_usd! * 0.1]);
});

test("grading: an invented metric, a missing figure and a non-number are all wrong", () => {
  const f = facts();
  assert.equal(checkClaim({ metric: "rsi_14", value: 55 }, f).why, "unknown_metric");
  assert.equal(checkClaim({ metric: "price_usd", value: null }, f).why, "not_a_number");
  assert.equal(checkClaim({ metric: "price_usd", value: NaN }, f).why, "not_a_number");
  const bare = poolFacts("solana", pool, {}, AS_OF);
  assert.equal(checkClaim({ metric: "holders", value: 1_000_000 }, bare).why, "no_figure", "the agent cannot have read it from CoinGecko");
  assert.equal(checkClaim({ metric: "constructor", value: 1 }, f).why, "unknown_metric");
});

test("grading: the score is the share of claims that were right", () => {
  const f = facts();
  const g = grade([
    { metric: "price_usd", value: f.figures.price_usd! },
    { metric: "liquidity_usd", value: f.figures.liquidity_usd! * 1.05 },
    { metric: "volume_24h_usd", value: f.figures.volume_24h_usd! * 3 },
    { metric: "social_buzz", value: 9 },
  ], f);
  assert.deepEqual([g.right, g.total, g.grounded], [2, 4, 0.5]);
  assert.deepEqual(g.checked.map((c) => c.why), ["ok", "ok", "off", "unknown_metric"]);
  assert.equal(grade([], f).grounded, null, "nothing cited is not a perfect score");
  for (const m of METRICS) assert.ok(TOLERANCE[m].rel !== undefined || TOLERANCE[m].abs !== undefined, m);
});

test("claims from a model: a short list of { metric, value }, nothing else", () => {
  assert.deepEqual(parseClaims(undefined), []);
  assert.deepEqual(parseClaims([{ metric: "price_usd", value: 1 }]), [{ metric: "price_usd", value: 1 }]);
  assert.equal(parseClaims([{ metric: "price_usd", value: "1" }])[0].value, null, "a string is not a number");
  assert.equal(parseClaims([{ metric: "price_usd", value: 1e400 }])[0].value, null);
  assert.throws(() => parseClaims({}), /array/);
  assert.throws(() => parseClaims([null]), /object/);
  assert.throws(() => parseClaims([{ metric: "price_usd", value: 1, note: "x" }]), /only metric and value/);
  assert.throws(() => parseClaims([{ metric: "price_usd", value: 1 }, { metric: "price_usd", value: 2 }]), /twice/);
  assert.throws(() => parseClaims(Array.from({ length: 13 }, (_, i) => ({ metric: `m${i}`, value: 1 }))), /at most 12/);
  assert.throws(() => parseClaims([{ metric: 5, value: 1 }]), /short string/);
});

test("client: the key goes only in the header to CoinGecko's host, and never into an error", async () => {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const ok: Fetch = async (url, init) => { calls.push({ url, headers: init.headers }); return { status: 200, ok: true, json: async () => pool }; };
  const cg = new CoinGecko("test-key-not-real", ok);
  assert.equal(await cg.pool("solana", POOL), pool);
  await cg.tokenInfo("solana", BONK);
  assert.ok(calls.every((c) => c.url.startsWith(COINGECKO_API + "/onchain/networks/solana/") && !c.url.includes("test-key")));
  assert.ok(calls.every((c) => c.headers["x-cg-pro-api-key"] === "test-key-not-real"));
  const denied: Fetch = async () => ({ status: 401, ok: false, json: async () => ({}) });
  const err = await new CoinGecko("test-key-not-real", denied).pool("solana", POOL).catch((e) => e);
  assert.ok(err instanceof CoinGeckoError && err.status === 401);
  assert.ok(!String(err.message).includes("test-key") && !JSON.stringify(err).includes("test-key"));
  assert.throws(() => new CoinGecko(undefined, ok), /COINGECKO_API_KEY is not set/);
  await assert.rejects(async () => cg.pool("solana", "../../key"), /bad address/);
  await assert.rejects(async () => cg.pool("solana/../x", POOL), /bad network/);
  assert.equal(calls.length, 2, "a bad address or network never reaches the network");
});

// ---------- a decision that cites figures, graded inside the tick ----------

test("a decision may carry claims only when the run asks for them", () => {
  const out = JSON.stringify({ action: "hold", amount_in: "0", reason: "thin volume", claims: [{ metric: "volume_1h_usd", value: 11_000 }] });
  const p = parseDecision(out, { claims: true });
  assert.ok(p.ok && p.decision.claims?.length === 1 && p.decision.claims[0].metric === "volume_1h_usd");
  const plain = parseDecision(out);
  assert.ok(!plain.ok && plain.code === "unexpected_fields", "runs without CoinGecko data are unchanged");
  const none = parseDecision(JSON.stringify({ action: "hold", amount_in: "0", reason: "x" }), { claims: true });
  assert.ok(none.ok && none.decision.claims?.length === 0);
  const bad = parseDecision(JSON.stringify({ action: "hold", amount_in: "0", reason: "x", claims: "price is 2" }), { claims: true });
  assert.ok(!bad.ok && bad.code === "bad_claims");
});

function tickWith(output: string, factsDep: TickDeps["facts"]) {
  const calls: string[] = [];
  const tx = (method: string, status: string) => async () => { calls.push(method); return { tx: `tx-${method}`, ok: true, events: [], outcome: { status } as never }; };
  const vault = {
    id: "vault1", agentId: "agent1", chainId: "test", net: NETWORKS.testnet,
    config: async () => ({ agent_id: "agent1", frozen: false, seq: 1 }),
    policy: async () => ({ tokens: [], pairs: [], max_trades_per_hour: 2, max_slippage_bps: 0 }),
    usage: async () => ({ hour: "1", trades: 0, spent: [] }),
    intents: async () => ({ open_intent: null }), inFlight: async () => null,
    decimals: async () => 6, balance: async () => 5_000_000n,
    preview: async () => ({ ok: true, pool_id: 0, band_floor: "1" }),
    logSkip: tx("log_skip", "skipped"), requestSwap: tx("request_swap", "traded"),
  } as unknown as TickVault;
  const model: Model = { ref: { provider: "echo", id: "scripted" }, complete: async () => output };
  const dir = mkdtempSync(join(tmpdir(), "sledgit-cg-"));
  const deps: TickDeps = {
    vault, model, prompt: { text: "PROMPT", sha256: sha256Hex("PROMPT"), path: "p" },
    price: async () => ({ source: "test", symbol: "SOLUSDT", price: "70", fetched_at: "t" }),
    receiptsPath: join(dir, "receipts.jsonl"), outcomesPath: join(dir, "outcomes.jsonl"), ...(factsDep ? { facts: factsDep } : {}),
  };
  return { deps, calls, lines: (p: string) => read(p, "utf8").trim().split("\n").map((l) => JSON.parse(l)) };
}

test("tick: the model is given CoinGecko's figures, and its cited figures are graded and recorded", async () => {
  const f = facts();
  const output = JSON.stringify({ action: "sell", amount_in: "1", reason: "heavy selling in the last hour", claims: [
    { metric: "sells_1h", value: f.figures.sells_1h }, { metric: "liquidity_usd", value: 5_000_000 }, { metric: "whale_score", value: 9 },
  ] });
  const t = tickWith(output, async () => f);
  const r = await tick(t.deps);
  assert.deepEqual([r.grade?.right, r.grade?.total], [1, 3]);
  assert.deepEqual(r.grade?.checked.map((c) => c.why), ["ok", "off", "unknown_metric"]);
  assert.deepEqual(t.calls, ["request_swap"], "a wrong figure is graded, not blocked: the vault's limits decide what trades");
  const [receipt] = t.lines(t.deps.receiptsPath);
  assert.equal(receipt.inputs.coingecko.pool, POOL, "the figures the model saw are in the sealed receipt");
  assert.equal(receipt.decision.claims.length, 3);
  const [outcome] = t.lines(t.deps.outcomesPath);
  assert.equal(outcome.grade.right, 1);
  assert.equal(outcome.receipt_hash, r.receipt_hash);
});

test("tick: a claim that is not a number is recorded as null and graded wrong", async () => {
  const output = '{"action":"hold","amount_in":"0","reason":"x","claims":[{"metric":"price_usd","value":"cheap"}]}';
  const t = tickWith(output, async () => facts());
  const r = await tick(t.deps);
  assert.deepEqual([r.grade?.right, r.grade?.total, r.grade?.checked[0].why], [0, 1, "not_a_number"]);
  assert.equal(t.lines(t.deps.receiptsPath)[0].decision.claims[0].value, null);
});

test("tick: without CoinGecko data the decision is a recorded hold, and nothing of the error is stored", async () => {
  const t = tickWith('{"action":"sell","amount_in":"1","reason":"x"}', async () => { throw new Error("CoinGecko 401 for /onchain/secret-path"); });
  const r = await tick(t.deps);
  assert.equal(r.decision_error, "price_error:coingecko");
  assert.equal(r.grade, undefined);
  assert.deepEqual(t.calls, ["log_skip"]);
  const stored = read(t.deps.receiptsPath, "utf8") + read(t.deps.outcomesPath, "utf8");
  assert.ok(!stored.includes("secret-path") && !stored.includes("401"));
});

test("fetchFacts: the pool first, then its own base token", async () => {
  const seen: string[] = [];
  const cg = { pool: async (n: string, p: string) => { seen.push(`pool ${n} ${p}`); return pool; }, tokenInfo: async (n: string, t: string) => { seen.push(`info ${n} ${t}`); return info; } };
  const f = await fetchFacts(cg, "solana", POOL, () => AS_OF);
  assert.deepEqual(seen, [`pool solana ${POOL}`, `info solana ${BONK}`]);
  assert.equal(f.as_of_ms, AS_OF);
  await assert.rejects(fetchFacts({ ...cg, pool: async () => ({ data: {} }) }, "solana", POOL), /no base token/);
});

// ---------- the report card ----------

test("report card: decisions, refusals and cited figures per agent, never ranked by profit", () => {
  const ok = (metric: string) => ({ metric, claimed: 1, actual: 1, allowed: 0.1, ok: true, why: "ok" });
  const off = (metric: string) => ({ metric, claimed: 9, actual: 1, allowed: 0.1, ok: false, why: "off" });
  const base = { vault: "V1", network: "solana-devnet", model: "openai-compatible:m1", receipt_hash: "ab".repeat(32) };
  const rows = [
    { ...base, ts: "2026-12-02T10:00:00Z", decision: { action: "buy", amount_in: "1", reason: "a" }, grade: { checked: [ok("price_usd"), off("liquidity_usd")] }, outcome: { status: "traded" }, tx: "sig1" },
    { ...base, ts: "2026-12-02T11:00:00Z", decision: { action: "sell", amount_in: "9", reason: "b" }, grade: { checked: [] }, preview: { ok: false, code: "trade_cap" }, outcome: { status: "skipped" } },
    { ...base, ts: "2026-12-02T12:00:00Z", decision: { action: "hold", amount_in: "0", reason: "model_error:timeout" }, decision_error: "model_error:timeout", outcome: { status: "skipped" } },
    { ...base, ts: "2026-12-02T13:00:00Z", decision: { action: "hold", amount_in: "0", reason: "c" }, grade: { checked: [ok("price_usd")] }, outcome: { status: "skipped" } },
    { ...base, ts: "2026-12-02T14:00:00Z", decision: { action: "sell", amount_in: "1", reason: "d" }, local_refusal: "insufficient_balance", outcome: { status: "skipped" } },
    { ...base, ts: "2026-12-02T09:00:00Z", decision: { action: "buy", amount_in: "1", reason: "dry" }, outcome: { status: "dry_run" } },
    { ...base, model: "openai-compatible:m2", ts: "2026-12-02T10:30:00Z", decision: { action: "hold", amount_in: "0", reason: "e" }, outcome: { status: "skipped" } },
    "not a row", { vault: "V1" },
  ];
  const card = buildReportCard(rows, "2026-12-02T15:00:00Z");
  assert.equal(card.schema, "sledgit.report-card/1");
  assert.match(card.attribution, /CoinGecko/);
  assert.deepEqual(card.agents.map((a) => a.model), ["openai-compatible:m1", "openai-compatible:m2"], "by number of decisions");
  const a = card.agents[0];
  assert.deepEqual([a.decisions, a.trades, a.holds, a.refused, a.errors, a.failed], [5, 1, 1, 2, 1, 0], "the dry run is left out");
  assert.deepEqual(a.refusals, { trade_cap: 1, insufficient_balance: 1 });
  assert.deepEqual([a.claims_right, a.claims_total, a.grounded, a.graded, a.cited_nothing], [2, 3, 2 / 3, 3, 1]);
  assert.deepEqual(a.recent.map((d) => d.result), ["refused", "held", "error", "refused", "traded"], "newest first");
  assert.equal(a.recent[4].tx, "sig1");
  assert.ok(!("graded" in a.recent[0]));
  const b = card.agents[1];
  assert.deepEqual([b.grounded, b.graded, b.claims_total], [null, 0, 0], "an agent that was never graded has no score, not a perfect one");
  assert.ok(!JSON.stringify(card).includes("profit") && !JSON.stringify(card).includes("pnl"));
});

// ---------- a pair other than SOL against a stablecoin ----------

const WSOL_MINT = "So11111111111111111111111111111111111111112";

test("pair feed: figures and the reference price come from one CoinGecko read of the pair's own pool", async () => {
  let reads = 0, t = AS_OF;
  const cg = { pool: async () => { reads++; return pool; }, tokenInfo: async () => info };
  const feed = pairFeed(cg, "solana", POOL, BONK, WSOL_MINT, { now: () => t });
  const [f, p] = await Promise.all([feed.facts(), feed.price()]);
  assert.equal(reads, 1, "the tick asks for both; CoinGecko is read once");
  assert.deepEqual([f.symbol, f.quote_symbol, f.quote_token], ["Bonk", "SOL", WSOL_MINT]);
  assert.deepEqual([p.source, p.symbol, p.price], ["coingecko", "Bonk/SOL", pool.data.attributes.base_token_price_quote_token]);
  assert.ok(Number(p.price) > 0 && Number(p.price) < 1e-6, "BONK in SOL");
  t += 21_000;
  await feed.facts();
  assert.equal(reads, 2, "the next tick reads again");
});

test("pair feed: a pool for another pair is never shown under this pair's name", async () => {
  const cg = { pool: async () => pool, tokenInfo: async () => info };
  await assert.rejects(pairFeed(cg, "solana", POOL, WSOL_MINT, BONK).facts(), /not the vault's pair/, "base and quote the wrong way round");
  await assert.rejects(pairFeed(cg, "solana", POOL, BONK, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v").price(), /not the vault's pair/);
  let fail = true;
  const flaky = { pool: async () => { if (fail) throw new Error("CoinGecko 500 for x"); return pool; }, tokenInfo: async () => info };
  const feed = pairFeed(flaky, "solana", POOL, BONK, WSOL_MINT);
  await assert.rejects(feed.facts(), /500/);
  fail = false;
  assert.equal((await feed.facts()).pool, POOL, "a failed read is not kept");
  const noPrice = structuredClone(pool);
  noPrice.data.attributes.base_token_price_quote_token = null;
  await assert.rejects(pairFeed({ pool: async () => noPrice, tokenInfo: async () => info }, "solana", POOL, BONK, WSOL_MINT).price(), /no price/);
});

test("report card: a vault's model proof is shown only as its check found it", async () => {
  const { buildReportCard, modelProof } = await import("../src/coingecko/report.js");
  const row = (vault: string) => ({ vault, network: "solana-devnet", model: "nearai-tee:m", ts: "2026-12-03T00:00:00Z", receipt_hash: "aa", decision: { action: "hold", amount_in: "0", reason: "r" }, outcome: { status: "skipped" } });
  const pass = { vault: "V1", tee_pill: true, problems: [], decisions: [{ seq: 1, attested: true, failed: [] }, { seq: 2, attested: true, exempt: true, failed: [] }] };
  const fail = { vault: "V2", tee_pill: false, problems: [], decisions: [{ seq: 1, attested: false, failed: [{ name: "gateway: compose pinned", ok: false }] }] };
  const card = buildReportCard([row("V1"), row("V2"), row("V3")], "t", [pass, fail, null, { vault: "V3" }]);
  const by = Object.fromEntries(card.agents.map((a) => [a.vault, a.proof]));
  assert.deepEqual(by.V1, { proven: true, needed: 1, accepted: 1, failing: [] });
  assert.deepEqual(by.V2, { proven: false, needed: 1, accepted: 0, failing: ["gateway: compose pinned"] });
  assert.equal(by.V3, undefined);
  // A result that says "proven" while a decision failed is not believed.
  assert.equal(modelProof({ ...fail, tee_pill: true })!.proof.proven, false);
  assert.equal(modelProof({ vault: "V", tee_pill: true, decisions: [] })!.proof.proven, false);
});

// ---- allowed pools and trade confirmation
const SOL_MINT = "So11111111111111111111111111111111111111112", USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BONK_MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", PUMP_MINT = "pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn";
const poolRow = (address: string, base: string, quote: string, over: Record<string, unknown> = {}) => ({
  attributes: { address, name: "x", pool_created_at: "2025-01-01T00:00:00Z", reserve_in_usd: "500000", volume_usd: { h24: "90000" }, ...over },
  relationships: { base_token: { data: { id: `solana_${base}` } }, quote_token: { data: { id: `solana_${quote}` } } } });
const included = [[SOL_MINT, "SOL"], [USDC_MINT, "USDC"], [BONK_MINT, "Bonk"], [PUMP_MINT, "<img src=x>"]].map(([address, symbol]) => ({ id: `solana_${address}`, attributes: { address, symbol } }));

test("allowed pools: only pools a vault can hold are listed, and every dropped pool says why", async () => {
  const { buildAllowList, DEFAULT_RULES, CLASSIC_TOKEN_PROGRAM } = await import("../src/coingecko/allowlist.js");
  const P = (n: number) => `${"1".repeat(31)}${"ABCDEFGH"[n]}`;
  const page = { included, data: [
    poolRow(P(0), BONK_MINT, SOL_MINT),
    poolRow(P(1), SOL_MINT, USDC_MINT),
    poolRow(P(2), PUMP_MINT, SOL_MINT),
    poolRow(P(3), BONK_MINT, PUMP_MINT),
    poolRow(P(4), BONK_MINT, USDC_MINT, { reserve_in_usd: "10" }),
    poolRow("not an address", BONK_MINT, SOL_MINT),
    poolRow(P(0), BONK_MINT, SOL_MINT),
  ] };
  const asked: number[] = [];
  const cg = { pools: async (o: { page?: number }) => { asked.push(o.page ?? 1); return page; } };
  const program = async (m: string) => (m === PUMP_MINT ? "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" : CLASSIC_TOKEN_PROGRAM);
  const list = await buildAllowList(cg, program, DEFAULT_RULES, new Date("2026-12-03T00:00:00Z"));
  assert.deepEqual(asked, [1], "a short page is the last page");
  assert.deepEqual(list.pools.map((p) => [p.pool, p.base_symbol, p.money]), [[P(0), "Bonk", "SOL"]]);
  assert.deepEqual(list.dropped.map((d) => d.why).sort(), ["below_threshold", "both_sides_money", "malformed", "no_sol_or_usdc_side", "token_program"]);
  assert.ok(!JSON.stringify(list).includes("<img"), "a symbol that is not a plain ticker is not kept");
  assert.equal(list.attribution, "Data provided by CoinGecko");
});

test("allowed pools: the filter request carries only numbers and plain ids", async () => {
  const { CoinGecko } = await import("../src/coingecko/client.js");
  const urls: string[] = [];
  const cg = new CoinGecko("k", async (url) => { urls.push(url); return { status: 200, ok: true, json: async () => ({}) }; });
  await cg.pools({ network: "solana", dex: "orca", minReserveUsd: 100000.9, minVolume24hUsd: 5, minAgeHours: 720 });
  assert.match(urls[0], /megafilter\?networks=solana&dexes=orca&reserve_in_usd_min=100000&h24_volume_usd_min=5&pool_created_hour_min=720&checks=good_gt_score,on_coingecko/);
  assert.throws(() => cg.pools({ network: "solana&x=1", dex: "orca", minReserveUsd: 1, minVolume24hUsd: 1, minAgeHours: 1 }), /bad network/);
  assert.throws(() => cg.pools({ network: "solana", dex: "orca", minReserveUsd: NaN, minVolume24hUsd: 1, minAgeHours: 1 }), /bad filter/);
  assert.ok(!urls.join().includes("k&") && !urls.join().includes("=k"), "the key is never in a URL");
});

test("confirm: CoinGecko's record of a trade must match ours on tokens, amounts and sender", async () => {
  const { confirmTrade } = await import("../src/coingecko/confirm.js");
  const row = (over: Record<string, unknown> = {}) => ({ attributes: { tx_hash: "TX1", tx_from_address: "AGENT", from_token_address: USDC_MINT, to_token_address: SOL_MINT,
    from_token_amount: "1010.965052", to_token_amount: "15.652158281", volume_in_usd: "1012.81", block_timestamp: "2026-12-03T11:45:46Z", ...over } });
  const ours = { tx: "TX1", sender: "AGENT", token_in: USDC_MINT, token_out: SOL_MINT, amount_in: "1010.965052", amount_out: "15.652158281" };
  assert.deepEqual(confirmTrade(ours, { data: [row({ tx_hash: "OTHER" }), row()] }), { status: "confirmed", volume_usd: 1012.81, block_time: "2026-12-03T11:45:46Z" });
  assert.deepEqual(confirmTrade(ours, { data: [row({ tx_hash: "OTHER" })] }), { status: "not_listed", trades_seen: 1 });
  assert.equal(confirmTrade(ours, { data: [row({ to_token_amount: "15.0" })] }).status, "mismatch");
  assert.deepEqual(confirmTrade(ours, { data: [row({ tx_from_address: "SOMEONE" })] }), { status: "mismatch", field: "sender", theirs: "SOMEONE" });
  assert.deepEqual(confirmTrade({ ...ours, token_in: SOL_MINT, token_out: USDC_MINT }, { data: [row()] }).status, "mismatch");
  assert.deepEqual(confirmTrade(ours, "garbage"), { status: "not_listed", trades_seen: 0 });
});
