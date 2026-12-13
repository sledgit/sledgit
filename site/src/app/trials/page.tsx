import type { Metadata } from "next";
import { TrialsBoard, type BoardData, type Live } from "@/components/trials-board";
import { PageHead } from "@/components/ui";
import data from "@/data/trials-board.json";
import liveData from "@/data/trials-live.json";

export const metadata: Metadata = {
  title: "Bot trials: build a bot, we try to break it",
  description: "Every trading bot faces the same six trials on real Solana token prices from CoinGecko. See which ones broke, and why.",
};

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
      <PageHead eyebrow="Every result verifiable" title="Build a bot. We try to break it, before it breaks your wallet."
        lede="Describe it in plain words or pick when it buys and sells. AI models enter their own bots too. Every bot faces the same six trials on real Solana token prices." />
      <TrialsBoard board={data as unknown as BoardData} live={(liveData as unknown as { cards: Live[] }).cards} />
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
