import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mergeRecordedCandles } from "../src/lib/server/chart-coverage";

test("recorded ticks repair a delayed roll without inventing an empty hour", () => {
  const merged = mergeRecordedCandles(
    [
      { openTs: "2026-12-03T00:00:00.000Z", open: 1, high: 1, low: 1, close: 1 },
      { openTs: "2026-12-03T01:00:00+00:00", open: 2, high: 2, low: 2, close: 2 },
    ],
    [
      { ts: "2026-12-03T01:10:00.000Z", unitPriceUsd: 2.1 },
      { ts: "2026-12-03T01:20:00.000Z", unitPriceUsd: 2.2 },
      { ts: "2026-12-03T02:10:00.000Z", unitPriceUsd: null },
      { ts: "2026-12-03T03:05:00.000Z", unitPriceUsd: 3 },
      { ts: "2026-12-03T03:50:00.000Z", unitPriceUsd: 3.5 },
    ],
    60,
  );

  assert.deepEqual(merged.map((c) => c.openTs), [
    "2026-12-03T00:00:00.000Z",
    "2026-12-03T01:00:00.000Z",
    "2026-12-03T03:00:00.000Z",
  ]);
  assert.deepEqual(merged[1], {
    openTs: "2026-12-03T01:00:00.000Z", open: 2.1, high: 2.2, low: 2.1, close: 2.2,
  });
  assert.deepEqual(merged[2], {
    openTs: "2026-12-03T03:00:00.000Z", open: 3, high: 3.5, low: 3, close: 3.5,
  });
});

/**
 * Sub-hour candles.
 *
 * Below an hour nothing is pre-rolled, so the series is built from recorded
 * ticks through this same helper — which is the point: it emits a bucket only
 * where a measurement landed in one. The index writes about every 152 seconds,
 * so at one minute the majority of buckets have nothing in them and the rest
 * hold exactly one reading. Neither may be smoothed over.
 */

test("a minute without a measurement is absent, not carried forward", () => {
  // Three readings at the measured cadence: 10:00:05, 10:02:37, 10:05:09.
  const built = mergeRecordedCandles(
    [],
    [
      { ts: "2026-12-08T10:00:05.000Z", unitPriceUsd: 0.000_690 },
      { ts: "2026-12-08T10:02:37.000Z", unitPriceUsd: 0.000_691 },
      { ts: "2026-12-08T10:05:09.000Z", unitPriceUsd: 0.000_689 },
    ],
    1,
  );

  // 10:01, 10:03 and 10:04 held no measurement and so are not in the series.
  assert.deepEqual(built.map((c) => c.openTs), [
    "2026-12-08T10:00:00.000Z",
    "2026-12-08T10:02:00.000Z",
    "2026-12-08T10:05:00.000Z",
  ]);
  // Every one-minute bar rests on a single reading, so it has no range at all.
  for (const bar of built) {
    assert.equal(bar.open, bar.close, `${bar.openTs} should open and close at one reading`);
    assert.equal(bar.high, bar.low, `${bar.openTs} must not claim a high-low range`);
  }
});

test("a five-minute bucket holds the real range of the readings inside it", () => {
  const built = mergeRecordedCandles(
    [],
    [
      { ts: "2026-12-08T10:00:05.000Z", unitPriceUsd: 0.000_690 },
      { ts: "2026-12-08T10:02:37.000Z", unitPriceUsd: 0.000_695 },
      { ts: "2026-12-08T10:04:59.000Z", unitPriceUsd: 0.000_692 },
      { ts: "2026-12-08T10:07:31.000Z", unitPriceUsd: 0.000_688 },
    ],
    5,
  );

  assert.equal(built.length, 2);
  assert.deepEqual(built[0], {
    openTs: "2026-12-08T10:00:00.000Z",
    open: 0.000_690,
    high: 0.000_695,
    low: 0.000_690,
    close: 0.000_692,
  });
  // The second bucket has one reading so far: a live bar, not a ranged one.
  assert.equal(built[1]!.high, built[1]!.low);
});

test("an unpriced tick cannot open a bucket", () => {
  const built = mergeRecordedCandles(
    [],
    [
      { ts: "2026-12-08T10:00:05.000Z", unitPriceUsd: null },
      { ts: "2026-12-08T10:01:05.000Z", unitPriceUsd: 0 },
      { ts: "2026-12-08T10:02:05.000Z", unitPriceUsd: 0.000_691 },
    ],
    1,
  );
  assert.deepEqual(built.map((c) => c.openTs), ["2026-12-08T10:02:00.000Z"]);
});
