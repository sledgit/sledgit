import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ALLOW_SCHEMA, DEFAULT_RULES, USDC, WSOL, type AllowList } from "../src/coingecko/allowlist.js";
import { CoinGecko } from "../src/coingecko/client.js";
import { type Candle, deepestFall, holdBot, parseCandles, randomBot, ruleBot, simulate, START_USD, total, WARMUP } from "../src/trials/backtest.js";
import { CARD_SCHEMA, parseCard, rulesHash, type Card } from "../src/trials/card.js";
import { cachedTrials, candlesFor, fieldPools, trials } from "../src/trials/cli.js";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { align, board, MIN_HOURS, runTrials, type Field } from "../src/trials/trials.js";

const T0 = 1_780_000_000 - (1_780_000_000 % 3600);
/** Candles from closes: each opens at the last close. */
const candles = (closes: number[], volume: (i: number) => number = () => 1000): Candle[] =>
  closes.map((c, i) => { const o = i ? closes[i - 1] : c; return [T0 + i * 3600, o, Math.max(o, c), Math.min(o, c), c, volume(i)]; });
const FREE = { start_usd: START_USD, fee: 0, depth_usd: Infinity }, REAL = { start_usd: START_USD, fee: 0.003, depth_usd: 500_000 };
const card = (rules: Card["rules"], name = "Test", extra: Partial<Card> = {}): Card => ({ schema: CARD_SCHEMA, name, idea: "an idea", rules, ...extra });
const wave = (n: number, period: number, amp: number, drift = 0) => Array.from({ length: n }, (_, i) => 100 * (1 + amp * Math.sin((2 * Math.PI * i) / period)) * (1 + drift) ** i);
const field = (symbol: string, closes: number[], pool = symbol): Field => ({ pool, symbol, money: "USDC", depth_usd: 500_000, candles: candles(closes) });

test("a card is parsed strictly: unknown signals, missing hours and position signals on the buy side are refused", () => {
  const ok = { schema: CARD_SCHEMA, name: " Dip ", idea: "buy dips", engine: "some engine", rules: { stake: 1, buy_when: [{ signal: "change", hours: 24, op: "below", value: -8 }], sell_when: [{ signal: "gain", op: "above", value: 5 }] } };
  const c = parseCard(ok);
  assert.equal(c.name, "Dip");
  assert.equal(c.engine, "some engine");
  const bad = (patch: (o: typeof ok) => unknown, re: RegExp) => assert.throws(() => parseCard(patch(structuredClone(ok))), re);
  bad((o) => ({ ...o, schema: "x" }), /schema/);
  bad((o) => ({ ...o, idea: "" }), /name and an idea/);
  bad((o) => { o.rules.stake = 2; return o; }, /stake/);
  bad((o) => { (o.rules.buy_when[0] as { signal: string }).signal = "moon"; return o; }, /signal must be/);
  bad((o) => { (o.rules.buy_when[0] as { hours?: number }).hours = 500; return o; }, /hours/);
  bad((o) => { delete (o.rules.buy_when[0] as { hours?: number }).hours; return o; }, /hours/);
  bad((o) => { o.rules.buy_when = [{ signal: "gain", op: "above", value: 1 }] as never; return o; }, /only makes sense for selling/);
  bad((o) => { o.rules.sell_when = Array(5).fill(o.rules.sell_when[0]); return o; }, /at most 4/);
  bad((o) => { (o.rules.sell_when[0] as { value: unknown }).value = "5"; return o; }, /value must be a number/);
});

test("the same rules under another name are the same bot", () => {
  const r = { stake: 1, buy_when: [{ signal: "change" as const, hours: 4, op: "above" as const, value: 3 }], sell_when: [] };
  assert.equal(rulesHash(r), rulesHash(structuredClone(r)));
  assert.notEqual(rulesHash(r), rulesHash({ ...r, stake: 0.5 }));
  const fields = [field("A", wave(MIN_HOURS + 100, 48, 0.1)), field("B", wave(MIN_HOURS + 100, 30, 0.2))];
  const b = board([runTrials(card(r, "One"), fields), runTrials(card(r, "Two"), fields)]);
  assert.equal(b.length, 1);
});

