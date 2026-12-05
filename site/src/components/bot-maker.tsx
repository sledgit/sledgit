"use client";
import { useEffect, useState } from "react";
import { AgentCard } from "./agent-card";
import { rulesHash } from "@/lib/trials/card";
import { BUY_MENU, SELL_MENU, menuCard, type MenuFile, type MenuOpt } from "@/lib/trials/menu";
import { logEvent } from "@/lib/log";
import { API_URL } from "@/lib/api";

// Build a bot from the menu. Every bot the menu can build was run through the trials today; the page looks it up.
const usd = (v: number) => "$" + Math.round(v).toLocaleString("en-US");
const TRIES = "sledgit.trials.tries";

/** Today's results for every menu bot: from the trials server when the site has one, else the copy built in. */
async function loadMenu(): Promise<MenuFile> {
  if (API_URL) { try { const r = await fetch(`${API_URL}/trials/menu.json`); if (r.ok) return (await r.json()) as MenuFile; } catch { /* fall back */ } }
  return (await (await fetch("/trials-menu.json")).json()) as MenuFile;
}

function Steps({ o, value, set, off }: { o: MenuOpt; value: number | null; set: (v: number | null) => void; off?: boolean }) {
  return (
    <span className="maker-steps" role="group" aria-label={o.label}>
      {off && <button type="button" className={value === null ? "on" : ""} onClick={() => set(null)}>Off</button>}
      {o.steps.map((s) => <button type="button" key={s} className={value === s ? "on" : ""} onClick={() => set(s)}>{s}{o.unit.startsWith("%") ? "%" : o.unit.startsWith("×") ? "×" : "h"}</button>)}
    </span>);
}

