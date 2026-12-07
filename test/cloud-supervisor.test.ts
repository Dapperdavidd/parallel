import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  dueThresholdMarkets,
  RESOLVE_GRACE_MS,
  RESOLVE_LOOKBACK_MS,
} from "../scripts/threshold-sweep.mjs";

/**
 * The supervisor must keep its own unit awake.
 *
 * The keeper and the signer are children of one supervisor on a host that
 * suspends a free instance after about fifteen minutes without inbound HTTP.
 * Suspending it stops the index. On 2026-12-07 that produced a 757-minute
 * hole in a series whose median cadence is 2.3 minutes — the only gap of its
 * kind in the stored history, and twelve hours of measurements gone.
 *
 * The ping is three lines and easy to lose in a refactor, so it is pinned
 * here: the source is checked rather than executed, because starting the
 * supervisor starts two services and a timer.
 */

const SUPERVISOR = "scripts/cloud-services.mjs";

test("the supervisor pings its own public url to stay awake", () => {
  const source = readFileSync(SUPERVISOR, "utf8");
  assert.match(
    source,
    /RENDER_EXTERNAL_URL/,
    "nothing reads the platform's public url, so no ping can be addressed",
  );
  assert.match(source, /setInterval\(/, "the keep-awake ping is gone");
  assert.match(source, /new URL\("\/health"/, "the ping must hit an endpoint that exists");
});

test("the ping interval is under the idle timeout and cannot throw", () => {
  const source = readFileSync(SUPERVISOR, "utf8");
  const declared = source.match(/KEEP_AWAKE_MS = (\d+) \* 60 \* 1000/);
  assert.ok(declared, "the interval should stay legible as minutes");
  const minutes = Number(declared[1]);
  assert.ok(
    minutes >= 2 && minutes <= 14,
    `${minutes} minutes is outside the useful range — the host idles out at about 15`,
  );
  assert.match(
    source,
    /\.catch\(/,
    "a failed ping must not reject: an unhandled rejection takes the services down",
  );
});

test("stopping the supervisor clears the timer", () => {
  const source = readFileSync(SUPERVISOR, "utf8");
  assert.match(source, /clearInterval\(keepAwake\)/, "the timer outlives stop()");
});

/**
 * The resolution sweep.
 *
 * A threshold question publishes the minute it resolves at. Until the sweep
 * existed, turning that minute into a published outcome meant somebody running
 * `threshold:resolve` by hand, so a question could mature and show nothing —
 * the one failure the proof page cannot explain away. The arithmetic lives in
 * its own module so it can be checked without starting two services.
 */

test("a question is swept only once its last measurement can have landed", () => {
  const resolvesAt = "2026-12-09T16:00:00.000Z";
  const at = Date.parse(resolvesAt);
  const markets = [{ id: "ngn-1465-2026-12-09", resolvesAt }];

  assert.deepEqual(dueThresholdMarkets(markets, at - 60_000), [], "before it matures");
  assert.deepEqual(dueThresholdMarkets(markets, at + 60_000), [], "inside the grace period");
  assert.deepEqual(dueThresholdMarkets(markets, at + RESOLVE_GRACE_MS), [
    "ngn-1465-2026-12-09",
  ]);
  assert.deepEqual(dueThresholdMarkets(markets, at + 10 * 60_000), ["ngn-1465-2026-12-09"]);
});

test("a long-settled question is not swept forever", () => {
  const at = Date.parse("2026-12-04T16:00:00.000Z");
  const markets = [{ id: "ngn-1450-2026-12-04", resolvesAt: "2026-12-04T16:00:00.000Z" }];
  assert.deepEqual(dueThresholdMarkets(markets, at + RESOLVE_LOOKBACK_MS - 60_000), [
    "ngn-1450-2026-12-04",
  ]);
  assert.deepEqual(dueThresholdMarkets(markets, at + RESOLVE_LOOKBACK_MS + 60_000), []);
});

test("a question already handled in this process is left alone", () => {
  const markets = [{ id: "a", resolvesAt: "2026-12-09T16:00:00.000Z" }];
  const now = Date.parse("2026-12-09T16:30:00.000Z");
  assert.deepEqual(dueThresholdMarkets(markets, now, new Set(["a"])), []);
  assert.deepEqual(dueThresholdMarkets(markets, now, new Set(["b"])), ["a"]);
});

test("a malformed contract entry is skipped rather than crashing the sweep", () => {
  const now = Date.parse("2026-12-09T16:30:00.000Z");
  const markets = [
    { id: "good", resolvesAt: "2026-12-09T16:00:00.000Z" },
    { id: "nodate" },
    { id: "bad", resolvesAt: "not a date" },
    { resolvesAt: "2026-12-09T16:00:00.000Z" },
  ];
  assert.deepEqual(dueThresholdMarkets(markets, now), ["good"]);
  assert.deepEqual(dueThresholdMarkets(undefined, now), []);
});

test("the resolver is a one-shot, not a supervised service", () => {
  const source = readFileSync(SUPERVISOR, "utf8");
  const children = source.slice(source.indexOf("const children = ["), source.indexOf("];"));
  assert.doesNotMatch(
    children,
    /resolve-threshold/,
    "a resolver exiting is its normal end — supervising it would take the keeper down with it",
  );
  assert.match(source, /resolve-threshold\.ts/, "nothing spawns the resolver at all");
  assert.match(source, /clearInterval\(resolveSweep\)/, "the sweep timer outlives stop()");
});
