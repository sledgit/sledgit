import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { ALLOW_SCHEMA, DEFAULT_RULES, USDC, type AllowList } from "../src/coingecko/allowlist.js";
import { CARD_SCHEMA, rulesHash } from "../src/trials/card.js";
import { menuCard } from "../src/trials/menu.js";
import { cleanEntry, cleanEvent, LIMITS, makeServer } from "../src/server/web.js";
import { round, summarise, WORKER, type WorkerDeps } from "../src/server/worker.js";
import { askPrompt, designPrompt, marketFacts, parseAsk } from "../src/server/ask.js";
import { answerAsks, designBots } from "../src/server/aibots.js";
import type { Model } from "../src/models.js";
import { readPlain } from "../src/server/worker.js";
import type { Field } from "../src/trials/trials.js";

const ORIGIN = "https://sledgit.example";
const servers: ReturnType<typeof makeServer>[] = [];
after(() => { for (const s of servers) s.close(); });
async function web(now = () => Date.parse("2026-12-05T10:00:00Z"), dir = mkdtempSync(join(tmpdir(), "sg-web-")), asks = true) {
  mkdirSync(join(dir, "public"), { recursive: true });
  const s = makeServer({ dir, origins: [ORIGIN], now, asks });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  const call = (path: string, init: RequestInit & { ip?: string } = {}) => fetch(base + path, { ...init, headers: { "x-real-ip": init.ip ?? "203.0.113.7", ...(init.headers as Record<string, string>) } });
  const enter = (body: unknown, o: { origin?: string; ip?: string; type?: string } = {}) => call("/trials/enter", { method: "POST", ip: o.ip, body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { origin: o.origin ?? ORIGIN, "content-type": o.type ?? "application/json" } });
  return { dir, call, enter, port: (s.address() as AddressInfo).port };
}
const CHOICE = { buy: "dip", buyStep: 8, sell: { win: 6, stop: 10, time: null } };

test("web: only the published files are served; nothing else in the folder can be reached", async () => {
  const { dir, call } = await web();
  assert.equal((await call("/trials/board.json")).status, 503);
  writeFileSync(join(dir, "public", "board.json"), '{"results":[]}');
  mkdirSync(join(dir, "state")); writeFileSync(join(dir, "state", "secret.json"), '{"k":1}');
  const r = await call("/trials/board.json", { headers: { origin: ORIGIN } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("access-control-allow-origin"), ORIGIN);
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.equal((await call("/trials/board.json", { headers: { origin: "https://evil.example" } })).headers.get("access-control-allow-origin"), null);
  for (const p of ["/trials/../state/secret.json", "/trials/%2e%2e/state/secret.json", "/state/secret.json", "/trials/secret.json", "/trials/board.json/..", "//trials/board.json", "/queue", "/logs/"])
    assert.equal((await call(p)).status, 404, p);
  assert.equal((await call("/trials/board.json", { method: "PUT" })).status, 405);
  assert.equal((await call("/trials/board.json", { method: "DELETE" })).status, 405);
  // the helper's clock is fixed, so give the file a time one minute before it
  const at = Date.parse("2026-12-05T09:59:00Z") / 1000; utimesSync(join(dir, "public", "board.json"), at, at);
  const h = await (await call("/health")).json() as { ok: boolean; board_age_s: number };
  assert.ok(h.ok); assert.equal(h.board_age_s, 60);
});

test("web: a visitor event is rebuilt field by field, scrubbed, dated by the server and stored without the sender", async () => {
  const { dir, call } = await web();
  const post = (b: unknown, ip?: string, origin = ORIGIN) => call("/log", { method: "POST", body: typeof b === "string" ? b : JSON.stringify(b), ip, headers: { origin } });
  const ok = await post({ e: "wallet_error", p: "/vault/manage/", day: "1999-01-01", extra: "x", d: { via: "Wallet", why: "alice.near said no to 8wpeCZi5C5TaGSaGuD7aXW29mFhdGta1bB83hWZe66dH", wallet: "alice.near", n: 3, "bad key": "x", nested: { a: 1 } } });
  assert.equal(ok.status, 204);
  for (const bad of [{ e: "drop_tables", p: "/" }, { e: "view", p: "https://evil" }, { e: "view", p: "/a b" }, "not json", [], { e: "view" }, "x".repeat(LIMITS.body + 10)])
    assert.equal((await post(bad)).status, 204, "a bad event gets the same answer");
  const file = join(dir, "logs", "events-2026-12-05.jsonl");
  const lines = readFileSync(file, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), { e: "wallet_error", p: "/vault/manage/", d: { via: "Wallet", why: "<account> said no to <key>", n: 3 }, day: "2026-12-05" });
  assert.ok(!readFileSync(file, "utf8").includes("203.0.113"), "no address is written");
  // One place can send 60 a minute; the rest are dropped quietly. Another place is not affected.
  for (let i = 0; i < LIMITS.logPerIpMin + 20; i++) await post({ e: "view", p: "/trials/" }, "198.51.100.9");
  await post({ e: "view", p: "/" }, "198.51.100.10");
  const all = readFileSync(file, "utf8").trim().split("\n");
  assert.equal(all.filter((l) => l.includes('"/trials/"')).length, LIMITS.logPerIpMin);
  assert.equal(all.length, 1 + LIMITS.logPerIpMin + 1);
  // Another site's page cannot add to the log.
  assert.equal((await post({ e: "view", p: "/other-site/" }, "198.51.100.11", "https://evil.example")).status, 204);
  assert.ok(!readFileSync(file, "utf8").includes("other-site"));
  assert.equal(cleanEvent({ e: "view", p: "/", d: { why: "line1\nline2\u0000" } }, "d"), '{"e":"view","p":"/","d":{"why":"line1 line2 "},"day":"d"}');
});

