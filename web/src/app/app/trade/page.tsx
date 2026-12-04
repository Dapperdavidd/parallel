import { Suspense } from "react";
import { TradeView } from "@/components/trade/TradeView";
import { thresholdMarkets } from "@/lib/server/data";

/**
 * Read the threshold markets here rather than in the view.
 *
 * `TradeView` is a client component, and the threshold contract is a file in
 * the repository — there is no client-side way to read it, and putting it
 * behind an API route would make a published contract look like live data.
 * This passes the few fields the terminal needs so a market that settles a
 * threshold question can say so and link to its proof.
 */
export default async function TradePage() {
  const markets = await thresholdMarkets();
  const linked = markets.map((m) => ({
    id: m.id,
    indexMarket: m.indexMarket,
    question: m.question,
    resolvesAt: m.resolvesAt,
  }));

  return (
    <Suspense fallback={<div style={{ padding: 32, color: "var(--ink3)" }}>Loading market…</div>}>
      <TradeView thresholdMarkets={linked} />
    </Suspense>
  );
}
