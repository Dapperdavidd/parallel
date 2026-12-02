"use client";

import { compactUsd, fmt } from "@/lib/mock";
import { PROXY_SENTENCE, PROXY_SHORT } from "@/lib/denomination";
import type { MarketView } from "@/lib/live";

/**
 * The numbers across the top of the terminal.
 *
 * Every figure here is measured or absent. There is no third option.
 *
 * It used to carry invented ones: a seeded pseudo-random 24h volume, a funding
 * rate with a live ticking countdown beside it, and a day's range derived from
 * sample candles. They were tagged `sample` and had honest tooltips, and that
 * was not enough. `$160K` next to a running clock reads as an exchange
 * statistic no matter what the label says, and this engine accrues no funding
 * at all — so the countdown was counting down to nothing. A number nobody
 * measured does not belong on a screen where people risk money, however it is
 * annotated.
 *
 * So the kinds are now:
 *
 *   - **measured** — mark, index, official rate, the gap, the 24h change, open
 *     interest. From the index service or read from the chain, with a
 *     timestamp behind them.
 *   - **stale** — a measured figure whose market has since paused or whose
 *     keeper has stopped: the last thing we knew, not the current price.
 *   - **absent** — an em dash and a sentence saying why there is no figure.
 *
 * `sample` survives only for the price itself, on a market the index has never
 * priced, where the alternative is a blank screen.
 */

/** Past this, "live" is not the right word for it. */
const STALE_AFTER_SECONDS = 360;

function Stat({
  label,
  value,
  color,
  hint,
  kind = "measured",
}: {
  label: string;
  value: string;
  color?: string;
  hint?: string;
  kind?: "measured" | "sample" | "stale";
}) {
  const suffix =
    kind === "sample"
      ? " · sample figure, not a measurement"
      : kind === "stale"
        ? " · the last figure we measured, not the current one"
        : "";
  return (
    <div className={kind === "measured" ? "hstat" : `hstat is-${kind}`}>
      <span className="hstat-l" title={hint ? `${hint}${suffix}` : suffix.slice(3) || undefined}>
        {label}
        {kind !== "measured" && <i className="hstat-tag">{kind}</i>}
      </span>
      <b className="hstat-v mono" style={color ? { color } : undefined}>
        {value}
      </b>
    </div>
  );
}