test("web: an entry is a name and a menu choice; anything else is refused and nothing about the sender is kept", async () => {
  const { dir, enter } = await web();
  assert.equal((await enter({ name: "My Bot", choice: CHOICE }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await enter({ name: "My Bot", choice: CHOICE }, { type: "text/plain" })).status, 415);
  for (const bad of [
    { name: "x", choice: CHOICE }, { name: "<script>alert(1)</script>", choice: CHOICE }, { name: "My  Bot", choice: CHOICE }, { name: " Bot", choice: CHOICE },
    { name: "Join t.me scam", choice: CHOICE }, { name: "Sledgit Official", choice: CHOICE }, { name: "F u c k", choice: CHOICE },
    { name: "Sh1t Bot", choice: CHOICE }, { name: "H1tler Youth", choice: CHOICE }, { name: "0fficial Sl3dgit", choice: CHOICE }, { name: "Adm1n Supp0rt", choice: CHOICE }, { name: "Te1egram ScamBot", choice: CHOICE },
    { name: "My Bot", choice: { ...CHOICE, buyStep: 9 } }, { name: "My Bot", choice: { ...CHOICE, buy: "__proto__" } }, { name: "My Bot", choice: { buy: "dip", buyStep: 8, sell: { win: 7 } } },
    { name: "My Bot" }, { name: "My Bot", choice: "dip" }, { name: 5, choice: CHOICE }, [], "nope", "x".repeat(LIMITS.body + 100),
  ].entries()) assert.equal((await enter(bad[1], { ip: `192.0.2.${bad[0] + 1}` })).status, 400, JSON.stringify(bad[1]).slice(0, 60));
  // Every attempt counts, whatever its answer: one place gets 20 a minute.
  for (let i = 0; i < LIMITS.enterTriesPerIpMin; i++) await enter({ name: "x", choice: CHOICE }, { ip: "192.0.2.200" });
  assert.equal((await enter({ name: "Fine Name", choice: CHOICE }, { ip: "192.0.2.200" })).status, 429);
  assert.deepEqual(readdirSync(join(dir, "queue")), []);

  const r = await enter({ name: "My Bot", choice: CHOICE, idea: "ignored", builder: "ignored", rules: { stake: 1 } });
  assert.equal(r.status, 202);
  const { sha } = await r.json() as { sha: string };
  assert.equal(sha, rulesHash(menuCard(CHOICE).rules));
  const saved = readFileSync(join(dir, "queue", `${sha}.json`), "utf8");
  assert.deepEqual(JSON.parse(saved), { name: "My Bot", choice: CHOICE, day: "2026-12-05" });
  assert.ok(!saved.includes("203.0.113"));
  assert.equal((await enter({ name: "Other Name", choice: CHOICE }, { ip: "198.51.100.1" })).status, 409, "the same rules under another name");
  // Already on the board: refused even after the queue has been emptied.
  writeFileSync(join(dir, "public", "entries.json"), JSON.stringify({ [rulesHash(menuCard({ ...CHOICE, buyStep: 4 }).rules)]: { name: "Old" } }));
  assert.equal((await enter({ name: "Again", choice: { ...CHOICE, buyStep: 4 } }, { ip: "198.51.100.2" })).status, 409);
  // A name already on the board, in any case or spacing, is refused before it uses one of the sender's tries.
  assert.equal((await enter({ name: "o l d", choice: { ...CHOICE, buy: "cheap", buyStep: 3 } }, { ip: "198.51.100.2" })).status, 400);
  // Three a day from one place.
  const steps = [12, 20];
  for (const s of steps) assert.equal((await enter({ name: `Bot ${s}`, choice: { ...CHOICE, buyStep: s } })).status, 202);
  assert.equal((await enter({ name: "One More", choice: { ...CHOICE, buy: "rise", buyStep: 2 } })).status, 429);
  assert.equal((await enter({ name: "One More", choice: { ...CHOICE, buy: "rise", buyStep: 2 } }, { ip: "198.51.100.3" })).status, 202);
  assert.deepEqual(cleanEntry({ name: "Ok Bot", choice: { buy: "now", buyStep: 0, sell: {} } }).hasOwnProperty("sha"), true);
});

// --- the worker ---
const T0 = 1_780_000_000 - (1_780_000_000 % 3600);
const POOL = "5zpyutJu9ee6jFymDGoK7F6S5Kczqtc9FomP3ueKuyA9", TOKEN = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const allow: AllowList = { schema: ALLOW_SCHEMA, generated_at: "2026-12-05T00:00:00Z", attribution: "x", rules: DEFAULT_RULES, dropped: [],
  pools: [{ pool: POOL, base: TOKEN, quote: USDC, base_symbol: "TOK", quote_symbol: "USDC", reserve_usd: 800_000, volume_24h_usd: 90_000, created_at: "2026-01-01T00:00:00Z", money: "USDC" }] };
function worker(over: Partial<WorkerDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sg-worker-"));
  for (const d of ["queue", "logs", "cards", "state"]) mkdirSync(join(dir, d));
  const holder = { schema: CARD_SCHEMA, name: "The Holder", idea: "Buy and hold.", rules: { stake: 1, buy_when: [], sell_when: [] } };
  writeFileSync(join(dir, "cards", "holder.json"), JSON.stringify(holder));
  writeFileSync(join(dir, "state", "vaults.json"), JSON.stringify({ [rulesHash(holder.rules)]: { vault: "SeedVau1t", since: new Date((T0 + 2500 * 3600) * 1000).toISOString() } }));
  const state = { now: (T0 + 2600 * 3600 + 600) * 1000, calls: 0, made: [] as number[], recorded: [] as { vault: string; note: string }[], sol: 5, log: [] as string[] };
  const deps = (more: Partial<WorkerDeps> = {}): WorkerDeps => ({
    dir, cards: join(dir, "cards"), allow, now: state.now, log: (s) => state.log.push(s),
    cg: { ohlcv: async (_n, _p, o = {}) => {
      state.calls++;
      const top = o.before === undefined ? Math.floor(state.now / 1000 / 3600) * 3600 : o.before - 3600;
      return { data: { attributes: { ohlcv_list: Array.from({ length: o.limit ?? 1000 }, (_, i) => { const t = top - i * 3600, c = 100 * (1 + 0.12 * Math.sin((2 * Math.PI * (t / 3600)) / 48)); return [t, c, c, c, c, 1000]; }) } } };
    } },
    makeVault: async (id) => { state.made.push(id); return `Vault${id}`; },
    record: async (vault, _h, note) => { state.recorded.push({ vault, note }); return { tx: `tx${state.recorded.length}`, ok: true, events: [], outcome: "skipped" as never }; },
    ownerSol: async () => state.sol,
    menuCards: [menuCard(CHOICE, "Menu"), menuCard({ buy: "now", buyStep: 0, sell: {} }, "Menu")],
    ...over, ...more,
  });
  const queue = (name: string, choice: typeof CHOICE, file?: string) => {
    const sha = rulesHash(menuCard(choice).rules);
    writeFileSync(join(dir, "queue", `${file ?? sha}.json`), JSON.stringify({ name, choice, day: "2026-12-05" }));
    return sha;
  };
  return { dir, state, deps, queue };
}

test("worker: a queued entry is checked again, gets a vault and joins the board; a tampered one is dropped", async () => {
  const w = worker();
  const sha = w.queue("Queue Bot", CHOICE);
  w.queue("Liar", { ...CHOICE, buyStep: 12 }, "f".repeat(64));            // file name does not match its rules
  writeFileSync(join(w.dir, "queue", `${"e".repeat(64)}.json`), '{"name":"<img src=x>","choice":{}}');
  writeFileSync(join(w.dir, "queue", "notes.txt"), "ignored");
  const r = await round(w.deps());
  assert.equal(r.admitted, 1);
  assert.deepEqual(w.state.made, [WORKER.firstVaultId]);
  assert.deepEqual(readdirSync(join(w.dir, "queue")), ["notes.txt"]);
  const board = JSON.parse(readFileSync(join(w.dir, "public", "board.json"), "utf8"));
  assert.deepEqual(board.results.map((x: { name: string }) => x.name).sort(), ["Queue Bot", "The Holder"]);
  const entered = board.results.find((x: { name: string }) => x.name === "Queue Bot");
  assert.equal(entered.rules_sha256, sha);
  assert.deepEqual(entered.claimed, {}, "an entrant supplies a name and nothing else");
  assert.deepEqual(JSON.parse(readFileSync(join(w.dir, "public", "entries.json"), "utf8"))[sha].vault, `Vault${WORKER.firstVaultId}`);
  assert.deepEqual(Object.values(JSON.parse(readFileSync(join(w.dir, "public", "entries.json"), "utf8"))).map((x) => (x as { name: string }).name).sort(), ["Queue Bot", "The Holder"], "example bots are listed too, so they cannot be entered again");
  // Both bots recorded this hour, each on its own vault.
  assert.deepEqual(w.state.recorded.map((x) => x.vault).sort(), ["SeedVau1t", `Vault${WORKER.firstVaultId}`]);
  const live = JSON.parse(readFileSync(join(w.dir, "public", "live.json"), "utf8"));
  assert.equal(live.cards.length, 2);
  // Published files hold results, never prices.
  for (const f of readdirSync(join(w.dir, "public"))) { const t = readFileSync(join(w.dir, "public", f), "utf8"); assert.ok(!t.includes('"candles"') && !t.includes("ohlcv"), f); }
  assert.equal(Object.keys(JSON.parse(readFileSync(join(w.dir, "public", "menu.json"), "utf8")).results).length, 2);

  // The same hour again: nothing is recorded twice, the menu is not rebuilt, and no candle is fetched again.
  const calls = w.state.calls, n = w.state.recorded.length;
  w.state.log.length = 0;
  await round(w.deps());
  assert.equal(w.state.recorded.length, n);
  assert.equal(w.state.calls, calls);
  assert.ok(!w.state.log.some((l) => /menu rebuilt/.test(l)));
  assert.ok(existsSync(join(w.dir, "state", "last-round.json")));
});

test("worker: no vault is created when the owner key is low, and a failed vault keeps the entry queued under a new id next time", async () => {
  const w = worker();
  w.queue("Queue Bot", CHOICE);
  w.state.sol = 0.05;
  assert.equal((await round(w.deps())).admitted, 0);
  assert.deepEqual(w.state.made, []);
  assert.equal(readdirSync(join(w.dir, "queue")).length, 1);
  assert.ok(w.state.log.some((l) => /topped up/.test(l)));

  w.state.sol = 5;
  let fail = true;
  const makeVault = async (id: number) => { w.state.made.push(id); if (fail) throw new Error("rpc down\nstack"); return `Vault${id}`; };
  assert.equal((await round(w.deps({ makeVault }))).admitted, 0);
  assert.equal(readdirSync(join(w.dir, "queue")).length, 1);
  fail = false;
  assert.equal((await round(w.deps({ makeVault }))).admitted, 1);
  assert.deepEqual(w.state.made, [WORKER.firstVaultId, WORKER.firstVaultId + 1], "a half-made vault's id is never used again");
});

test("worker: at most five entries a round, oldest first; an example bot's rules cannot be entered", async () => {
  const w = worker();
  w.queue("Holder Copy", { buy: "now", buyStep: 0, sell: { win: null, stop: null, time: null } } as never);
  for (const [i, s] of [4, 8, 12, 20].entries()) for (const win of [3, 6]) w.queue(`Bot ${i}${win}`, { ...CHOICE, buyStep: s, sell: { ...CHOICE.sell, win } });
  const r = await round(w.deps());
  assert.equal(r.admitted, WORKER.perRound - 1, "the copy of an example bot used a slot and was dropped");
  assert.equal(readdirSync(join(w.dir, "queue")).length, 9 - WORKER.perRound);
});

test("worker: the visitor summary counts events and groups problems; a torn line is skipped", () => {
  const dir = mkdtempSync(join(tmpdir(), "sg-sum-"));
  mkdirSync(join(dir, "logs"));
  writeFileSync(join(dir, "logs", "events-2026-12-05.jsonl"), [
    '{"e":"view","p":"/trials/","d":{},"day":"2026-12-05"}', '{"e":"view","p":"/trials/","d":{},"day":"2026-12-05"}', '{"e":"view","p":"/","d":{},"day":"2026-12-05"}',
    '{"e":"maker_error","p":"/trials/","d":{"why":"HTTP 503"},"day":"2026-12-05"}', '{"e":"maker_error","p":"/trials/","d":{"why":"HTTP 502"},"day":"2026-12-05"}', '{"e":"vi',
  ].join("\n"));
  const s = summarise(dir, "2026-12-05") as { lines: number; events: Record<string, number>; pages: Record<string, number>; problems: Record<string, number> };
  assert.equal(s.lines, 5);
  assert.equal(s.events.view, 3);
  assert.deepEqual(s.pages, { "/trials/": 2, "/": 1 });
  assert.deepEqual(s.problems, { "maker_error: HTTP #": 2 });
  assert.equal((summarise(dir, "2026-12-04") as { lines: number }).lines, 0);
});

test("worker: a link, a folder or an oversized file in the shared folders is never followed or read, and never stops the round", async () => {
  const w = worker();
  const secret = join(w.dir, "state", "secret.json");
  writeFileSync(secret, JSON.stringify({ name: "Leaked Bot", choice: CHOICE, day: "x" }));
  const sha = rulesHash(menuCard(CHOICE).rules);
  symlinkSync(secret, join(w.dir, "queue", `${sha}.json`));                       // a link to a file that would parse as a valid entry
  symlinkSync("/dev/zero", join(w.dir, "queue", `${"a".repeat(64)}.json`));       // would never finish reading
  mkdirSync(join(w.dir, "queue", `${"b".repeat(64)}.json`));                      // a folder with an entry's name
  writeFileSync(join(w.dir, "queue", `${"b".repeat(64)}.json`, "x"), "x");
  writeFileSync(join(w.dir, "queue", `${"c".repeat(64)}.json`), "x".repeat(5000));
  symlinkSync("/dev/zero", join(w.dir, "logs", `events-${new Date(w.state.now).toISOString().slice(0, 10)}.jsonl`));
  const r = await round(w.deps());
  assert.equal(r.admitted, 0);
  assert.deepEqual(w.state.made, []);
  assert.deepEqual(readdirSync(join(w.dir, "queue")), []);
  assert.ok(existsSync(secret), "the link's target is untouched");
  assert.ok(existsSync(join(w.dir, "public", "board.json")), "the round still finished");
  const { readPlain } = await import("../src/server/worker.js");
  assert.equal(readPlain("/dev/zero", 100), null);
  assert.equal(readPlain(join(w.dir, "nope"), 100), null);
});

test("web: a stalled sender is cut off, and one address cannot hold more than a few requests open", async () => {
  const { call, port } = await web();
  const stall = () => new Promise<{ closedAfter: number }>((done) => {
    const t0 = Date.now(), c = connect(port, "127.0.0.1", () => c.write(`POST /log HTTP/1.1\r\nHost: x\r\nOrigin: ${ORIGIN}\r\nX-Real-IP: 192.0.2.50\r\nContent-Length: 20\r\n\r\n{`));
    c.on("close", () => done({ closedAfter: Date.now() - t0 })); c.on("error", () => {});
  });
  const stalled = Array.from({ length: LIMITS.openPerIp + 6 }, stall);
  await new Promise((r) => setTimeout(r, 300));
  // Another address is served while the first one stalls.
  assert.equal((await call("/health", { ip: "192.0.2.51" })).status, 200);
  const done = await Promise.all(stalled);
  const early = done.filter((d) => d.closedAfter < 1000).length;
  assert.equal(early, 6, "connections beyond the per-address limit are dropped at once");
  assert.ok(done.every((d) => d.closedAfter < LIMITS.bodyMs + 1500), `every stalled body is cut off: ${done.map((d) => d.closedAfter)}`);
});

test("web: the day's counts survive a restart, and reading still works when the table of senders is full", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sg-web-"));
  mkdirSync(join(dir, "queue")); mkdirSync(join(dir, "logs")); mkdirSync(join(dir, "public"));
  // 39 entries already queued today, and a log file already at its cap.
  for (let i = 0; i < LIMITS.entriesPerDay - 1; i++) writeFileSync(join(dir, "queue", `${i.toString(16).padStart(64, "0")}.json`), JSON.stringify({ name: `Q${i}`, choice: CHOICE, day: "2026-12-05" }));
  const big = join(dir, "logs", "events-2026-12-05.jsonl");
  writeFileSync(big, "x".repeat(LIMITS.logBytesDay - 10) + "\n");
  const size = readFileSync(big).length;
  const { call, enter } = await web(undefined, dir);
  assert.equal((await enter({ name: "Last One", choice: CHOICE })).status, 202);
  assert.equal((await enter({ name: "Too Late", choice: { ...CHOICE, buyStep: 4 } }, { ip: "198.51.100.77" })).status, 429, "the 41st of the day is refused after a restart");
  await call("/log", { method: "POST", body: JSON.stringify({ e: "view", p: "/trials/" }), headers: { origin: ORIGIN } });
  assert.equal(readFileSync(big).length, size, "a full day's log takes nothing more after a restart");
  // Bytes, not characters: a line of three-byte characters is counted at its real size.
  const day2 = mkdtempSync(join(tmpdir(), "sg-web-"));
  const w2 = await web(undefined, day2);
  await w2.call("/log", { method: "POST", body: JSON.stringify({ e: "page_error", p: "/", d: { why: "\u6f22".repeat(100) } }), headers: { origin: ORIGIN } });
  assert.ok(readFileSync(join(day2, "logs", "events-2026-12-05.jsonl")).length > 300);

  const keep = LIMITS.buckets;
  LIMITS.buckets = 3;
  try {
    const w3 = await web();
    writeFileSync(join(w3.dir, "public", "board.json"), "{}");
    for (let i = 0; i < 10; i++) assert.equal((await w3.call("/trials/board.json", { ip: `203.0.113.${i}` })).status, 200, "reads are served even when no more senders can be tracked");
    assert.equal((await w3.enter({ name: "Late Bot", choice: CHOICE }, { ip: "203.0.113.99" })).status, 429, "entries are not");
  } finally { LIMITS.buckets = keep; }
});