export function BotMaker({ rivals }: { rivals: { passed: number; edge: number }[] }) {
  const [name, setName] = useState("My Bot");
  const [buy, setBuy] = useState("dip");
  const [buyStep, setBuyStep] = useState<Record<string, number>>(Object.fromEntries(BUY_MENU.map((o) => [o.id, o.steps[Math.min(1, o.steps.length - 1)]])));
  const [sell, setSell] = useState<Record<string, number | null>>({ win: 6, stop: 10, time: null });
  const [menu, setMenu] = useState<MenuFile | null>(null);
  const [state, setState] = useState<"idle" | "running" | "failed">("idle");
  const [shown, setShown] = useState<{ sha: string; name: string; idea: string } | null>(null);
  const [tries, setTries] = useState(0);
  const [entry, setEntry] = useState<{ sha: string; text: string; ok: boolean } | "sending" | null>(null);
  useEffect(() => { try { setTries(Number(localStorage.getItem(TRIES)) || 0); } catch { /* storage is optional */ } }, []);

  const card = menuCard({ buy, buyStep: buyStep[buy], sell }, name);
  async function run() {
    setState("running");
    try {
      const m = menu ?? (await loadMenu());
      setMenu(m);
      const sha = rulesHash(card.rules);
      if (!m.results[sha]) throw new Error("not in today's results");
      setShown({ sha, name: card.name, idea: card.idea });
      const n = tries + 1;
      logEvent("maker_run", { bot: sha.slice(0, 6), passed: m.results[sha].passed, try: n });
      setTries(n);
      try { localStorage.setItem(TRIES, String(n)); } catch { /* storage is optional */ }
      setState("idle");
    } catch (e) { setState("failed"); logEvent("maker_error", { why: e instanceof Error ? e.message : "unknown" }); }
  }
  const choice = { buy, buyStep: buyStep[buy], sell };
  async function enter() {
    if (!shown) return;
    setEntry("sending");
    try {
      const r = await fetch(`${API_URL}/trials/enter`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: card.name, choice }) });
      const j = (await r.json().catch(() => ({}))) as { error?: string; next?: string };
      const text = r.status === 202 ? `Entered. ${j.next ?? ""}` : r.status === 409 ? "This bot is already on the board. Change a setting to enter a different one." : j.error ?? "Could not enter. Try again later.";
      setEntry({ sha: shown.sha, text, ok: r.status === 202 });
      logEvent("maker_enter", { bot: shown.sha.slice(0, 6), status: r.status });
    } catch { setEntry({ sha: shown.sha, text: "Could not reach the trials. Try again later.", ok: false }); }
  }
  const save = () => {
    logEvent("maker_save", { bot: rulesHash(card.rules).slice(0, 6) });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([JSON.stringify(card, null, 1) + "\n"], { type: "application/json" }));
    a.download = `${card.name.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "bot"}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  const r = shown && menu ? menu.results[shown.sha] : null;
  const pass = r ? [...r.pass].map((x) => x === "1") : [];
  // A tie (within a cent: the table keeps cents) shares the rank.
  const rank = r ? 1 + rivals.filter((x) => x.passed > r.passed || (x.passed === r.passed && x.edge - (r.bot_usd - r.hold_usd) > 0.01)).length : 0;

  return (
    <div className="maker">
      <div className="maker-form">
        <label className="maker-name">Name<input type="text" value={name} maxLength={24} onChange={(e) => setName(e.target.value)} /></label>
        <fieldset><legend>1. When does it buy?</legend>
          {BUY_MENU.map((o) => (
            <div key={o.id} className={`maker-opt${buy === o.id ? " on" : ""}`}>
              <label><input type="radio" name="buy" checked={buy === o.id} onChange={() => setBuy(o.id)} /><span>{o.label}</span></label>
              {o.unit && buy === o.id && <Steps o={o} value={buyStep[o.id]} set={(v) => setBuyStep({ ...buyStep, [o.id]: v! })} />}
            </div>))}
        </fieldset>
        <fieldset><legend>2. When does it sell?</legend>
          {SELL_MENU.map((o) => (
            <div key={o.id} className={`maker-opt${sell[o.id] !== null ? " on" : ""}`}>
              <span>{o.label}</span><Steps o={o} value={sell[o.id]} off set={(v) => setSell({ ...sell, [o.id]: v })} />
            </div>))}
        </fieldset>
        <button className="btn primary maker-go" onClick={run} disabled={state === "running"}>{state === "running" ? "Running the trials…" : r ? "3. Try again" : "3. Run the trials"}</button>
        {state === "failed" && <p className="down" role="alert">Could not load today&apos;s results. Try again.</p>}
      </div>
      <div className="maker-out" aria-live="polite">
        {r && menu && shown ? <>
          <AgentCard key={shown.sha + tries} name={shown.name} corner={`${r.passed}/${menu.events.length}`} kind={`Try ${tries}`} place={`Would rank #${rank}`} frame="#D4FF3A"
            stats={[[usd(r.bot_usd), "$1,000 became"], [usd(r.hold_usd), "Just holding"], [String(r.trades), "Trades"]]}
            serial={`BOT-${shown.sha.slice(0, 6).toUpperCase()}`} mark={r.passed === menu.events.length ? { label: "Through", proven: true } : { label: `Broke on ${menu.events.length - r.passed}`, proven: false }}
            decisions={[]} window={<ul className="tc-ev reveal">{menu.events.map((e, i) => <li key={e} className={pass[i] ? "ok" : "no"} style={{ animationDelay: `${i * 0.18}s` }}><span>{e}</span><b>{pass[i] ? "Pass" : "Fail"}</b></li>)}</ul>}
            back={<><div><span className="kick">Why</span><h3>{shown.name}</h3></div><p className="note">{shown.idea}</p>
              <ul>{menu.events.map((e, i) => <li key={e}><span className={pass[i] ? "up" : "down"}>{pass[i] ? "✓" : "✗"}</span> {e}<small>{r.why[i]}</small></li>)}</ul></>} />
          {r.passed === menu.events.length && <p className="maker-note">Through all six, on past prices. With enough tries some settings pass by chance, so the real test is live: a bot on the board is recorded on Solana every hour from the day it enters.</p>}
          {API_URL && rulesHash(card.rules) === shown.sha && (entry && entry !== "sending" && entry.sha === shown.sha
            ? <p className={`maker-note ${entry.ok ? "up" : ""}`} role="status">{entry.text}</p>
            : <button className="btn primary" onClick={enter} disabled={entry === "sending"}>{entry === "sending" ? "Entering…" : "Enter the trials"}</button>)}
          <button className="btn" onClick={save}>Save this card</button>
        </> : <div className="maker-empty">Your card appears here.</div>}
      </div>
    </div>
  );
}
