"use client";
import { useEffect, useState } from "react";
import { AgentCard } from "./agent-card";
import { CARD_SCHEMA, type Card, type Cond } from "@/lib/trials/card";
import { runTrials, type Field, type TrialResult } from "@/lib/trials/trials";

// Build a bot from two choices and run it through the same trials, on the same prices, in the browser.
type Opt = { id: string; label: string; unit: string; min: number; max: number; step: number; start: number; cond: (v: number) => Cond | null };
const BUY: Opt[] = [
  { id: "dip", label: "After a drop", unit: "% in a day", min: 2, max: 30, step: 1, start: 8, cond: (v) => ({ signal: "change", hours: 24, op: "below", value: -v }) },
  { id: "rise", label: "After a rise", unit: "% in 4 hours", min: 1, max: 20, step: 1, start: 3, cond: (v) => ({ signal: "change", hours: 4, op: "above", value: v }) },
  { id: "cheap", label: "Below its weekly average", unit: "% under", min: 1, max: 25, step: 1, start: 6, cond: (v) => ({ signal: "vs_average", hours: 168, op: "below", value: -v }) },
  { id: "busy", label: "On a volume spike", unit: "× the usual", min: 1.5, max: 6, step: 0.5, start: 2, cond: (v) => ({ signal: "volume_surge", hours: 24, op: "above", value: v }) },
  { id: "now", label: "Right away", unit: "", min: 0, max: 0, step: 1, start: 0, cond: () => null },
];
const SELL: Opt[] = [
  { id: "win", label: "Take the win", unit: "% up", min: 1, max: 50, step: 1, start: 6, cond: (v) => ({ signal: "gain", op: "above", value: v }) },
  { id: "stop", label: "Cut the loss", unit: "% down", min: 1, max: 50, step: 1, start: 10, cond: (v) => ({ signal: "gain", op: "below", value: -v }) },
  { id: "time", label: "Time's up", unit: " hours", min: 1, max: 168, step: 1, start: 72, cond: (v) => ({ signal: "held", op: "above", value: v }) },
];
const usd = (v: number) => "$" + Math.round(v).toLocaleString("en-US");
const TRIES = "sledgit.trials.tries";