test("web: an IPv6 sender is counted by its /64", async () => {
  const { enter } = await web();
  const steps = [4, 8, 12];
  for (const [i, s] of steps.entries()) assert.equal((await enter({ name: `Six ${i}`, choice: { ...CHOICE, buyStep: s } }, { ip: `2001:db8:1:2::${i + 1}` })).status, 202);
  assert.equal((await enter({ name: "Six More", choice: { ...CHOICE, buyStep: 20 } }, { ip: "2001:db8:1:2:ffff:ffff:ffff:ffff" })).status, 429);
  assert.equal((await enter({ name: "Six More", choice: { ...CHOICE, buyStep: 20 } }, { ip: "2001:db8:1:3::1" })).status, 202);
});

test("worker: an unreadable queue does not stop the records and the board; a low recording key or a taken name admits nothing", async () => {
  const w = worker();
  w.queue("Queue Bot", CHOICE);
  chmodSync(join(w.dir, "queue"), 0o000);
  try {
    const r = await round(w.deps());
    assert.equal(r.admitted, 0);
    assert.ok(existsSync(join(w.dir, "public", "board.json")));
    assert.equal(w.state.recorded.length, 1, "the example bot still recorded its hour");
    assert.ok(w.state.log.some((l) => /queue not processed/.test(l)));
  } finally { chmodSync(join(w.dir, "queue"), 0o770); }
  assert.equal((await round(w.deps({ agentSol: async () => 0.001 }))).admitted, 0);
  assert.ok(w.state.log.some((l) => /recording key has/.test(l)));
  // The same name as an example bot, with other rules.
  const w2 = worker();
  w2.queue("the holder", CHOICE);
  assert.equal((await round(w2.deps())).admitted, 0);
  assert.deepEqual(readdirSync(join(w2.dir, "queue")), []);
  // Published per-token figures are rounded.
  const b = JSON.parse(readFileSync(join(w2.dir, "public", "board.json"), "utf8"));
  for (const t of b.results[0].tokens) assert.ok(String(t.hold).length <= 8 && String(t.bot).length <= 8, JSON.stringify(t));
  // A day's event file that is not a plain small file is reported, not shown as a quiet day.
  symlinkSync("/dev/zero", join(w2.dir, "logs", "events-2026-01-01.jsonl"));
  assert.match(String((summarise(w2.dir, "2026-01-01") as { unreadable?: string }).unreadable), /not a plain file/);
});

