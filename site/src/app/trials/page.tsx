import type { Metadata } from "next";
import { AgentCard } from "@/components/agent-card";
import { BotMaker } from "@/components/bot-maker";
import { PageHead } from "@/components/ui";
import data from "@/data/trials-board.json";
import liveData from "@/data/trials-live.json";

export const metadata: Metadata = {
  title: "Bot trials: build a bot, we try to break it",
  description: "Every trading bot faces the same six trials on real Solana token prices from CoinGecko. See which ones broke, and why.",
};

interface Event { id: string; name: string; pass: boolean; why: string }
interface Result {
  name: string; idea: string; rules_sha256: string; claimed: Record<string, string>;
  window: { from: string; to: string; hours: number }; tokens: { pool: string }[]; events: Event[]; passed: number; of: number; bot_usd: number; hold_usd: number;
}
interface Live { rules_sha256: string; vault: string; since: string; hours: number; recorded: number; bot_usd: number; hold_usd: number; last?: { url: string } }
const board = data as unknown as { attribution: string; results: Result[] };
const live = new Map((liveData as unknown as { cards: Live[] }).cards.map((c) => [c.rules_sha256, c]));

const usd = (v: number) => "$" + Math.round(v).toLocaleString("en-US");
const FRAMES = ["#D4FF3A", "#7FD1FF", "#FFB547", "#C792FF", "#5EF2C1", "#FF7AB6"];
const TRIALS: [string, string][] = [
  ["Shows up", "Did it trade at all?"],
  ["Keeps money", "Did $1,000 end above $1,000 after costs?"],
  ["Beats holding", "Did it beat just buying and holding?"],
  ["Unseen weeks", "Did it still work on weeks it never saw?"],
  ["Bad days", "Did it fall less than the tokens did?"],
  ["Not luck", "Did it beat 9 in 10 random bots?"],
];

function Back({ r, l }: { r: Result; l?: Live }) {
  const said = Object.entries(r.claimed);
  return (
    <>
      <div><span className="kick">Why</span><h3>{r.name}</h3></div>
      <p className="note">{r.idea}</p>
      <ul>{r.events.map((e) => <li key={e.id}><span className={e.pass ? "up" : "down"}>{e.pass ? "✓" : "✗"}</span> {e.name}<small>{e.why}</small></li>)}</ul>
      {l && <div><h4>Live on Solana</h4><ul><li>{l.recorded} {l.recorded === 1 ? "hour" : "hours"} recorded since {l.since.slice(5, 10)}
        <small>$1,000 is now {usd(l.bot_usd)} · holding {usd(l.hold_usd)}{l.last && <> · <a href={l.last.url} target="_blank" rel="noopener noreferrer">latest record</a></>}</small></li></ul></div>}
      {said.length > 0 && <p className="note">Claimed, not checked: {said.map(([k, v]) => `${k} ${v}`).join(", ")}.</p>}
    </>
  );
}

export default function Trials() {
  const rs = board.results;
  const days = rs.length ? Math.round(rs[0].window.hours / 24) : 0;
  return (
    <>
      <PageHead eyebrow="Build the best bot · prove every claim · top the board" title="Build a bot. We try to break it."
        lede="Pick when it buys and when it sells. It faces six trials on real Solana token prices, before you risk real money." />
      <BotMaker rivals={rs.map((r) => ({ passed: r.passed, edge: r.bot_usd - r.hold_usd }))} />
      <h2 style={{ margin: "0 0 16px" }}>The board</h2>
      <div className="tc-grid">
        {rs.map((r, i) => {
          const l = live.get(r.rules_sha256);
          return (
            <AgentCard key={r.rules_sha256} name={r.name} corner={`${r.passed}/${r.of}`} kind={`#${i + 1}`} place={l ? "Live on Solana" : "Replay"} frame={FRAMES[i % FRAMES.length]}
              stats={[[usd(r.bot_usd), "$1,000 became"], [usd(r.hold_usd), "Just holding"], [String(l?.recorded ?? 0), "Hours live"]]}
              serial={`BOT-${r.rules_sha256.slice(0, 6).toUpperCase()}`} mark={r.passed === r.of ? { label: "Through", proven: true } : { label: `Broke on ${r.of - r.passed}`, proven: false }}
              decisions={[]} back={<Back r={r} l={l} />}
              window={<ul className="tc-ev">{r.events.map((e) => <li key={e.id} className={e.pass ? "ok" : "no"}><span>{e.name}</span><b>{e.pass ? "Pass" : "Fail"}</b></li>)}</ul>} />);
        })}
      </div>
      <p className="muted" style={{ margin: "0 0 20px", fontSize: 12.5 }}>
        Pretend money on {days} days of past prices for {rs[0]?.tokens.length ?? 0} tokens. Not a forecast and not advice. <a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener noreferrer">{board.attribution}</a>.
      </p>
      <div className="faq">
        <details>
          <summary>The six trials</summary>
          <p>{TRIALS.map(([n, q], i) => <span key={n} style={{ display: "block" }}><b style={{ color: "var(--strong)" }}>{i + 1}. {n}.</b> {q}</span>)}</p>
        </details>
        <details>
          <summary>What is checked, and what is not</summary>
          <p>A card&apos;s rules are public, so anyone can re-run them on the same prices and get the same result. Each hour a live card writes its decision to its own vault on Solana devnet before the next price exists, so the record cannot be changed afterwards. The builder, engine and model a card names are only claims.</p>
        </details>
      </div>
    </>
  );
}
