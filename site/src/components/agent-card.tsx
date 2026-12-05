"use client";
import { useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";

// A trading card for one agent: front = name, its decisions drawn as a strip, three counts; back = the record.
// Sized in cqw so it scales as one piece. Foil is kept for agents whose model is proven; the rest are plain gloss.
export interface CardDecision { ts: string; result: string; right: number; total: number }
export interface AgentCardProps {
  name: string;
  corner: string;
  kind: string;
  place: string;
  stats: [string, string][];
  serial: string;
  mark: { label: string; href?: string; proven: boolean };
  frame: string;
  decisions: CardDecision[];
  /** Drawn in the card's window in place of the decision strip. */
  window?: ReactNode;
  back: ReactNode;
}

// The card is dark in both themes, so its colours are fixed.
const VOLT = "#D4FF3A", RED = "#FF4D3D";
const COLOUR: Record<string, string> = { traded: VOLT, refused: RED, failed: RED, error: "#5A625C", held: "#7FD1FF" };
const SLOTS = 24;

/** The agent's latest decisions, oldest on the left: one bar each, a dot above per cited figure (filled = right). */
function Strip({ decisions }: { decisions: CardDecision[] }) {
  const d = decisions.slice(0, SLOTS).reverse();
  const w = 200 / SLOTS;
  return (
    <svg viewBox="0 0 200 150" preserveAspectRatio="none" role="img" aria-label={`${d.length} latest decisions`}>
      {Array.from({ length: 5 }, (_, i) => <line key={i} x1="0" x2="200" y1={30 + i * 26} y2={30 + i * 26} stroke="#ffffff0d" strokeWidth=".5" />)}
      {d.map((x, i) => {
        const cx = (SLOTS - d.length + i + 0.5) * w;
        const h = x.result === "traded" ? 64 : x.result === "refused" || x.result === "failed" ? 44 : x.result === "error" ? 10 : 26;
        return (
          <g key={x.ts + i}>
            <rect x={cx - w * 0.3} y={134 - h} width={w * 0.6} height={h} rx="1" fill={COLOUR[x.result] ?? COLOUR.held} opacity={x.result === "error" ? 0.7 : 0.95} />
            {Array.from({ length: Math.min(x.total, 5) }, (_, k) => (
              <circle key={k} cx={cx} cy={134 - h - 7 - k * 7} r="2" fill={k < x.right ? VOLT : "none"} stroke={k < x.right ? "none" : RED} strokeWidth="1" />
            ))}
          </g>
        );
      })}
      <line x1="0" x2="200" y1="134.5" y2="134.5" stroke="#ffffff30" strokeWidth=".6" />
    </svg>
  );
}

export function AgentCard(p: AgentCardProps) {
  const [flipped, setFlipped] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const el = ref.current;
    if (!el || flipped || e.pointerType === "touch" || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const b = el.getBoundingClientRect(), x = (e.clientX - b.left) / b.width, y = (e.clientY - b.top) / b.height;
    el.style.setProperty("--gx", `${x * 100}%`);
    el.style.setProperty("--gy", `${y * 100}%`);
    el.style.setProperty("--rx", `${((0.5 - y) * 14).toFixed(2)}deg`);
    el.style.setProperty("--ry", `${((x - 0.5) * 18).toFixed(2)}deg`);
    el.classList.add("live");
  };
  const rest = () => {
    const el = ref.current;
    if (!el) return;
    el.classList.remove("live");
    el.style.setProperty("--rx", "0deg");
    el.style.setProperty("--ry", "0deg");
  };
  const turn = () => { rest(); setFlipped((f) => !f); };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
    e.preventDefault();
    turn();
  };
  return (
    <div ref={ref} className={`tc${flipped ? " flipped" : ""}`} data-foil={p.mark.proven ? "holo" : "gloss"} style={{ "--frame": p.frame } as CSSProperties}
      role="button" tabIndex={0} aria-pressed={flipped} aria-label={`${p.name}. ${flipped ? "Showing the record. Turn back" : "Turn over for the record"}`}
      onClick={(e) => { if (!(e.target as HTMLElement).closest("a")) turn(); }} onKeyDown={key} onPointerMove={move} onPointerLeave={rest}>
      <div className="tc-rot">
        <div className="tc-face tc-front" aria-hidden={flipped}>
          <div className="tc-panel">
            <div className="tc-nm"><b>{p.name}</b><span>{p.corner}</span></div>
            <div className="tc-win">{p.window ?? <Strip decisions={p.decisions} />}</div>
            <div className="tc-ty"><span>{p.kind}</span><em>{p.place}</em></div>
            <div className="tc-st">{p.stats.map(([v, l]) => <div key={l}><b>{v}</b><span>{l}</span></div>)}</div>
            <div className="tc-ft"><span>{p.serial}</span>
              {p.mark.href
                ? <a className={`tc-mark ${p.mark.proven ? "on" : "rec"}`} href={p.mark.href} target="_blank" rel="noopener noreferrer" tabIndex={flipped ? -1 : 0}>{p.mark.label}</a>
                : <span className={`tc-mark ${p.mark.proven ? "on" : "rec"}`}>{p.mark.label}</span>}
            </div>
          </div>
          {p.mark.proven && <div className="tc-fx tc-holo" />}
          <div className="tc-fx tc-glare" />
        </div>
        <div className="tc-face tc-back" aria-hidden={!flipped}><div className="tc-scroll">{p.back}</div></div>
      </div>
    </div>
  );
}