test("the web process starts on a numeric address of either family, and on nothing else", async () => {
  const { main } = await import("../src/server/web.js");
  const { mkdtempSync } = await import("node:fs"); const { tmpdir } = await import("node:os"); const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "sg-bind-"));
  for (const bad of ["localhost", "example.com", ":::", ""]) assert.throws(() => main({ SLEDGIT_DIR: dir, SLEDGIT_PORT: "0", SLEDGIT_BIND: bad }));
  for (const bind of ["127.0.0.1", "::"]) {
    const s = main({ SLEDGIT_DIR: dir, SLEDGIT_PORT: "0", SLEDGIT_BIND: bind });
    await new Promise((r) => s.once("listening", r));
    const port = (s.address() as { port: number }).port;
    for (const host of bind === "::" ? ["127.0.0.1", "[::1]"] : ["127.0.0.1"]) assert.equal((await fetch(`http://${host}:${port}/health`)).status, 200);
    await new Promise((r) => s.close(r));
  }
});

// --- AI-built bots ---
const fake = (id: string, reply: string | (() => string)): Model => ({ ref: { provider: "openai-compatible", id }, complete: async () => (typeof reply === "string" ? reply : reply()) });
const REPLY = (o: Record<string, unknown> = {}) => JSON.stringify({ name: "Dip Taker", buy: "dip", buyStep: 8, sell: { win: 6, stop: 10, time: null }, why: "Buys big falls.", ...o });

