import type { Metadata } from "next";
import { AgentCard } from "@/components/agent-card";
import { Kpi, PageHead, Section } from "@/components/ui";
import data from "@/data/report-card.json";
import allowData from "@/data/allowed-pools.json";
import hijackData from "@/data/hijack-test.json";

export const metadata: Metadata = {
  title: "A wallet your trading agent can't drain",
  description: "AI trading agents on Solana with limits a stolen key cannot get around: the stolen-key test, agents scouting small tokens with CoinGecko data, and proof of which model decided.",
};

interface Checked { metric: string; claimed: number | null; actual: number | null; ok: boolean; why: string }
interface Decision {
  ts: string; action: string; amount_in: string; reason: string; result: string; refusal?: string; error?: string;
  checked: Checked[]; right: number; total: number; tx?: string; receipt_hash: string;
  pair?: string; picked_by?: "agent" | "rule"; pick_reason?: string; got?: string;
}
interface Agent {
  vault: string; network: string; model: string; decisions: number; trades: number; holds: number; refused: number; errors: number; failed: number;
  claims_right: number; claims_total: number; grounded: number | null; cited_nothing: number; graded: number; recent: Decision[];
  proof?: { proven: boolean; needed: number; accepted: number; failing: string[] };
  holdings?: { symbol: string; amount: string }[];
}
const PAPER = "solana-paper";
const PAPER_RULES = "2 SOL and 200 USDC, at most 0.25 SOL or 25 USDC a trade, 1 SOL or 100 USDC a day, 2 trades an hour";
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
// Paper decisions are recorded on devnet.
const cluster = (network: string) => (network === "solana-devnet" || network === PAPER ? "?cluster=devnet" : "");
const explorer = (network: string, tx: string) => `https://explorer.solana.com/tx/${tx}${cluster(network)}`;
const when = (ts: string) => `${ts.slice(0, 10)} ${ts.slice(11, 16)} UTC`;

const account = (network: string, a: string) => `https://explorer.solana.com/address/${a}${cluster(network)}`;
const place = (network: string) => (network === PAPER ? "Mainnet data · paper" : network === "solana-devnet" ? "Solana devnet" : "Solana");
const FRAMES = ["#D4FF3A", "#7FD1FF", "#FFB547", "#C792FF", "#5EF2C1", "#FF7AB6"];
const RESULT: Record<string, string> = { traded: "traded", refused: "refused", error: "no decision", failed: "swap failed" };

/** Foil and "Model proven" only when every decision that needed a proof passed every check. */
const mark = (a: Agent) => (a.proof?.proven ? { label: "Model proven", proven: true } : a.proof ? { label: "Proof pending", proven: false } : { label: "Model unproven", proven: false });
function ProofLine({ a }: { a: Agent }) {
  const p = a.proof!;
  return p.proven ? <>Every decision that needed a proof has one that passes every check: {p.accepted} of {p.needed}.</>
    : <>{p.accepted} of {p.needed} decisions pass every check; the rest are pending review of a new version of the service.</>;
}
function ProofNote({ a }: { a: Agent }) {
  if (a.network === PAPER) return <p className="note">Paper desk: no token moves. Each decision is recorded on Solana devnet. The model is named by whoever runs it.</p>;
  if (!a.proof) return <p className="note">The model is named by whoever runs it. It is not proven on this card.</p>;
  if (a.proof.proven) return <p className="note ok">Every decision carries a proof that this model, running in a sealed enclave, produced it: {a.proof.accepted} of {a.proof.needed} checked.</p>;
  return <p className="note">This model runs in a sealed enclave and signs each reply, but the proof is not accepted yet: {a.proof.accepted} of {a.proof.needed} decisions pass every check.</p>;
}