export function BotMaker({ rivals }: { rivals: { passed: number; edge: number }[] }) {
  const [name, setName] = useState("My Bot");
  const [buy, setBuy] = useState("dip");
  const [val, setVal] = useState<Record<string, number>>(Object.fromEntries([...BUY, ...SELL].map((o) => [o.id, o.start])));
  const [on, setOn] = useState<Record<string, boolean>>({ win: true, stop: true, time: false });
  const [fields, setFields] = useState<Field[] | null>(null);
  const [state, setState] = useState<"idle" | "running" | "failed">("idle");
  const [result, setResult] = useState<TrialResult | null>(null);
  const [tries, setTries] = useState(0);
  useEffect(() => { try { setTries(Number(localStorage.getItem(TRIES)) || 0); } catch { /* storage is optional */ } }, []);

  const b = BUY.find((o) => o.id === buy)!;
  const card: Card = {
    schema: CARD_SCHEMA, name: name.trim().slice(0, 24) || "My Bot",
    idea: `Buy: ${b.label.toLowerCase()}${b.unit ? ` (${val[b.id]}${b.unit})` : ""}. Sell: ${SELL.filter((o) => on[o.id]).map((o) => `${o.label.toLowerCase()} (${val[o.id]}${o.unit})`).join(", ") || "never"}.`,
    rules: { stake: 1, buy_when: [b.cond(val[b.id])].filter((c) => c !== null), sell_when: SELL.filter((o) => on[o.id]).map((o) => o.cond(val[o.id])!) },
  };

  async function run() {
    setState("running");
    try {
      const f = fields ?? ((await (await fetch("/trials-field.json")).json()) as { fields: Field[] }).fields;
      setFields(f);
      // Let the button repaint before the replay takes the thread.
      await new Promise((r) => setTimeout(r, 30));
      setResult(runTrials(card, f));
      const n = tries + 1;
      setTries(n);
      try { localStorage.setItem(TRIES, String(n)); } catch { /* storage is optional */ }
      setState("idle");
    } catch { setState("failed"); }
  }
  const save = () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([JSON.stringify(card, null, 1) + "\n"], { type: "application/json" }));
    a.download = `${card.name.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "bot"}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  const rank = result ? 1 + rivals.filter((r) => r.passed > result.passed || (r.passed === result.passed && r.edge > result.bot_usd - result.hold_usd)).length : 0;

  return (
    <div className="maker">
      <div className="maker-form">
        <label className="maker-name">Name<input type="text" value={name} maxLength={24} onChange={(e) => setName(e.target.value)} /></label>
        <fieldset><legend>1. When does it buy?</legend>
          {BUY.map((o) => (
            <label key={o.id} className={`maker-opt${buy === o.id ? " on" : ""}`}>
              <input type="radio" name="buy" checked={buy === o.id} onChange={() => setBuy(o.id)} /><span>{o.label}</span>
              {o.unit && buy === o.id && <span className="maker-val"><input type="range" aria-label={o.label} min={o.min} max={o.max} step={o.step} value={val[o.id]} onChange={(e) => setVal({ ...val, [o.id]: Number(e.target.value) })} /><b>{val[o.id]}{o.unit}</b></span>}
            </label>))}
        </fieldset>
        <fieldset><legend>2. When does it sell?</legend>
          {SELL.map((o) => (
            <label key={o.id} className={`maker-opt${on[o.id] ? " on" : ""}`}>
              <input type="checkbox" checked={on[o.id]} onChange={(e) => setOn({ ...on, [o.id]: e.target.checked })} /><span>{o.label}</span>
              {on[o.id] && <span className="maker-val"><input type="range" aria-label={o.label} min={o.min} max={o.max} step={o.step} value={val[o.id]} onChange={(e) => setVal({ ...val, [o.id]: Number(e.target.value) })} /><b>{val[o.id]}{o.unit}</b></span>}
            </label>))}
        </fieldset>
        <button className="btn primary maker-go" onClick={run} disabled={state === "running"}>{state === "running" ? "Running the trials…" : result ? "3. Try again" : "3. Run the trials"}</button>
        {state === "failed" && <p className="down" role="alert">Could not load the prices. Try again.</p>}
      </div>
      <div className="maker-out" aria-live="polite">
        {result ? <>
          <AgentCard key={result.rules_sha256 + tries} name={result.name} corner={`${result.passed}/${result.of}`} kind={`Try ${tries}`} place={`Would rank #${rank}`} frame="#D4FF3A"
            stats={[[usd(result.bot_usd), "$1,000 became"], [usd(result.hold_usd), "Just holding"], [String(result.tokens.reduce((n, t) => n + t.buys + t.sells, 0)), "Trades"]]}
            serial={`BOT-${result.rules_sha256.slice(0, 6).toUpperCase()}`} mark={result.passed === result.of ? { label: "Through", proven: true } : { label: `Broke on ${result.of - result.passed}`, proven: false }}
            decisions={[]} window={<ul className="tc-ev reveal">{result.events.map((e, i) => <li key={e.id} className={e.pass ? "ok" : "no"} style={{ animationDelay: `${i * 0.18}s` }}><span>{e.name}</span><b>{e.pass ? "Pass" : "Fail"}</b></li>)}</ul>}
            back={<><div><span className="kick">Why</span><h3>{result.name}</h3></div><p className="note">{result.idea}</p>
              <ul>{result.events.map((e) => <li key={e.id}><span className={e.pass ? "up" : "down"}>{e.pass ? "✓" : "✗"}</span> {e.name}<small>{e.why}</small></li>)}</ul></>} />
          <button className="btn" onClick={save}>Save this card</button>
        </> : <div className="maker-empty">Your card appears here.</div>}
      </div>
    </div>
  );
}
