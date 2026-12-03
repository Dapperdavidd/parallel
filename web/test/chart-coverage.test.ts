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