test("CoinGecko's candles come back oldest first, without bad or repeated rows", () => {
  const json = { data: { attributes: { ohlcv_list: [[T0 + 7200, 3, 3, 3, 3, 9], [T0 + 3600, 2, 2, 2, 2, 9], [T0 + 3600, 2, 2, 2, 2, 9], [T0, 1, 1, 1, "1", 9], [T0 - 3600, 0, 1, 1, 1, 9], "x"] } } };
  assert.deepEqual(parseCandles(json).map((c) => c[0]), [T0 + 3600, T0 + 7200]);
  assert.deepEqual(parseCandles({}), []);
});

test("a decision at one hour's close is filled at the next hour's open, never at a price already gone", () => {
  // Flat at 100, one jump to 200 at hour 300, flat after. A bot that buys on the jump pays 200, not 100.
  const closes = Array.from({ length: 400 }, (_, i) => (i < 300 ? 100 : 200));
  const cs = candles(closes);
  const r = simulate(ruleBot({ stake: 1, buy_when: [{ signal: "change", hours: 1, op: "above", value: 50 }], sell_when: [] }, cs), 1, cs, FREE);
  assert.equal(r.buys, 1);
  assert.ok(Math.abs(r.equity[r.equity.length - 1] - START_USD) < 1e-9, "bought after the jump, so no gain");
});

test("holding tracks the price, less the cost of one buy", () => {
  const cs = candles(wave(600, 50, 0.1, 0.0005));
  const free = simulate(holdBot, 1, cs, FREE), real = simulate(holdBot, 1, cs, REAL);
  // Bought at the open of the second scored hour, which is the close of the first.
  assert.ok(Math.abs(total(free) - (cs[cs.length - 1][4] / cs[WARMUP][4] - 1)) < 1e-9);
  assert.equal(real.buys, 1);
  assert.ok(Math.abs(real.costs_usd - (START_USD * (0.003 + START_USD / 500_000))) < 1e-9);
  assert.ok(total(real) < total(free));
  assert.ok(deepestFall(free) < 0);
});

test("gain and held are measured from the buy; a stop sells everything", () => {
  const closes = Array.from({ length: 300 }, (_, i) => (i < 200 ? 100 : i < 210 ? 100 : 80));
  const cs = candles(closes);
  const rules = { stake: 0.5, buy_when: [], sell_when: [{ signal: "gain" as const, op: "below" as const, value: -10 }] };
  const r = simulate(ruleBot(rules, cs), rules.stake, cs, FREE);
  // Buys with half at the start, sells at 80 after the fall, then buys again with half of what is left.
  assert.ok(r.sells >= 1 && r.buys >= 2);
  const held = simulate(ruleBot({ stake: 1, buy_when: [], sell_when: [{ signal: "held", op: "above", value: 10 }] }, cs), 1, cs, FREE);
  assert.ok(held.sells > 5, "sells about every eleven hours");
});

test("a random bot is the same bot for the same seed and trades about as often as the card it shadows", () => {
  const cs = candles(wave(1500, 40, 0.15));
  const rules = { stake: 1, buy_when: [{ signal: "vs_average" as const, hours: 24, op: "below" as const, value: -5 }], sell_when: [{ signal: "vs_average" as const, hours: 24, op: "above" as const, value: 5 }] };
  const bot = simulate(ruleBot(rules, cs), 1, cs, REAL);
  const a = simulate(randomBot(bot, 7), 1, cs, REAL), b = simulate(randomBot(bot, 7), 1, cs, REAL), c = simulate(randomBot(bot, 8), 1, cs, REAL);
  assert.deepEqual(a.equity, b.equity);
  assert.notDeepEqual(a.equity, c.equity);
  assert.ok(bot.buys > 10 && a.buys > bot.buys / 3 && a.buys < bot.buys * 3);
});

