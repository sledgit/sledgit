// The public side of the bot trials: serves the published results, takes entries into a queue, and takes visitor
// events for the daily check. It holds no keys and makes no outgoing connection. Everything that needs a key happens
// in the hourly worker (worker.ts), which has no open port. The two share one folder:
//   public/   written by the worker, read here      queue/   written here, read by the worker      logs/   written here
import { isIP } from "node:net";
import { createHmac, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { rulesHash } from "../trials/card.js";
import { menuCard, type Choice } from "../trials/menu.js";

export const PUBLIC_FILES = ["board.json", "live.json", "menu.json", "entries.json"] as const;
export const LOG_NAMES = ["view", "maker_ask", "maker_run", "maker_save", "maker_enter", "maker_error", "page_error", "wallet_connect", "wallet_error", "action_done", "action_failed"];
export const LIMITS = {
  body: 2048, entriesPerIpDay: 3, entriesPerDay: 40, queue: 60, logPerIpMin: 60, logLinesDay: 50_000, logBytesDay: 20_000_000,
  getPerIpMin: 240, enterTriesPerIpMin: 20, buckets: 20_000,
  /** Plain-words bots: each one is a model call, paid for, so these are tighter than entries. */
  asksPerIpDay: 10, asksPerDay: 300, askQueue: 8, askText: 300,
  /** Requests one address may have open at once, and how long a body may take to arrive. */
  openPerIp: 8, bodyMs: 3000,
};
const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9 ]{1,22})[A-Za-z0-9]$/;
/** Names are shown on a public board. This is a first filter, not moderation: an entry can also be removed by hand. */
const BLOCKED = /fuck|shit|cunt|nigg|fag|rape|nazi|hitler|porn|sex|kill|bitch|dick|cock|pussy|whore|slut|http|www|\.com|t\.me|telegram|whatsapp|discord|airdrop|giveaway|official|sledgit|admin|support/i;
/** Digits read as the letters they stand in for, so "Sh1t" is seen as "Shit". A 1 can be an i or an l: both are tried. */
const unleet = (s: string, one: string) => s.toLowerCase().replace(/[013457 8]/g, (c) => ({ "0": "o", "1": one, "3": "e", "4": "a", "5": "s", "7": "t", "8": "b", " ": "" })[c] ?? c);
/** Names compared without case or spacing: "My Bot" and "mybot" are the same name. */
export const nameKey = (s: string) => s.toLowerCase().replace(/ /g, "");
/** A plain-words request's id: 24 hex characters, made here. */
export const ASK_ID = /^[0-9a-f]{24}$/;
/** A visitor's words, as text only: control characters out, cut to the limit. Null when there is nothing left. */
export function cleanAsk(raw: unknown): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const t = (raw as Record<string, unknown>).text;
  if (typeof t !== "string") return null;
  const s = t.slice(0, LIMITS.askText * 2).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, LIMITS.askText);
  return s.length >= 3 ? s : null;
}

export interface WebOptions { dir: string; origins: string[]; now?: () => number; /** Plain-words bots: on only when a model is set up. */ asks?: boolean }

/** Text with account names, addresses, hashes and e-mails blanked. The page does this too; never trust that it did. */
export const scrub = (s: string): string => s
  .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "<email>")
  .replace(/\b[\w-]+(\.[\w-]+)*\.(near|testnet|sol|eth)\b/gi, "<account>")
  .replace(/\b0x[0-9a-f]{8,}\b/gi, "<hex>")
  .replace(/\b[1-9A-HJ-NP-Za-km-z]{32,}\b/g, "<key>")
  .replace(/\b[0-9a-f]{40,}\b/gi, "<hash>")
  .replace(/[\u0000-\u001f\u007f]/g, " ");

/** One event from untrusted JSON, rebuilt field by field. Null means it is not an event. */
export function cleanEvent(raw: unknown, day: string): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.e !== "string" || !LOG_NAMES.includes(o.e)) return null;
  if (typeof o.p !== "string" || !/^\/[A-Za-z0-9\-_/]{0,79}$/.test(o.p)) return null;
  const d: Record<string, string | number | boolean> = {};
  if (o.d && typeof o.d === "object" && !Array.isArray(o.d)) {
    for (const [k, v] of Object.entries(o.d as Record<string, unknown>).slice(0, 8)) {
      if (!/^[a-z_]{1,24}$/.test(k) || /addr|wallet|account|key|email|ip|id$/.test(k)) continue;
      // Cut before scrubbing: the patterns are slow on long text.
      if (typeof v === "string") d[k] = scrub(v.slice(0, 400)).slice(0, 120);
      else if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) d[k] = v;
    }
  }
  return JSON.stringify({ e: o.e, p: o.p, d, day });
}

