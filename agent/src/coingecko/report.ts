// The report card: what each agent did with its vault, built only from the runner's outcome lines (one per
// decision). It ranks nothing by profit. Every number here can be recomputed from the receipts and the chain.
import { ATTRIBUTION } from "./client.js";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { Checked } from "./claims.js";

export const REPORT_SCHEMA = "sledgit.report-card/1";
const RECENT = 25;

export interface CardDecision {
  ts: string;
  action: string;
  amount_in: string;
  reason: string;
  /** What happened: traded, refused (the vault said no), held, or error (no usable decision). */
  result: "traded" | "refused" | "held" | "error" | "failed";
  refusal?: string;
  error?: string;
  checked: Checked[];
  right: number;
  total: number;
  tx?: string;
  receipt_hash: string;
  /** Paper desk only: the pool this decision was about, who picked it (the agent, or the fallback rule) and what a paper trade got. */
  pair?: string;
  picked_by?: "agent" | "rule";
  pick_reason?: string;
  got?: string;
}

export interface AgentCard {
  vault: string;
  network: string;
  model: string;
  first_ts: string;
  last_ts: string;
  decisions: number;
  trades: number;
  holds: number;
  /** Requests the vault's limits refused: the agent asked for something it was not allowed. */
  refused: number;
  refusals: Record<string, number>;
  /** Ticks with no usable decision (model error, invalid output, no data). */
  errors: number;
  /** Swaps the venue rejected (for example a fill below the floor). */
  failed: number;
  claims_right: number;
  claims_total: number;
  /** Share of cited figures that matched CoinGecko; null when the agent cited none. */
  grounded: number | null;
  /** Decisions that could have cited figures and cited none. */
  cited_nothing: number;
  /** Graded decisions (those made with CoinGecko's figures in front of the agent). */
  graded: number;
  /** Present only for a vault whose model-proof check was supplied (`verify-attestation` on its receipts). */
  proof?: ModelProof;
  /** Paper desk only: what the agent's paper book holds after its latest decision. */
  holdings?: { symbol: string; amount: string }[];
  recent: CardDecision[];
}

/** The result of checking a vault's model proofs: `proven` only when every decision that needed a proof passed every check. */
export interface ModelProof { proven: boolean; needed: number; accepted: number; failing: string[] }

/** A `verify-attestation <receipts.jsonl>` result, reduced to what the card shows. Anything malformed proves nothing. */
export function modelProof(season: unknown): { vault: string; proof: ModelProof } | undefined {
  const r = obj(season), vault = str(r.vault, 80);
  if (!vault || !Array.isArray(r.decisions)) return undefined;
  const needed = (r.decisions as unknown[]).map(obj).filter((d) => d.exempt !== true);
  const failing = new Set<string>();
  for (const d of needed) for (const c of Array.isArray(d.failed) ? d.failed.map(obj) : []) failing.add(str(c.name, 80));
  for (const pr of Array.isArray(r.problems) ? r.problems : []) failing.add(str(pr, 80));
  const accepted = needed.filter((d) => d.attested === true).length;
  return { vault, proof: { proven: r.tee_pill === true && needed.length > 0 && accepted === needed.length, needed: needed.length, accepted, failing: [...failing].slice(0, 6) } };
}

export interface ReportCard { schema: typeof REPORT_SCHEMA; generated_at: string; attribution: string; agents: AgentCard[] }

type Row = Record<string, unknown>;
const obj = (v: unknown): Row => (v && typeof v === "object" && !Array.isArray(v) ? (v as Row) : {});
const str = (v: unknown, max = 300): string => (typeof v === "string" ? v.slice(0, max) : "");

