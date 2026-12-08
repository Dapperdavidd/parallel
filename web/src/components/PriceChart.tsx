"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  createChart,
  ColorType,
  CrosshairMode,
  LineStyle,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type UTCTimestamp,
} from "lightweight-charts";
import { fmt, type Candle, type Market } from "@/lib/mock";
import { ChartDrawings } from "@/components/trade/ChartDrawings";
import { ChartTable, type ChartRow } from "@/components/trade/ChartTable";
import { readScale } from "@/lib/chart-scale";

/** What /api/candles returns. */
interface ChartFeed {
  /** Local-currency units in one contract, for converting a tick to the quote. */
  unit: number;
  /** When the newest measurement in this series was taken. */
  at: string | null;
  /** OHLC in the familiar quote — local currency per USD. */
  candles: { openTs: string; open: number; high: number; low: number; close: number }[];
  ticks: { ts: string; price: number; median: number | null }[];
  official: number | null;
  officialHistory: { date: string; rate: number }[];
  /** Real OHLC from the published daily rates; null when a bucket is one day. */
  officialCandles:
    | { openTs: string; open: number; high: number; low: number; close: number; days: number }[]
    | null;
  /** Below an hour: how much of the window holds measurements. Null above. */
  coverage: { measured: number; possible: number; singleTick: number } | null;
}

/**
 * The index has only existed since the service started running, so a new
 * market has minutes of history, not months. Below this many real candles the
 * chart would be a stub, and we show the published official-rate history
 * instead — clearly as the official rate, never as our street index.
 */
const MIN_REAL_CANDLES = 8;

/** What the chart is drawing, so the caption can say so without guessing. */
export interface ChartSource {
  /**
   * `loading`, `error` and `empty` are states, not sources, and they exist so
   * the caption never has to stand in for one with the word "sample". The
   * chart used to draw a generated series while its real request was in
   * flight: for the two hundred milliseconds that lasted, invented prices sat
   * under the selected market's name, captioned "Sample data". Changing market
   * showed it again, and so did coming back to one.
   */
  mode: "index" | "official-candles" | "official" | "sample" | "loading" | "error" | "empty";
  indexFrom: string | null;
  /** Number of breaks where no measured index candle exists. */
  missingSpans: number;
  /** The opening time of the newest bar on screen. */
  through: string | null;
  /** Seconds between the newest bar and the newest measurement we hold. */
  behindSeconds: number | null;
  /**
   * How many whole buckets the newest bar is behind the newest measurement.
   *
   * Seconds alone cannot answer "is this chart current", and reading them that
   * way was a bug worth recording: a bar's *opening* time is up to one bucket
   * older than the measurement inside it by definition, so an hourly chart
   * updating perfectly showed up as 3,000 seconds behind and the caption
   * warned about it on every healthy load. A warning that fires constantly is
   * one people learn to scroll past.
   *
   * Zero means the newest measurement is inside the newest bar, which is what
   * current means for a candle series.
   */
  behindBuckets: number | null;
  /**
   * Below an hour, what the window actually holds: how many buckets carry a
   * measurement out of how many the window spans, and how many bars rest on a
   * single measurement and so have no high-low range. Null at an hour and
   * above, where the keeper's rolled candles are the series.
   */
  coverage: { measured: number; possible: number; singleTick: number } | null;
}

/**
 * PRD F6 asks for five timeframes; the four below an hour were added on
 * 2026-12-08 because a perps chart that cannot go under an hour is unusable
 * for anything but looking at history.
 *
 * They are honest at different resolutions, and the difference is measured,
 * not assumed. The index writes about every 152 seconds, so a 5m bucket holds
 * two measurements and a 1m bucket holds one or none — 39% held one over six
 * hours of three markets. The 1m view is therefore a series of single
 * measurements with gaps, which the caption states outright.
 */
export const TIMEFRAMES = ["1m", "5m", "15m", "30m", "1H", "4H", "1D", "1W", "1M"] as const;
export type Timeframe = (typeof TIMEFRAMES)[number];
export interface ChartIndicators {
  ma20: boolean;
  ema50: boolean;
}

const STEP_SECONDS: Record<Timeframe, number> = {
  "1m": 60,
  "5m": 5 * 60,
  "15m": 15 * 60,
  "30m": 30 * 60,
  "1H": 3600,
  "4H": 4 * 3600,
  "1D": 24 * 3600,
  "1W": 7 * 24 * 3600,
  "1M": 30 * 24 * 3600,
};

/* ----------------------------------------------------------- pan, zoom -- */

/**
 * Pan and zoom are ours rather than the library's.
 *
 * The library maps a wheel event to `barSpacing + deltaY/100 * barSpacing/10`.
 * On a mouse that is a tolerable step; on a trackpad, where one swipe is fifty
 * events of `deltaY ≈ 2`, it is a fifth of a percent at a time — the gesture
 * reads as doing nothing at all, while the small sideways drift of the same
 * swipe scrolls the chart. That is exactly the reported symptom: the candles
 * sit still and the frame slides off to one side.
 *
 * So: zoom is exponential in the wheel delta, which makes it feel identical
 * from a trackpad and from a notched wheel, and it is anchored on the pointer
 * — the bar under the cursor does not move. One flick is about two and a half
 * times in or out, and one wheel notch about a third.
 */
