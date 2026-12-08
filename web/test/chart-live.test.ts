import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/**
 * The chart's live behaviour.
 *
 * Four defects were fixed together here, and each is a few lines that a
 * refactor would quietly drop. Rendered components are not tested in this
 * suite, so where behaviour cannot be imported the source is pinned — with the
 * reason, so a future reader knows what the line is load-bearing for.
 *
 * The chart module itself is not imported: it reaches `ChartDrawings`, which
 * evaluates JSX at module scope, and this runner has no React runtime. So the
 * timeframe list is read out of the source too.
 */

const CHART = "src/components/PriceChart.tsx";
const VIEW = "src/components/trade/TradeView.tsx";
const API = "src/app/api/candles/route.ts";

/**
 * The file with its comments removed.
 *
 * Twice while writing these tests a pin matched the prose explaining the
 * defect rather than the code fixing it — the comments here quote old values
 * on purpose, so they look exactly like what the assertions hunt for. Pinning
 * source means pinning source.
 */
const code = (file: string): string =>
  readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");

const listed = (file: string, name = "TIMEFRAMES"): string[] => {
  const found = code(file).match(
    new RegExp(`const ${name} = \\[([^\\]]+)\\]`),
  );
  assert.ok(found, `${file} no longer declares ${name}`);
  return [...found[1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
};

const TIMEFRAMES = listed(CHART);

test("the timeframes go below an hour, in order", () => {
  assert.deepEqual(TIMEFRAMES, ["1m", "5m", "15m", "30m", "1H", "4H", "1D", "1W", "1M"]);
});

test("the API accepts every timeframe the chart offers", () => {
  const api = code(API);
  assert.deepEqual(listed(API), TIMEFRAMES, "a timeframe the chart offers would 400");
  // Every one needs a bucket size, or its candles cannot be bucketed at all.
  for (const tf of TIMEFRAMES) {
    assert.match(
      api,
      new RegExp(`"${tf}":\\s*\\d`),
      `${tf} has no bucket size in TIMEFRAME_MINUTES`,
    );
  }
});

test("sub-hour candles come from recorded ticks, never from a roll", () => {
  const api = code(API);
  // Nothing is rolled below an hour; asking for it would return an empty
  // series and the chart would read as a market with no history.
  assert.match(api, /subHourWindow \? Promise\.resolve\(\[\]\) : candles\(market, tf, 300\)/);
  // Built through the helper that emits a bucket only where a measurement is.
  assert.match(api, /mergeRecordedCandles\(\[\], windowTicks, minutes\)/);
});

test("the chart never draws a generated series for a real market", () => {
  const chart = code(CHART);
  assert.doesNotMatch(
    chart,
    /candlesFor/,
    "the sample series is back: it drew invented prices under the selected market " +
      "while the real request was in flight",
  );
  // The states that replaced it have to exist, or the pane goes blank silently.
  for (const mode of ['"loading"', '"error"', '"empty"']) {
    assert.ok(chart.includes(mode), `the chart has no ${mode} state`);
  }
});

test("a response is dropped unless it is for what is on screen", () => {
  const chart = code(CHART);
  // Two checks, one before parsing and one after, so a slow response for the
  // market you just left cannot land on the one you are looking at.
  const guards = chart.match(/if \(keyRef\.current !== forKey\) return;/g) ?? [];
  assert.ok(guards.length >= 2, `expected the key guard on both paths, found ${guards.length}`);
  assert.match(chart, /setState\(\{ status: "loading", key \}\)/, "nothing clears the old market");
});

test("an open chart polls, but not in a hidden tab", () => {
  const chart = code(CHART);
  const declared = chart.match(/CHART_POLL_MS = (\d+)_000/);
  assert.ok(declared, "the poll interval is gone");
  const seconds = Number(declared[1]);
  // The index writes about every 152 seconds. Faster than 10s is load for
  // nothing; slower than 60s and the chart visibly lags the header.
  assert.ok(seconds >= 10 && seconds <= 60, `${seconds}s is not a useful chart cadence`);
  assert.match(chart, /document\.hidden/, "a hidden tab would keep polling");
  assert.match(chart, /visibilitychange/, "returning to the tab would wait out the interval");
  assert.match(chart, /void load\(keyRef\.current, true\)/, "the poll is not silent");
});

test("a poll leaves the viewer's zoom and scroll alone", () => {
  const chart = code(CHART);
  // The frame is re-applied only when the dataset identity changes. A poll
  // changes neither market, timeframe nor mode, so it must not re-frame.
  assert.match(chart, /const fitKey = `\$\{market\.c\}\|\$\{timeframe\}\|\$\{mode\}`/);
  assert.match(chart, /if \(fittedRef\.current !== fitKey\) \{\n\s*frameRecent\(chart, data\.length\)/);
});

test("the chart opens on a recent window, not on all of history", () => {
  const chart = code(CHART);
  assert.match(chart, /function frameRecent\(/);
  // fitContent survives only as the explicit "fit everything" control and as
  // the fallback before the pane has a width.
  const fits = chart.match(/fitContent\(\)/g) ?? [];
  assert.ok(fits.length <= 2, `fitContent is used ${fits.length} times; it was the opening frame`);
  assert.match(chart, /TARGET_BARS_NARROW/, "no narrower target for a phone");
  assert.match(chart, /scrollToRealTime\(\)/, "the opening frame does not end at the live bar");
});

test("the caption never says sample while it is only loading", () => {
  const view = code(VIEW);
  assert.match(view, /mode: "loading"/, "the initial caption state is not loading");
  const initial = view.slice(view.indexOf("useState<ChartSource>"), view.indexOf("// Only update"));
  assert.doesNotMatch(initial, /mode: "sample"/, 'the caption opens claiming "Sample data"');
});

test("the candles response may not be served stale to a live chart", () => {
  const api = code(API);
  const header = api.match(
    /"Cache-Control": "public, max-age=(\d+), stale-while-revalidate=(\d+)"/,
  );
  assert.ok(header, "the cache header is gone or no longer a literal");
  assert.ok(Number(header[1]) <= 10, `max-age=${header[1]} is longer than a poll`);
  assert.ok(
    Number(header[2]) <= 10,
    `a body up to ${header[2]}s stale can be served to a chart polling every 25s`,
  );
});
