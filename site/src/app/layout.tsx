import type { Metadata, Viewport } from "next";
import { THEME_BOOT } from "@/lib/theme";
import { Barlow_Condensed, Inter, JetBrains_Mono } from "next/font/google";
import { Shell } from "@/components/shell";
import "./globals.css";

const barlow = Barlow_Condensed({ subsets: ["latin"], weight: ["600", "700", "800", "900"], variable: "--font-barlow", display: "swap" });
const inter = Inter({ subsets: ["latin"], variable: "--font-inter", display: "swap" });
const jbmono = JetBrains_Mono({ subsets: ["latin"], weight: ["400", "500", "600", "700"], variable: "--font-jbmono", display: "swap" });

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "https://sledgit.com";
const TITLE = "Sledgit: build a trading bot. We try to break it.";
const TAGLINE = "Six trials on real Solana price history, with pretend money, before a bot touches your wallet.";
const DESCRIPTION = "Build a trading bot from a menu, or describe one in plain words and an AI builds it. Sledgit replays it on about 76 days of hourly Solana token prices from CoinGecko and runs six trials. Pretend money. Not advice.";
const X_URL = "https://x.com/sledgit_com", REPO_URL = "https://github.com/sledgit/sledgit";

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: { default: TITLE, template: "%s · Sledgit" },
  description: DESCRIPTION,
  applicationName: "Sledgit",
  keywords: ["trading bot test", "AI trading bot", "backtest a trading bot", "build a trading bot without code", "AI trading agents", "Solana", "CoinGecko API", "bot trials", "beat buy and hold"],
  icons: {
    icon: [
      { url: "/icon-v2.svg", type: "image/svg+xml" },
      { url: "/icon-32.png", sizes: "32x32", type: "image/png" },
      { url: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: "/apple-touch-icon.png",
  },
  alternates: { canonical: "/", types: { "text/plain": "/llms.txt", "text/markdown": "/skill.md" } },
  openGraph: {
    type: "website", siteName: "Sledgit", title: TITLE, description: DESCRIPTION, url: "/",
    images: [{ url: "/og.png", width: 1200, height: 630, alt: "Sledgit: build a trading bot. We try to break it. A giant robot with a sledgehammer stands over five small trading bots." }],
  },
  twitter: { card: "summary_large_image", site: "@sledgit_com", creator: "@sledgit_com", title: TITLE, description: DESCRIPTION, images: ["/og.png"] },
  // Kept out of search until launch: set NEXT_PUBLIC_INDEXABLE=1 (and replace the gate's robots rules) to allow indexing.
  robots: process.env.NEXT_PUBLIC_INDEXABLE === "1" ? undefined : { index: false, follow: false },
};

export const viewport: Viewport = {
  themeColor: [{ media: "(prefers-color-scheme: light)", color: "#F4F3EE" }, { media: "(prefers-color-scheme: dark)", color: "#0B0D0C" }],
  colorScheme: "dark light",
};

const LD = {
  "@context": "https://schema.org",
  "@graph": [
    { "@type": "Organization", "@id": `${SITE_URL}/#org`, name: "Sledgit", url: SITE_URL, logo: `${SITE_URL}/brand/logo-1024.png`, sameAs: [X_URL, REPO_URL] },
    { "@type": "WebSite", "@id": `${SITE_URL}/#site`, name: "Sledgit", alternateName: TITLE, url: SITE_URL, description: DESCRIPTION, publisher: { "@id": `${SITE_URL}/#org` } },
    { "@type": "SoftwareApplication", name: "Sledgit", alternateName: TITLE, slogan: TAGLINE, applicationCategory: "FinanceApplication", operatingSystem: "Web",
      url: `${SITE_URL}/trials/`, image: `${SITE_URL}/og.png`, description: DESCRIPTION, offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
      featureList: ["Build a trading bot from a menu, with no code", "Describe a bot in plain words and an open AI model picks its rules from the same menu",
        "Six pass-or-fail trials on about 76 days of hourly Solana token prices from the CoinGecko API", "Results after fees and price impact, next to just holding",
        "A vault on Solana devnet for every bot, with an hourly record that cannot be edited", "Pretend money only; simulated replays, not financial advice"] },
  ],
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" data-theme="dark" suppressHydrationWarning className={`${barlow.variable} ${inter.variable} ${jbmono.variable}`}>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOT }} />
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(LD) }} />
      </head>
      <body><Shell>{children}</Shell></body>
    </html>
  );
}