const ZOOM_GAIN = 320;
/** A pinch (a wheel event with ctrl held) is a deliberate, finer gesture. */
const PINCH_GAIN = 90;
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/** The library's own floor; declared here because the arithmetic below needs it. */
const MIN_BAR_SPACING = 0.5;

/**
 * How often an open chart re-reads `/api/candles`.
 *
 * The market header already polls every 30 seconds, but the chart used to
 * fetch only when the market or the timeframe changed — so a chart left open
 * showed the bar it loaded with while the price above it moved.
 */
const CHART_POLL_MS = 25_000;

const simpleMovingAverage = (data: Candle[], period: number) =>
  data.flatMap((point, index) => {
    if (index + 1 < period) return [];
    const window = data.slice(index + 1 - period, index + 1);
    const value = window.reduce((sum, item) => sum + item.close, 0) / period;
    return [{ time: point.time as UTCTimestamp, value }];
  });

const exponentialMovingAverage = (data: Candle[], period: number) => {
  if (data.length === 0) return [];
  const alpha = 2 / (period + 1);
  let value = data[0]!.close;
  return data.map((point) => {
    value = point.close * alpha + value * (1 - alpha);
    return { time: point.time as UTCTimestamp, value };
  });
};

/**
 * One change of view: zoom by `factor` about `anchorX`, then slide by
 * `panPx` pixels.
 *
 * Both are done by setting bar spacing and the right offset, which is how the
 * library's own zoom works internally. Two details make the obvious
 * alternatives wrong:
 *
 *  - Not `setVisibleLogicalRange`: a logical range addresses bar *centres*
 *    while the range is measured at the pane edges, and that half-bar changes
 *    with the zoom, so setting a range left the anchor drifting about thirty
 *    pixels a notch.
 *  - The right offset is corrected in closed form rather than by measuring,
 *    because `applyOptions({ barSpacing })` is queued on an invalidation mask
 *    and does not take effect until the next frame — reading the scale back
 *    straight away returns the old one, and the correction came out as zero.
 *    Inverting the library's index-to-coordinate line gives it exactly:
 *    holding the index at `x` fixed through a change of spacing needs
 *    `rightOffset += (width - 1 - x) * (1/s' - 1/s)`.
 *
 * Zoom and pan are applied together because each sets the right offset
 * absolutely: done as two calls, the second would read a scale the first had
 * only queued, and throw the first away.
 */
function transformView(
  chart: IChartApi,
  change: { factor?: number; panPx?: number; anchorX?: number | null; barCount: number },
): void {
  const ts = chart.timeScale();
  const scale = readScale(ts);
  if (!scale) return;

  const factor = change.factor ?? 1;
  const panPx = change.panPx ?? 0;
  if (!Number.isFinite(factor) || factor <= 0) return;

  const width = ts.width();
  const s = scale.spacing;
  // The library clamps the spacing to these bounds itself. Clamping here too
  // keeps the offset correction in step with the spacing actually applied.
  const next = clamp(s / factor, MIN_BAR_SPACING, Math.max(MIN_BAR_SPACING, width * 0.5));
  // Zooming further out once the whole series is already a smudge is nothing
  // but a way to lose the chart off the side of the pane.
  const refusesZoomOut = next < s && change.barCount * next < width * 0.15;
  const spacing = refusesZoomOut ? s : next;

  const x = change.anchorX ?? width / 2;
  let offset = ts.scrollPosition();
  if (spacing !== s) offset += (width - 1 - x) * (1 / spacing - 1 / s);
  // A bigger right offset pushes the last bar further left, which is what a
  // positive `deltaX` — a swipe towards the future — should do.
  if (panPx !== 0) offset += panPx / spacing;

  if (spacing !== s) ts.applyOptions({ barSpacing: spacing });
  ts.scrollToPosition(offset, false);
}

/**
 * Open on a recent window, not on all of history.
 *
 * `fitContent()` fits every bar in the series into the pane, which is the
 * wrong opening shot for a price chart: a market with a thousand recorded
 * buckets drew them a pixel apart, so the candles had no bodies and the most
 * recent move — the only part anyone opens a chart to see — was a smudge at
 * the right edge. A terminal opens on roughly the last hundred bars at a
 * spacing you can read, and leaves a little room to the right of the last one
 * so the live bar is not jammed against the axis.
 *
 * The target is narrower on a phone because the same hundred bars across 390
 * pixels is the same smudge. Below the floor spacing we show fewer bars rather
 * than thinner ones.
 */
const RIGHT_BARS = 6;
const TARGET_BARS_WIDE = 110;
const TARGET_BARS_NARROW = 48;
const MIN_READABLE_SPACING = 3.5;
const MAX_OPENING_SPACING = 14;

function frameRecent(chart: IChartApi, barCount: number): void {
  const ts = chart.timeScale();
  const width = ts.width();
  // Before the pane has a width there is nothing to compute from; the library's
  // own fit is a better placeholder than an arbitrary spacing.
  if (!(width > 0) || barCount <= 0) {
    ts.fitContent();
    return;
  }
  const target = Math.min(barCount, width < 520 ? TARGET_BARS_NARROW : TARGET_BARS_WIDE);
  const spacing = clamp(
    width / (target + RIGHT_BARS),
    MIN_READABLE_SPACING,
    MAX_OPENING_SPACING,
  );
  ts.applyOptions({ barSpacing: spacing, rightOffset: RIGHT_BARS });
  ts.scrollToRealTime();
}