/** An entry from untrusted JSON: a name and a choice from the bot maker's menu, nothing else. */
export function cleanEntry(raw: unknown): { name: string; choice: Choice; sha: string; ask?: string } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "not an entry" };
  const o = raw as Record<string, unknown>, c = o.choice as Record<string, unknown> | undefined;
  if (typeof o.name !== "string" || !NAME.test(o.name) || / {2}/.test(o.name)) return { error: "name: 3 to 24 letters, digits and single spaces" };
  if (BLOCKED.test(o.name.replace(/[^A-Za-z]/g, "")) || BLOCKED.test(o.name) || BLOCKED.test(unleet(o.name, "i")) || BLOCKED.test(unleet(o.name, "l"))) return { error: "name: pick another" };
  if (!c || typeof c !== "object" || typeof c.buy !== "string" || typeof c.buyStep !== "number" || !c.sell || typeof c.sell !== "object" || Array.isArray(c.sell)) return { error: "choice: not from the menu" };
  const sell: Record<string, number | null> = {};
  for (const k of ["win", "stop", "time"]) { const v = (c.sell as Record<string, unknown>)[k]; sell[k] = typeof v === "number" ? v : null; }
  const choice: Choice = { buy: c.buy, buyStep: c.buyStep, sell };
  // The id of the plain-words request this bot came from, if any: the worker checks it against its own answer.
  const ask = typeof o.ask === "string" && ASK_ID.test(o.ask) ? o.ask : undefined;
  try { return { name: o.name, choice, sha: rulesHash(menuCard(choice, o.name).rules), ...(ask ? { ask } : {}) }; } catch { return { error: "choice: not from the menu" }; }
}

/** Counts per key per window, in memory only. A full table refuses new keys instead of growing. */
class Counter {
  private m = new Map<string, { n: number; until: number }>();
  constructor(private readonly windowMs: number, private readonly max: number) {}
  /** `whenFull` is the answer for a key that cannot be tracked because the table is full. */
  hit(key: string, limit: number, now: number, whenFull = false): boolean {
    const c = this.m.get(key);
    if (c && c.until > now) return ++c.n <= limit;
    if (this.m.size >= this.max) { for (const [k, v] of this.m) if (v.until <= now) this.m.delete(k); if (this.m.size >= this.max) return whenFull; }
    this.m.set(key, { n: 1, until: now + this.windowMs });
    return true;
  }
}

