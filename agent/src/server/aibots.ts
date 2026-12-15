// The worker's two model jobs. Both end in a menu choice that the trials replay like any other bot; the model's text
// is kept as a claim ("why"), never as rules.
//   answerAsks:  a visitor's words in asks/ -> an answer in public/asks/<id>.json, seconds later.
//   designBots:  each model in a list designs its own entry from the practice weeks' facts -> state/ai-queue/,
//                admitted by the next hourly round. The facts and the model's reply are published with it.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Model } from "../models.js";
import type { Field } from "../trials/trials.js";
import { ASK, askPrompt, designPrompt, marketFacts, parseAsk } from "./ask.js";
import { ASK_ID, cleanAsk, scrub } from "./web.js";

/** `maxWaitMin`: the page stops waiting after about eight minutes, so an older request is answered without a model call. */
export const AI = { asksPerRun: 10, keepAnswerDays: 2, maxWaitMin: 8 };
const put = (f: string, v: unknown, mode = 0o640) => { writeFileSync(`${f}.tmp`, JSON.stringify(v), { mode }); renameSync(`${f}.tmp`, f); };
const drop = (f: string) => { try { rmSync(f, { force: true }); } catch { /* gone */ } };
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
/** A short readable name for a model id: "Qwen/Qwen3.6-35B-A3B-FP8" -> "Qwen3.6 35B". */
export const shortModel = (id: string) => (id.split("/").pop() ?? id).replace(/-(A\d+B|FP8|Instruct|\d{4})$/gi, "").replace(/-(A\d+B|FP8)/gi, "").replace(/[-_]/g, " ").slice(0, 20).trim();

export interface AskDeps { dir: string; model: Model; now: number; log: (s: string) => void; readPlain: (path: string, max: number) => string | null }

/** Answers waiting plain-words requests, oldest first. Every request gets an answer file, even when the model fails. */
export async function answerAsks(d: AskDeps): Promise<number> {
  const asks = join(d.dir, "asks"), out = join(d.dir, "public", "asks"), logs = join(d.dir, "logs");
  for (const x of [out, logs]) mkdirSync(x, { recursive: true });
  if (!existsSync(asks)) return 0;
  const files = readdirSync(asks).filter((f) => ASK_ID.test(f.slice(0, -5)) && f.endsWith(".json"))
    .map((f) => { try { return { f, t: lstatSync(join(asks, f)).mtimeMs }; } catch { return null; } })
    .filter((x) => x !== null).sort((a, b) => a.t - b.t).slice(0, AI.asksPerRun);
  let n = 0;
  for (const { f, t } of files) {
    const id = f.slice(0, -5), path = join(asks, f), at = new Date(d.now).toISOString();
    const raw = d.readPlain(path, 4096);
    let text: string | null = null;
    try { text = raw === null ? null : cleanAsk(JSON.parse(raw)); } catch { /* unreadable */ }
    let answer: Record<string, unknown>;
    if (text === null) answer = { status: "failed", error: "the request could not be read", at };
    else if (Date.now() - t > AI.maxWaitMin * 60_000) answer = { status: "failed", error: "the bot builder was busy; try again, or build it from the menu", at };
    else {
      try {
        const { system, user } = askPrompt(text);
        const r = parseAsk(await d.model.complete(system, user), "My AI Bot");
        answer = "error" in r ? { status: "failed", error: "the model did not give a bot from the menu; try other words, or the menu", at }
          : { status: "ok", name: r.name, choice: r.choice, why: r.why, rules_sha256: r.sha, model: d.model.ref.id, at };
      } catch { answer = { status: "failed", error: "the bot builder could not be reached; try again in a minute", at }; }
    }
    put(join(out, `${id}.json`), answer, 0o644);
    // What people ask for and what they got, for the daily check. The words are scrubbed of addresses and keys.
    appendFileSync(join(logs, `asks-${at.slice(0, 10)}.jsonl`), JSON.stringify({ at, text: text === null ? null : scrub(text).slice(0, ASK.maxText), status: answer.status, rules_sha256: answer.rules_sha256 ?? null }) + "\n", { mode: 0o640 });
    drop(path);
    n++;
    d.log(`ask ${id.slice(0, 6)}: ${answer.status}${answer.rules_sha256 ? ` ${String(answer.rules_sha256).slice(0, 8)}` : ""}`);
  }
  // Answers are read once by the page that asked: kept two days.
  for (const f of readdirSync(out)) { const p = join(out, f); try { if (d.now - lstatSync(p).mtimeMs > AI.keepAnswerDays * 86_400_000) drop(p); } catch { /* gone */ } }
  return n;
}

export interface DesignDeps { dir: string; models: Model[]; fields: Field[]; taken: Set<string>; now: number; log: (s: string) => void }

/** Each model designs one entry. A design whose rules are already on the board or queued is logged and not entered. */
export async function designBots(d: DesignDeps): Promise<number> {
  const q = join(d.dir, "state", "ai-queue"), pub = join(d.dir, "public", "ai");
  for (const x of [q, pub]) mkdirSync(x, { recursive: true });
  const facts = marketFacts(d.fields), { system, user } = designPrompt(facts), at = new Date(d.now).toISOString(), day = at.slice(0, 10);
  const queued = new Set(readdirSync(q).map((f) => f.slice(0, 64)));
  let n = 0;
  for (const m of d.models) {
    let reply: string;
    try { reply = await m.complete(system, user); } catch (e) { d.log(`design ${m.ref.id}: no answer (${(e as Error).message.split("\n")[0].slice(0, 120)})`); continue; }
    const r = parseAsk(reply, `${shortModel(m.ref.id)} Bot`);
    if ("error" in r) { d.log(`design ${m.ref.id}: ${r.error}`); continue; }
    // The record of how it was made, public: the exact prompt (by hash and in full), the facts and the reply.
    const record = `${r.sha}-${sha256(m.ref.id).slice(0, 8)}`;
    put(join(pub, `${record}.json`), { schema: "sledgit.ai-design/1", model: m.ref.id, at, facts, system, user, prompt_sha256: sha256(system + "\n" + user), reply: reply.slice(0, 4000), name: r.name, choice: r.choice, why: r.why, rules_sha256: r.sha }, 0o644);
    if (d.taken.has(r.sha) || queued.has(r.sha)) { d.log(`design ${m.ref.id}: "${r.name}" has the same rules as a bot already entered`); continue; }
    put(join(q, `${r.sha}.json`), { name: r.name, choice: r.choice, day, model: m.ref.id, why: r.why, record });
    queued.add(r.sha);
    n++;
    d.log(`design ${m.ref.id}: "${r.name}" ${r.sha.slice(0, 8)} queued`);
  }
  return n;
}

/** The worker's own queue of AI designs: trusted (it wrote them), so the model claim is kept. */
export function aiQueue(dir: string): { sha: string; path: string; e: { name: string; choice: unknown; model: string; why: string; record?: string } }[] {
  const q = join(dir, "state", "ai-queue");
  if (!existsSync(q)) return [];
  return readdirSync(q).filter((f) => /^[0-9a-f]{64}\.json$/.test(f)).flatMap((f) => {
    try { return [{ sha: f.slice(0, 64), path: join(q, f), e: JSON.parse(readFileSync(join(q, f), "utf8")) }]; } catch { return []; }
  });
}