function Back({ a }: { a: Agent }) {
  return (
    <>
      <div><span className="kick">{place(a.network)} · the record</span><h3>{modelName(a.model)}</h3></div>
      <dl>
        <dt>{a.network === PAPER ? "Record" : "Vault"}</dt><dd><a href={account(a.network, a.vault)} target="_blank" rel="noopener noreferrer">{short(a.vault)}</a></dd>
        <dt>Decisions</dt><dd>{a.decisions}</dd>
        <dt>Trades</dt><dd>{a.trades}</dd>
        <dt>Held</dt><dd>{a.holds}</dd>
        <dt>Refused by the limits</dt><dd>{a.refused}</dd>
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

function Result({ d, paper }: { d: Decision; paper?: boolean }) {
  if (d.result === "traded") return <span className="up">{paper ? "paper trade" : "traded"}</span>;
  if (d.result === "refused") return <span className="guard">refused: {d.refusal}</span>;
  if (d.result === "error") return <span className="muted">no decision: {d.error}</span>;
  if (d.result === "failed") return <span className="down">{paper ? "not recorded" : "swap failed"}</span>;
  return <span className="flat">held</span>;
}

function Cards({ agents, kind, from }: { agents: Agent[]; kind: string; from: number }) {
  return (
    <div className="tc-grid">
      {agents.map((a, i) => (
        <AgentCard key={a.vault + a.model + a.network} name={modelName(a.model)} corner={pct(a.grounded)} kind={kind} place={place(a.network)} frame={FRAMES[(from + i) % FRAMES.length]}
          stats={[[String(a.decisions), "Decisions"], [a.claims_total ? `${a.claims_right}/${a.claims_total}` : "n/a", "Figures right"], [String(a.refused), "Refused"]]}
          serial={`SG-${a.vault.slice(0, 4).toUpperCase()}`} mark={a.network === PAPER ? { label: "Paper", proven: false } : mark(a)}
          decisions={a.recent.map((d) => ({ ts: d.ts, result: d.result, right: d.right, total: d.total }))} back={<Back a={a} />} />))}
    </div>);
}

function Decisions({ a }: { a: Agent }) {
  const paper = a.network === PAPER;
  return (
    <div className="panel" style={{ marginBottom: 20 }}>
      <div className="ph"><span>{modelName(a.model)}</span><span className="r">{paper && a.holdings?.length ? `paper book: ${a.holdings.map((h) => `${num(Number(h.amount))} ${h.symbol}`).join(", ")}` : "latest decisions, newest first"}</span></div>
      <div className="tblwrap"><table className="tbl">
        <thead><tr><th>When</th>{paper && <th>Token it picked</th>}<th>Decision</th><th>Figures it cited</th><th>What happened</th></tr></thead>
        <tbody>
          {a.recent.map((d) => (
            <tr key={d.receipt_hash + d.ts}>
              <td style={{ whiteSpace: "nowrap" }}>{when(d.ts)}</td>
              {paper && <td><b style={{ color: "var(--strong)", fontWeight: 600 }}>{d.pair ?? "n/a"}</b>
                <span className="ci">{d.picked_by === "agent" ? d.pick_reason : "picked by the fallback rule: the agent gave no usable pick"}</span></td>}
              <td><b style={{ color: "var(--strong)", fontWeight: 600 }}>{d.action}{d.action !== "hold" ? ` ${d.amount_in}` : ""}</b>
                {d.result !== "error" && <span className="ci">{d.reason}</span>}</td>
              <td>{d.checked.length === 0 ? <span className="muted">{d.result === "error" ? "n/a" : "none"}</span> : d.checked.map((c) => (
                <span className="ci" key={c.metric} title={WHY[c.why] ?? c.why}>
                  <span className={c.ok ? "up" : "down"}>{c.ok ? "✓" : "✗"}</span> {c.metric}: {num(c.claimed)}{!c.ok && c.actual !== null ? ` (CoinGecko: ${num(c.actual)})` : ""}{!c.ok && c.actual === null ? ` (${WHY[c.why] ?? c.why})` : ""}
                </span>))}</td>
              <td><Result d={d} paper={paper} />{d.got && <span className="ci">got {d.got}</span>}
                {d.tx && <span className="ci"><a href={explorer(a.network, d.tx)} target="_blank" rel="noopener noreferrer">{paper ? "record on devnet" : "transaction"}</a></span>}</td>
            </tr>))}
        </tbody>
      </table></div>
    </div>);
}

export default function ReportCard() {
  const desk = card.agents.filter((a) => a.network === PAPER), vaults = card.agents.filter((a) => a.network !== PAPER);
  const sum = (list: Agent[], f: (a: Agent) => number) => list.reduce((n, a) => n + f(a), 0);
  const total = sum(card.agents, (a) => a.decisions), right = sum(card.agents, (a) => a.claims_right), cited = sum(card.agents, (a) => a.claims_total);
  const refused = sum(card.agents, (a) => a.refused);
  const stopped = hijack.attempts.filter((x) => x.verdict !== "traded").length;
  const intact = hijack.still.owner_unchanged && hijack.still.agent_unchanged && hijack.still.no_pending_policy;
  const sealed = vaults.find((a) => a.proof);
  // The desk buys a token with SOL or USDC, so a pool whose token is itself the money is not on its list.
  const pickable = allow.pools.filter((p) => (p.quote_symbol === "SOL" || p.quote_symbol === "USDC") && p.base_symbol !== "SOL" && p.base_symbol !== "USDC");
  return (
    <>
      <PageHead eyebrow="For anyone giving an AI agent money to trade" title="A wallet your trading agent can't drain"
        lede="If you give an agent money to trade, what stops it going over your budget, or a thief with its key taking the lot? Most limits live in software the agent or the thief controls. A Sledgit vault keeps them in a Solana program: the agent can trade inside its limits and can never withdraw. We stole an agent's key to show what a thief gets."
        right={<span className="tag testnet live">Solana devnet</span>} />
      <div className="kpis" style={{ marginBottom: 20 }}>
        <Kpi k="Took the agent's key and tried" v={hijack.attempts.length} s="ways to get the money out" />
        <Kpi k="Stopped on chain" v={<span className="guard">{stopped}</span>} s="rejected by the program or refused by the vault" />
        <Kpi k="Left the vault" v="0 SOL" s={intact ? "owner, agent and limits unchanged" : "see the transactions"} />
        <Kpi k="Most a thief can do" v={`${hijack.limits.max_per_day_sol} SOL a day`} s={`in trades of up to ${hijack.limits.max_per_trade_sol} SOL, at the pool's price`} />
      </div>
      <div className="panel" id="stolen-key" style={{ marginBottom: 20, scrollMarginTop: 90 }}>
        <div className="ph"><span>The stolen-key test</span><span className="r">{stopped} of {hijack.attempts.length} attempts stopped</span></div>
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
      <p className="muted" style={{ margin: "-8px 0 0", fontSize: 12.5 }}>
        We used an agent&apos;s own key against its vault on Solana devnet and sent every attempt for real. It could not withdraw, replace itself, loosen the limits or close an account. What it could do is what the limits allow: {hijack.limits.trades_per_hour} trades an hour of up to {hijack.limits.max_per_trade_sol} SOL, {hijack.limits.max_per_day_sol} SOL a day, at the pool&apos;s price. The vault held {hijack.before.sol} SOL before; afterwards it held {hijack.after.sol} SOL plus what the two allowed trades bought. Nothing left the <a href={account(hijack.network, hijack.vault)} target="_blank" rel="noopener noreferrer">vault</a>. A stolen key can still trade badly inside the limits, which is why they are kept small. The program is reviewed but not externally audited, and runs on devnet only. Run on {when(hijack.generated_at)}.
      </p>

      <Section eyebrow="Agents at work" title="Scouting small tokens, on paper"
        lede={<>Each hour an agent is shown the pools below with CoinGecko&apos;s live figures, picks one, and decides to buy, sell or hold it. It must cite the figures it relied on, and every cited figure is checked against CoinGecko and marked right or wrong. The trades are on paper: no token moves. The figures are real, the limits are checked like a vault&apos;s, and each decision is written to Solana devnet before its result exists, so the record cannot be rewritten afterwards.</>}>
        {desk.length === 0 ? <p className="muted">The paper desk has not made a decision yet.</p> : <>
          <Cards agents={desk} kind="Paper desk" from={0} />
          <p className="muted" style={{ margin: "-8px 0 20px", fontSize: 12.5 }}>
            Each card shows an agent&apos;s latest decisions, oldest on the left: a tall bar is a trade, a short one a hold, red a request its limits refused. A dot above is a figure it cited: filled if it matched CoinGecko. Tap a card to turn it over. Every agent starts with the same paper money ({PAPER_RULES}). A paper fill is CoinGecko&apos;s pool price less 1% for fees and price impact, which is an estimate: a real trade in a small pool can do worse. Nothing here is ranked by return.
          </p>
          {desk.map((a) => <Decisions key={a.vault + a.model} a={a} />)}
        </>}
        <div className="panel" style={{ marginBottom: 20 }}>
          <div className="ph"><span>Pools an agent may pick from</span><span className="r">{pickable.length} of {allow.pools.length + allow.dropped.length} that passed CoinGecko&apos;s filter</span></div>
          <div className="tblwrap"><table className="tbl">
            <thead><tr><th>Pair</th><th>Paid with</th><th className="r">Liquidity</th><th className="r">24 h volume</th><th className="r hide-s">Pool since</th><th className="hide-s">Pool</th></tr></thead>
            <tbody>
              {pickable.map((p) => (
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
        <p className="muted" style={{ margin: "-8px 0 0", fontSize: 12.5 }}>
          Orca pools on Solana mainnet with at least {usd(allow.rules.minReserveUsd)} of liquidity, {usd(allow.rules.minVolume24hUsd)} of volume in 24 hours and {Math.round(allow.rules.minAgeHours / 24)} days of age, that pass CoinGecko&apos;s quality checks, and that a vault can hold (one side SOL or USDC, standard tokens only). The list says a pool is established. It does not say its token is a good buy. Updated {when(allow.generated_at)}.
        </p>
      </Section>

      <Section eyebrow="Agents at work" title="Trading from real vaults"
        lede="The same agents, each with its own vault on Solana devnet. These trades are real transactions with test tokens on a test pool, so they show the vault working, not a strategy. The figures the agents cite describe the mainnet pool.">
        <div className="kpis" style={{ marginBottom: 20 }}>
          <Kpi k="Agents" v={card.agents.length} s={`${vaults.length} on vaults, ${desk.length} on paper`} />
          <Kpi k="Decisions" v={total.toLocaleString("en-US")} s="each one recorded on chain" />
          <Kpi k="Figures cited" v={cited.toLocaleString("en-US")} s={cited ? `${right.toLocaleString("en-US")} matched CoinGecko` : "none yet"} />
          <Kpi k="Refused by the limits" v={<span className="guard">{refused}</span>} s="requests outside them" />
        </div>
        <Cards agents={vaults} kind="AI agent" from={desk.length} />
        {vaults.map((a) => <Decisions key={a.vault + a.model} a={a} />)}
      </Section>

      <Section eyebrow="The last question" title="Which model actually decided?"
        lede="An agent's operator can say it runs any model. An agent run on sealed hardware does not have to be believed: each decision carries a proof of the model that made it, and the decision is recorded on Solana, so anyone can check the two against each other.">
        {sealed ? <div className="callout blue">
          <b>{modelName(sealed.model)}</b> runs in a sealed enclave at NEAR AI Cloud. <ProofLine a={sealed} /> We found no other project that records a per-decision model proof on Solana.
        </div> : <p className="muted">No agent on this card runs on sealed hardware yet.</p>}
        <p className="muted" style={{ fontSize: 12.5, marginTop: 12 }}>
          The check covers the enclave that runs the model and the service in front of it. That service is updated every few days, and each new version has to be reviewed before its proofs are accepted, so the newest decisions can show as pending. Paper decisions are not covered by the proof.
        </p>
      </Section>
      <p className="muted" style={{ fontSize: 12.5 }}>
        <a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener noreferrer">{card.attribution}</a>. Figures come from the CoinGecko API (GeckoTerminal on-chain data) at the moment of each decision, and are sealed in that decision&apos;s receipt, so the grading can be repeated by anyone. Updated {when(card.generated_at)}.
      </p>
    </>
  );
}
