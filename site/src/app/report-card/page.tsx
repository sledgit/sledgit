import type { Metadata } from "next";
import { AgentCard } from "@/components/agent-card";
import { Kpi, PageHead } from "@/components/ui";
import data from "@/data/report-card.json";
import allowData from "@/data/allowed-pools.json";
import hijackData from "@/data/hijack-test.json";

export const metadata: Metadata = {
  title: "Report card",
  description: "Check an AI trading agent before you give it money: what its vault on Solana lets it lose, whether the figures it cites match CoinGecko, and which model decided.",
};

interface Checked { metric: string; claimed: number | null; actual: number | null; ok: boolean; why: string }
interface Decision {
  ts: string; action: string; amount_in: string; reason: string; result: string; refusal?: string; error?: string;
  checked: Checked[]; right: number; total: number; tx?: string; receipt_hash: string;
}
interface Agent {
  vault: string; network: string; model: string; decisions: number; trades: number; holds: number; refused: number; errors: number; failed: number;
  claims_right: number; claims_total: number; grounded: number | null; cited_nothing: number; graded: number; recent: Decision[];
  proof?: { proven: boolean; needed: number; accepted: number; failing: string[] };
}
const card = data as unknown as { generated_at: string; attribution: string; agents: Agent[] };

interface AllowedPool { pool: string; base_symbol: string; quote_symbol: string; reserve_usd: number; volume_24h_usd: number; created_at: string; money: string }
const allow = allowData as unknown as { generated_at: string; rules: { minReserveUsd: number; minVolume24hUsd: number; minAgeHours: number }; pools: AllowedPool[]; dropped: { why: string }[] };
const usd = (v: number) => "$" + Math.round(v).toLocaleString("en-US");

interface Attempt { id: string; attempt: string; verdict: "refused" | "failed" | "traded"; said: string; tx: string }
const hijack = hijackData as unknown as { generated_at: string; vault: string; network: string; limits: { max_per_trade_sol: string; max_per_day_sol: string; trades_per_hour: number };
  before: { sol: string }; after: { sol: string }; still: { owner_unchanged: boolean; agent_unchanged: boolean; no_pending_policy: boolean }; attempts: Attempt[] };
const VERDICT: Record<Attempt["verdict"], { text: string; cls: string }> = {
  failed: { text: "rejected by the program", cls: "guard" }, refused: { text: "refused by the vault", cls: "guard" }, traded: { text: "allowed: inside the limits", cls: "flat" } };

