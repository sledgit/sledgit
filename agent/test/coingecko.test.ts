import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CoinGecko, CoinGeckoError, COINGECKO_API, type Fetch } from "../src/coingecko/client.js";
import { METRICS, poolFacts } from "../src/coingecko/facts.js";
import { checkClaim, grade, parseClaims, TOLERANCE } from "../src/coingecko/claims.js";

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
  assert.ok(Number.isNaN(parseClaims([{ metric: "price_usd", value: "1" }])[0].value), "a string is not a number");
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