test("the trials: a bot that buys low and sells high on a wave passes; one that churns loses to costs; one that never trades cannot be judged", () => {
  const n = MIN_HOURS + 900;
  const fields = [field("A", wave(n, 48, 0.12)), field("B", wave(n, 60, 0.15)), field("C", wave(n, 36, 0.10, -0.0001))];
  const swing = runTrials(card({ stake: 1, buy_when: [{ signal: "vs_average", hours: 48, op: "below", value: -6 }], sell_when: [{ signal: "vs_average", hours: 48, op: "above", value: 6 }] }, "Swing"), fields);
  assert.equal(swing.passed, swing.of, JSON.stringify(swing.events, null, 1));
  assert.ok(swing.bot_usd > swing.hold_usd);
  const churn = runTrials(card({ stake: 1, buy_when: [{ signal: "change", hours: 1, op: "above", value: -100 }], sell_when: [{ signal: "held", op: "above", value: 0 }] }, "Churn"), fields);
  assert.equal(churn.events.find((e) => e.id === "costs")!.pass, false);
  assert.match(churn.events.find((e) => e.id === "costs")!.why, /in costs/);
  const idle = runTrials(card({ stake: 1, buy_when: [{ signal: "change", hours: 1, op: "above", value: 900 }], sell_when: [] }, "Idle", { engine: "an engine", model: "a model" }), fields);
  assert.equal(idle.events.find((e) => e.id === "starts")!.pass, false);
  assert.equal(idle.events.find((e) => e.id === "luck")!.pass, false);
  assert.deepEqual(idle.claimed, { engine: "an engine", model: "a model" });
  assert.deepEqual(board([idle, churn, swing]).map((r) => r.name)[0], "Swing");
  // Same card, same candles: the same result, down to the random bots.
  assert.deepEqual(runTrials(card({ stake: 1, buy_when: [{ signal: "vs_average", hours: 48, op: "below", value: -6 }], sell_when: [{ signal: "vs_average", hours: 48, op: "above", value: 6 }] }, "Swing"), fields), swing);
  assert.equal(swing.tokens[0].candles_sha256.length, 64);
});

test("tokens are replayed over the days they all cover; one with too little history sits out", () => {
  const long = field("LONG", wave(MIN_HOURS + 500, 48, 0.1)), short = field("SHORT", wave(MIN_HOURS + 100, 48, 0.1));
  short.candles = short.candles.map((c, i) => [long.candles[400 + i][0], c[1], c[2], c[3], c[4], c[5]]);
  const tiny = field("TINY", wave(50, 10, 0.1));
  const a = align([long, short, tiny]);
  assert.deepEqual(a.map((f) => f.symbol), ["LONG", "SHORT"]);
  assert.equal(a[0].candles[0][0], short.candles[0][0]);
  assert.throws(() => runTrials(card({ stake: 1, buy_when: [], sell_when: [] }), [tiny]), /no token has/);
});