/**
 * The market chart: candles of the Parallel street index, with the official
 * rate as a dashed overlay so the premium is visible, markers for the viewer's
 * own entries (PRD F6), and a drawing layer for the tools a trader expects.
 *
 * Built on TradingView Lightweight Charts, styled to match the design
 * hand-off's palette.
 */
export function PriceChart({
  market,
  timeframe,
  trades,
  indicators,
  showFills = true,
  showOfficial = true,
  onSource,
  markQuote = null,
}: {
  market: Market;
  timeframe: Timeframe;
  /** The viewer's confirmed trades in this market. */
  trades: { ts: string; side: "long" | "short"; action: string }[];
  indicators: ChartIndicators;
  /** Draw markers where this wallet traded. A reader preference. */
  showFills?: boolean;
  /** Draw the published official rate behind the candles. A reader preference. */
  showOfficial?: boolean;
  /** Tells the caller what the chart is actually showing, so it can say so. */
  onSource?: (s: ChartSource) => void;
  /**
   * The engine's own price in the quote scale, drawn as its own labelled line.
   *
   * It used to be absent, and the line at the index value was labelled
   * "mark" — so the chart read `mark 1,446.8` while the header beside it read
   * `Mark 1,439.23` and `Index 1,446.8`. One of those two numbers was a lie
   * about which quantity it was, which is worse than not drawing it.
   */
  markQuote?: number | null;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const officialRef = useRef<ISeriesApi<"Line"> | null>(null);
  const ma20Ref = useRef<ISeriesApi<"Line"> | null>(null);
  const ema50Ref = useRef<ISeriesApi<"Line"> | null>(null);
  /** The `market|timeframe` whose data the current viewport was fitted to. */
  const fittedRef = useRef<string>("");
  const indexLineRef = useRef<IPriceLine | null>(null);
  const markLineRef = useRef<IPriceLine | null>(null);
  /** The wheel handler needs the bar count without re-binding on every pass. */
  const barCountRef = useRef(0);

  /** Published once the chart exists, so the drawing layer can attach to it. */
  const [api, setApi] = useState<{
    chart: IChartApi;
    series: ISeriesApi<"Candlestick">;
  } | null>(null);
  /** Bar open times, for anchoring drawings between and beyond the bars. */
  const [barTimes, setBarTimes] = useState<number[]>([]);
  /** The same candles the chart drew, for the table alternative below it. */
  const [rows, setRows] = useState<ChartRow[]>([]);
  const [asTable, setAsTable] = useState(false);
  const [upColor, setUpColor] = useState("#2EBD85");
  const [downColor, setDownColor] = useState("#E5484D");

  useEffect(() => {
    try {
      const up = window.localStorage.getItem("parallel-chart-up");
      const down = window.localStorage.getItem("parallel-chart-down");
      if (up && /^#[0-9a-f]{6}$/i.test(up)) setUpColor(up);
      if (down && /^#[0-9a-f]{6}$/i.test(down)) setDownColor(down);
    } catch { /* Browser storage is optional. */ }
  }, []);

  useEffect(() => {
    candleRef.current?.applyOptions({
      upColor, borderUpColor: upColor, wickUpColor: upColor,
      downColor, borderDownColor: downColor, wickDownColor: downColor,
    });
  }, [upColor, downColor]);

  // Create once.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const chart = createChart(host, {
      layout: {
        background: { type: ColorType.Solid, color: "transparent" },
        textColor: "#868CA2",
        fontFamily: "var(--font-geist-mono), ui-monospace, monospace",
        fontSize: 11,
        // The library draws a TradingView logo here by default, linking out to
        // tradingview.com. Its licence allows disabling it once the attribution
        // notice is carried elsewhere, which /docs/about now does. It was also
        // simply wrong for us: TradingView has no USD/NGN, so the link led
        // somewhere that cannot show the market the user was looking at.
        attributionLogo: false,
      },
      grid: {
        vertLines: { color: "#161C2E" },
        horzLines: { color: "#161C2E" },
      },
      rightPriceScale: { borderColor: "#1C2238" },
      timeScale: {
        borderColor: "#1C2238",
        timeVisible: true,
        secondsVisible: false,
        barSpacing: 9,
        minBarSpacing: 0.5,
        rightOffset: 4,
        // Resizing the panel should move the frame, not re-fit the data and
        // throw away wherever the viewer had scrolled to.
        lockVisibleTimeRangeOnResize: true,
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: "#3D5CF5", labelBackgroundColor: "#3D5CF5" },
        horzLine: { color: "#3D5CF5", labelBackgroundColor: "#3D5CF5" },
      },
      // Drag to pan, drag an axis to rescale it, pinch to zoom on a phone.
      // The wheel is handled below instead of here, because the library's own
      // mapping is unusable on a trackpad.
      handleScroll: {
        mouseWheel: false,
        pressedMouseMove: true,
        horzTouchDrag: true,
        vertTouchDrag: false,
      },
      handleScale: {
        mouseWheel: false,
        pinch: true,
        axisPressedMouseMove: { time: true, price: true },
        axisDoubleClickReset: { time: true, price: true },
      },
      kineticScroll: { mouse: false, touch: true },
      autoSize: true,
    });

    const series = chart.addCandlestickSeries({
      upColor: "#2EBD85",
      downColor: "#E5484D",
      borderUpColor: "#2EBD85",
      borderDownColor: "#E5484D",
      wickUpColor: "#2EBD85",
      wickDownColor: "#E5484D",
      // The mark price line below carries the label. Without this, its badge
      // and the series' own last-value badge stack on top of each other.
      lastValueVisible: false,
      priceLineVisible: false,
    });
    candleRef.current = series;

    officialRef.current = chart.addLineSeries({
      color: "#8A8A90",
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
      /**
       * The official rate must not decide the price scale.
       *
       * It sits wherever the street gap puts it — 8% below the index on the
       * naira — and it is flat. Letting it into the autoscale stretched the
       * range to cover both, so a day's actual movement was drawn inside a
       * fifth of the pane and every candle came out as a dash. The candles
       * are the subject of the chart; the dashed line is context, and is
       * simply off-pane when the gap is wider than the view.
       */
      autoscaleInfoProvider: () => null,
    });

    ma20Ref.current = chart.addLineSeries({
      color: "#F2A93B",
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    });
    ema50Ref.current = chart.addLineSeries({
      color: "#9FB0FF",
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    });

    chartRef.current = chart;
    setApi({ chart, series });

    // Wheel: vertical zooms on the pointer, horizontal pans, shift pans,
    // ctrl (which is what a trackpad pinch sends) zooms finer.
    //
    // A trackpad delivers several wheel events per frame, so they are
    // accumulated and applied once a frame. Applying each one as it arrives
    // looked right and was not: the view change is queued until the next
    // frame, so every event in a burst computed from the same unchanged scale
    // and the last one simply overwrote the rest. A flick of twenty events
    // zoomed 1.3% instead of 28%, which is precisely the gesture that felt
    // like it was doing nothing.
    let pendingFactor = 1;
    let pendingPanPx = 0;
    let anchorX = 0;
    let scheduled = 0;
    const flush = (): void => {
      scheduled = 0;
      const factor = pendingFactor;
      const panPx = pendingPanPx;
      pendingFactor = 1;
      pendingPanPx = 0;
      if (factor === 1 && panPx === 0) return;
      transformView(chart, { factor, panPx, anchorX, barCount: barCountRef.current });
    };
    const schedule = (): void => {
      if (scheduled === 0) scheduled = window.requestAnimationFrame(flush);
    };

    const onWheel = (event: WheelEvent): void => {
      const unit = event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? 120 : 1;
      const dy = event.deltaY * unit;
      const dx = event.deltaX * unit;
      if (dy === 0 && dx === 0) return;
      event.preventDefault();

      const rect = host.getBoundingClientRect();
      anchorX = event.clientX - rect.left;

      if (event.ctrlKey || event.metaKey) {
        pendingFactor *= Math.exp(clamp(dy, -60, 60) / PINCH_GAIN);
      } else if (event.shiftKey) {
        pendingPanPx += dy;
      } else if (Math.abs(dx) > Math.abs(dy)) {
        pendingPanPx += dx;
      } else {
        pendingFactor *= Math.exp(clamp(dy, -140, 140) / ZOOM_GAIN);
      }
      schedule();
    };
    host.addEventListener("wheel", onWheel, { passive: false });

    // Double-click anywhere on the chart frames the whole series again. The
    // library only does this on the axes, and once zoom survives a refresh the
    // viewer needs an obvious way back out.
    // Double-click resets to the window the chart opened on, which is what the
    // zoom control does and what "reset" means to anyone using it.
    const reset = (): void => frameRecent(chart, barCountRef.current);
    host.addEventListener("dblclick", reset);

    return () => {
      if (scheduled !== 0) window.cancelAnimationFrame(scheduled);
      host.removeEventListener("wheel", onWheel);
      host.removeEventListener("dblclick", reset);
      chart.remove();
      chartRef.current = null;
      candleRef.current = null;
      officialRef.current = null;
      ma20Ref.current = null;
      ema50Ref.current = null;
      indexLineRef.current = null;
      markLineRef.current = null;
      setApi(null);
    };
  }, []);

  /**
   * The real series, and what state the request for it is in.
   *
   * Keyed by `market|timeframe`, and the key is checked on arrival, so a slow
   * response for the market you just left cannot land on the one you are
   * looking at. There is no sample fallback: a market we have not loaded yet
   * shows that it is loading, and a market whose request failed says so with a
   * way to try again. Drawing a generated series under a real market's name is
   * not a graceful degradation, it is a wrong price.
   */
  const key = `${market.c}|${timeframe}`;
  const [state, setState] = useState<
    | { status: "loading"; key: string }
    | { status: "ready"; key: string; feed: ChartFeed }
    | { status: "error"; key: string; message: string }
  >({ status: "loading", key });

  const keyRef = useRef(key);
  keyRef.current = key;

  const load = useCallback(
    async (forKey: string, silent: boolean): Promise<void> => {
      const [code, tf] = forKey.split("|") as [string, string];
      try {
        let body: ChartFeed | null = null;
        // A stalled network request must not leave the terminal saying Loading
        // forever. Retry the first load once; background polls remain single
        // requests and keep the last successful series if they fail.
        for (let attempt = 0; attempt < (silent ? 1 : 2); attempt += 1) {
          const controller = new AbortController();
          const timer = window.setTimeout(() => controller.abort(), 12_000);
          try {
            const res = await fetch(
              `/api/candles?market=${encodeURIComponent(`USD/${code}`)}&tf=${tf}`,
              { cache: "no-store", signal: controller.signal },
            );
            if (!res.ok) throw new Error(`the chart service answered ${res.status}`);
            body = (await res.json()) as ChartFeed;
            break;
          } catch (error) {
            if (keyRef.current !== forKey) return;
            if (attempt === (silent ? 0 : 1)) throw error;
          } finally {
            window.clearTimeout(timer);
          }
        }
        if (!body) throw new Error("the chart returned no data");
        // Arrived for a market or timeframe that is no longer on screen.
        if (keyRef.current !== forKey) return;
        setState({ status: "ready", key: forKey, feed: body });
      } catch (error) {
        if (keyRef.current !== forKey) return;
        // A failed poll must not throw away a series already on screen: the
        // last real measurements are better than an empty pane, and the
        // caption carries the warning instead.
        if (silent) return;
        setState({
          status: "error",
          key: forKey,
          message: error instanceof Error && error.name === "AbortError"
            ? "The chart request timed out. Try again."
            : error instanceof Error ? error.message : "the chart could not be loaded",
        });
      }
    },
    [],
  );

  // The dataset for a new market or timeframe. Flipping to `loading` first is
  // what stops the previous market's candles being shown under this one's name.
  useEffect(() => {
    setState({ status: "loading", key });
    void load(key, false);
  }, [key, load]);

  /**
   * Keep the open chart current.
   *
   * The index writes about every 152 seconds, so a poll every 25 covers it
   * several times over without being a load on anything. A hidden tab is not
   * polled at all — it is not being read, and a phone browser throttles the
   * timer anyway — and returning to the tab refreshes immediately rather than
   * waiting out the rest of an interval, which is the difference between a
   * chart that is live and one that was live when you left.
   *
   * This does not re-frame the view: the fit key below changes only with the
   * market, the timeframe or what is being drawn, so a poll leaves the
   * viewer's zoom and scroll exactly where they put it.
   */
  useEffect(() => {
    const tick = (): void => {
      if (typeof document !== "undefined" && document.hidden) return;
      void load(keyRef.current, true);
    };
    const timer = window.setInterval(tick, CHART_POLL_MS);
    const onVisible = (): void => {
      if (!document.hidden) tick();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load]);

  const feed = state.status === "ready" ? state.feed : null;

  // Feed it data whenever the market, timeframe or the viewer's trades change.
  useEffect(() => {
    const candles = candleRef.current;
    const official = officialRef.current;
    const ma20 = ma20Ref.current;
    const ema50 = ema50Ref.current;
    const chart = chartRef.current;
    if (!candles || !official || !ma20 || !ema50 || !chart) return;

    /**
     * Nothing to draw yet, so draw nothing.
     *
     * The series is emptied rather than left alone, because what is in it
     * belongs to the market we were looking at a moment ago. An empty pane
     * under a "Loading" state is honest; the previous market's candles under
     * this market's name are not. A silent poll never reaches here — it keeps
     * the last good feed and only replaces it on success.
     */
    if (state.status !== "ready") {
      candles.setData([]);
      official.setData([]);
      ma20.setData([]);
      ema50.setData([]);
      candles.setMarkers([]);
      if (indexLineRef.current) {
        candles.removePriceLine(indexLineRef.current);
        indexLineRef.current = null;
      }
      if (markLineRef.current) {
        candles.removePriceLine(markLineRef.current);
        markLineRef.current = null;
      }
      barCountRef.current = 0;
      setRows([]);
      setBarTimes((prev) => (prev.length === 0 ? prev : []));
      // Re-frame once real data lands, whatever the viewer had done to an
      // empty pane.
      fittedRef.current = "";
      onSource?.({
        mode: state.status,
        indexFrom: null,
        missingSpans: 0,
        through: null,
        behindSeconds: null,
        behindBuckets: null,
        coverage: null,
      });
      return;
    }

    const real = feed?.candles ?? [];
    const officialPts = feed?.officialHistory ?? [];

    const toCandle = (c: ChartFeed["candles"][number]): Candle => ({
      time: Math.floor(new Date(c.openTs).getTime() / 1000),
      open: c.open, high: c.high, low: c.low, close: c.close,
    });

    let data: Candle[];
    let mode: ChartSource["mode"];
    let backfill: { time: number; value: number }[] = [];

    if (real.length >= MIN_REAL_CANDLES) {
      // Enough measured history to draw the index itself.
      data = real.map(toCandle);
      mode = "index";
      /**
       * Bring the newest bar up to the newest measurement.
       *
       * Pre-rolled candles are written by the keeper on a slower cadence than
       * the index itself, so the series could end hours behind the headline
       * price — a 1H chart ending on 30 November beside an index updating on
       * 2 December, with the two visually joined and nothing saying so. The
       * ticks in this same response are the authority for the current bucket:
       * they are the measurements the candles are rolled from, so using them
       * cannot disagree with the series, only extend it.
       */
      const step = STEP_SECONDS[timeframe];
      const unit = feed?.unit ?? market.unitSize;
      for (const tick of feed?.ticks ?? []) {
        const price = tick.price !== null && tick.price > 0 ? unit / tick.price : tick.median;
        if (price === null || !Number.isFinite(price) || price <= 0) continue;
        const at = Math.floor(new Date(tick.ts).getTime() / 1000);
        if (!Number.isFinite(at)) continue;
        const bucket = Math.floor(at / step) * step;
        const last = data[data.length - 1]!;
        if (bucket < (last.time as number)) continue;
        if (bucket === last.time) {
          data[data.length - 1] = {
            ...last,
            high: Math.max(last.high, price),
            low: Math.min(last.low, price),
            close: price,
          };
        } else {
          data.push({ time: bucket, open: price, high: price, low: price, close: price });
        }
      }
    } else if (feed?.officialCandles && feed.officialCandles.length > 0) {
      // Not enough measured history at this timeframe — a weekly or monthly
      // chart of a two-day-old index is one candle. The published daily rates
      // aggregate into real candles, so draw those instead of a lone bar above
      // a flat line. One candle series, one quantity: these are official
      // rates, and the caption says so. The dashed overlay is dropped, since
      // the candles already *are* the official series, and the labelled mark
      // line still shows where the street index is right now.
      data = feed.officialCandles.map((c) => ({
        time: Math.floor(new Date(c.openTs).getTime() / 1000),
        open: c.open, high: c.high, low: c.low, close: c.close,
      }));
      mode = "official-candles";
    } else if (officialPts.length > 0) {
      // Pre-launch. Draw the published official rate as a line — it is a
      // daily publication with no intraday range, so candles would imply a
      // high and low nobody published. Whatever index history exists is drawn
      // as candles on top, so the handover is visible rather than blended.
      backfill = officialPts.map((p) => ({
        time: Math.floor(new Date(`${p.date}T00:00:00Z`).getTime() / 1000),
        value: p.rate,
      }));
      data = real.map(toCandle);
      mode = "official";
    } else {
      // The response arrived and holds nothing: no measured candles, no
      // official history. That is a market with no price yet, and the only
      // honest drawing of it is none.
      data = [];
      mode = "empty";
    }

    if (data.length === 0) {
      candles.setData([]);
      official.setData([]);
      ma20.setData([]);
      ema50.setData([]);
      candles.setMarkers([]);
      barCountRef.current = 0;
      setRows([]);
      setBarTimes((prev) => (prev.length === 0 ? prev : []));
      onSource?.({
        mode,
        indexFrom: null,
        missingSpans: 0,
        through: null,
        behindSeconds: null,
        behindBuckets: null,
        coverage: feed?.coverage ?? null,
      });
      return;
    }

    const step = STEP_SECONDS[timeframe];
    const missingSpans = mode === "index"
      ? data.slice(1).reduce(
          (count, candle, i) =>
            count + ((candle.time as number) - (data[i]!.time as number) > step ? 1 : 0),
          0,
        )
      : 0;
    const newestBar = data.length > 0 ? (data[data.length - 1]!.time as number) : null;
    const measuredAt = feed?.at ? Math.floor(new Date(feed.at).getTime() / 1000) : null;
    const behindSeconds =
      newestBar === null || measuredAt === null ? null : Math.max(0, measuredAt - newestBar);
    onSource?.({
      mode,
      indexFrom: real.length > 0 ? real[0]!.openTs : null,
      missingSpans,
      through: newestBar === null ? null : new Date(newestBar * 1000).toISOString(),
      behindSeconds,
      behindBuckets:
        behindSeconds === null ? null : Math.floor(behindSeconds / STEP_SECONDS[timeframe]),
      coverage: feed?.coverage ?? null,
    });
    candles.setData(
      data.map((c) => ({
        time: c.time as UTCTimestamp,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
      })),
    );
    ma20.setData(indicators.ma20 ? simpleMovingAverage(data, 20) : []);
    ema50.setData(indicators.ema50 ? exponentialMovingAverage(data, 50) : []);
    barCountRef.current = data.length;
    // The drawing layer anchors on time, and needs the bar times to place a
    // point that falls between bars or beyond the last one. Replace the array
    // only when it has actually changed, or the layer re-renders on every poll.
    // Keep a plain copy for the text alternative. Same source, same values —
    // a table built from anything else could disagree with the picture.
    setRows(
      data.map((c) => ({
        time: c.time as number,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
      })),
    );
    const times = data.map((c) => c.time as number);
    setBarTimes((prev) =>
      prev.length === times.length &&
      prev[0] === times[0] &&
      prev[prev.length - 1] === times[times.length - 1]
        ? prev
        : times,
    );

    // The dashed line is either the official-rate history (pre-launch) or the
    // current official rate drawn flat across the measured span. The switch
    // for it in the settings menu was decorative until now.
    if (!showOfficial) {
      official.setData([]);
    } else if (mode === "official-candles") {
      // The candles already are the official series; a second copy of it as a
      // line would just be noise.
      official.setData([]);
    } else if (backfill.length > 0) {
      official.setData(backfill.map((b) => ({ time: b.time as UTCTimestamp, value: b.value })));
    } else {
      const officialRate = feed?.official ?? market.off;
      official.setData(
        data.map((c) => ({ time: c.time as UTCTimestamp, value: officialRate })),
      );
    }

    /**
     * Two prices, two lines, each labelled with what it is.
     *
     * The index is what these candles are made of. The mark is what the engine
     * would fill at, and the gap between them is the basis — a real, standing
     * property of this market, not a rounding error. Drawing one and labelling
     * it the other made the chart contradict the header above it.
     *
     * Remove the previous lines first: createPriceLine adds, it does not
     * replace, so changing market or timeframe would stack them up.
     */
    if (indexLineRef.current) candles.removePriceLine(indexLineRef.current);
    indexLineRef.current = candles.createPriceLine({
      price: market.px,
      color: "#3D5CF5",
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      axisLabelVisible: true,
      title: "index",
    });

    if (markLineRef.current) {
      candles.removePriceLine(markLineRef.current);
      markLineRef.current = null;
    }
    if (typeof markQuote === "number" && Number.isFinite(markQuote) && markQuote > 0) {
      markLineRef.current = candles.createPriceLine({
        price: markQuote,
        color: "#E0A33A",
        lineWidth: 1,
        lineStyle: LineStyle.Dotted,
        axisLabelVisible: true,
        title: "mark",
      });
    }

    // The viewer's own confirmed trades, each snapped to the candle it landed
    // in. Previously these arrows were placed at arbitrary bar offsets from the
    // right edge, which put a real position at a time it never happened; a
    // marker is only worth drawing where it actually belongs.
    const first = data[0]!.time as number;
    const last = data[data.length - 1]!.time as number;
    candles.setMarkers(
      (showFills ? trades : [])
        .map((t) => ({ t, at: Math.floor(new Date(t.ts).getTime() / 1000) }))
        .filter(({ at }) => at >= first && at <= last)
        .sort((a, b) => a.at - b.at)
        .map(({ t, at }) => {
          // Snap back to the opening time of the bar that contains it.
          const bar = data.reduce(
            (best, point) => ((point.time as number) <= at ? (point.time as number) : best),
            first,
          );
          const long = t.side === "long";
          const closing = t.action === "close";
          return {
            time: bar as UTCTimestamp,
            position: long ? ("belowBar" as const) : ("aboveBar" as const),
            color: closing ? "#868CA2" : long ? "#2EBD85" : "#E5484D",
            shape: long ? ("arrowUp" as const) : ("arrowDown" as const),
            text: `${closing ? "Closed" : long ? "Long" : "Short"}`,
          };
        }),
    );

    // Fit the frame only when the dataset itself changes — a new market, a new
    // timeframe, or a change of what is being drawn. The live price poll hands
    // back a fresh `market` object every 30 seconds, and fitting on that was
    // silently undoing the viewer's zoom and scroll twice a minute, which is
    // why the chart felt like it fought back. Double-click resets it
    // deliberately instead.
    //
    // `mode` belongs in the key: the first pass draws the sample series while
    // the feed is still in flight, and keying on market and timeframe alone
    // meant the frame stayed fitted to the sample — the real candles then
    // landed in a corner of an empty pane at the default bar spacing.
    const fitKey = `${market.c}|${timeframe}|${mode}`;
    if (fittedRef.current !== fitKey) {
      frameRecent(chart, data.length);
      fittedRef.current = fitKey;
    }
    // `showFills` and `showOfficial` belong here: without them, turning an
    // overlay off waited for the next data pass to take effect, which looks
    // like a switch that does not work.
  }, [
    market,
    timeframe,
    trades,
    state,
    feed,
    indicators,
    showFills,
    showOfficial,
    onSource,
    markQuote,
  ]);

  const zoom = useCallback((factor: number) => {
    const chart = chartRef.current;
    if (chart) transformView(chart, { factor, barCount: barCountRef.current });
  }, []);
  const fit = useCallback(() => chartRef.current?.timeScale().fitContent(), []);
  /**
   * Back to the window the chart opened on.
   *
   * The obvious reset has to put the view back where it started, and the start
   * is no longer "all of history" — fitting everything is still available, on
   * its own control, because on a long series it is a different and useful
   * answer.
   */
  const reframe = useCallback(() => {
    const chart = chartRef.current;
    if (chart) frameRecent(chart, barCountRef.current);
  }, []);

  /**
   * The chart, from a keyboard.
   *
   * Until now it could be focused and then did nothing: pan and zoom were
   * mouse and touch only, so a keyboard user reached a box they could not
   * move. These are the bindings a charting tool is expected to have, and
   * they are listed under the chart rather than left to be guessed.
   */
  const onKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      const chart = chartRef.current;
      if (!chart) return;
      const step = event.shiftKey ? 220 : 70;
      const handled = () => {
        event.preventDefault();
        event.stopPropagation();
      };

      switch (event.key) {
        case "ArrowLeft":
          handled();
          transformView(chart, { panPx: -step, barCount: barCountRef.current });
          break;
        case "ArrowRight":
          handled();
          transformView(chart, { panPx: step, barCount: barCountRef.current });
          break;
        case "+":
        case "=":
        case "ArrowUp":
          handled();
          zoom(1 / 1.35);
          break;
        case "-":
        case "_":
        case "ArrowDown":
          handled();
          zoom(1.35);
          break;
        case "Home":
          handled();
          reframe();
          break;
        case "End":
          handled();
          fit();
          break;
        case "t":
        case "T":
          handled();
          setAsTable((open) => !open);
          break;
        default:
          break;
      }
    },
    [zoom, fit, reframe],
  );

  // What the picture says, for anyone who cannot see it. Read off the same
  // rows the table uses, so the three can never disagree.
  const summary = (() => {
    if (rows.length === 0) return `USD/${market.c} price chart. No history yet.`;
    const first = rows[0]!;
    const last = rows[rows.length - 1]!;
    const move = first.open > 0 ? ((last.close - first.open) / first.open) * 100 : 0;
    const highs = rows.map((r) => r.high);
    const lows = rows.map((r) => r.low);
    return (
      `USD/${market.c}, ${timeframe} candles. ` +
      `${rows.length} periods from ${new Date(first.time * 1000).toLocaleDateString()} ` +
      `to ${new Date(last.time * 1000).toLocaleDateString()}. ` +
      `Latest close ${fmt(last.close, market.dp)}, ` +
      `${move >= 0 ? "up" : "down"} ${Math.abs(move).toFixed(2)}% across the range. ` +
      `High ${fmt(Math.max(...highs), market.dp)}, low ${fmt(Math.min(...lows), market.dp)}. ` +
      `Press T, or use the button below, for these figures as a table.`
    );
  })();

  return (
    <div className="chart-wrap" ref={wrapRef}>
      <div
        ref={hostRef}
        className="chart-host"
        role="img"
        tabIndex={0}
        aria-label={summary}
        onKeyDown={onKeyDown}
        onPointerDown={() => hostRef.current?.focus({ preventScroll: true })}
      />

      {state.status === "ready" && rows.length > 0 && (() => {
        const bar = rows[rows.length - 1]!;
        return <div className="chart-ohlc" aria-hidden="true">
          <span>USD/{market.c} · {timeframe} · STREET INDEX</span>
          <span>O <b>{fmt(bar.open, market.dp)}</b></span>
          <span>H <b>{fmt(bar.high, market.dp)}</b></span>
          <span>L <b>{fmt(bar.low, market.dp)}</b></span>
          <span>C <b style={{ color: bar.close >= bar.open ? upColor : downColor }}>{fmt(bar.close, market.dp)}</b></span>
        </div>;
      })()}

      {/* What the pane is doing when it is not showing candles. Announced,
          because a sighted reader sees the empty pane and a screen-reader
          user would otherwise hear the old summary. */}
      {(state.status !== "ready" || rows.length === 0) && (
        <div className="chart-state" role="status" aria-live="polite">
          {state.status === "loading" ? (
            <span className="chart-state-wait">
              <span className="chart-state-dot" />
              Loading USD/{market.c} · {timeframe}
            </span>
          ) : state.status === "error" ? (
            <>
              <b>The chart could not be loaded</b>
              <span className="chart-state-why">{state.message}</span>
              <button
                type="button"
                className="closebtn"
                onClick={() => {
                  setState({ status: "loading", key });
                  void load(key, false);
                }}
              >
                Try again
              </button>
            </>
          ) : (
            <>
              <b>No measurements yet</b>
              <span className="chart-state-why">
                The index has not priced USD/{market.c} at this timeframe. Nothing is drawn
                rather than a placeholder series.
              </span>
            </>
          )}
        </div>
      )}

      {api && (
        <ChartDrawings
          chart={api.chart}
          series={api.series}
          wrap={wrapRef}
          host={hostRef}
          barTimes={barTimes}
          code={market.c}
          dp={market.dp}
        />
      )}

      <div className="chart-zoom">
        <button type="button" onClick={() => zoom(1 / 1.35)} title="Zoom in" aria-label="Zoom in">
          +
        </button>
        <button type="button" onClick={() => zoom(1.35)} title="Zoom out" aria-label="Zoom out">
          −
        </button>
        <button
          type="button"
          onClick={reframe}
          title="Back to the recent window (or double-click the chart)"
          aria-label="Reset the view to the recent window"
        >
          ⤢
        </button>
        <button
          type="button"
          onClick={fit}
          title="Fit the whole recorded series"
          aria-label="Fit the whole recorded series"
        >
          ⇤⇥
        </button>
      </div>

      <div className="chart-foot">
        <button
          type="button"
          className="closebtn"
          aria-expanded={asTable}
          onClick={() => setAsTable((open) => !open)}
        >
          {asTable ? "Hide the figures" : "View as a table"}
        </button>
        <details className="chart-colors">
          <summary>Candle colors</summary>
          <label>Up <input type="color" aria-label="Up candle color" value={upColor} onChange={(event) => { setUpColor(event.target.value); try { window.localStorage.setItem("parallel-chart-up", event.target.value); } catch { /* Optional. */ } }} /></label>
          <label>Down <input type="color" aria-label="Down candle color" value={downColor} onChange={(event) => { setDownColor(event.target.value); try { window.localStorage.setItem("parallel-chart-down", event.target.value); } catch { /* Optional. */ } }} /></label>
        </details>
        <span className="chart-keys">
          Click the chart or Tab to it: <kbd>←</kbd> <kbd>→</kbd> pan · <kbd>+</kbd> <kbd>−</kbd> zoom ·{" "}
          <kbd>Home</kbd> recent · <kbd>End</kbd> all · <kbd>T</kbd> table
        </span>
      </div>

      {asTable && (
        <ChartTable
          rows={rows}
          code={market.c}
          dp={market.dp}
          timeframe={timeframe}
          source="Parallel street index"
        />
      )}
    </div>
  );
}
