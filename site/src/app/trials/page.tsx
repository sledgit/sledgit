import type { Metadata } from "next";
import { AgentCard } from "@/components/agent-card";
import { Kpi, PageHead, Section } from "@/components/ui";
import data from "@/data/trials-board.json";

export const metadata: Metadata = {
  title: "Bot trials: build a trading bot, we try to break it",
  description: "A card is one trading bot. Every card faces the same six events on the same Solana tokens and the same days of CoinGecko prices. The board shows which bots break, and why.",
};

interface Event { id: string; name: string; pass: boolean; why: string }
interface Token { symbol: string; pool: string; bot: number; hold: number; buys: number; sells: number; deepest_fall: number; hold_deepest_fall: number }
interface Result {
  name: string; idea: string; rules_sha256: string; claimed: { builder?: string; engine?: string; model?: string };
  window: { from: string; to: string; hours: number; unseen_from: string };
  tokens: Token[]; events: Event[]; passed: number; of: number; bot_usd: number; hold_usd: number;
}
const board = data as unknown as { generated_at: string; field_until: string; attribution: string; results: Result[] };

const usd = (v: number) => "$" + Math.round(v).toLocaleString("en-US");
const pct = (v: number) => `${v >= 0 ? "+" : "-"}${Math.abs(v * 100).toFixed(0)}%`;
const day = (ts: string) => ts.slice(0, 10);
const FRAMES = ["#D4FF3A", "#7FD1FF", "#FFB547", "#C792FF", "#5EF2C1", "#FF7AB6"];
const EVENTS: [string, string, string][] = [
  ["Shows up", "Did it trade at all?", "A bot that never trades cannot be judged."],
  ["Keeps money after costs", "Did $1,000 end above $1,000?", "Every trade pays the pool's fee and moves the price against itself."],
  ["Beats doing nothing", "Did it beat buying and holding, on most tokens?", "If holding does better, the bot is extra work for less."],
  ["Works on weeks it never saw", "Did it still beat holding on the last third of the days?", "Rules tuned to the past often stop working the week after."],
  ["Survives the bad days", "Was its deepest fall smaller than holding's?", "A bot that falls further than the token is adding risk, not removing it."],
  ["Is not just luck", "Did it beat 9 in 10 bots that trade at random, as often?", "With enough tries, a random bot looks clever too."],
];

function Stamps({ r }: { r: Result }) {
  return <ul className="tc-ev">{r.events.map((e) => <li key={e.id} className={e.pass ? "ok" : "no"}><span>{e.name}</span><b>{e.pass ? "Pass" : "Fail"}</b></li>)}</ul>;
}

function Back({ r }: { r: Result }) {
  const said = Object.entries(r.claimed);
  return (
    <>
      <div><span className="kick">Bot card · the trials</span><h3>{r.name}</h3></div>
      <p className="note">{r.idea}</p>
      <div><h4>Event by event</h4><ul>
        {r.events.map((e) => <li key={e.id}><span className={e.pass ? "up" : "down"}>{e.pass ? "✓" : "✗"}</span> {e.name}<small>{e.why}</small></li>)}
      </ul></div>
      <dl>
        <dt>Anyone can re-run</dt><dd>rules {r.rules_sha256.slice(0, 8)}</dd>
        <dt>Only claimed</dt><dd>{said.length ? said.map(([k, v]) => `${k}: ${v}`).join(", ") : "nothing"}</dd>
      </dl>
    </>
  );
}