export function makeServer(o: WebOptions): Server {
  const now = o.now ?? Date.now;
  const pub = join(o.dir, "public"), queue = join(o.dir, "queue"), logs = join(o.dir, "logs"), asks = join(o.dir, "asks");
  for (const d of [queue, logs, asks]) mkdirSync(d, { recursive: true, mode: 0o750 });
  // Addresses are never written: they are keyed with a secret that exists only in this process.
  const salt = randomBytes(32);
  // An IPv6 sender is keyed by its /64: one subscriber holds a whole /64.
  const net = (ip: string) => (ip.includes(":") ? ip.toLowerCase().split(":").slice(0, 4).join(":") : ip);
  const who = (req: IncomingMessage) => createHmac("sha256", salt).update(net(String(req.headers["x-real-ip"] ?? req.socket.remoteAddress ?? ""))).digest("hex").slice(0, 24);
  const open = new Map<string, number>();
  const perMin = new Counter(60_000, LIMITS.buckets), perDay = new Counter(86_400_000, LIMITS.buckets);
  const dayOf = () => new Date(now()).toISOString().slice(0, 10);
  let logDay = "", logLines = 0, logBytes = 0, entryDay = "", entriesToday = 0, askDay = "", asksToday = 0;
  // Counts survive a restart: they are read back from what is on disk.
  const logCounts = (day: string) => { try { const b = readFileSync(join(logs, `events-${day}.jsonl`)); let n = 0; for (const c of b) if (c === 10) n++; return { lines: n, bytes: b.length }; } catch { return { lines: 0, bytes: 0 }; } };
  const board = (): Record<string, { name?: string; since?: string }> => { try { return JSON.parse(cached(join(pub, "entries.json")).toString("utf8")) as Record<string, { name?: string; since?: string }>; } catch { return {}; } };
  const enteredOn = (day: string) => {
    let n = Object.values(board()).filter((e) => typeof e.since === "string" && e.since.startsWith(day)).length;
    try { for (const f of readdirSync(queue)) { try { if ((JSON.parse(readFileSync(join(queue, f), "utf8")) as { day?: string }).day === day) n++; } catch { /* not an entry */ } } } catch { /* no queue */ }
    return n;
  };
  // A published file is read once per change and shared by every reader.
  const files = new Map<string, { at: number; data: Buffer }>();
  function cached(f: string): Buffer {
    const at = statSync(f).mtimeMs, c = files.get(f);
    if (c && c.at === at) return c.data;
    const data = readFileSync(f);
    files.set(f, { at, data });
    return data;
  }

  const send = (res: ServerResponse, status: number, body: string | Buffer = "", type = "application/json", extra: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": type, "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'", "referrer-policy": "no-referrer", "strict-transport-security": "max-age=31536000", "cache-control": "no-store", ...extra });
    res.end(body);
  };
  const json = (res: ServerResponse, status: number, v: unknown, extra: Record<string, string> = {}) => send(res, status, JSON.stringify(v), "application/json", extra);
  /** The body as text, or null when it is too long. Stops reading at the limit. */
  const body = (req: IncomingMessage): Promise<string | null> => new Promise((done) => {
    if (Number(req.headers["content-length"] ?? 0) > LIMITS.body) { req.resume(); return done(null); }
    const parts: Buffer[] = []; let n = 0;
    // A body that has not arrived in time is cut off: a stalled sender must not hold a connection.
    const slow = setTimeout(() => { req.destroy(); done(null); }, LIMITS.bodyMs);
    const end = (v: string | null) => { clearTimeout(slow); done(v); };
    req.on("data", (c: Buffer) => { n += c.length; if (n > LIMITS.body) { req.destroy(); end(null); } else parts.push(c); });
    req.on("end", () => end(Buffer.concat(parts).toString("utf8")));
    req.on("error", () => end(null));
  });
  const parse = (t: string | null): unknown => { if (t === null) return undefined; try { return JSON.parse(t); } catch { return undefined; } };

  const server = createServer(async (req, res) => {
    try {
      const origin = String(req.headers.origin ?? "");
      const cors: Record<string, string> = o.origins.includes(origin) ? { "access-control-allow-origin": origin, vary: "Origin" } : {};
      const path = (req.url ?? "").split("?")[0], id = who(req), t = now();
      // One address may hold only a few requests open at once.
      const held = (open.get(id) ?? 0) + 1;
      if (held > LIMITS.openPerIp) { req.destroy(); return; }
      open.set(id, held);
      res.once("close", () => { const n = (open.get(id) ?? 1) - 1; if (n <= 0) open.delete(id); else open.set(id, n); });
      if (req.method === "OPTIONS") return send(res, 204, "", "text/plain", { ...cors, "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type", "access-control-max-age": "600" });

      if (req.method === "GET") {
        // When the table of senders is full, reading still works for everyone.
        if (!perMin.hit(`g${id}`, LIMITS.getPerIpMin, t, true)) return json(res, 429, { error: "slow down" }, cors);
        if (path === "/health") {
          const f = join(pub, "board.json");
          return json(res, 200, { ok: true, asks: o.asks === true, board_age_s: existsSync(f) ? Math.round((t - statSync(f).mtimeMs) / 1000) : null }, cors);
        }
        // A plain-words answer: the worker writes it; until then the request is still waiting.
        const a = /^\/trials\/ask\/([0-9a-f]{24})\.json$/.exec(path);
        if (a) {
          const f = join(pub, "asks", `${a[1]}.json`);
          if (existsSync(f)) return send(res, 200, readFileSync(f), "application/json", cors);
          const mine = join(asks, `${a[1]}.json`);
          if (existsSync(mine)) {
            // How many requests are in front of this one: the model answers one at a time, oldest first.
            let ahead = 0;
            try { const at = statSync(mine).mtimeMs; for (const f of readdirSync(asks)) { try { if (statSync(join(asks, f)).mtimeMs < at) ahead++; } catch { /* answered meanwhile */ } } } catch { /* answered meanwhile */ }
            return json(res, 202, { status: "thinking", ahead }, cors);
          }
          return json(res, 404, { error: "not found" }, cors);
        }
        // How an AI-designed bot was made: the prompt, the facts and the reply, published by the worker.
        const ai = /^\/trials\/ai\/([0-9a-f]{64}-[0-9a-f]{8})\.json$/.exec(path);
        if (ai) {
          const f = join(pub, "ai", `${ai[1]}.json`);
          return existsSync(f) ? send(res, 200, cached(f), "application/json", { ...cors, "cache-control": "public, max-age=3600" }) : json(res, 404, { error: "not found" }, cors);
        }
        const file = PUBLIC_FILES.find((f) => path === `/trials/${f}`);
        if (file) {
          const f = join(pub, file);
          if (!existsSync(f)) return json(res, 503, { error: "not built yet" }, cors);
          return send(res, 200, cached(f), "application/json", { ...cors, "cache-control": "public, max-age=60" });
        }
        return json(res, 404, { error: "not found" }, cors);
      }

      if (req.method === "POST" && path === "/log") {
        // Always 204: a page learns nothing from logging, and a flood is dropped quietly. The sender is counted
        // before its body is read, and only the Sledgit page's events are kept.
        const allowed = perMin.hit(`l${id}`, LIMITS.logPerIpMin, t) && o.origins.includes(origin);
        if (!allowed) { req.resume(); return send(res, 204, "", "text/plain", cors); }
        const text = await body(req);
        const day = dayOf();
        if (day !== logDay) { logDay = day; const c = logCounts(day); logLines = c.lines; logBytes = c.bytes; }
        const line = cleanEvent(parse(text), day);
        const size = line ? Buffer.byteLength(line) + 1 : 0;
        if (line && logLines < LIMITS.logLinesDay && logBytes + size <= LIMITS.logBytesDay) {
          appendFileSync(join(logs, `events-${day}.jsonl`), line + "\n", { mode: 0o640 });
          logLines++; logBytes += size;
        }
        return send(res, 204, "", "text/plain", cors);
      }

      if (req.method === "POST" && path === "/trials/ask") {
        if (!o.origins.includes(origin)) return json(res, 403, { error: "ask from the Sledgit page" });
        if (o.asks !== true) { req.resume(); return json(res, 503, { error: "the bot builder is off; pick from the menu" }, cors); }
        if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return json(res, 415, { error: "send JSON" }, cors);
        if (!perMin.hit(`t${id}`, LIMITS.enterTriesPerIpMin, t)) { req.resume(); return json(res, 429, { error: "slow down" }, cors); }
        const text = cleanAsk(parse(await body(req)));
        if (text === null) return json(res, 400, { error: "describe your bot in a few words" }, cors);
        const day = dayOf();
        if (day !== askDay) { askDay = day; asksToday = 0; try { const f = join(logs, `asks-${day}.n`); asksToday = existsSync(f) ? statSync(f).size : 0; } catch { /* none yet */ } }
        if (asksToday >= LIMITS.asksPerDay || readdirSync(asks).length >= LIMITS.askQueue) return json(res, 429, { error: "the bot builder is busy; try again later, or build it from the menu" }, cors);
        if (!perDay.hit(`a${id}`, LIMITS.asksPerIpDay, t)) return json(res, 429, { error: `${LIMITS.asksPerIpDay} described bots a day from one place; the menu has no limit` }, cors);
        const ask = randomBytes(12).toString("hex");
        // The words and the day only: nothing about the sender. One byte a request keeps the day's count across restarts.
        writeFileSync(join(asks, `${ask}.json`), JSON.stringify({ text, day }), { flag: "wx", mode: 0o640 });
        appendFileSync(join(logs, `asks-${day}.n`), ".", { mode: 0o640 });
        asksToday++;
        return json(res, 202, { id: ask, status: "thinking" }, cors);
      }

      if (req.method === "POST" && path === "/trials/enter") {
        if (!o.origins.includes(origin)) return json(res, 403, { error: "enter from the Sledgit page" });
        if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return json(res, 415, { error: "send JSON" }, cors);
        // Every attempt counts, whatever its answer, before any work is done for it.
        if (!perMin.hit(`t${id}`, LIMITS.enterTriesPerIpMin, t)) { req.resume(); return json(res, 429, { error: "slow down" }, cors); }
        const e = cleanEntry(parse(await body(req)));
        if ("error" in e) return json(res, 400, e, cors);
        const day = dayOf();
        if (day !== entryDay) { entryDay = day; entriesToday = enteredOn(day); }
        const file = join(queue, `${e.sha}.json`), on = board();
        if (on[e.sha] || existsSync(file)) return json(res, 409, { error: "this bot is already entered", sha: e.sha }, cors);
        if (Object.values(on).some((x) => typeof x.name === "string" && nameKey(x.name) === nameKey(e.name))) return json(res, 400, { error: "name: already on the board, pick another" }, cors);
        // The shared limits first: someone turned away by them keeps their own three tries.
        if (entriesToday >= LIMITS.entriesPerDay || readdirSync(queue).length >= LIMITS.queue) return json(res, 429, { error: "the trials are full for today; try tomorrow" }, cors);
        if (!perDay.hit(`e${id}`, LIMITS.entriesPerIpDay, t)) return json(res, 429, { error: `${LIMITS.entriesPerIpDay} entries a day from one place` }, cors);
        // "wx": never overwrites. The file holds the name, the menu choice and the day: nothing about the sender.
        try { writeFileSync(file, JSON.stringify({ name: e.name, choice: e.choice, day, ...(e.ask ? { ask: e.ask } : {}) }), { flag: "wx", mode: 0o640 }); }
        catch { return json(res, 409, { error: "this bot is already entered", sha: e.sha }, cors); }
        entriesToday++;
        return json(res, 202, { sha: e.sha, status: "queued", next: "It gets its vault and joins the board within the hour." }, cors);
      }
      return json(res, req.method === "GET" || req.method === "POST" ? 404 : 405, { error: "not found" }, cors);
    } catch {
      if (!res.headersSent) send(res, 500, JSON.stringify({ error: "server error" }));
      else res.destroy();
    }
  });
  server.headersTimeout = 5_000; server.requestTimeout = 8_000; server.keepAliveTimeout = 5_000; server.maxConnections = 200; server.maxHeadersCount = 40;
  // Node only enforces the two timeouts above when it checks; the default is every 30 seconds.
  (server as Server & { connectionsCheckingInterval: number }).connectionsCheckingInterval = 2_000;
  return server;
}

