"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { MARKETS, fmt } from "@/lib/mock";
import { useMarket } from "@/lib/live";
import { useDemo } from "@/lib/store";
import { usePreferences } from "@/lib/preferences";
import { useChainPortfolio } from "@/lib/useChainPortfolio";
import {
  PriceChart,
  type ChartSource,
  TIMEFRAMES,
  type ChartIndicators,
  type Timeframe,
} from "@/components/PriceChart";
import { MarketSelect } from "./MarketSelect";
import { MarketRail } from "./MarketRail";
import { MarketStats } from "./MarketStats";
import { TradesFeed } from "./TradesFeed";
import { TradeTicket } from "./TradeTicket";
import { BottomPanel } from "./BottomPanel";

/**
 * The trade screen.
 *
 * Laid out the way a working perps terminal is: market picker and stats across
 * the top, chart filling the middle, live trades beside it, the order ticket
 * on the right, and positions/balances/history docked at the bottom.
 *
 * Where a conventional venue puts an order book, we put the trades feed —
 * Percolator settles against a matcher, not a central limit order book, so a
 * book would be invented liquidity.
 */
const MARKET_COUNT = MARKETS.length;

/** The few fields the terminal needs to point at a threshold market's proof. */
export interface LinkedThresholdMarket {
  id: string;
  indexMarket: string;
  question: string;
  resolvesAt: string;
}