test("candles: the key rides in a header, history is paged back once, and later runs fetch only the new hours", async () => {
  const calls: { limit: number; before?: number }[] = [];
  const POOL = "5zpyutJu9ee6jFymDGoK7F6S5Kczqtc9FomP3ueKuyA9";
  let now = (T0 + 3000 * 3600 + 1800) * 1000;
  // A pool with a candle every hour since T0; the hour containing `now` is still open and is returned too.
  const cg = new CoinGecko("test-key", async (url, init) => {
    assert.ok(!url.includes("test-key"), "the key is never in a URL");
    assert.equal(init.headers["x-cg-pro-api-key"], "test-key");
    assert.match(url, /\/onchain\/networks\/solana\/pools\/5zpy\w+\/ohlcv\/hour\?aggregate=1&limit=\d+&currency=usd&token=base(&before_timestamp=\d+)?$/);
    const q = new URL(url).searchParams, limit = Number(q.get("limit")), before = q.has("before_timestamp") ? Number(q.get("before_timestamp")) : undefined;
    calls.push({ limit, before });
    const top = before === undefined ? Math.floor(now / 1000 / 3600) * 3600 : before - 3600;
    const rows = Array.from({ length: limit }, (_, i) => [top - i * 3600, 1, 1, 1, 1, 5]).filter((r) => r[0] >= T0);
    return { status: 200, ok: true, json: async () => ({ data: { attributes: { ohlcv_list: rows } } }) };
  });
  const dir = mkdtempSync(join(tmpdir(), "trials-"));
  const hourly = (cs: Candle[]) => cs.every((c, i) => i === 0 || c[0] - cs[i - 1][0] === 3600);

  const first = await candlesFor(cg, "solana", POOL, 1500, dir, now);
  assert.equal(first.length, 1500);
  assert.equal(calls.length, 2, "two pages of 1000 for 1500 hours");
  assert.equal(first[first.length - 1][0], T0 + 2999 * 3600, "the hour still open is left out");
  assert.ok(hourly(first));

  assert.deepEqual(await candlesFor(cg, "solana", POOL, 1500, dir, now + 60_000), first);
  assert.equal(calls.length, 2, "inside the hour nothing is fetched");
  // Saved at :30; 40 minutes later a new hour has finished, so its candle is fetched although the cache is under an hour old.
  const next = await candlesFor(cg, "solana", POOL, 1500, dir, now + 40 * 60_000);
  assert.equal(calls.length, 3, "a new finished hour is fetched");
  assert.equal(next[next.length - 1][0], T0 + 3000 * 3600);
  now += 40 * 60_000;

  now += 5 * 3600_000;
  const later = await candlesFor(cg, "solana", POOL, 1500, dir, now);
  assert.equal(calls.length, 4, "five hours later: one small call");
  assert.ok(calls[3].limit <= 7 && calls[3].before === undefined);
  assert.equal(later[later.length - 1][0], T0 + 3005 * 3600);
  assert.ok(hourly(later) && later.length === 1500);

  now += 3600_000;
  const more = await candlesFor(cg, "solana", POOL, 2500, dir, now);
  assert.equal(more.length, 2500);
  assert.ok(hourly(more));
  assert.deepEqual(calls.slice(4).map((c) => c.before !== undefined), [false, true], "one call for the new hour, one for the older history, none for the overlap");

  now += 3600_000;
  now += 25 * 3600_000;
  const before = calls.length;
  await candlesFor(cg, "solana", POOL, 2500, dir, now);
  assert.ok(calls.length - before >= 3 && calls.slice(before).every((c, i) => i === 0 || c.before !== undefined), "after a day the whole window is fetched again");
  const everything = await candlesFor(cg, "solana", POOL, 4000, dir, now);
  assert.equal(everything[0][0], T0, "a pool younger than the hours asked for gives all it has");
  const n = calls.length;
  now += 2 * 3600_000;
  await candlesFor(cg, "solana", POOL, 4000, dir, now);
  assert.equal(calls.length, n + 1, "and is not asked for older history again");

  assert.deepEqual(await candlesFor(undefined, "solana", POOL, 1500, dir, now + 9e9), (await candlesFor(undefined, "solana", POOL, 4000, dir, now)).slice(-1500), "without a key the cache still replays");
  await assert.rejects(candlesFor(undefined, "solana", "So11111111111111111111111111111111111111112", 1500, dir, now), /no candles cached/);
  assert.throws(() => cg.ohlcv("solana", "not an address"), /bad address/);
});

test("the field is one pool per token, the deepest, and never a money-against-money pool", () => {
  const p = (pool: string, base: string, quote: string, reserve: number) => ({ pool, base, quote, base_symbol: base.slice(0, 3), quote_symbol: quote === WSOL ? "SOL" : "USDC", reserve_usd: reserve, volume_24h_usd: 1, created_at: "2026-01-01T00:00:00Z", money: (quote === WSOL ? "SOL" : "USDC") as "SOL" | "USDC" });
  const allow: AllowList = { schema: ALLOW_SCHEMA, generated_at: "2026-12-05T00:00:00Z", attribution: "Data provided by CoinGecko", rules: DEFAULT_RULES, dropped: [],
    pools: [p("p1", "TOKA", WSOL, 100), p("p2", "TOKA", USDC, 300), p("p3", "TOKB", USDC, 50), p("p4", USDC, "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", 900), p("p5", WSOL, USDC, 900)] };
  assert.deepEqual(fieldPools(allow).map((x) => x.pool), ["p2", "p3"]);
});