/** "12s ago", "4m ago", "2h ago" — short enough to sit in a pill. */
function ago(seconds: number): string {
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3_600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.round(seconds / 3_600)}h ago`;
  return `${Math.round(seconds / 86_400)}d ago`;
}

export function MarketStats({ market }: { market: MarketView }) {
  const stale = market.ageSeconds !== null && market.ageSeconds > STALE_AFTER_SECONDS;
  // A measured figure is only "measured" while the measurement is current.
  // A last-observed price is a real measurement, just not a current one —
  // which is exactly what the `stale` kind already says on the label.
  const priceKind = market.priceIsSample
    ? "sample"
    : market.priceIsLastObserved || stale
      ? "stale"
      : "measured";

  const change = market.live ? market.change24hPct : null;
  const up = (change ?? 0) >= 0;
  const gap = market.off > 0 ? (market.px / market.off - 1) * 100 : null;

  return (
    <div className="hstats">
      {/* Where the data stands, before any number that depends on it. */}
      <div
        className={`hstat hfresh is-${market.paused ? "down" : stale ? "stale" : market.live ? "live" : "sample"}`}
        title={
          market.pausedBecause ??
          (market.live
            ? `Measured from ${market.sourceCount} of ${market.sourcesTried} sources, ` +
              `of ${market.src.length} configured`
            : "Sample data: the index has not priced this market yet")
        }
      >
        <span className="hstat-l">Index</span>
        <b className="hstat-v">
          <span className="fresh-dot" />
          {market.live
            ? `${market.ageSeconds === null ? "live" : ago(market.ageSeconds)} · ${market.sourceCount}/${market.sourcesTried} sources`
            : market.priceIsLastObserved && market.priceAgeSeconds !== null
              ? `Paused · last seen ${ago(market.priceAgeSeconds)}`
              : market.paused
                ? "Paused · no price"
                : "Sample data"}
        </b>
      </div>

      {/* Mark and index are different numbers, and the gap between them is
          where a fill actually lands. This row showed the index under both
          labels, which made the distinction the tooltip promised invisible. */}
      <Stat
        label="Mark"
        value={market.mark === null ? "—" : fmt(market.mark, market.dp)}
        hint={
          market.mark === null
            ? "The engine's price is not readable right now."
            : `The engine's effective price, read from the chain. Positions are marked against this.${
                market.basisBps === null
                  ? ""
                  : ` It sits ${(market.basisBps / 100).toFixed(2)}% from the index.`
              }`
        }
        kind={market.mark === null ? "sample" : stale ? "stale" : "measured"}
      />
      <Stat
        label={`Index · ${PROXY_SHORT}`}
        value={fmt(market.px, market.dp)}
        hint={`Median of the street sources. The mark walks toward it. ${PROXY_SENTENCE}`}
        kind={priceKind}
      />
      <Stat
        label="Basis"
        value={market.basisBps === null ? "—" : `${market.basisBps >= 0 ? "+" : ""}${(market.basisBps / 100).toFixed(2)}%`}
        color={market.basisBps === null ? undefined : "var(--ink2)"}
        hint="Mark against index. The keeper pushes a new price on a 0.1% move or every ten minutes, so this is how stale the engine's price is."
        kind={market.basisBps === null ? "sample" : "measured"}
      />
      <Stat
        label="24h change"
        value={change === null ? "—" : `${up ? "+" : ""}${change.toFixed(2)}%`}
        color={change === null ? undefined : up ? "var(--up)" : "var(--dn)"}
        hint={
          change === null
            ? "Needs a full day of measured prices. We do not estimate it."
            : "Measured against the index a day ago."
        }
        kind={change === null ? "sample" : priceKind}
      />
      <Stat
        label="Official"
        value={fmt(market.off, market.dp)}
        hint="The official rate, for comparison. Never part of the median."
        kind={priceKind}
      />
      <Stat
        label="Street gap"
        value={gap === null ? "—" : `${gap >= 0 ? "+" : ""}${gap.toFixed(1)}%`}
        color="var(--amb)"
        hint={
          "How far the street price sits above the official rate. A street USDT rate " +
          "against a central bank's fiat USD rate — the gap is real, but it is not a " +
          "pure fiat-to-fiat spread."
        }
        kind={priceKind}
      />
      <Stat
        label="24h volume"
        value="—"
        hint="We do not report a volume figure. This is a devnet market and the measured total would say nothing useful about liquidity."
      />
      <Stat
        label="Open interest"
        value={
          market.openInterestUsdc === null ? "—" : compactUsd(market.openInterestUsdc)
        }
        kind={market.openInterestUsdc === null ? "measured" : stale ? "stale" : "measured"}
        hint={
          market.openInterestUsdc === null
            ? "The engine's open interest is not readable right now."
            : "Both sides of the engine's open interest, read from the chain."
        }
      />
      <Stat
        label="Funding"
        value="—"
        hint="This engine does not accrue funding, so there is no funding payment in either direction. Any rate or countdown here would be describing a mechanism that does not run."
      />
      <Stat
        label="Contract"
        value={market.unitLabel}
        hint="Each contract is this much local currency."
      />

      {/* The range bar was drawn from sample candles, so the dot sat where no
          measurement put it. The chart is the honest place for a range. */}
      <Stat
        label="24h range"
        value="—"
        hint="Read the range off the chart. A separate figure here was built from sample candles, not from measured prices."
      />
    </div>
  );
}