test("ai: a model's reply becomes a menu bot or an error, never anything else", () => {
  const ok = parseAsk(`<think>hmm</think> Sure! ${REPLY()} done`, "My AI Bot");
  assert.ok(!("error" in ok));
  if (!("error" in ok)) { assert.equal(ok.name, "Dip Taker"); assert.equal(ok.sha, rulesHash(menuCard(CHOICE).rules)); }
  assert.ok("error" in parseAsk(REPLY({ buyStep: 9 }), "x"), "a step off the menu");
  assert.ok("error" in parseAsk(REPLY({ buy: "moon" }), "x"));
  assert.ok("error" in parseAsk("no json here", "x"));
  // A name the board would refuse falls back; control characters and markup never reach the why.
  const bad = parseAsk(REPLY({ name: "FREE AIRDROP", why: "<script>x</script>\u0007" + "y".repeat(500) }), "My AI Bot");
  assert.ok(!("error" in bad));
  if (!("error" in bad)) { assert.equal(bad.name, "My AI Bot"); assert.ok(!/[<>\u0007]/.test(bad.why)); assert.ok(bad.why.length <= 220); }
  const p = askPrompt("x".repeat(1000));
  assert.ok(p.user.includes("<<<") && p.user.length < 400, "the words are fenced and cut");
});

