import type { Metadata } from "next";
import { AppLink } from "@/components/AppLink";
import { fmt, MARKETS, MARKETS_MEASURED_LABEL, premium } from "@/lib/mock";
import { DocShell, H3 } from "../DocShell";
import { FAUCET_USDC_TARGET } from "@/lib/faucet";

export const metadata: Metadata = {
  title: "Common questions — Parallel docs",
  description: "Short answers to the questions people ask about Parallel first.",
};

export default function FaqPage() {
  const ngn = MARKETS[0]!;

  return (
    <DocShell
      href="/docs/faq"
      title="Common questions"
      lead="Short answers to the things people ask first."
    >
      <H3>Do I need to know crypto?</H3>
      <p>
        No. Sign in with Google or email and the wallet is made for you. You never handle a seed
        phrase or pay a network fee.
      </p>

      <H3>Is this real money?</H3>
      <p>
        Not today. Everything runs on Solana devnet with test tokens that have no value.
        That is why you can get {fmt(FAUCET_USDC_TARGET, 0)} of them for free.
      </p>

      <H3>Why is your price different from my bank&apos;s?</H3>
      <p>
        Because banks quote the official rate and we quote the street rate. On the naira
        that gap was about {premium(ngn).toFixed(1)}% on {MARKETS_MEASURED_LABEL}. Neither is wrong — they
        measure different things, and we show both side by side so you can see it.
      </p>

      <H3>What happens if a price source goes down?</H3>
      <p>
        If a market falls below two working sources it pauses. You cannot open new
        positions, but you can always close what you hold. We would rather stop than guess.
      </p>

      <H3>Can I lose more than I put in?</H3>
      <p>No. The most you can lose on a position is the margin you committed to it.</p>

      <H3>Which currencies can I trade?</H3>
      <p>
        Thirteen at launch: {MARKETS.map((m) => m.c).join(", ")}.{" "}
        <AppLink href="/app/markets" className="doc-link">
          See them all →
        </AppLink>
      </p>

      <H3>When is mainnet?</H3>
      <p>
        After the devnet beta has run properly, the contracts have been audited, and the
        legal position is clear in each country. We would rather be late than careless.
      </p>
    </DocShell>
  );
}