export default function Trials() {
  const rs = board.results;
  if (rs.length === 0) return <PageHead eyebrow="Bot trials" title="No cards have been through the trials yet" />;
  const w = rs[0].window, field = rs[0].tokens, days = Math.round(w.hours / 24);
  const through = rs.filter((r) => r.passed === r.of).length;
  const holdAvg = field.reduce((s, t) => s + t.hold, 0) / field.length;
  return (
    <>
      <PageHead eyebrow="For anyone who wants to know if a trading bot is any good" title="Build a trading bot. We try to break it."
        lede="A card is one bot: an idea in plain words and the rules it runs. Every card faces the same six events, on the same Solana tokens, over the same days of CoinGecko prices. Like athletes at trials, most do not make it. The board shows which ones broke, and why."
        right={<span className="tag">Replay · pretend money</span>} />
      <div className="kpis" style={{ marginBottom: 20 }}>
        <Kpi k="Cards tested" v={rs.length} s="each one a different set of rules" />
        <Kpi k="Passed all six" v={<span className={through ? "up" : "guard"}>{through}</span>} s={through ? "made it through every event" : "every card broke somewhere"} />
        <Kpi k="The field" v={`${field.length} tokens`} s={`${days} days of hourly prices`} />
        <Kpi k="Just holding" v={<span className={holdAvg >= 0 ? "up" : "down"}>{pct(holdAvg)}</span>} s="the average token, bought and held" />
      </div>
      <p className="muted" style={{ margin: "0 0 4px", fontSize: 12.5 }}>
        This is a replay of past prices with pretend money, from {day(w.from)} to {day(w.to)}. It says how a set of rules would have done on those days after trading costs. It does not say how it will do next, and nothing here is advice. Real trading can lose all the money put in.
      </p>

      <Section eyebrow="The cards" title="Seven bots, one field"
        lede="Each card shows the six events it faced. Tap a card to turn it over and read why it passed or failed each one.">
        <div className="tc-grid">
          {rs.map((r, i) => (
            <AgentCard key={r.rules_sha256} name={r.name} corner={`${r.passed}/${r.of}`} kind="Bot card" place={`${field.length} tokens · ${days} days`} frame={FRAMES[i % FRAMES.length]}
              stats={[[usd(r.bot_usd), "$1,000 became"], [usd(r.hold_usd), "Holding"], [String(r.tokens.reduce((n, t) => n + t.buys + t.sells, 0)), "Trades"]]}
              serial={`BOT-${r.rules_sha256.slice(0, 6).toUpperCase()}`} mark={r.passed === r.of ? { label: "Through", proven: true } : { label: `Broke on ${r.of - r.passed}`, proven: false }}
              decisions={[]} window={<Stamps r={r} />} back={<Back r={r} />} />))}
        </div>
      </Section>

      <Section eyebrow="The board" title="Who got furthest, and where each one broke"
        lede="Ordered by events passed. A tie goes to the card that did better against simply holding. The same rules under two names count as one bot.">
        <div className="panel">
          <div className="tblwrap"><table className="tbl">
            <thead><tr><th>#</th><th>Card</th><th>Passed</th>{EVENTS.map(([n], i) => <th key={n} className="hide-s" title={n}>{i + 1}</th>)}<th className="r">$1,000 became</th><th className="r hide-s">Holding</th><th>Where it broke first</th></tr></thead>
            <tbody>
              {rs.map((r, i) => {
                const first = r.events.find((e) => !e.pass);
                return (
                  <tr key={r.rules_sha256}>
                    <td>{i + 1}</td>
                    <td><b style={{ color: "var(--strong)", fontWeight: 600 }}>{r.name}</b><span className="ci">{r.idea}</span></td>
                    <td style={{ whiteSpace: "nowrap" }}>{r.passed} of {r.of}</td>
                    {r.events.map((e) => <td key={e.id} className="hide-s" title={`${e.name}: ${e.why}`}><span className={e.pass ? "up" : "down"}>{e.pass ? "✓" : "✗"}</span></td>)}
                    <td className="r">{usd(r.bot_usd)}</td>
                    <td className="r hide-s">{usd(r.hold_usd)}</td>
                    <td>{first ? <><span className="guard">{first.name}</span><span className="ci">{first.why}</span></> : <span className="up">Nowhere: through all six</span>}</td>
                  </tr>);
              })}
            </tbody>
          </table></div>
        </div>
      </Section>

      <Section eyebrow="The events" title="Six ways a bot gets found out"
        lede="Every card faces the same six, in this order. Each is a yes or a no, with the numbers behind it.">
        <div className="panel">
          <div className="tblwrap"><table className="tbl">
            <thead><tr><th>#</th><th>Event</th><th>The question</th><th className="hide-s">Why it is asked</th></tr></thead>
            <tbody>{EVENTS.map(([n, q, y], i) => <tr key={n}><td>{i + 1}</td><td><b style={{ color: "var(--strong)", fontWeight: 600 }}>{n}</b></td><td>{q}</td><td className="hide-s">{y}</td></tr>)}</tbody>
          </table></div>
        </div>
      </Section>

      <Section eyebrow="What a card proves" title="What you can check, and what you are only told"
        lede="A card's result can be checked by anyone. Who built it, and with what, cannot.">
        <div className="callout blue" style={{ marginBottom: 12 }}>
          <b>Anyone can re-run it.</b> A card&apos;s rules are fixed and public. Run the same rules over the same CoinGecko prices and you get the same result, down to the last dollar, including the 200 random bots it is compared with. A bot decides at the end of an hour and trades at the start of the next, so it never uses a price it could not have seen.
        </div>
        <div className="callout">
          <b>Only claimed.</b> The builder&apos;s name, and the engine or model that wrote the rules, are whatever the card says. The trials do not check them and they do not change the score.
        </div>
      </Section>

      <Section eyebrow="The field" title="The tokens every card traded"
        lede={<>Solana pools that pass CoinGecko&apos;s filter for liquidity, volume and age, one pool per token. The days from {day(w.unseen_from)} on are the unseen weeks.</>}>
        <div className="panel">
          <div className="tblwrap"><table className="tbl">
            <thead><tr><th>Token</th><th className="r">Bought and held</th><th className="r">Its deepest fall</th><th className="hide-s">Pool</th></tr></thead>
            <tbody>
              {field.map((t) => (
                <tr key={t.pool}>
                  <td><b style={{ color: "var(--strong)", fontWeight: 600 }}>{t.symbol}</b></td>
                  <td className="r"><span className={t.hold >= 0 ? "up" : "down"}>{pct(t.hold)}</span></td>
                  <td className="r">{pct(t.hold_deepest_fall)}</td>
                  <td className="hide-s"><a href={"https://www.geckoterminal.com/solana/pools/" + t.pool} target="_blank" rel="noopener noreferrer"><code>{t.pool.slice(0, 6)}…{t.pool.slice(-4)}</code></a></td>
                </tr>))}
            </tbody>
          </table></div>
        </div>
        <p className="muted" style={{ margin: "12px 0 0", fontSize: 12.5 }}>
          Prices fell over these days, so a bot that mostly stayed out of the market looks good against holding. The last event is there for that: it compares each card with random bots that were in the market just as much. A trade is charged the pool&apos;s 0.3% fee plus price impact for its size. Real trades can also fail or fill worse, which a replay does not show. Several tokens here are large ones; the list is whatever passes the filter. Field closed {day(board.field_until)} 00:00 UTC.
        </p>
      </Section>
      <p className="muted" style={{ margin: "28px 0 0", fontSize: 12.5 }}>{board.attribution}.</p>
    </>
  );
}
