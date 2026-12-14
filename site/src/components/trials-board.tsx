"use client";
import { useEffect, useState } from "react";
import { AgentCard } from "./agent-card";
import { BotMaker } from "./bot-maker";
import { API_URL } from "@/lib/api";

// The bot maker and the board. Shown at once from the results the site was built with, then refreshed from the server.
interface Event { id: string; name: string; pass: boolean; why: string }
export interface Result {
  name: string; idea: string; rules_sha256: string; claimed: Record<string, string>;
  window: { from: string; to: string; hours: number }; tokens: { pool: string }[]; events: Event[]; passed: number; of: number; bot_usd: number; hold_usd: number;
}
export interface Live { rules_sha256: string; vault: string; since: string; hours: number; recorded: number; bot_usd: number; hold_usd: number; last?: { url: string } }
export interface BoardData { attribution: string; results: Result[] }

const usd = (v: number) => "$" + Math.round(v).toLocaleString("en-US");
const FRAMES = ["#D4FF3A", "#7FD1FF", "#FFB547", "#C792FF", "#5EF2C1", "#FF7AB6"];
/** Only a link to the Solana explorer is ever followed from server data. */
const safeUrl = (u?: string) => (u && /^https:\/\/explorer\.solana\.com\/tx\/[1-9A-HJ-NP-Za-km-z]{60,100}\?cluster=devnet$/.test(u) ? u : undefined);

/** What the board knows about who built a bot: set for AI-built bots only. */
export interface Made { model?: string; how?: "ai" | "words"; why?: string; record?: string }

function Back({ r, l, m }: { r: Result; l?: Live; m?: Made }) {
  const said = Object.entries(r.claimed ?? {}).filter(([k]) => !(m?.model && (k === "model" || k === "builder")));
  const rec = m?.record && /^[0-9a-f]{64}-[0-9a-f]{8}$/.test(m.record) ? `${API_URL}/trials/ai/${m.record}.json` : undefined;
  const url = safeUrl(l?.last?.url);
  return (
    <>
      <div><span className="kick">Why</span><h3>{r.name}</h3></div>
      <p className="note">{r.idea}</p>
      <ul>{r.events.map((e) => <li key={e.id}><span className={e.pass ? "up" : "down"}>{e.pass ? "✓" : "✗"}</span> {e.name}<small>{e.why}</small></li>)}</ul>
      {l && <div><h4>Live on Solana</h4><ul><li>{l.recorded} {l.recorded === 1 ? "hour" : "hours"} recorded since {l.since.slice(5, 10)}
        <small>$1,000 is now {usd(l.bot_usd)} · holding {usd(l.hold_usd)}{url && <> · <a href={url} target="_blank" rel="noopener noreferrer">latest record</a></>}</small></li></ul></div>}
      {m?.model && <div><h4>{m.how === "ai" ? "Designed by an AI" : "Built by AI from a visitor's words"}</h4><p className="note">{m.model}{m.why ? `: "${m.why}"` : ""}{rec && <> · <a href={rec} target="_blank" rel="noopener noreferrer">exactly what it was shown</a></>}</p></div>}
      {said.length > 0 && <p className="note">Claimed, not checked: {said.map(([k, v]) => `${k} ${v}`).join(", ")}.</p>}
    </>
  );
}

export function TrialsBoard({ board, live }: { board: BoardData; live: Live[] }) {
  const [b, setB] = useState(board);
  const [lv, setLv] = useState(live);
  const [made, setMade] = useState<Record<string, Made>>({});
  useEffect(() => {
    if (!API_URL) return;
    let on = true;
    Promise.all([fetch(`${API_URL}/trials/board.json`), fetch(`${API_URL}/trials/live.json`)])
      .then(async ([x, y]) => {
        if (!x.ok || !y.ok) return;
        const nb = (await x.json()) as BoardData, nl = (await y.json()) as { cards: Live[] };
        if (on && Array.isArray(nb.results) && nb.results.length > 0 && Array.isArray(nl.cards)) { setB(nb); setLv(nl.cards); }
      })
      .catch(() => { /* the built-in results stay */ });
    fetch(`${API_URL}/trials/entries.json`).then((x) => (x.ok ? x.json() : {})).then((e) => { if (on && e && typeof e === "object") setMade(e as Record<string, Made>); }).catch(() => { /* no AI labels */ });
    return () => { on = false; };
  }, []);
  const rs = b.results, byBot = new Map(lv.map((c) => [c.rules_sha256, c]));
  const days = rs.length ? Math.round(rs[0].window.hours / 24) : 0;
  return (
    <>
      <BotMaker rivals={rs.map((r) => ({ passed: r.passed, edge: r.bot_usd - r.hold_usd }))} />
      <h2 style={{ margin: "0 0 6px" }}>The board</h2>
      <p className="note" style={{ margin: "0 0 16px" }}>Tap a card to see why it passed or broke. Cards marked AI were designed by that model on its own; the others are Sledgit&apos;s own examples and test entries.</p>
      <div className="tc-grid">
        {rs.map((r, i) => {
          const l = byBot.get(r.rules_sha256), m = made[r.rules_sha256]?.model ? made[r.rules_sha256] : undefined;
          return (
            <AgentCard key={r.rules_sha256} name={r.name} corner={`${r.passed}/${r.of}`} kind={`#${i + 1}`} place={m ? (m.how === "ai" ? `AI: ${m.model!.split("/").pop()!.slice(0, 18)}` : "AI, from words") : l ? "Live on Solana" : "Replay"} frame={FRAMES[i % FRAMES.length]}
              stats={[[usd(r.bot_usd), "$1,000 became"], [usd(r.hold_usd), "Just holding"], [String(l?.recorded ?? 0), "Hours live"]]}
              serial={`BOT-${r.rules_sha256.slice(0, 6).toUpperCase()}`} mark={r.passed === r.of ? { label: "Through", proven: true } : { label: `Broke on ${r.of - r.passed}`, proven: false }}
              decisions={[]} back={<Back r={r} l={l} m={m} />}
              window={<ul className="tc-ev">{r.events.map((e) => <li key={e.id} className={e.pass ? "ok" : "no"}><span>{e.name}</span><b>{e.pass ? "Pass" : "Fail"}</b></li>)}</ul>} />);
        })}
      </div>
      <p className="muted" style={{ margin: "0 0 20px", fontSize: 12.5 }}>
        Pretend money on {days} days of past prices for {rs[0]?.tokens.length ?? 0} tokens. Not a forecast and not advice. <a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener noreferrer">Powered by CoinGecko API</a>.
      </p>
    </>
  );
}
