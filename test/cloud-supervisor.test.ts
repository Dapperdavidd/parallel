import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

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