test("a day's result is worked out once per set of rules, and reused under any name", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trials-results-"));
  const fields = [field("A", wave(MIN_HOURS + 300, 48, 0.12)), field("B", wave(MIN_HOURS + 300, 60, 0.15))];
  const rules = { stake: 1, buy_when: [{ signal: "vs_average" as const, hours: 48, op: "below" as const, value: -6 }], sell_when: [{ signal: "vs_average" as const, hours: 48, op: "above" as const, value: 6 }] };
  const stats = { candle_calls: 0, pools: 0, results_reused: 0, results_run: 0 };
  const a = cachedTrials(card(rules, "First"), fields, dir, stats);
  const b = cachedTrials(card(rules, "Copy", { engine: "an engine" }), fields, dir, stats);
  assert.deepEqual([stats.results_run, stats.results_reused], [1, 1]);
  assert.deepEqual({ ...b, name: "First", claimed: {} }, a);
  assert.equal(b.name, "Copy");
  assert.deepEqual(b.claimed, { engine: "an engine" });
  // Other rules, or a field one hour longer, is a different result.
  cachedTrials(card({ ...rules, stake: 0.5 }, "Half"), fields, dir, stats);
  cachedTrials(card(rules, "First"), [fields[0], field("B", wave(MIN_HOURS + 301, 60, 0.15))], dir, stats);
  assert.deepEqual([stats.results_run, stats.results_reused], [3, 1]);
});

test("the command: one field a day ending at 00:00 UTC; a second run the same day calls CoinGecko for nothing and reuses every result", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trials-cli-"));
  const POOL = "5zpyutJu9ee6jFymDGoK7F6S5Kczqtc9FomP3ueKuyA9", TOKEN = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
  const allow: AllowList = { schema: ALLOW_SCHEMA, generated_at: "2026-12-05T00:00:00Z", attribution: "Data provided by CoinGecko", rules: DEFAULT_RULES, dropped: [],
    pools: [{ pool: POOL, base: TOKEN, quote: USDC, base_symbol: "TOK", quote_symbol: "USDC", reserve_usd: 800_000, volume_24h_usd: 90_000, created_at: "2026-01-01T00:00:00Z", money: "USDC" }] };
  writeFileSync(join(dir, "allow.json"), JSON.stringify(allow));
  mkdirSync(join(dir, "cards"));
  writeFileSync(join(dir, "cards", "a.json"), JSON.stringify(card({ stake: 1, buy_when: [], sell_when: [] }, "Holder")));
  mkdirSync(join(dir, "entries"));
  writeFileSync(join(dir, "entries", "b.json"), JSON.stringify(card({ stake: 1, buy_when: [{ signal: "vs_average", hours: 48, op: "below", value: -6 }], sell_when: [{ signal: "vs_average", hours: 48, op: "above", value: 6 }] }, "Swing")));
  const day = Math.floor((T0 + 4000 * 3600) / 86_400) * 86_400;
  let now = (day + 5 * 3600 + 600) * 1000, calls = 0;
  const cg = { ohlcv: async (_n: string, _p: string, o: { limit?: number; before?: number } = {}) => {
    calls++;
    const top = o.before === undefined ? Math.floor(now / 1000 / 3600) * 3600 : o.before - 3600;
    return { data: { attributes: { ohlcv_list: Array.from({ length: o.limit ?? 1000 }, (_, i) => { const t = top - i * 3600, c = 100 * (1 + 0.12 * Math.sin((2 * Math.PI * (t / 3600)) / 48)); return [t, c, c, c, c, 1000]; }) } } };
  } };
  const run = async () => { const out: string[] = []; assert.equal(await trials(["--cards", join(dir, "cards"), "--cards", join(dir, "entries"), "--allow", join(dir, "allow.json"), "--hours", "900", "--cache", join(dir, "cache"), "--out", join(dir, "board.json")], {}, { log: (s) => out.push(s), now: () => now, cg }), 0); return out; };
  const first = await run();
  assert.ok(calls > 0);
  assert.match(first.join("\n"), /Results reused: 0, worked out: 2\./);
  const b1 = JSON.parse(readFileSync(join(dir, "board.json"), "utf8"));
  assert.equal(b1.field_until, new Date(day * 1000).toISOString());
  assert.equal(b1.results[0].window.to, new Date((day - 3600) * 1000).toISOString(), "the last hour replayed is the one before midnight");
  const n = calls;
  now += 20 * 60_000;
  assert.match((await run()).join("\n"), /CoinGecko calls: 0\. Results reused: 2, worked out: 0\./);
  assert.equal(calls, n);
  now += 6 * 3600_000;
  assert.match((await run()).join("\n"), /CoinGecko calls: 1\. Results reused: 2, worked out: 0\./, "later the same day: new candles are fetched, the day's results stand");
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "board.json"), "utf8")).results, b1.results);
  assert.equal(readFileSync(join(dir, "cache", "stats.jsonl"), "utf8").trim().split("\n").length, 3);
  assert.equal(await trials([], {}, { log: () => {} }), 2);
});

