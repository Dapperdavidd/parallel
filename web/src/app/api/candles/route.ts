import { candles, listMarkets, officialHistory, priceTicksSince, recentTicks } from "@/lib/server/data";
import { mergeRecordedCandles } from "@/lib/server/chart-coverage";
import { CEILINGS, route } from "@/lib/server/request";
import { ok } from "@/lib/server/respond";
import { oneOf, query, text, withDefault } from "@/lib/server/validate";

/**
 * F6 — candles for the price chart.
 *
 * Pre-rolled candles when the keeper has written them. A market created
 * minutes ago has fewer candles than a chart wants, so this also returns the
 * raw ticks: the client can draw a line from ticks while history builds, and
 * switch to candles once there are enough. Better a short honest chart than a
 * long invented one.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const TIMEFRAMES = ["1m", "5m", "15m", "30m", "1H", "4H", "1D", "1W", "1M"] as const;

/** Same boundaries the keeper rolls index candles on, so the axes line up. */
const TIMEFRAME_MINUTES: Record<string, number> = {
  "1m": 1,
  "5m": 5,
  "15m": 15,
  "30m": 30,
  "1H": 60,
  "4H": 4 * 60,
  "1D": 24 * 60,
  "1W": 7 * 24 * 60,
  "1M": 30 * 24 * 60,
};

/**
 * The keeper rolls 1H and longer. Below that there is nothing stored, so the
 * candles are built here out of the recorded ticks themselves.
 *
 * The window per timeframe is chosen from the measured cadence. The index
 * writes about every 152 seconds (p10 149, p90 157, over six hours of three
 * markets on 2026-12-08), so:
 *
 *   - a **1-minute** bucket holds one measurement or none. Measured over six
 *     hours, 39% of minutes held one. So a 1m bar is a single measurement with
 *     no range — open, high, low and close are the same number — and the
 *     minutes between are genuinely absent, not flat. The series says so
 *     rather than carrying a price forward, and the chart labels it.
 *   - **5m and up** hold two or more, so they have a real body. Every 5m,
 *     15m and 30m bucket in that sample held at least one measurement.
 *
 * The windows are sized to give a usable number of bars without asking the
 * store for days of ticks to draw a minute chart.
 */
const SUB_HOUR_WINDOW_MS: Record<string, number> = {
  "1m": 4 * 60 * 60_000,
  "5m": 12 * 60 * 60_000,
  "15m": 30 * 60 * 60_000,
  "30m": 48 * 60 * 60_000,
};

interface OfficialCandle {
  openTs: string;
  open: number;
  high: number;
  low: number;
  close: number;
  days: number;
}

/**
 * Candles built from the published official rates.
 *
 * The index is days old; a weekly or monthly chart drawn from it is a single
 * candle. The official series goes back two years at one published rate a day,
 * and that aggregates into a real, continuous candle series.
 *
 * Each candle **opens at the previous bucket's close** and closes at the last
 * rate published inside it — the standard close-to-close construction for a
 * daily fix. The high and low are the extremes of the rates actually
 * published, never wider, so a bucket holding one rate gets a candle with a
 * real body and **no wicks** rather than an invented intraday range. That is
 * the distinction that matters: the body is a move that happened, and nothing
 * is drawn that nobody published.
 *
 * This is the *official* rate, a different quantity from the street median, so
 * the response says which it is and the chart labels it.
 */
function officialCandles(
  points: { date: string; rate: number }[],
  tf: string,
): OfficialCandle[] | null {
  const minutes = TIMEFRAME_MINUTES[tf];
  if (!minutes) return null;

  // Group the published rates into the same buckets the keeper rolls on.
  const buckets = new Map<string, number[]>();
  for (const p of points) {
    const ms = new Date(`${p.date}T00:00:00Z`).getTime();
    if (!Number.isFinite(ms) || !(p.rate > 0)) continue;
    const openTs = new Date(Math.floor(ms / (minutes * 60_000)) * minutes * 60_000).toISOString();
    (buckets.get(openTs) ?? buckets.set(openTs, []).get(openTs)!).push(p.rate);
  }

  const out: OfficialCandle[] = [];
  let prevClose: number | null = null;
  for (const openTs of [...buckets.keys()].sort()) {
    const rates = buckets.get(openTs)!;
    const close = rates[rates.length - 1]!;
    const open = prevClose ?? rates[0]!;
    out.push({
      openTs,
      open,
      high: Math.max(open, ...rates),
      low: Math.min(open, ...rates),
      close,
      days: rates.length,
    });
    prevClose = close;
  }

  // Below a day a bucket holds no published rate at all, so there is nothing
  // to build and the dashed official line stays.
  return out.length >= 2 && minutes >= 24 * 60 ? out : null;
}