export function TradeView({
  thresholdMarkets = [],
}: {
  thresholdMarkets?: LinkedThresholdMarket[];
}) {
  const params = useSearchParams();
  const { market: stateMarket, setMarket } = useDemo();
  const { trades } = useChainPortfolio();
  const { preferences } = usePreferences();
  const [tf, setTf] = useState<Timeframe>("1H");
  const [indicators, setIndicators] = useState<ChartIndicators>({ ma20: true, ema50: false });

  const requested = params.get("m");
  useEffect(() => {
    if (requested && requested !== stateMarket) setMarket(requested);
  }, [requested, stateMarket, setMarket]);

  // Live street price where the index has it; sample values where it does not.
  // The requested code is taken as written rather than coerced to a market we
  // do have — `useMarket` reports `known: false` and the screen says so.
  const code = (requested ?? stateMarket).toUpperCase();
  const m = useMarket(code);

  // The chart says what it is actually drawing — measured index, or the
  // published official rate standing in for the span before we existed.
  // Starts as `loading`, not `sample`: before the chart has reported anything
  // the caption read "Sample data" under a market whose real measurements were
  // already in flight, which is a claim about the data rather than a state.
  const [source, setSource] = useState<ChartSource>({
    mode: "loading",
    indexFrom: null,
    missingSpans: 0,
    through: null,
    behindSeconds: null,
    behindBuckets: null,
    coverage: null,
  });
  // Only update when something actually changed: the chart reports on every
  // data pass, and a new object each time would re-render in a loop.
  const onSource = useCallback(
    (next: ChartSource) =>
      setSource((prev) =>
        prev.mode === next.mode &&
        prev.indexFrom === next.indexFrom &&
        prev.missingSpans === next.missingSpans &&
        prev.through === next.through &&
        prev.behindSeconds === next.behindSeconds &&
        prev.behindBuckets === next.behindBuckets &&
        prev.coverage?.measured === next.coverage?.measured &&
        prev.coverage?.possible === next.coverage?.possible &&
        prev.coverage?.singleTick === next.coverage?.singleTick
          ? prev
          : next,
      ),
    [],
  );

  /**
   * Say so when the series does not reach the headline price.
   *
   * The 1H chart ended on 30 November while the index above it was updating on
   * 2 December, with the last old candle drawn flush against the current
   * price line — which reads as continuous history. The active bar is now
   * brought up to the newest measurement, so this should normally be silent;
   * when it is not, the gap gets named rather than smoothed over.
   *
   * Measured in whole buckets, not seconds. A bar's opening time is up to one
   * bucket older than the measurement inside it by definition, so a seconds
   * threshold fired on every healthy hourly chart — which is how a warning
   * becomes furniture.
   */
  const behind =
    source.behindBuckets !== null && source.behindBuckets >= 1 && source.through !== null
      ? `chart through ${new Date(source.through).toLocaleString(undefined, {
          dateStyle: "medium",
          timeStyle: "short",
        })}`
      : null;

  /**
   * What the picture is, in one phrase.
   *
   * "Sample data" is reserved for an actual sample series and nothing else.
   * The states — loading, failed, nothing measured — say what they are, so the
   * caption can never imply the numbers on screen were invented when they are
   * simply not there yet.
   */
  const base =
    source.mode === "index"
      ? "Parallel street index · official rate dashed"
      : source.mode === "official-candles"
        ? "Official published rate · the street index is too young for this timeframe"
        : source.mode === "official"
          ? source.indexFrom
            ? `Official rate history · street index from ${new Date(source.indexFrom).toLocaleDateString()}`
            : "Official rate history · street index building"
          : source.mode === "loading"
            ? "Loading measurements…"
            : source.mode === "error"
              ? "The chart could not be loaded"
              : source.mode === "empty"
                ? "No measurements at this timeframe yet"
                : "Sample data";

  /**
   * What a sub-hour view can and cannot show, in its own measured numbers.
   *
   * The index writes about every two and a half minutes, so a one-minute chart
   * is mostly empty and the bars it does have rest on a single measurement —
   * no high, no low, no body. Saying that plainly is the difference between a
   * sparse honest chart and one a reader takes for a dense one. The numbers
   * come from the response, so they describe this market and this window
   * rather than a general claim.
   */
  const coverageNote = (() => {
    const c = source.coverage;
    if (!c || source.mode !== "index" || c.measured === 0) return null;
    const flat = Math.round((c.singleTick / c.measured) * 100);
    const filled = Math.round((c.measured / c.possible) * 100);
    if (filled >= 95 && flat < 25) return null;
    return (
      `${c.measured} of ${c.possible} ${tf} periods hold a measurement` +
      (flat >= 25 ? ` · ${flat}% rest on one reading, so they have no high-low range` : "") +
      (c.measured < c.possible ? " · unmeasured periods are absent, not carried forward" : "")
    );
  })();

  // A link or a stored preference can name a market we do not have. Saying so
  // is the only honest option: the alternative renders another currency's
  // price under this one's name.
  if (!m.known) {
    return (
      <div className="tpage">
        <div className="tbody">
          <section className="panel" style={{ padding: 32, display: "grid", gap: 14 }}>
            <h1 style={{ margin: 0, fontSize: 22 }}>No market called USD/{code}</h1>
            <p style={{ margin: 0, color: "var(--ink2)", maxWidth: "52ch", lineHeight: 1.6 }}>
              {m.pausedBecause} Parallel trades {MARKET_COUNT} emerging-market currencies — pick one
              from the board.
            </p>
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
              <Link className="btn btn-pri" href="/app/markets">
                See the markets
              </Link>
              <button type="button" className="btn" onClick={() => setMarket("NGN")}>
                Go to USD/NGN
              </button>
            </div>
          </section>
        </div>
      </div>
    );
  }

  return (
    <div className="tpage">
      <div className="thead">
        <MarketSelect market={m} />
        <div className="mobile-market-quote" aria-label={`USD/${m.c} market price`}>
          <div className="mobile-market-price">
            <span>Street index · {m.c} per USD</span>
            <strong className="mono">{m.loading || !m.live ? "—" : fmt(m.px, m.dp)}</strong>
          </div>
          <div className="mobile-market-metric">
            <span>24H change</span>
            <strong className={m.change24hPct === null ? undefined : m.change24hPct >= 0 ? "up" : "down"}>
              {m.live && m.change24hPct !== null ? `${m.change24hPct >= 0 ? "+" : ""}${m.change24hPct.toFixed(2)}%` : "—"}
            </strong>
          </div>
          <div className="mobile-market-metric">
            <span>Mark</span>
            <strong className="mono">{m.mark === null ? "—" : fmt(m.mark, m.dp)}</strong>
          </div>
        </div>
        <MarketStats market={m} />
        <Link href="/app/markets" className="market-board-link">All markets ↗</Link>
      </div>

      {/* Audit item 23. Said on the screen where a position is taken, not
          only in a tooltip: every venue behind this price is an advertisement
          board. It is a property of the current median rather than of the
          market, so it can appear and go away as sources come and go. */}
      {m.indicativeOnly === true && (
        <details className="market-disclosure">
          <summary>Indicative P2P quotes <span>How this price is formed ↗</span></summary>
          <p>Every price behind this index is an advertisement on a P2P board — what someone is asking, not what anyone traded. There is no order book here, so treat the rate as indicative and expect it to move.</p>
        </details>
      )}

      {/* The engine settles an asset only while it carries exposure, so a flat
          market has been quietly accruing staleness and the first trade opens a
          gap the size of it. The board says "accepting positions", which is
          true right now and may not be true for the trade after this one. Said
          here because this is where somebody finds out the hard way. */}
      {m.activelySettled === false && (
        <details className="market-disclosure">
          <summary>First trade can open a settlement gap <span>What this means ↗</span></summary>
          <p>Nobody holds a position on this market yet, so the engine has not been settling it. Your first trade will go through and may open a settlement gap, and a further trade that increases risk can be refused until the keeper clears it — usually about a minute. Closing a position is never blocked.</p>
        </details>
      )}

      {/* A threshold market settling on this index says so here, and links to
          the page where its outcome can be checked rather than believed. The
          wording stays careful: this terminal trades a leveraged position on
          the index, and the threshold market is a separate question decided
          from the same measurements. */}
      {params.has("side") && thresholdMarkets
        // Only questions that have not been judged yet. A decided question has
        // nothing to do with a position opened now, and the second market made
        // that visible: the ticket carried a note about a threshold whose
        // answer had already been published.
        .filter(
          (t) =>
            t.indexMarket === `USD/${m.c}` && new Date(t.resolvesAt).getTime() > Date.now(),
        )
        .map((t) => (
          <div
            key={t.id}
            className="edge-callout"
          >
            {/* Audit item 30. The threshold page carries the full
                disclosure, but somebody arriving from one of its side cards
                lands *here* with a side preselected — so the fact that there
                is no binary payout has to be on this screen too, not only on
                the one they left. Nothing opens a position without passing
                through this ticket. */}
            <div className="edge-callout-heading"><span className="eyebrow">EDGE · THRESHOLD QUESTION</span><Link href={`/app/threshold/${t.id}`}>Explore question ↗</Link></div>
            <strong>{t.question}</strong>{" "}
            <span>
              This ticket opens a leveraged index position, not a yes/no bet: nothing pays out
              on the answer, it will not close itself when the question is judged, and it can
              be liquidated first.
            </span>{" "}
            <Link
              href={`/proof/${t.id}`}
              style={{
                display: "inline-flex",
                alignItems: "center",
                minHeight: 24,
                color: "var(--ink2)",
              }}
            >
              See the resolution method
              <span className="sr-only"> — proof and measurements for this threshold market</span>
            </Link>
          </div>
        ))}

      <div className="terminal-layout">
      <MarketRail selected={m.c} />
      <div className="tbody">
        <section className="panel tchart">
          <div className="tf">
            {TIMEFRAMES.map((x) => (
              <button
                key={x}
                type="button"
                className={x === tf ? "on" : undefined}
                onClick={() => setTf(x)}
              >
                {x}
              </button>
            ))}
            <i className="tf-sep" aria-hidden />
            <button
              type="button"
              className={indicators.ma20 ? "indicator on" : "indicator"}
              onClick={() => setIndicators((value) => ({ ...value, ma20: !value.ma20 }))}
              title="20-period simple moving average of the series on screen"
            >
              <span className="ind-dot ma" /> MA 20
            </button>
            <button
              type="button"
              className={indicators.ema50 ? "indicator on" : "indicator"}
              onClick={() => setIndicators((value) => ({ ...value, ema50: !value.ema50 }))}
              title="50-period exponential moving average of the series on screen"
            >
              <span className="ind-dot ema" /> EMA 50
            </button>
            <span className="chart-caption">
              {behind ? <strong style={{ color: "var(--warn, #E0A33A)" }}>{behind}</strong> : null}
              {behind ? " · " : null}
              {base}
              {source.missingSpans > 0
                ? ` · ${source.missingSpans} unmeasured time ${source.missingSpans === 1 ? "gap" : "gaps"}`
                : null}
              {coverageNote ? <span className="chart-coverage"> · {coverageNote}</span> : null}
            </span>
          </div>

          <PriceChart
            key={`${m.c}|${tf}`}
            market={m}
            timeframe={tf}
            indicators={indicators}
            showFills={preferences.showFills}
            showOfficial={preferences.showOfficial}
            trades={(trades ?? []).filter((t) => t.marketId === `USD/${m.c}`)}
            onSource={onSource}
            markQuote={m.mark}
          />
        </section>

        {/* Siblings of the chart rather than children of it, so the layout can
            put them in any order. On a phone the order has to be chart →
            ticket → positions: the audit found the ticket sitting below both
            the chart and a five-tab positions panel, which on a 400px screen
            is most of a second scroll away from the price somebody just looked
            at. Grid areas in design.css do the reordering. */}
        <TradeTicket market={m} initialSide={params.get("side") === "short" ? "short" : "long"} />
        <div className="terminal-activity">
          <BottomPanel market={m} />
          <TradesFeed market={m} />
        </div>
      </div>
      </div>
    </div>
  );
}
