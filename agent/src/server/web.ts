// The public side of the bot trials: serves the published results, takes entries into a queue, and takes visitor
// events for the daily check. It holds no keys and makes no outgoing connection. Everything that needs a key happens
// in the hourly worker (worker.ts), which has no open port. The two share one folder:
//   public/   written by the worker, read here      queue/   written here, read by the worker      logs/   written here
import { createHmac, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { rulesHash } from "../trials/card.js";
import { menuCard, type Choice } from "../trials/menu.js";

export const PUBLIC_FILES = ["board.json", "live.json", "menu.json", "entries.json"] as const;
export const LOG_NAMES = ["view", "maker_run", "maker_save", "maker_enter", "maker_error", "page_error", "wallet_connect", "wallet_error", "action_done", "action_failed"];
export const LIMITS = {
  body: 2048, entriesPerIpDay: 3, entriesPerDay: 40, queue: 60, logPerIpMin: 60, logLinesDay: 50_000, logBytesDay: 20_000_000,
  getPerIpMin: 240, buckets: 20_000,
};
const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9 ]{1,22})[A-Za-z0-9]$/;
/** Names are shown on a public board. This is a first filter, not moderation: an entry can also be removed by hand. */
const BLOCKED = /fuck|shit|cunt|nigg|fag|rape|nazi|hitler|porn|sex|kill|bitch|dick|cock|pussy|whore|slut|http|www|\.com|t\.me|telegram|whatsapp|discord|airdrop|giveaway|official|sledgit|admin|support/i;

export interface WebOptions { dir: string; origins: string[]; now?: () => number }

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
      if (typeof v === "string") d[k] = scrub(v).slice(0, 120);
      else if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) d[k] = v;
    }
  }
  return JSON.stringify({ e: o.e, p: o.p, d, day });
}

/** An entry from untrusted JSON: a name and a choice from the bot maker's menu, nothing else. */
export function cleanEntry(raw: unknown): { name: string; choice: Choice; sha: string } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "not an entry" };
  const o = raw as Record<string, unknown>, c = o.choice as Record<string, unknown> | undefined;
  if (typeof o.name !== "string" || !NAME.test(o.name) || / {2}/.test(o.name)) return { error: "name: 3 to 24 letters, digits and single spaces" };
  if (BLOCKED.test(o.name.replace(/[^A-Za-z]/g, "")) || BLOCKED.test(o.name)) return { error: "name: pick another" };
  if (!c || typeof c !== "object" || typeof c.buy !== "string" || typeof c.buyStep !== "number" || !c.sell || typeof c.sell !== "object" || Array.isArray(c.sell)) return { error: "choice: not from the menu" };
  const sell: Record<string, number | null> = {};
  for (const k of ["win", "stop", "time"]) { const v = (c.sell as Record<string, unknown>)[k]; sell[k] = typeof v === "number" ? v : null; }
  const choice: Choice = { buy: c.buy, buyStep: c.buyStep, sell };
  try { return { name: o.name, choice, sha: rulesHash(menuCard(choice, o.name).rules) }; } catch { return { error: "choice: not from the menu" }; }
}

/** Counts per key per window, in memory only. A full table refuses new keys instead of growing. */
class Counter {
  private m = new Map<string, { n: number; until: number }>();
  constructor(private readonly windowMs: number, private readonly max: number) {}
  hit(key: string, limit: number, now: number): boolean {
    const c = this.m.get(key);
    if (c && c.until > now) return ++c.n <= limit;
    if (this.m.size >= this.max) { for (const [k, v] of this.m) if (v.until <= now) this.m.delete(k); if (this.m.size >= this.max) return false; }
    this.m.set(key, { n: 1, until: now + this.windowMs });
    return true;
  }
}