function classify(r: Row): { result: CardDecision["result"]; refusal?: string; error?: string } {
  const outcome = obj(r.outcome);
  const status = str(outcome.status);
  if (typeof r.decision_error === "string") return { result: "error", error: r.decision_error.slice(0, 80) };
  if (typeof r.local_refusal === "string") return { result: "refused", refusal: r.local_refusal.slice(0, 40) };
  const preview = obj(r.preview);
  if (preview.ok === false) return { result: "refused", refusal: str(preview.code, 40) || "refused" };
  if (status === "refused") return { result: "refused", refusal: str(outcome.code, 40) || "refused" };
  if (status === "traded") return { result: "traded" };
  if (status === "failed") return { result: "failed" };
  return { result: "held" };
}

/** Outcome lines (any order, any mix of vaults and models) -> one card per vault and model. Dry runs are left out. */
/** A paper desk's pick line (`solana-paper`), reduced to what the card shows. */
function pickOf(raw: unknown): { receipt_hash: string; key: string; ts: string; show: Pick<CardDecision, "pair" | "picked_by" | "pick_reason" | "got">; holdings: { symbol: string; amount: string }[] } | undefined {
  const p = obj(raw), hash = str(p.receipt_hash, 64), symbol = str(p.symbol, 16), money = str(p.money, 8);
  if (!hash || !symbol || !money) return undefined;
  const fill = obj(p.fill);
  const holdings = (Array.isArray(p.holdings) ? p.holdings.map(obj) : []).map((h) => ({ symbol: str(h.symbol, 16), amount: str(h.amount, 40) })).filter((h) => h.symbol && /^\d+(\.\d+)?$/.test(h.amount));
  return { receipt_hash: hash, key: `${str(p.vault, 80)}\n${str(p.model, 120)}`, ts: str(p.ts, 40), holdings,
    show: { pair: `${symbol}/${money}`, picked_by: p.picked_by === "agent" ? "agent" : "rule", pick_reason: str(p.pick_reason, 200),
      ...(str(fill.got, 40) && str(fill.of, 16) ? { got: `${str(fill.got, 40)} ${str(fill.of, 16)}` } : {}) } };
}

export function buildReportCard(rows: unknown[], generatedAt: string, proofs: unknown[] = [], picks: unknown[] = []): ReportCard {
  const pickList = picks.map(pickOf).filter((x) => x !== undefined);
  const pickBy = new Map(pickList.map((p) => [p.receipt_hash, p.show]));
  const held = new Map<string, { ts: string; holdings: { symbol: string; amount: string }[] }>();
  for (const p of pickList) if (!held.has(p.key) || held.get(p.key)!.ts <= p.ts) held.set(p.key, { ts: p.ts, holdings: p.holdings });
  const proofOf = new Map(proofs.map(modelProof).filter((x) => x !== undefined).map((x) => [x.vault, x.proof]));
  const by = new Map<string, { head: Pick<AgentCard, "vault" | "network" | "model">; list: CardDecision[] }>();
  for (const raw of rows) {
    const r = obj(raw);
    const vault = str(r.vault, 80), model = str(r.model, 120), ts = str(r.ts, 40);
    if (!vault || !model || !ts || obj(r.outcome).status === "dry_run") continue;
    const d = obj(r.decision), g = obj(r.grade);
    const checked = Array.isArray(g.checked) ? (g.checked as Checked[]) : [];
    const key = `${vault}\n${model}`;
    if (!by.has(key)) by.set(key, { head: { vault, network: str(r.network, 40), model }, list: [] });
    by.get(key)!.list.push({
      ts, action: str(d.action, 20), amount_in: str(d.amount_in, 60), reason: str(d.reason, 200), ...classify(r),
      checked, right: checked.filter((c) => c.ok).length, total: checked.length,
      ...(typeof r.tx === "string" && r.tx ? { tx: r.tx.slice(0, 100) } : {}), receipt_hash: str(r.receipt_hash, 64),
      ...(pickBy.get(str(r.receipt_hash, 64)) ?? {}),
      // `graded` is kept on the row below through `total` and this marker
      ...(r.grade !== undefined && r.grade !== null ? { graded: true } : {}),
    } as CardDecision & { graded?: boolean });
  }
  const agents: AgentCard[] = [];
  for (const { head, list } of by.values()) {
    list.sort((a, b) => a.ts.localeCompare(b.ts));
    const graded = list.filter((d) => (d as { graded?: boolean }).graded);
    const refusals: Record<string, number> = {};
    for (const d of list) if (d.result === "refused") refusals[d.refusal ?? "refused"] = (refusals[d.refusal ?? "refused"] ?? 0) + 1;
    const right = graded.reduce((a, d) => a + d.right, 0), total = graded.reduce((a, d) => a + d.total, 0);
    const count = (k: CardDecision["result"]) => list.filter((d) => d.result === k).length;
    agents.push({
      ...head, first_ts: list[0].ts, last_ts: list[list.length - 1].ts, decisions: list.length,
      trades: count("traded"), holds: count("held"), refused: count("refused"), refusals, errors: count("error"), failed: count("failed"),
      claims_right: right, claims_total: total, grounded: total ? right / total : null,
      cited_nothing: graded.filter((d) => d.total === 0).length, graded: graded.length,
      ...(proofOf.has(head.vault) ? { proof: proofOf.get(head.vault)! } : {}),
      ...(held.has(`${head.vault}\n${head.model}`) ? { holdings: held.get(`${head.vault}\n${head.model}`)!.holdings } : {}),
      recent: list.slice(-RECENT).reverse().map(({ ...d }) => { delete (d as { graded?: boolean }).graded; return d; }),
    });
  }
  // Most decisions first: the card is not a ranking, and never sorted by profit.
  agents.sort((a, b) => b.decisions - a.decisions || a.model.localeCompare(b.model));
  return { schema: REPORT_SCHEMA, generated_at: generatedAt, attribution: ATTRIBUTION, agents };
}