test("ai: the design facts come from the practice weeks only, never the weeks a bot is scored on", () => {
  const n = 2600, mk = (sym: string, spikeAt: number): Field => ({ pool: sym, symbol: sym, money: "USDC", depth_usd: 1e6,
    candles: Array.from({ length: n }, (_, i) => { const c = i >= spikeAt ? 1000 : 100 + (i % 24); return [T0 + i * 3600, c, c, c, c, 1]; }) });
  const f = marketFacts([mk("AAA", n - 100), mk("BBB", n - 100)]);
  assert.equal(f.tokens.length, 2);
  assert.ok(f.tokens.every((t) => t.best_day_pct < 100), "the late spike is in the unseen weeks and must not show");
  assert.ok(designPrompt(f).user.includes("AAA"));
});

test("web: plain words are queued from the page only, a few a day per place, and the answer is served by id", async () => {
  const { dir, call } = await web();
  const ask = (text: unknown, o: { origin?: string; ip?: string } = {}) => call("/trials/ask", { method: "POST", ip: o.ip, body: JSON.stringify({ text }), headers: { origin: o.origin ?? ORIGIN, "content-type": "application/json" } });
  assert.equal((await ask("buy dips", { origin: "https://evil.example" })).status, 403);
  assert.equal((await ask("  ")).status, 400);
  assert.equal((await ask(42)).status, 400);
  const r = await ask("buy the dip\u0000 and sell on a 6% win");
  assert.equal(r.status, 202);
  const { id } = await r.json() as { id: string };
  assert.match(id, /^[0-9a-f]{24}$/);
  const q = JSON.parse(readFileSync(join(dir, "asks", `${id}.json`), "utf8"));
  assert.deepEqual(Object.keys(q).sort(), ["day", "text"], "the words and the day, nothing about the sender");
  assert.ok(!q.text.includes("\u0000"));
  const waiting = await call(`/trials/ask/${id}.json`);
  assert.equal(waiting.status, 202, "still thinking");
  assert.deepEqual(await waiting.json(), { status: "thinking", ahead: 0 }, "first in line");
  mkdirSync(join(dir, "public", "asks"), { recursive: true });
  writeFileSync(join(dir, "public", "asks", `${id}.json`), '{"status":"ok"}');
  assert.equal((await call(`/trials/ask/${id}.json`)).status, 200);
  assert.equal((await call(`/trials/ask/${"0".repeat(24)}.json`)).status, 404);
  assert.equal((await call(`/trials/ask/../state/x.json`)).status, 404);
  // The worker answers as they come: each request leaves the queue before the next arrives.
  const answered = () => { for (const f of readdirSync(join(dir, "asks"))) rmSync(join(dir, "asks", f)); };
  for (let i = 1; i < LIMITS.asksPerIpDay; i++) { answered(); assert.equal((await ask(`bot number ${i}`)).status, 202); }
  assert.equal((await ask("one too many")).status, 429);
  answered();
  // The queue is short, so nobody waits longer than the page does; a later request is told how many are ahead of it.
  let last = "";
  for (let i = 0; i < LIMITS.askQueue; i++) { const q = await ask(`queued ${i}`, { ip: `198.51.100.${10 + i}` }); assert.equal(q.status, 202); last = (await q.json() as { id: string }).id; await new Promise((ok) => setTimeout(ok, 5)); }
  assert.equal((await ask("queue is full", { ip: "198.51.100.200" })).status, 429);
  assert.equal((await (await call(`/trials/ask/${last}.json`)).json() as { ahead: number }).ahead, LIMITS.askQueue - 1);
  answered();
  assert.equal((await ask("from elsewhere", { ip: "198.51.100.9" })).status, 202);
  // An entry may name the request it came from; a malformed id is simply ignored.
  const e = cleanEntry({ name: "Words Bot", choice: CHOICE, ask: id });
  assert.ok(!("error" in e) && e.ask === id);
  const e2 = cleanEntry({ name: "Words Bot", choice: CHOICE, ask: "../../x" });
  assert.ok(!("error" in e2) && e2.ask === undefined);
});

