import type { Metadata } from "next";
import { TrialsBoard, type BoardData, type Live } from "@/components/trials-board";
import { PageHead } from "@/components/ui";
import data from "@/data/trials-board.json";
import liveData from "@/data/trials-live.json";

export const metadata: Metadata = {
  title: { absolute: "Sledgit: build a trading bot. We try to break it." },
  description: "Build a trading bot from a menu, or describe one and an AI builds it. Six trials on real Solana token prices from CoinGecko show whether it breaks. Pretend money.",
  alternates: { canonical: "/trials/" },
};

/** Shown on the page and given to search and answer engines as the same words. */
const FAQ: [string, string][] = [
  ["What is Sledgit?", "A place to test a trading bot before it trades real money. You build a bot, Sledgit replays it on past prices with $1,000 of pretend money and puts it through six pass-or-fail trials."],
  ["What does \"build a bot\" mean?", "You pick when it buys, when it sells and when it cuts a loss from a menu. No code. Or you describe the bot in plain words and an open AI model picks the menu settings for you; the trials then score it like any other bot."],
  ["Is real money involved?", "No. Every dollar figure is a simulated replay with pretend money. Past results do not predict future results, and nothing here is financial advice."],
  ["Where do the prices come from?", "About 76 days of hourly prices for vetted Solana token pools, from the CoinGecko API. Results include a 0.3% fee and price impact on every trade."],
  ["How is Solana used?", "Each card on the board has its own vault on Solana devnet. Every hour its decision is written there before the next price exists, so the record cannot be changed afterwards."],
];
const FAQ_LD = { "@context": "https://schema.org", "@type": "FAQPage", mainEntity: FAQ.map(([q, a]) => ({ "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: a } })) };

const TRIALS: [string, string][] = [
  ["Shows up", "Did it trade at all?"],
  ["Keeps money", "Did $1,000 end above $1,000 after costs?"],
  ["Beats holding", "Did it beat just buying and holding?"],
  ["Unseen weeks", "Did it still work on weeks it never saw?"],
  ["Bad days", "Did it fall less than the tokens did?"],
  ["Not luck", "Did it beat 9 in 10 random bots?"],
];

export default function Trials() {
  return (
    <>
      <PageHead eyebrow="Before it breaks your wallet" title="Build a bot. We try to break it."
        lede="Most trading bots lose to just holding. Test yours on real Solana prices first, with pretend money." />
      <TrialsBoard board={data as unknown as BoardData} live={(liveData as unknown as { cards: Live[] }).cards} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(FAQ_LD) }} />
      <div className="faq">
        {FAQ.map(([q, a]) => <details key={q}><summary>{q}</summary><p>{a}</p></details>)}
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