export const GET = route("candles", { ceiling: CEILINGS.read, sameOrigin: false }, async ({ url }) => {
  const market = query(url, "market", text({ max: 16, pattern: /^USD\/[A-Z]{3}$/ }));
  const tf = query(url, "tf", withDefault(oneOf(TIMEFRAMES), "1H"));

  const minutes = TIMEFRAME_MINUTES[tf]!;
  const subHourWindow = SUB_HOUR_WINDOW_MS[tf];

  const [rolled, ticks, official, markets, windowTicks] = await Promise.all([
    // Nothing is rolled below an hour, so do not ask for it.
    subHourWindow ? Promise.resolve([]) : candles(market, tf, 300),
    recentTicks(market, 300),
    officialHistory(market),
    listMarkets(),
    subHourWindow
      ? priceTicksSince(market, new Date(Date.now() - subHourWindow).toISOString())
      : Promise.resolve([]),
  ]);

  // A slow or interrupted roll can leave stored candles days behind while
  // ticks continue arriving. The last 300 ticks alone may not bridge that
  // interval, so rebuild the missing buckets from the recorded ticks since
  // the last stored candle. This adds no invented prices or empty-hour bars.
  const newestRolled = rolled.at(-1)?.openTs;
  const newestTick = ticks.at(-1)?.ts;
  const missingRoll =
    newestRolled && newestTick &&
    Math.floor(Date.parse(newestTick) / (minutes * 60_000)) >
      Math.floor(Date.parse(newestRolled) / (minutes * 60_000));
  const completed = subHourWindow
    ? // Built entirely from measurements. `mergeRecordedCandles` emits a bucket
      // only where a measurement landed in it, so an unmeasured minute is
      // absent from the series rather than drawn as a flat bar at the last
      // price. That is the whole reason this goes through the same helper the
      // delayed-roll repair uses.
      mergeRecordedCandles([], windowTicks, minutes)
    : missingRoll
      ? mergeRecordedCandles(rolled, await priceTicksSince(market, newestRolled), minutes)
      : rolled;

  /**
   * How much of the window actually holds measurements.
   *
   * A minute chart of a series measured every 152 seconds is mostly absence,
   * and the caption has to be able to say so with real numbers rather than an
   * adjective. `possible` counts the buckets the window spans; `measured`
   * counts the ones a measurement landed in; `singleTick` counts the bars that
   * hold exactly one, which are the ones with no high-low range at all.
   */
  const coverage = subHourWindow
    ? {
        measured: completed.length,
        // A rolling window intersects both its first and last time buckets.
        // A 12-hour 5m window therefore spans 145 buckets, not 144.
        possible: Math.max(completed.length, Math.round(subHourWindow / (minutes * 60_000)) + 1),
        singleTick: completed.filter((c) => c.high === c.low).length,
      }
    : null;

  // The engine is told a USD price per contract; the UI always shows the
  // familiar quote (₦1,447 per $1). They are reciprocals scaled by the
  // contract size, so inverting swaps high and low.
  const unit = markets.find((m) => m.id === market)?.unit ?? 1;
  const quote = (unitPrice: number): number => (unitPrice > 0 ? unit / unitPrice : 0);

  return ok(
    {
      market,
      timeframe: tf,
      unit,
      // Both scales, so a caller can plot either without guessing the unit.
      candles: completed.map((c) => ({
        openTs: c.openTs,
        open: quote(c.open),
        high: quote(c.low),
        low: quote(c.high),
        close: quote(c.close),
        unitOpen: c.open,
        unitClose: c.close,
      })),
      ticks: ticks
        .filter((t) => t.unitPriceUsd !== null)
        .map((t) => ({ ts: t.ts, price: t.unitPriceUsd, median: t.median })),
      official: ticks.length > 0 ? (ticks[ticks.length - 1]!.official ?? null) : null,
      // Published official rates for the span before the index existed. A
      // different quantity from the street median — the chart labels it.
      // `rate` is already local currency per USD — the same scale the chart
      // and the rest of the UI use.
      officialHistory: official.map((o) => ({ date: o.date, rate: o.rate })),
      // Real OHLC from the published daily rates, for the timeframes where a
      // bucket spans several days. Null when it cannot be built honestly.
      officialCandles: officialCandles(
        official.map((o) => ({ date: o.date, rate: o.rate })),
        tf,
      ),
      /** When the newest point in this series was measured. */
      at: ticks.length > 0 ? ticks[ticks.length - 1]!.ts : null,
      /** Null above an hour, where the keeper's own rolls are the series. */
      coverage,
    },
    /**
     * The chart polls this while it is open, so a cached body is a chart that
     * has stopped updating.
     *
     * It used to allow `stale-while-revalidate=110`, which let an intermediary
     * answer with a body up to two minutes old — about one whole measurement
     * interval — so a chart polling every twenty seconds could show the same
     * last bar for minutes and look frozen. Five seconds of sharing still
     * collapses a burst of clients onto one read without that.
     */
    { "Cache-Control": "public, max-age=5, stale-while-revalidate=5" },
  );
});