test("live: an hour's decisions are recorded on the card's vault before they are kept, once per hour, and the live result starts at the hour it went live", async () => {
  const { decideAt, liveHash, liveResult, liveRound } = await import("../src/trials/live.js");
  const dir = mkdtempSync(join(tmpdir(), "trials-live-"));
  const n = 900, since = T0 + 700 * 3600;
  const all = [field("A", wave(n, 48, 0.12)), field("B", wave(n, 60, 0.15))];
  const upTo = (k: number) => all.map((f) => ({ ...f, candles: f.candles.slice(0, k) }));
  const c = card({ stake: 1, buy_when: [{ signal: "vs_average", hours: 48, op: "below", value: -6 }], sell_when: [{ signal: "vs_average", hours: 48, op: "above", value: 6 }] }, "Swing");
  const entry = { vault: "Vau1t11111111111111111111111111111111111111", since: new Date(since * 1000).toISOString() };
  const sent: { vault: string; hash: string; note: string }[] = [];
  let ok = true;
  const record = async (vault: string, hash: string, note: string) => { sent.push({ vault, hash, note }); return { tx: `tx${sent.length}`, ok, events: [], outcome: "skipped" as const, ...(ok ? {} : { failure: "frozen" }) }; };

  // Before it went live there is nothing to record.
  const early = await liveRound(c, entry, upTo(650), dir, record as never);
  assert.equal(sent.length, 0);
  assert.equal(early.recorded, 0);

  const first = await liveRound(c, entry, upTo(710), dir, record as never);
  assert.equal(sent.length, 1);
  assert.match(sent[0].note, /^card:\d+b\d+s$/);
  const hour = new Date(all[0].candles[709][0] * 1000).toISOString();
  assert.equal(sent[0].hash, liveHash(first.rules_sha256, hour, decideAt(c, upTo(710), since, all[0].candles[709][0])));
  assert.equal(first.recorded, 1);
  assert.equal(first.last!.tx, "tx1");
  assert.match(first.last!.url, /explorer\.solana\.com\/tx\/tx1\?cluster=devnet/);

  await liveRound(c, entry, upTo(710), dir, record as never);
  assert.equal(sent.length, 1, "the same hour is not recorded twice");

  ok = false;
  const refused = await liveRound(c, entry, upTo(711), dir, record as never);
  assert.equal(sent.length, 2);
  assert.equal(refused.recorded, 1, "a record the chain did not accept is not kept");
  ok = true;
  const later = await liveRound(c, entry, upTo(900), dir, record as never);
  assert.equal(later.recorded, 2);
  assert.equal(later.hours, 200, "200 hours since it went live");

  // A decision uses only candles up to its hour: later candles do not change it.
  assert.deepEqual(decideAt(c, upTo(900), since, all[0].candles[709][0]), decideAt(c, upTo(710), since, all[0].candles[709][0]));
  // The live result is the replay started at the live hour, not the whole history.
  const r = liveResult(c, upTo(900), since);
  assert.ok(r.trades > 0 && r.trades < 30);
  assert.equal(liveResult(c, upTo(650), since).hours, 0);
  const acts = decideAt(c, upTo(900), since, all[0].candles[899][0]).map((d) => d.action);
  assert.ok(acts.every((a) => ["buy", "sell", "wait", "keep"].includes(a)) && acts.length === 2);
});

