import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FEE_PAYER_PROBLEM_LAMPORTS,
  FEE_PAYER_WARN_LAMPORTS,
  judgeKeeper,
  MAX_PUSH_AGE_MS,
  MAX_TICK_AGE_MS,
} from "../src/lib/keeper-health.js";
import type { StoredTick } from "../src/lib/store/index.js";

/**
 * The monitored endpoint answered `{"ok":true}` whenever the HTTP server was
 * listening, and the uptime monitor matched on that keyword. The keeper runs
 * beside the signer as a separate child, so a keeper that had stopped — or
 * was measuring and failing every push — kept the monitor green while every
 * price on the exchange froze. These fix the conditions it fails on.
 */

const NOW = Date.parse("2026-12-02T12:00:00.000Z");
const ago = (ms: number): string => new Date(NOW - ms).toISOString();

const tick = (over: Partial<StoredTick> = {}): StoredTick =>
  ({
    marketId: "USD/NGN",
    ts: ago(60_000),
    median: 1440,
    unitPriceUsd: 0.000694,
    official: 1366,
    premium: 5.4,
    status: "ok",
    sourcesUsed: ["quidax", "luno"],
    pushedTx: "sig",
    pushedSlot: 1,
    ...over,
  }) as unknown as StoredTick;

test("a working keeper is healthy", () => {
  const health = judgeKeeper([tick()], 1, NOW);
  assert.equal(health.ok, true);
  assert.deepEqual(health.problems, []);
  assert.equal(health.marketsTradable, 1);
  assert.equal(health.lastTickAgeSeconds, 60);
});

test("a keeper that stopped writing is a fault, however good the last tick looked", () => {
  // Status ok, price present, push recorded — and five hours old. This is the
  // exact state that kept the monitor green.
  const health = judgeKeeper([tick({ ts: ago(5 * 60 * 60_000) })], 1, NOW);
  assert.equal(health.ok, false);
  assert.ok(health.problems.some((p) => /no index write for 300 minutes/.test(p)), health.problems.join("; "));
});

test("one missed pass is not a fault", () => {
  assert.equal(judgeKeeper([tick({ ts: ago(MAX_TICK_AGE_MS - 1_000) })], 1, NOW).ok, true);
  assert.equal(judgeKeeper([tick({ ts: ago(MAX_TICK_AGE_MS + 1_000) })], 1, NOW).ok, false);
});

test("a keeper that measures but never pushes is a fault", () => {
  // The index looks perfect and the engine's price stands still, which is the
  // failure the index alone cannot show.
  const health = judgeKeeper([tick({ pushedTx: null })], 1, NOW);
  assert.equal(health.ok, false);
  assert.ok(health.problems.some((p) => /ever reached the chain/.test(p)), health.problems.join("; "));
});

test("a quiet market may go a while without a push", () => {
  // The keeper pushes on a 0.1% move or every ten minutes, so a stale push is
  // only a fault well past the second scheduled one.
  const recent = judgeKeeper(
    [tick({ ts: ago(60_000) }), tick({ ts: ago(MAX_PUSH_AGE_MS - 60_000), pushedTx: "older" })],
    2,
    NOW,
  );
  assert.equal(recent.ok, true);
});

test("a push older than the budget is a fault", () => {
  const health = judgeKeeper(
    [tick({ ts: ago(MAX_PUSH_AGE_MS + 60_000), pushedTx: "ancient" })],
    1,
    NOW,
  );
  assert.equal(health.ok, false);
  assert.ok(health.problems.some((p) => /no on-chain push/.test(p)), health.problems.join("; "));
});

test("every market paused is a fault even with a live keeper", () => {
  const health = judgeKeeper(
    [tick({ status: "paused_few_sources", median: null }), tick({ status: "paused_few_sources", median: null })],
    2,
    NOW,
  );
  assert.equal(health.ok, false);
  assert.equal(health.marketsTradable, 0);
  assert.equal(health.marketsPaused, 2);
  assert.ok(health.problems.some((p) => /no market is tradable/.test(p)));
});

test("some markets paused is not a fault", () => {
  // Four of thirteen paused is the normal state of this deployment.
  const health = judgeKeeper(
    [tick(), tick({ status: "paused_few_sources", median: null })],
    2,
    NOW,
  );
  assert.equal(health.ok, true);
  assert.equal(health.marketsTradable, 1);
  assert.equal(health.marketsPaused, 1);
});

test("an empty store is a fault, not a clean slate", () => {
  const health = judgeKeeper([], 13, NOW);
  assert.equal(health.ok, false);
  assert.ok(health.problems.some((p) => /never been written/.test(p)));
});

test("the freshness budget matches the web app's", () => {
  // The two halves are separate deployables and cannot import each other, so
  // the number is duplicated. It must not drift: a monitor that tolerates
  // more staleness than the trading gate would stay green while the app
  // refused every trade.
  assert.equal(MAX_TICK_AGE_MS, 6 * 60_000);
});