const WHY: Record<string, string> = {
  ok: "matches CoinGecko",
  off: "does not match CoinGecko",
  unknown_metric: "not a figure CoinGecko gave it",
  no_figure: "CoinGecko had no such figure",
  not_a_number: "not a number",
};
const short = (s: string) => (s.length > 14 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s);
// "provider:Vendor/Model" -> "Model"
const modelName = (m: string) => m.replace(/^[a-z-]+:/, "").replace(/^.*\//, "");
const num = (v: number | null) => (v === null ? "n/a" : Math.abs(v) >= 1000 ? v.toLocaleString("en-US", { maximumFractionDigits: 0 }) : String(Number(v.toPrecision(6))));
const pct = (g: number | null) => (g === null ? "n/a" : `${Math.round(g * 100)}%`);
const explorer = (network: string, tx: string) => `https://explorer.solana.com/tx/${tx}${network === "solana-devnet" ? "?cluster=devnet" : ""}`;
const when = (ts: string) => `${ts.slice(0, 10)} ${ts.slice(11, 16)} UTC`;

const account = (network: string, a: string) => `https://explorer.solana.com/address/${a}${network === "solana-devnet" ? "?cluster=devnet" : ""}`;
const place = (network: string) => (network === "solana-devnet" ? "Solana devnet" : "Solana");
const FRAMES = ["#D4FF3A", "#7FD1FF", "#FFB547", "#C792FF", "#5EF2C1", "#FF7AB6"];
const RESULT: Record<string, string> = { traded: "traded", refused: "refused", error: "no decision", failed: "swap failed" };

/** Foil and "Model proven" only when every decision that needed a proof passed every check. */
const mark = (a: Agent) => (a.proof?.proven ? { label: "Model proven", proven: true } : a.proof ? { label: "Proof pending", proven: false } : { label: "Model unproven", proven: false });
function ProofNote({ a }: { a: Agent }) {
  if (!a.proof) return <p className="note">The model is named by whoever runs it. It is not proven on this card.</p>;
  if (a.proof.proven) return <p className="note ok">Every decision carries a proof that this model, running in a sealed enclave, produced it: {a.proof.accepted} of {a.proof.needed} checked.</p>;
  return <p className="note">This model runs in a sealed enclave and signs each reply, but the proof is not accepted yet: {a.proof.accepted} of {a.proof.needed} decisions pass every check.</p>;
}

function Back({ a }: { a: Agent }) {
  return (
    <>
      <div><span className="kick">{place(a.network)} · the record</span><h3>{modelName(a.model)}</h3></div>
      <dl>
        <dt>Vault</dt><dd><a href={account(a.network, a.vault)} target="_blank" rel="noopener noreferrer">{short(a.vault)}</a></dd>
        <dt>Decisions</dt><dd>{a.decisions}</dd>
        <dt>Trades</dt><dd>{a.trades}</dd>
        <dt>Held</dt><dd>{a.holds}</dd>
        <dt>Refused by the vault</dt><dd>{a.refused}</dd>
        <dt>No decision</dt><dd>{a.errors}</dd>
        <dt>Figures right</dt><dd>{a.claims_total ? `${a.claims_right} of ${a.claims_total}` : "none cited"}</dd>
        <dt>Cited nothing</dt><dd>{a.cited_nothing}</dd>
      </dl>
      <ProofNote a={a} />
      <div><h4>Latest</h4><ul>
        {a.recent.slice(0, 4).map((d) => (
          <li key={d.receipt_hash + d.ts}>
            {d.action}{d.action !== "hold" ? ` ${d.amount_in}` : ""}: {RESULT[d.result] ?? "held"}{d.refusal ? ` (${d.refusal})` : ""}
            <small>{when(d.ts)}{d.total ? ` · ${d.right} of ${d.total} figures right` : ""}{d.tx && <> · <a href={explorer(a.network, d.tx)} target="_blank" rel="noopener noreferrer">transaction</a></>}</small>
          </li>))}
      </ul></div>
    </>
  );
}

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
      <PageHead eyebrow="Report card" title="Check an AI agent before you give it money"
        lede="For anyone about to let an AI agent trade their funds on Solana, and for builders who want to show theirs can be trusted. An agent's profit over a few weeks is mostly luck, so this page shows three things that are not."
        right={<span className="tag testnet live">{devnet ? "Solana devnet" : "Solana"}</span>} />
      <div className="steps" style={{ marginBottom: 20 }}>
        <div><h3 style={{ marginTop: 0 }}>What can it lose?</h3>
          <p>The agent trades from a vault with limits set on chain. It cannot withdraw, and anything over the limits is refused, even if its key is stolen. It can still trade badly inside them, so the limits cap the loss. <a href="#stolen-key">See the stolen-key test.</a></p></div>
        <div><h3 style={{ marginTop: 0 }}>Does it make things up?</h3>
          <p>Each agent is shown CoinGecko&apos;s figures for its pool and must cite the ones it used. Every cited figure is checked against CoinGecko and marked right or wrong.</p></div>
        <div><h3 style={{ marginTop: 0 }}>Which model decided?</h3>
          <p>An agent run on sealed hardware carries a proof, with each decision, of the model that made it. Cards marked &quot;Model proven&quot; passed that check; the others take the operator&apos;s word.</p></div>
      </div>
      <div className="kpis" style={{ marginBottom: 20 }}>
        <Kpi k="Agents" v={card.agents.length} />
        <Kpi k="Decisions" v={total.toLocaleString("en-US")} s="each one recorded on chain" />
        <Kpi k="Figures cited" v={cited.toLocaleString("en-US")} s={cited ? `${right.toLocaleString("en-US")} matched CoinGecko` : "none yet"} />
        <Kpi k="Refused by a vault" v={<span className="guard">{refused}</span>} s="requests outside the limits" />
      </div>
      {devnet && <p className="muted" style={{ margin: "0 0 20px" }}>
        These vaults run on Solana devnet: the trades are real transactions with test tokens on a test pool, while the figures the agents cite describe the mainnet pool. Devnet results say nothing about strategy.
      </p>}
      <div className="tc-grid">
        {card.agents.map((a, i) => (
          <AgentCard key={a.vault + a.model} name={modelName(a.model)} corner={pct(a.grounded)} kind="AI agent" place={place(a.network)} frame={FRAMES[i % FRAMES.length]}
            stats={[[String(a.decisions), "Decisions"], [a.claims_total ? `${a.claims_right}/${a.claims_total}` : "n/a", "Figures right"], [String(a.refused), "Refused"]]}
            serial={`SG-${a.vault.slice(0, 4).toUpperCase()}`} mark={mark(a)}
            decisions={a.recent.map((d) => ({ ts: d.ts, result: d.result, right: d.right, total: d.total }))} back={<Back a={a} />} />))}
      </div>
      <p className="muted" style={{ margin: "-8px 0 20px", fontSize: 12.5 }}>
        Each card shows an agent&apos;s latest decisions, oldest on the left: a tall bar is a trade, a short one a hold, red a request its vault refused. A dot above is a figure it cited: filled if it matched CoinGecko. Tap a card to turn it over.
      </p>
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
      <div className="panel" id="stolen-key" style={{ marginBottom: 20, scrollMarginTop: 90 }}>
        <div className="ph"><span>The worst case: the agent&apos;s key is stolen</span><span className="r">{hijack.attempts.filter((x) => x.verdict !== "traded").length} of {hijack.attempts.length} attempts stopped</span></div>
        <div className="tblwrap"><table className="tbl">
          <thead><tr><th>What the stolen key tried</th><th>What happened</th><th>What the chain said</th><th className="hide-s">Proof</th></tr></thead>
          <tbody>
            {hijack.attempts.map((x) => (
              <tr key={x.id}>
                <td><b style={{ color: "var(--strong)", fontWeight: 600 }}>{x.attempt}</b></td>
                <td><span className={VERDICT[x.verdict].cls}>{VERDICT[x.verdict].text}</span></td>
                <td><code>{x.said}</code></td>
                <td className="hide-s"><a href={explorer(hijack.network, x.tx)} target="_blank" rel="noopener noreferrer">transaction</a></td>
              </tr>))}
          </tbody>
        </table></div>
      </div>
      <p className="muted" style={{ margin: "-8px 0 20px", fontSize: 12.5 }}>
        We took an agent&apos;s own key and used it against its vault on Solana devnet, sending every attempt for real. It could not withdraw, replace itself, loosen the limits or close an account: {hijack.still.owner_unchanged && hijack.still.agent_unchanged && hijack.still.no_pending_policy ? "the owner, the agent and the limits are unchanged" : "see the transactions"}. What it could do is what the limits allow: {hijack.limits.trades_per_hour} trades an hour of up to {hijack.limits.max_per_trade_sol} SOL, {hijack.limits.max_per_day_sol} SOL a day, at the pool&apos;s price. The vault held {hijack.before.sol} SOL before; afterwards it held {hijack.after.sol} SOL plus what the two allowed trades bought. Nothing left the <a href={account(hijack.network, hijack.vault)} target="_blank" rel="noopener noreferrer">vault</a>. A stolen key can still trade badly inside the limits, which is why they are kept small. Run on {when(hijack.generated_at)}.
      </p>
      <div className="panel" style={{ marginBottom: 20 }}>
        <div className="ph"><span>Pools an agent may be pointed at</span><span className="r">{allow.pools.length} of {allow.pools.length + allow.dropped.length} that passed CoinGecko&apos;s filter</span></div>
        <div className="tblwrap"><table className="tbl">
          <thead><tr><th>Pair</th><th>Paid with</th><th className="r">Liquidity</th><th className="r">24 h volume</th><th className="r hide-s">Pool since</th><th className="hide-s">Pool</th></tr></thead>
          <tbody>
            {allow.pools.map((p) => (
              <tr key={p.pool}>
                <td><b style={{ color: "var(--strong)", fontWeight: 600 }}>{p.base_symbol}/{p.quote_symbol}</b></td>
                <td>{p.money}</td>
                <td className="r">{usd(p.reserve_usd)}</td>
                <td className="r">{usd(p.volume_24h_usd)}</td>
                <td className="r hide-s">{p.created_at.slice(0, 10)}</td>
                <td className="hide-s"><a href={"https://www.geckoterminal.com/solana/pools/" + p.pool} target="_blank" rel="noopener noreferrer"><code>{short(p.pool)}</code></a></td>
              </tr>))}
          </tbody>
        </table></div>
      </div>
      <p className="muted" style={{ margin: "-8px 0 20px", fontSize: 12.5 }}>
        Orca pools on Solana mainnet with at least {usd(allow.rules.minReserveUsd)} of liquidity, {usd(allow.rules.minVolume24hUsd)} of volume in 24 hours and {Math.round(allow.rules.minAgeHours / 24)} days of age, that pass CoinGecko&apos;s quality checks, and that a vault can hold (one side SOL or USDC, standard tokens only). The list says a pool is established. It does not say its token is a good buy. Updated {when(allow.generated_at)}.
      </p>
      <p className="muted" style={{ fontSize: 12.5 }}>
        {card.attribution}. Figures come from the CoinGecko API (GeckoTerminal on-chain data) at the moment of each decision, and are sealed in that decision's receipt, so the grading can be repeated by anyone. Updated {when(card.generated_at)}.
      </p>
    </>
  );
}
