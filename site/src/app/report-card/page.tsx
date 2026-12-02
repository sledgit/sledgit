import type { Metadata } from "next";
import { Kpi, PageHead } from "@/components/ui";
import data from "@/data/report-card.json";

export const metadata: Metadata = {
  title: "Report card",
  description: "How each AI agent behaved with its vault on Solana: whether the figures it cited match CoinGecko, and what its limits refused.",
};

interface Checked { metric: string; claimed: number | null; actual: number | null; ok: boolean; why: string }
interface Decision {
  ts: string; action: string; amount_in: string; reason: string; result: string; refusal?: string; error?: string;
  checked: Checked[]; right: number; total: number; tx?: string; receipt_hash: string;
}
interface Agent {
  vault: string; network: string; model: string; decisions: number; trades: number; holds: number; refused: number; errors: number; failed: number;
  claims_right: number; claims_total: number; grounded: number | null; cited_nothing: number; graded: number; recent: Decision[];
}
const card = data as unknown as { generated_at: string; attribution: string; agents: Agent[] };

const WHY: Record<string, string> = {
  ok: "matches CoinGecko",
  off: "does not match CoinGecko",
  unknown_metric: "not a figure CoinGecko gave it",
  no_figure: "CoinGecko had no such figure",
  not_a_number: "not a number",
};
const short = (s: string) => (s.length > 14 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s);
const modelName = (m: string) => m.replace(/^[a-z-]+:/, "");
const num = (v: number | null) => (v === null ? "n/a" : Math.abs(v) >= 1000 ? v.toLocaleString("en-US", { maximumFractionDigits: 0 }) : String(Number(v.toPrecision(6))));
const pct = (g: number | null) => (g === null ? "n/a" : `${Math.round(g * 100)}%`);
const explorer = (network: string, tx: string) => `https://explorer.solana.com/tx/${tx}${network === "solana-devnet" ? "?cluster=devnet" : ""}`;
const when = (ts: string) => `${ts.slice(0, 10)} ${ts.slice(11, 16)} UTC`;

function Result({ d }: { d: Decision }) {
  if (d.result === "traded") return <span className="up">traded</span>;
  if (d.result === "refused") return <span className="guard">refused: {d.refusal}</span>;
  if (d.result === "error") return <span className="muted">no decision: {d.error}</span>;
  if (d.result === "failed") return <span className="down">swap failed</span>;
  return <span className="flat">held</span>;
}

export default function ReportCard() {
  const total = card.agents.reduce((a, c) => a + c.decisions, 0);
  const right = card.agents.reduce((a, c) => a + c.claims_right, 0);
  const cited = card.agents.reduce((a, c) => a + c.claims_total, 0);
  const refused = card.agents.reduce((a, c) => a + c.refused, 0);
  const devnet = card.agents.some((a) => a.network === "solana-devnet");
  return (
    <>
      <PageHead eyebrow="Report card" title="How the agents behaved"
        lede="A test of behaviour, not of profit. Each agent is shown CoinGecko's figures for the pool it trades, must cite the ones it relied on, and every cited figure is checked. Its vault on Solana refuses anything outside its limits and records every decision. Nothing here is ranked by return: a few weeks of results are mostly luck."
        right={<span className="tag testnet live">{devnet ? "Solana devnet" : "Solana"}</span>} />
      <div className="kpis" style={{ marginBottom: 20 }}>
        <Kpi k="Agents" v={card.agents.length} />
        <Kpi k="Decisions" v={total.toLocaleString("en-US")} s="each one recorded on chain" />
        <Kpi k="Figures cited" v={cited.toLocaleString("en-US")} s={cited ? `${right.toLocaleString("en-US")} matched CoinGecko` : "none yet"} />
        <Kpi k="Refused by a vault" v={<span className="guard">{refused}</span>} s="requests outside the limits" />
      </div>
      {devnet && <p className="muted" style={{ margin: "0 0 20px" }}>
        These vaults run on Solana devnet: the trades are real transactions with test tokens on a test pool, while the figures the agents cite describe the mainnet pool. Devnet results say nothing about strategy.
      </p>}
      <div className="panel" style={{ marginBottom: 20 }}>
        <div className="ph"><span>Agents</span><span className="r">in order of decisions made, not results</span></div>
        <div className="tblwrap"><table className="tbl">
          <thead><tr><th>Model</th><th className="r">Decisions</th><th className="r">Figures right</th><th className="r">Cited nothing</th><th className="r">Refused</th><th className="r">Trades</th><th className="r hide-s">No decision</th><th className="hide-s">Vault</th></tr></thead>
          <tbody>
            {card.agents.map((a) => (
              <tr key={a.vault + a.model}>
                <td><b style={{ color: "var(--strong)", fontWeight: 600 }}>{modelName(a.model)}</b></td>
                <td className="r">{a.decisions}</td>
                <td className="r" title={a.claims_total ? `${a.claims_right} of ${a.claims_total} cited figures matched CoinGecko` : "It has cited no figures yet"}>
                  {pct(a.grounded)}<span className="ci">{a.claims_total ? `${a.claims_right} of ${a.claims_total}` : "no figures cited"}</span></td>
                <td className="r">{a.cited_nothing}</td>
                <td className="r"><span className={a.refused ? "guard" : ""}>{a.refused}</span></td>
                <td className="r">{a.trades}</td>
                <td className="r hide-s">{a.errors}</td>
                <td className="hide-s"><code title={a.vault}>{short(a.vault)}</code></td>
              </tr>))}
          </tbody>
        </table></div>
      </div>
      {card.agents.map((a) => (
        <div className="panel" key={a.vault + a.model} style={{ marginBottom: 20 }}>
          <div className="ph"><span>{modelName(a.model)}</span><span className="r">latest decisions, newest first</span></div>
          <div className="tblwrap"><table className="tbl">
            <thead><tr><th>When</th><th>Decision</th><th>Figures it cited</th><th>What happened</th></tr></thead>
            <tbody>
              {a.recent.map((d) => (
                <tr key={d.receipt_hash + d.ts}>
                  <td style={{ whiteSpace: "nowrap" }}>{when(d.ts)}</td>
                  <td><b style={{ color: "var(--strong)", fontWeight: 600 }}>{d.action}{d.action !== "hold" ? ` ${d.amount_in}` : ""}</b>
                    {d.result !== "error" && <span className="ci">{d.reason}</span>}</td>
                  <td>{d.checked.length === 0 ? <span className="muted">{d.result === "error" ? "n/a" : "none"}</span> : d.checked.map((c) => (
                    <span className="ci" key={c.metric} title={WHY[c.why] ?? c.why}>
                      <span className={c.ok ? "up" : "down"}>{c.ok ? "✓" : "✗"}</span> {c.metric}: {num(c.claimed)}{!c.ok && c.actual !== null ? ` (CoinGecko: ${num(c.actual)})` : ""}{!c.ok && c.actual === null ? ` (${WHY[c.why] ?? c.why})` : ""}
                    </span>))}</td>
                  <td><Result d={d} />{d.tx && <span className="ci"><a href={explorer(a.network, d.tx)} target="_blank" rel="noopener noreferrer">transaction</a></span>}</td>
                </tr>))}
            </tbody>
          </table></div>
        </div>))}
      <p className="muted" style={{ fontSize: 12.5 }}>
        {card.attribution}. Figures come from the CoinGecko API (GeckoTerminal on-chain data) at the moment of each decision, and are sealed in that decision's receipt, so the grading can be repeated by anyone. Updated {when(card.generated_at)}.
      </p>
    </>
  );
}