test("the built-in SHA-256 matches Node's, for short, long and non-ASCII text", async () => {
  const { sha256Hex } = await import("../src/trials/sha256.js");
  const { createHash } = await import("node:crypto");
  for (const x of ["", "abc", "a".repeat(55), "a".repeat(56), "a".repeat(64), "Fūin ドラゴン 🐉", JSON.stringify(candles(wave(3000, 48, 0.1)))])
    assert.equal(sha256Hex(x), createHash("sha256").update(x).digest("hex"));
});

test("the menu: every bot it can build parses, has its own fingerprint, and includes the example bots it can express", async () => {
  const { allMenuCards, menuCard, BUY_MENU, SELL_MENU } = await import("../src/trials/menu.js");
  const cards = allMenuCards();
  const per = SELL_MENU.reduce((n, o) => n * (o.steps.length + 1), 1);
  assert.equal(cards.length, BUY_MENU.reduce((n, o) => n + o.steps.length, 0) * per);
  const shas = new Set(cards.map((c) => rulesHash(c.rules)));
  assert.equal(shas.size, cards.length);
  for (const c of cards) assert.deepEqual(parseCard(JSON.parse(JSON.stringify(c))).rules, c.rules);
  const dip = parseCard(JSON.parse(readFileSync(new URL("../cards/dip-buyer.json", import.meta.url), "utf8")));
  const hold = parseCard(JSON.parse(readFileSync(new URL("../cards/holder.json", import.meta.url), "utf8")));
  assert.ok(shas.has(rulesHash(dip.rules)) && shas.has(rulesHash(hold.rules)));
  assert.equal(rulesHash(menuCard({ buy: "dip", buyStep: 8, sell: { win: 6, stop: 10, time: 72 } }).rules), rulesHash(dip.rules));
  assert.throws(() => menuCard({ buy: "dip", buyStep: 9, sell: {} }), /not on the menu/);
  assert.throws(() => menuCard({ buy: "dip", buyStep: 8, sell: { win: 7 } }), /not on the menu/);
});

test("the menu file holds results only, never prices", async () => {
  const { buildMenu } = await import("../src/trials/cli.js");
  const { menuCard } = await import("../src/trials/menu.js");
  const fields = [field("A", wave(MIN_HOURS + 300, 48, 0.12)), field("B", wave(MIN_HOURS + 300, 60, 0.15))];
  const cards = [menuCard({ buy: "cheap", buyStep: 6, sell: { win: 6 } }), menuCard({ buy: "now", buyStep: 0, sell: {} })];
  const m = buildMenu(cards, fields, undefined, { candle_calls: 0, pools: 0, results_reused: 0, results_run: 0 }, "2026-12-05T00:00:00.000Z");
  assert.equal(Object.keys(m.results).length, 2);
  const e = m.results[rulesHash(cards[0].rules)];
  assert.equal(e.pass.length, 6);
  assert.equal(m.events.length, 6);
  assert.equal(e.passed, [...e.pass].filter((x) => x === "1").length);
  const text = JSON.stringify(m);
  assert.ok(!text.includes("candles") && !text.includes(String(fields[0].candles[10][4])), "no candle or price is in the file");
});