test("worker: plain words get an answer file, even when the model fails; the request is removed and logged scrubbed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sg-ask-"));
  mkdirSync(join(dir, "asks"));
  writeFileSync(join(dir, "asks", `${"a".repeat(24)}.json`), JSON.stringify({ text: "buy dips, my wallet is 7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", day: "2026-12-13" }));
  writeFileSync(join(dir, "asks", `${"b".repeat(24)}.json`), JSON.stringify({ text: "anything", day: "2026-12-13" }));
  writeFileSync(join(dir, "asks", "junk.txt"), "x");
  let n = 0;
  const model = fake("Test/Model", () => { if (n++ === 1) throw new Error("down"); return REPLY(); });
  const done = await answerAsks({ dir, model, now: Date.parse("2026-12-13T10:00:00Z"), log: () => {}, readPlain });
  assert.equal(done, 2);
  const answers = ["a", "b"].map((c) => JSON.parse(readFileSync(join(dir, "public", "asks", `${c.repeat(24)}.json`), "utf8")));
  assert.deepEqual(answers.map((a) => a.status).sort(), ["failed", "ok"]);
  const ok = answers.find((a) => a.status === "ok");
  assert.equal(ok.model, "Test/Model"); assert.equal(ok.rules_sha256, rulesHash(menuCard(CHOICE).rules));
  assert.deepEqual(readdirSync(join(dir, "asks")), ["junk.txt"]);
  const log = readFileSync(join(dir, "logs", "asks-2026-12-13.jsonl"), "utf8");
  assert.ok(!log.includes("7xKXtg2C") && log.includes("<key>"), "addresses never reach the log");
});

