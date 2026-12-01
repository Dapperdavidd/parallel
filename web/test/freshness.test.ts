import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_TRADABLE_AGE_MS,
  describeAge,
  keeperFreshness,
  openable,
  tickFreshness,
} from "../src/lib/server/freshness";

/**
 * The defect these cover.
 *
 * Every route asked whether a stored tick said `status: "ok"` and nothing
 * about when it was written. A keeper that stopped on Sunday left thirteen
 * markets reading `ok` on Wednesday: quoted, priced, signed, and reported
 * healthy by `/api/ready` the whole time. These tests fix the age in place so
 * that cannot come back quietly.
 */

const NOW = Date.parse("2026-12-02T12:00:00.000Z");
const agoMs = (ms: number): string => new Date(NOW - ms).toISOString();
const ok = (ts: string) => ({ ts, status: "ok", median: 1440, unitPriceUsd: 0.000694 });

test("a tick from the last keeper pass is tradable", () => {
  const verdict = openable(ok(agoMs(90_000)), NOW);
  assert.equal(verdict.ok, true);
  assert.equal(verdict.because, null);
  assert.equal(verdict.freshness.ageSeconds, 90);
});

test("a single missed keeper pass does not stop the market", () => {
  // The keeper measures every two minutes. Four minutes is one lost pass plus
  // slack; stopping trading for that would make the market unusable.
  assert.equal(openable(ok(agoMs(4 * 60_000)), NOW).ok, true);
});

test("an old last tick stops new positions even when its status is ok", () => {
  const verdict = openable(ok(agoMs(3 * 24 * 60 * 60_000)), NOW);
  assert.equal(verdict.ok, false);
  assert.match(verdict.because ?? "", /3 days old/);
  // The trader is told it comes back by itself, because it does.
  assert.match(verdict.because ?? "", /reopens by itself/);
});

test("the cutoff is exact, and one millisecond past it is stale", () => {
  assert.equal(openable(ok(agoMs(MAX_TRADABLE_AGE_MS)), NOW).ok, true);
  assert.equal(openable(ok(agoMs(MAX_TRADABLE_AGE_MS + 1)), NOW).ok, false);
});

test("a paused market says it is paused, not that it is stale", () => {
  // Both are refusals, but they are different problems with different
  // remedies, and a trader reading the wrong one chases the wrong thing.
  const paused = { ts: agoMs(30_000), status: "paused_few_sources", median: null, unitPriceUsd: null };
  const verdict = openable(paused, NOW);
  assert.equal(verdict.ok, false);
  assert.match(verdict.because ?? "", /not have enough healthy sources/);
  assert.equal(verdict.freshness.fresh, true);
});

test("a market with no tick at all is refused and says so", () => {
  const verdict = openable(null, NOW);
  assert.equal(verdict.ok, false);
  assert.match(verdict.because ?? "", /has not produced a price yet/);
});

test("a status of ok with no price is not tradable", () => {
  const verdict = openable({ ts: agoMs(10_000), status: "ok", median: null, unitPriceUsd: null }, NOW);
  assert.equal(verdict.ok, false);
});

test("clock skew cannot extend the window", () => {
  // A keeper host running a minute fast must not be able to make its ticks
  // look fresher than now, which is what a negative age would do.
  const future = tickFreshness(new Date(NOW + 60_000).toISOString(), NOW);
  assert.equal(future.ageMs, 0);
  assert.equal(future.fresh, true);
});

test("an unusable timestamp is stale, not an exception", () => {
  const verdict = tickFreshness("not a date", NOW);
  assert.equal(verdict.fresh, false);
  assert.match(verdict.staleBecause ?? "", /no usable timestamp/);
});

test("a stopped keeper fails readiness however healthy each row claims to be", () => {
  // Every market says ok. All of them are hours old. This is the exact state
  // that reported a deployment ready to trade.
  const ticks = [
    { ts: agoMs(5 * 60 * 60_000) },
    { ts: agoMs(5 * 60 * 60_000 + 1_000) },
    { ts: agoMs(6 * 60 * 60_000) },
  ];
  const keeper = keeperFreshness(ticks, NOW);
  assert.equal(keeper.fresh, false);
  assert.match(keeper.staleBecause ?? "", /keeper has stopped/);
  assert.match(keeper.staleBecause ?? "", /5 hours ago/);
});

test("a running keeper is judged by its newest write, not its oldest", () => {
  // Four markets are paused and have not been written for an hour; the other
  // nine are current. The keeper is alive and readiness must say so.
  const keeper = keeperFreshness(
    [{ ts: agoMs(60 * 60_000) }, { ts: agoMs(45_000) }, { ts: agoMs(60 * 60_000) }],
    NOW,
  );
  assert.equal(keeper.fresh, true);
  assert.equal(keeper.ageSeconds, 45);
});

test("an empty store is not a running keeper", () => {
  const keeper = keeperFreshness([], NOW);
  assert.equal(keeper.fresh, false);
  assert.match(keeper.staleBecause ?? "", /never published/);
});

test("ticks with no timestamp are ignored rather than counted as now", () => {
  const keeper = keeperFreshness([{ ts: null }, { ts: null }], NOW);
  assert.equal(keeper.fresh, false);
});

test("ages are described in units a sentence can use", () => {
  assert.equal(describeAge(30_000), "less than a minute");
  assert.equal(describeAge(60_000), "1 minute");
  assert.equal(describeAge(14 * 60_000), "14 minutes");
  assert.equal(describeAge(60 * 60_000), "1 hour");
  assert.equal(describeAge(5 * 60 * 60_000), "5 hours");
  assert.equal(describeAge(24 * 60 * 60_000), "1 day");
  assert.equal(describeAge(3 * 24 * 60 * 60_000), "3 days");
});
