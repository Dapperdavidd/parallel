"use client";

import Link from "next/link";
import { useMarkets } from "@/lib/live";
import { fmt } from "@/lib/mock";

/** A compact directory of actual market states, never synthetic volume. */
export function MarketRail({ selected }: { selected: string }) {
  const markets = useMarkets();

  return (
    <aside className="market-rail" aria-label="Markets">
      <div className="market-rail-head">
        <div><span className="eyebrow">MARKETS</span><strong>Street rates</strong></div>
        <Link href="/app/markets" aria-label="View all markets">All ↗</Link>
      </div>
      <div className="market-rail-labels"><span>PAIR</span><span>INDEX / 24H</span></div>
      <div className="market-rail-list">
        {markets.map((market) => {
          const change = market.live ? market.change24hPct : null;
          const readable = market.loading ? "Loading" : market.live ? fmt(market.px, market.dp) : "—";
          return (
            <Link
              key={market.c}
              href={`/app/trade?m=${market.c}`}
              className={`market-rail-row${selected === market.c ? " on" : ""}`}
              aria-current={selected === market.c ? "true" : undefined}
            >
              <span className="market-rail-pair"><span className="cur sm">{market.sym}</span><span><b>USD/{market.c}</b><small>{market.name}</small></span></span>
              <span className="market-rail-price"><b className="mono">{readable}</b><small className={change === null ? undefined : change >= 0 ? "up" : "down"}>{change === null ? (market.loading ? "Reading" : "No 24h") : `${change >= 0 ? "+" : ""}${change.toFixed(2)}%`}</small></span>
            </Link>
          );
        })}
      </div>
      <div className="market-rail-foot">Measured index prices · devnet trading</div>
    </aside>
  );
}
