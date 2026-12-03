import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MIN_ONCHAIN_PUSHES,
  MIN_USABLE_TICKS,
  RESOLUTION_WINDOW_MS,
  inWindow,
  resolutionDisclosure,
  resolve,
  settlementFinal,
  usable,
  type ThresholdMarket,
} from "../src/lib/resolution.js";
import type { StoredTick } from "../src/lib/store/types.js";

const RESOLVES_AT = "2026-12-10T12:00:00.000Z";

const market: ThresholdMarket = {
  id: "ngn-1500-2026-12-10",
  indexMarket: "USD/NGN",
  question: "Will USD/NGN be above 1,500 on 10 December 2026?",
  thresholdLocalPerUsd: 1_500,
  direction: "above",
  opensAt: "2026-12-03T00:00:00.000Z",
  closesAt: "2026-12-10T11:00:00.000Z",
  resolvesAt: RESOLVES_AT,
  disputeWindowMs: 60 * 60_000,
};

/** A measurement `minutesBefore` the resolution moment. */
function tick(
  minutesBefore: number,
  median: number | null,
  opts: { pushed?: boolean; status?: string } = {},
): StoredTick {
  const at = new Date(new Date(RESOLVES_AT).getTime() - minutesBefore * 60_000);
  return {
    market: "USD/NGN",
    ts: at.toISOString(),
    median,
    unitPriceUsd: median === null ? null : 1_000 / median,
    official: 1_480,
    premiumPct: 1.35,
    sourcesUsed: median === null ? [] : ["quidax", "luno", "okx_p2p"],
    dropped: [],
    failed: [],
    breakdown:
      median === null
        ? []
        : [
            { id: "quidax", rate: median - 1, ok: true },
            { id: "luno", rate: median, ok: true },
            { id: "okx_p2p", rate: median + 1, ok: true },
          ],
    status: (opts.status ?? (median === null ? "paused_few_sources" : "ok")) as StoredTick["status"],
    pushedTx: opts.pushed ? `sig-${minutesBefore}` : null,
    pushedSlot: opts.pushed ? 1_000 + minutesBefore : null,
  } as StoredTick;
}

/** A healthy window: eight measurements, two of them on chain. */
const healthy = (median: number): StoredTick[] => [
  tick(28, median - 2, { pushed: true }),
  tick(24, median - 1),
  tick(20, median),
  tick(16, median + 1),
  tick(12, median - 1),
  tick(8, median),
  tick(4, median + 2, { pushed: true }),
  tick(0, median),
];

test("a market above its threshold resolves yes", () => {
  const out = resolve(market, healthy(1_550));
  assert.equal(out.outcome, "yes");
  assert.equal(out.observedLocalPerUsd, 1_550);
  assert.equal(out.usableTicks, 8);
  assert.equal(out.onChainPushes, 2);
});

test("a market below its threshold resolves no", () => {
  const out = resolve(market, healthy(1_450));
  assert.equal(out.outcome, "no");
  assert.match(out.reason, /at or below/);
});

test("exactly at the threshold is not above it", () => {
  // "Above 1,500" has to mean strictly above, and the boundary is the one case
  // somebody will argue about, so it is pinned rather than left to chance.
  const out = resolve(market, healthy(1_500));
  assert.equal(out.outcome, "no");
  assert.equal(out.observedLocalPerUsd, 1_500);
});

test("a below-market inverts the comparison", () => {
  const below: ThresholdMarket = { ...market, direction: "below" };
  assert.equal(resolve(below, healthy(1_450)).outcome, "yes");
  assert.equal(resolve(below, healthy(1_550)).outcome, "no");
});

test("one wild measurement cannot move the outcome", () => {
  // The whole reason for a window. A single venue printing 1,900 for one tick
  // would flip a single-reading rule and must not flip this one.
  const ticks = healthy(1_450);
  ticks[3] = tick(16, 1_900);
  const out = resolve(market, ticks);
  assert.equal(out.outcome, "no", out.reason);
  assert.ok(out.observedLocalPerUsd! < 1_500);
});

test("too few usable measurements is void, not a guess", () => {
  const out = resolve(market, [
    tick(20, 1_550, { pushed: true }),
    tick(10, 1_550),
    tick(0, 1_550),
  ]);
  assert.equal(out.outcome, "void");
  assert.equal(out.observedLocalPerUsd, null);
  assert.match(out.reason, /Stakes are returned/);
  assert.ok(out.usableTicks < MIN_USABLE_TICKS);
});