test("one loss-stale market warns and stays ok", () => {
  // The exact state USD/NGN was in: index written seconds ago, every probe
  // green, and every new position refused on chain. It must be *reported* —
  // nothing detected it for about a week — but it is not an outage. Twelve
  // other markets traded normally throughout, and positions on the bad one
  // could still be closed. Failing the probe here opened an UptimeRobot
  // incident every few minutes for days against a healthy deployment, which
  // is how a monitor teaches its reader to ignore it.
  const health = judgeKeeper([tick()], 13, NOW, ["USD/NGN"]);
  assert.equal(health.ok, true);
  assert.deepEqual(health.marketsLossStale, ["USD/NGN"]);
  assert.equal(health.problems.length, 0, health.problems.join("; "));
  assert.ok(
    health.warnings.some((w) => /refusing new positions/.test(w)),
    health.warnings.join("; "),
  );
});

test("every market loss-stale is an outage, not a warning", () => {
  // Nothing can be opened anywhere. The `tradable === 0` test above does not
  // catch this: it counts fresh prices, and the prices are fine.
  const health = judgeKeeper([tick()], 1, NOW, ["USD/NGN"]);
  assert.equal(health.ok, false);
  assert.ok(
    health.problems.some((p) => /refusing new positions/.test(p)),
    health.problems.join("; "),
  );
});

test("the loss-stale phrase names which markets", () => {
  const health = judgeKeeper([tick()], 13, NOW, ["USD/NGN", "USD/KES"]);
  assert.match(health.warnings.join(" "), /USD\/NGN, USD\/KES/);
});

test("no loss-stale market leaves a healthy keeper healthy", () => {
  assert.equal(judgeKeeper([tick()], 1, NOW, []).ok, true);
});

test("a push older than the latest tick still counts as a push", () => {
  // The defect this pins: the keeper writes an index tick every two minutes
  // and pushes on a 0.1% move or every ten, so the newest tick usually has no
  // pushedTx. Judging pushes from the latest ticks alone reported "no tick has
  // ever reached the chain" on a healthy keeper — a 503 on the endpoint the
  // uptime monitor watches, every few minutes.
  const health = judgeKeeper(
    [tick({ pushedTx: null })],
    1,
    NOW,
    [],
    { ts: ago(4 * 60_000), tx: "an-older-push" },
  );
  assert.equal(health.ok, true, health.problems.join("; "));
  assert.equal(health.lastPushTx, "an-older-push");
  assert.equal(health.lastPushAgeSeconds, 240);
});

test("no push anywhere in the window is still a fault", () => {
  const health = judgeKeeper([tick({ pushedTx: null })], 1, NOW, [], null);
  assert.equal(health.ok, false);
  assert.ok(health.problems.some((p) => /ever reached the chain/.test(p)));
});

test("an explicit push that has aged out is still reported stale", () => {
  const health = judgeKeeper(
    [tick()],
    1,
    NOW,
    [],
    { ts: ago(MAX_PUSH_AGE_MS + 60_000), tx: "ancient" },
  );
  assert.equal(health.ok, false);
  assert.ok(health.problems.some((p) => /no on-chain push/.test(p)));
});

/**
 * The fee payer's floors.
 *
 * On 2026-12-06 at 00:10 UTC the oracle authority ran dry and on-chain pushes
 * stopped for 2,287 minutes. `/health` said "no on-chain push for N minutes"
 * throughout — true, and the symptom rather than the cause, so the monitor
 * logged a day and a half of incident about the wrong thing. These floors make
 * the balance say so itself, before it bites.
 */

test("a healthy balance is neither a problem nor a warning", () => {
  const health = judgeKeeper([tick()], 1, NOW, [], null, 100_000_000);
  assert.deepEqual(health.problems, []);
  assert.deepEqual(health.warnings, []);
  assert.equal(health.feePayerLamports, 100_000_000);
  assert.equal(health.ok, true);
});

test("a balance that will run out warns without paging anybody", () => {
  const health = judgeKeeper([tick()], 1, NOW, [], null, FEE_PAYER_WARN_LAMPORTS - 1);
  assert.deepEqual(health.problems, []);
  assert.equal(health.warnings.length, 1);
  assert.match(health.warnings[0]!, /fee payer holds 0\.0200 SOL/);
  assert.equal(health.ok, true, "a balance with days left is not an outage");
});

test("a balance about to fail its next pushes is a problem", () => {
  const health = judgeKeeper([tick()], 1, NOW, [], null, FEE_PAYER_PROBLEM_LAMPORTS - 1);
  assert.equal(health.ok, false);
  assert.match(health.problems.join(" "), /pushes are about to fail/);
});

test("the floors are ordered, and the problem floor is above empty", () => {
  assert.ok(
    FEE_PAYER_PROBLEM_LAMPORTS < FEE_PAYER_WARN_LAMPORTS,
    "the warning has to arrive before the problem or it conveys nothing",
  );
  assert.ok(FEE_PAYER_PROBLEM_LAMPORTS > 0, "a push that already failed is too late to report");
});

test("an unread balance is not reported as an empty one", () => {
  const health = judgeKeeper([tick()], 1, NOW, [], null, null);
  assert.equal(health.feePayerLamports, null);
  assert.deepEqual(health.problems, []);
  assert.deepEqual(health.warnings, []);
});