test("worker: each model designs one entry, published with the facts it saw; a design already entered is not queued", async () => {
  const w = worker();
  const fields: Field[] = ["AAA", "BBB"].map((sym) => ({ pool: sym, symbol: sym, money: "USDC", depth_usd: 1e6,
    candles: Array.from({ length: 2600 }, (_, i) => { const c = 100 * (1 + 0.1 * Math.sin(i / 8)); return [T0 + i * 3600, c, c, c, c, 1] as [number, number, number, number, number, number]; }) }));
  const taken = new Set([rulesHash(menuCard({ buy: "now", buyStep: 0, sell: {} }).rules)]);
  const n = await designBots({ dir: w.dir, fields, taken, now: w.state.now, log: (s) => w.state.log.push(s), models: [
    fake("lab/one", REPLY({ name: "One Bot" })), fake("lab/two", REPLY({ name: "Two Bot" })),           // same rules: only the first is queued
    fake("lab/three", REPLY({ buy: "now", buyStep: 0, sell: {} })), fake("lab/four", "nonsense") ] });
  assert.equal(n, 1);
  assert.deepEqual(readdirSync(join(w.dir, "state", "ai-queue")), [`${rulesHash(menuCard(CHOICE).rules)}.json`]);
  const rec = readdirSync(join(w.dir, "public", "ai")).map((f) => JSON.parse(readFileSync(join(w.dir, "public", "ai", f), "utf8")));
  assert.equal(rec.length, 3, "every valid design is published, entered or not");
  assert.ok(rec.every((r) => r.facts.tokens.length === 2 && /^[0-9a-f]{64}$/.test(r.prompt_sha256) && r.user.includes("AAA")));
  // The next round admits it with its claim; a visitor's words bot keeps the model only when the answer matches.
  const ask = "c".repeat(24), words = { buy: "rise", buyStep: 3, sell: { win: 6, stop: null, time: null } };
  mkdirSync(join(w.dir, "public", "asks"), { recursive: true });
  writeFileSync(join(w.dir, "public", "asks", `${ask}.json`), JSON.stringify({ status: "ok", rules_sha256: rulesHash(menuCard(words).rules), model: "Test/Model", why: "spam www.x.com" }));
  const sha = rulesHash(menuCard(words).rules);
  writeFileSync(join(w.dir, "queue", `${sha}.json`), JSON.stringify({ name: "Words Bot", choice: words, day: "2026-12-05", ask }));
  const liar = { buy: "rise", buyStep: 5, sell: {} };
  writeFileSync(join(w.dir, "queue", `${rulesHash(menuCard(liar).rules)}.json`), JSON.stringify({ name: "Liar Bot", choice: liar, day: "2026-12-05", ask }));
  const r = await round(w.deps());
  assert.equal(r.admitted, 3);
  const entries = JSON.parse(readFileSync(join(w.dir, "public", "entries.json"), "utf8"));
  const by = (name: string) => Object.values(entries).find((e) => (e as { name: string }).name === name) as Record<string, string>;
  assert.match(by("One Bot").record, /^[0-9a-f]{64}-[0-9a-f]{8}$/);
  assert.ok(existsSync(join(w.dir, "public", "ai", `${by("One Bot").record}.json`)), "the record it links to exists");
  assert.equal(by("One Bot").model, "lab/one"); assert.equal(by("One Bot").how, "ai"); assert.equal(by("One Bot").why, "Buys big falls.");
  assert.equal(by("Words Bot").model, "Test/Model"); assert.equal(by("Words Bot").how, "words"); assert.equal(by("Words Bot").why, undefined, "visitor-steered text stays off the board");
  assert.equal(by("Liar Bot").model, undefined, "an answer for other rules gives no claim");
  const board = JSON.parse(readFileSync(join(w.dir, "public", "board.json"), "utf8"));
  assert.deepEqual(board.results.find((x: { name: string }) => x.name === "One Bot").claimed, { builder: "the AI, on its own", model: "lab/one" });
});

test("web: with no model set up, the bot builder is off and says so; the menu still works", async () => {
  const { dir, call, enter } = await web(undefined, undefined, false);
  assert.equal((await (await call("/health")).json()).asks, false);
  const r = await call("/trials/ask", { method: "POST", body: JSON.stringify({ text: "buy the dips" }), headers: { origin: ORIGIN, "content-type": "application/json" } });
  assert.equal(r.status, 503);
  assert.equal(existsSync(join(dir, "asks")) ? readdirSync(join(dir, "asks")).length : 0, 0, "nothing queued");
  assert.equal((await enter({ name: "Menu Bot", choice: CHOICE })).status, 202);
});