test("paused measurements count as rejected, not usable", () => {
  const ticks = [...healthy(1_550).slice(0, 4), tick(6, null), tick(2, null)];
  const out = resolve(market, ticks);
  assert.equal(out.usableTicks, 4);
  assert.equal(out.rejectedTicks, 2);
  assert.equal(out.outcome, "void", "four usable is below the floor");
});

test("a window with nothing on chain is void, however well measured", () => {
  // Eight clean measurements and a confident median — but only in our own
  // database. Nobody outside can check it, so it does not settle money.
  const nothingPushed = healthy(1_550).map((t) => ({ ...t, pushedTx: null, pushedSlot: null }));
  const out = resolve(market, nothingPushed);
  assert.equal(out.outcome, "void");
  assert.equal(out.onChainPushes, 0);
  assert.match(out.reason, /reached the chain/);
  assert.ok(out.usableTicks >= MIN_USABLE_TICKS, "it failed on proof, not on data");
});

test("measurements outside the window are ignored", () => {
  const out = resolve(market, [
    ...healthy(1_450),
    // A day earlier, when the rate was far higher. Must not count.
    tick(24 * 60, 1_900, { pushed: true }),
    tick(23 * 60, 1_900, { pushed: true }),
  ]);
  assert.equal(out.usableTicks, 8);
  assert.equal(out.outcome, "no");
});

test("a measurement landing exactly on the resolution moment counts", () => {
  const edge = inWindow([tick(0, 1_500)], market);
  assert.equal(edge.length, 1);
});

test("a measurement at the far edge of the window counts", () => {
  const edge = inWindow([tick(RESOLUTION_WINDOW_MS / 60_000, 1_500)], market);
  assert.equal(edge.length, 1);
});

test("a measurement a second too old does not count", () => {
  const tooOld = new Date(
    new Date(RESOLVES_AT).getTime() - RESOLUTION_WINDOW_MS - 1_000,
  ).toISOString();
  assert.equal(inWindow([{ ...tick(0, 1_500), ts: tooOld }], market).length, 0);
});

test("evidence is ordered oldest first and carries every source reading", () => {
  const out = resolve(market, healthy(1_550));
  const times = out.evidence.map((e) => new Date(e.ts).getTime());
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
  assert.deepEqual(out.evidence[0]!.readings.map((r) => r.id), ["quidax", "luno", "okx_p2p"]);
  assert.equal(out.evidence[0]!.pushedTx, "sig-28");
});

test("a failed source appears in the evidence with its error", () => {
  const withFailure = healthy(1_550);
  withFailure[0] = {
    ...withFailure[0]!,
    failed: [{ id: "binance_p2p", error: "HTTP 503" }],
  } as StoredTick;
  const out = resolve(market, withFailure);
  const failure = out.evidence[0]!.readings.find((r) => r.id === "binance_p2p");
  assert.ok(failure, "the failure is published rather than quietly dropped");
  assert.equal(failure!.rate, null);
  assert.equal(failure!.error, "HTTP 503");
});

test("usable rejects an ok status with no median", () => {
  assert.equal(usable({ ...tick(0, 1_500), median: null } as StoredTick), false);
});

test("settlement stays open for the dispute window and then closes", () => {
  const published = "2026-12-10T12:05:00.000Z";
  const at = new Date(published).getTime();
  assert.equal(settlementFinal(market, published, at + 59 * 60_000), false);
  assert.equal(settlementFinal(market, published, at + 60 * 60_000), true);
});

test("the disclosure states the numbers the rules actually use", () => {
  // The claim and the rule have to change in the same commit, so the text is
  // generated from the constants and checked against them here.
  const text = resolutionDisclosure(market).join(" ");
  assert.match(text, new RegExp(`${RESOLUTION_WINDOW_MS / 60_000} minutes`));
  assert.match(text, new RegExp(`${MIN_USABLE_TICKS} usable measurements`));
  assert.match(text, new RegExp(`${MIN_ONCHAIN_PUSHES} on-chain price push`));
  assert.match(text, /USDT/, "the USD-proxy caveat is not optional");
  assert.match(text, /void and stakes are returned/);
  assert.match(text, /Resolution is run by Parallel/, "the trusted role is named");
});