export function makeServer(o: WebOptions): Server {
  const now = o.now ?? Date.now;
  const pub = join(o.dir, "public"), queue = join(o.dir, "queue"), logs = join(o.dir, "logs");
  for (const d of [queue, logs]) mkdirSync(d, { recursive: true, mode: 0o750 });
  // Addresses are never written: they are keyed with a secret that exists only in this process.
  const salt = randomBytes(32);
  const who = (req: IncomingMessage) => createHmac("sha256", salt).update(String(req.headers["x-real-ip"] ?? req.socket.remoteAddress ?? "")).digest("hex").slice(0, 24);
  const perMin = new Counter(60_000, LIMITS.buckets), perDay = new Counter(86_400_000, LIMITS.buckets);
  const dayOf = () => new Date(now()).toISOString().slice(0, 10);
  let logDay = "", logLines = 0, logBytes = 0, entryDay = "", entriesToday = 0;

  const send = (res: ServerResponse, status: number, body: string | Buffer = "", type = "application/json", extra: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": type, "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'", "referrer-policy": "no-referrer", "cache-control": "no-store", ...extra });
    res.end(body);
  };
  const json = (res: ServerResponse, status: number, v: unknown, extra: Record<string, string> = {}) => send(res, status, JSON.stringify(v), "application/json", extra);
  /** The body as text, or null when it is too long. Stops reading at the limit. */
  const body = (req: IncomingMessage): Promise<string | null> => new Promise((done) => {
    if (Number(req.headers["content-length"] ?? 0) > LIMITS.body) { req.resume(); return done(null); }
    const parts: Buffer[] = []; let n = 0;
    req.on("data", (c: Buffer) => { n += c.length; if (n > LIMITS.body) { req.destroy(); done(null); } else parts.push(c); });
    req.on("end", () => done(Buffer.concat(parts).toString("utf8")));
    req.on("error", () => done(null));
  });
  const parse = (t: string | null): unknown => { if (t === null) return undefined; try { return JSON.parse(t); } catch { return undefined; } };

  const server = createServer(async (req, res) => {
    try {
      const origin = String(req.headers.origin ?? "");
      const cors: Record<string, string> = o.origins.includes(origin) ? { "access-control-allow-origin": origin, vary: "Origin" } : {};
      const path = (req.url ?? "").split("?")[0], id = who(req), t = now();
      if (req.method === "OPTIONS") return send(res, 204, "", "text/plain", { ...cors, "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type", "access-control-max-age": "600" });

      if (req.method === "GET") {
        if (!perMin.hit(`g${id}`, LIMITS.getPerIpMin, t)) return json(res, 429, { error: "slow down" }, cors);
        if (path === "/health") {
          const f = join(pub, "board.json");
          return json(res, 200, { ok: true, board_age_s: existsSync(f) ? Math.round((t - statSync(f).mtimeMs) / 1000) : null }, cors);
        }
        const file = PUBLIC_FILES.find((f) => path === `/trials/${f}`);
        if (file) {
          const f = join(pub, file);
          if (!existsSync(f)) return json(res, 503, { error: "not built yet" }, cors);
          return send(res, 200, readFileSync(f), "application/json", { ...cors, "cache-control": "public, max-age=60" });
        }
        return json(res, 404, { error: "not found" }, cors);
      }

      if (req.method === "POST" && path === "/log") {
        // Always 204: a page learns nothing from logging, and a flood is dropped quietly.
        const text = await body(req);
        const day = dayOf();
        if (day !== logDay) { logDay = day; logLines = 0; logBytes = 0; }
        const line = perMin.hit(`l${id}`, LIMITS.logPerIpMin, t) ? cleanEvent(parse(text), day) : null;
        if (line && logLines < LIMITS.logLinesDay && logBytes + line.length < LIMITS.logBytesDay) {
          appendFileSync(join(logs, `events-${day}.jsonl`), line + "\n", { mode: 0o640 });
          logLines++; logBytes += line.length + 1;
        }
        return send(res, 204, "", "text/plain", cors);
      }

      if (req.method === "POST" && path === "/trials/enter") {
        if (!o.origins.includes(origin)) return json(res, 403, { error: "enter from the Sledgit page" });
        if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return json(res, 415, { error: "send JSON" }, cors);
        const e = cleanEntry(parse(await body(req)));
        if ("error" in e) return json(res, 400, e, cors);
        const day = dayOf();
        if (day !== entryDay) { entryDay = day; entriesToday = 0; }
        const file = join(queue, `${e.sha}.json`);
        const known = (() => { try { return (JSON.parse(readFileSync(join(pub, "entries.json"), "utf8")) as Record<string, unknown>)[e.sha]; } catch { return undefined; } })();
        if (known || existsSync(file)) return json(res, 409, { error: "this bot is already entered", sha: e.sha }, cors);
        if (!perDay.hit(`e${id}`, LIMITS.entriesPerIpDay, t)) return json(res, 429, { error: `${LIMITS.entriesPerIpDay} entries a day from one place` }, cors);
        if (entriesToday >= LIMITS.entriesPerDay || readdirSync(queue).length >= LIMITS.queue) return json(res, 429, { error: "the trials are full for today; try tomorrow" }, cors);
        // "wx": never overwrites. The file holds the name, the menu choice and the day: nothing about the sender.
        try { writeFileSync(file, JSON.stringify({ name: e.name, choice: e.choice, day }), { flag: "wx", mode: 0o640 }); }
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
  server.headersTimeout = 10_000; server.requestTimeout = 15_000; server.keepAliveTimeout = 5_000; server.maxConnections = 200; server.maxHeadersCount = 40;
  return server;
}

/** `node web.mjs`: SLEDGIT_DIR, SLEDGIT_PORT, SLEDGIT_ORIGINS (comma separated), SLEDGIT_BIND (default loopback).
 * The sender's address is read from X-Real-IP, so the only thing allowed to connect must be a proxy that sets it. */
export function main(env: NodeJS.ProcessEnv = process.env): Server {
  const dir = env.SLEDGIT_DIR, port = Number(env.SLEDGIT_PORT ?? 8787), bind = env.SLEDGIT_BIND ?? "127.0.0.1";
  if (!dir || !Number.isInteger(port) || !/^[0-9.]+$/.test(bind)) throw new Error("SLEDGIT_DIR and SLEDGIT_PORT are required");
  const origins = (env.SLEDGIT_ORIGINS ?? "").split(",").map((s) => s.trim()).filter((s) => /^https:\/\/[a-z0-9.-]+$/.test(s) || /^http:\/\/localhost:\d{2,5}$/.test(s)); // localhost: for testing a local build
  const s = makeServer({ dir, origins });
  s.listen(port, bind, () => console.log(`sledgit-trials web on ${bind}:${port}, origins ${origins.join(" ") || "(none)"}`));
  return s;
}