/** `node web.mjs`: SLEDGIT_DIR, SLEDGIT_PORT, SLEDGIT_ORIGINS (comma separated), SLEDGIT_BIND (default loopback).
 * SLEDGIT_BIND "::" listens on both families.
 * The sender's address is read from X-Real-IP, so the only thing allowed to connect must be a proxy that sets it. */
export function main(env: NodeJS.ProcessEnv = process.env): Server {
  const dir = env.SLEDGIT_DIR, port = Number(env.SLEDGIT_PORT ?? 8787), bind = env.SLEDGIT_BIND ?? "127.0.0.1";
  if (!dir || !Number.isInteger(port) || !isIP(bind)) throw new Error("SLEDGIT_DIR, SLEDGIT_PORT and a numeric SLEDGIT_BIND are required");
  const origins = (env.SLEDGIT_ORIGINS ?? "").split(",").map((s) => s.trim()).filter((s) => /^https:\/\/[a-z0-9.-]+$/.test(s) || /^http:\/\/localhost:\d{2,5}$/.test(s)); // localhost: for testing a local build
  const s = makeServer({ dir, origins, asks: env.SLEDGIT_ASKS === "on" });
  s.listen(port, bind, () => console.log(`sledgit-trials web on ${bind}:${port}, origins ${origins.join(" ") || "(none)"}, asks ${env.SLEDGIT_ASKS === "on" ? "on" : "off"}`));
  return s;
}