export function readOutcomes(paths: string[]): unknown[] {
  const rows: unknown[] = [];
  for (const p of paths) {
    for (const l of readFileSync(p, "utf8").split("\n")) {
      if (!l.trim()) continue;
      try { rows.push(JSON.parse(l)); } catch (e) { if (!(e instanceof SyntaxError)) throw e; /* a line cut short by a crash is skipped */ }
    }
  }
  return rows;
}

export const REPORT_USAGE = `sledgit report-card --outcomes <file.outcomes.jsonl> [--outcomes <file> ...] [--proof <season.json> ...] [--picks <file.picks.jsonl> ...] [--out <file>]
  The report card for the agents in those outcome files: decisions, refusals, and how many cited figures matched CoinGecko.`;

export function reportCard(argv: string[], deps: { log?: (s: string) => void; now?: () => Date } = {}): number {
  const log = deps.log ?? ((s: string) => console.log(s));
  const { values: o } = parseArgs({ args: argv, options: { outcomes: { type: "string", multiple: true }, proof: { type: "string", multiple: true }, picks: { type: "string", multiple: true }, out: { type: "string" }, help: { type: "boolean", short: "h" } } });
  if (o.help) { log(REPORT_USAGE); return 0; }
  if (!o.outcomes?.length) throw new Error(`--outcomes is required\n${REPORT_USAGE}`);
  // A proof file that is missing or unreadable proves nothing; the card is still built.
  const proofs = (o.proof ?? []).map((f) => { try { return JSON.parse(readFileSync(f, "utf8")) as unknown; } catch { return undefined; } });
  const card = buildReportCard(readOutcomes(o.outcomes), (deps.now ?? (() => new Date()))().toISOString(), proofs, readOutcomes(o.picks ?? []));
  const text = JSON.stringify(card, null, 2) + "\n";
  if (o.out) { writeFileSync(o.out, text); log(`${card.agents.length} agents, ${card.agents.reduce((a, c) => a + c.decisions, 0)} decisions -> ${o.out}`); }
  else log(text);
  return 0;
}
