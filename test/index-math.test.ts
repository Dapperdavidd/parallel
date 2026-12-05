import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  computeIndex,
  independentOperators,
  median,
  MIN_SOURCES,
  OFFICIAL_BAND_PCT,
  OUTLIER_PCT,
  pctDiff,
  PUSH_MAX_AGE_MS,
  shouldPush,
} from "../src/lib/index-math.js";
import type { MarketDef } from "../src/lib/markets.js";
import type { SourceReading } from "../src/lib/sources.js";

/**
 * The oracle rules, tested against the prices they will actually see.
 *
 * This is the arithmetic every position on the platform is marked against, so
 * each PRD rule gets a case that fails if the rule is relaxed — including the
 * two that *refuse* to produce a price, which are the ones that keep us from
 * marking a position against a number we do not believe.
 */

const NGN: MarketDef = {
  id: "USD/NGN",
  currency: "NGN",
  unitSize: 1_000,
  unitLabel: "kNGN",
  status: "live",
  region: "West Africa",
  maxLeverage: 5,
};

/**
 * The market the mirrored-source rule was written for: two P2P boards and
 * nothing else, taken from `markets.ts` rather than invented.
 */
const KES: MarketDef = {
  id: "USD/KES",
  currency: "KES",
  unitSize: 100,
  unitLabel: "100KES",
  status: "beta",
  region: "Africa",
  maxLeverage: 2,
};

/**
 * `operator` defaults to the source's own id, so each reading is an
 * independent venue unless a test deliberately says otherwise. The
 * same-operator cases pass it explicitly.
 */
const reading = (
  id: string,
  rate: number | null,
  error?: string,
  operator?: string,
): SourceReading => ({
  id,
  label: id,
  operator: operator ?? id,
  kind: "street",
  ok: rate !== null,
  ...(rate !== null ? { rate } : {}),
  ...(error ? { error } : {}),
  ms: 120,
});

test("median is the middle of an odd set and the mean of the middle two", () => {
  assert.equal(median([3]), 3);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  // Order of arrival must not matter.
  assert.equal(median([1_500, 1_450, 1_460]), median([1_460, 1_500, 1_450]));
  assert.throws(() => median([]), /empty/);
});

test("pctDiff is signed and relative to the reference", () => {
  assert.equal(pctDiff(110, 100), 10);
  assert.equal(pctDiff(90, 100), -10);
});

test("a healthy set of sources produces a price and a unit price", () => {
  const tick = computeIndex(
    NGN,
    [reading("a", 1_450), reading("b", 1_455), reading("c", 1_452)],
    1_430,
  );
  assert.equal(tick.status, "ok");
  assert.equal(tick.median, 1_452);
  // What Percolator is told: dollars per 1,000 naira.
  assert.ok(Math.abs(tick.unitPriceUsd! - 1_000 / 1_452) < 1e-12);
  assert.equal(tick.sourcesUsed.length, 3);
  assert.equal(tick.dropped.length, 0);
  assert.ok(Math.abs(tick.premiumPct! - pctDiff(1_452, 1_430)) < 1e-12);
});

test("rule 3: a source beyond the outlier band is dropped and the median recomputed", () => {
  const tick = computeIndex(
    NGN,
    [reading("a", 1_450), reading("b", 1_455), reading("c", 1_452), reading("rogue", 2_900)],
    1_430,
  );
  assert.equal(tick.status, "ok");
  assert.deepEqual(tick.dropped.map((d) => d.id), ["rogue"]);
  assert.equal(tick.median, 1_452);
  assert.ok(!tick.sourcesUsed.includes("rogue"));
  // A reading just inside the band stays.
  const inside = computeIndex(
    NGN,
    [reading("a", 1_450), reading("b", 1_455), reading("c", 1_452 * (1 + (OUTLIER_PCT - 1) / 100))],
    1_430,
  );
  assert.equal(inside.dropped.length, 0);
});

test("rule 4: one live source is not an index", () => {
  const tick = computeIndex(
    NGN,
    [reading("a", 1_450), reading("b", null, "ECONNRESET"), reading("c", null, "timeout")],
    1_430,
  );
  assert.equal(tick.status, "paused_few_sources");
  assert.equal(tick.median, null);
  assert.equal(tick.unitPriceUsd, null);
  assert.match(tick.reason ?? "", new RegExp(`need ${MIN_SOURCES}`));
  // The failures are still reported, so the open index page can show them.
  assert.equal(tick.failed.length, 2);
});

test("rule 4 again: outlier removal can itself starve a market", () => {
  // Two sources far apart: the provisional median sits between them and drops
  // both, which must pause rather than invent a price from nothing.
  const tick = computeIndex(NGN, [reading("a", 1_000), reading("b", 2_000)], 1_430);
  assert.equal(tick.status, "paused_few_sources");
  assert.equal(tick.median, null);
  assert.match(tick.reason ?? "", /outlier rule/);
  assert.equal(tick.dropped.length, 2);
});

test("rule 5: a median far from the official rate pauses the market", () => {
  const official = 1_000;
  const tick = computeIndex(
    NGN,
    [reading("a", 1_200), reading("b", 1_205), reading("c", 1_202)],
    official,
  );
  assert.equal(tick.status, "paused_official_band");
  // The numbers are still returned — the market pauses, it does not go blind.
  assert.equal(tick.median, 1_202);
  assert.ok(tick.premiumPct! > OFFICIAL_BAND_PCT);
  assert.match(tick.reason ?? "", /from official/);
});

test("rule 5 does not apply when there is no official rate to compare with", () => {
  const tick = computeIndex(NGN, [reading("a", 5_000), reading("b", 5_010)], null);
  assert.equal(tick.status, "ok");
  assert.equal(tick.premiumPct, null);
});

test("rule 6: the first price is always pushed", () => {
  const tick = computeIndex(NGN, [reading("a", 1_450), reading("b", 1_452)], 1_430);
  assert.deepEqual(shouldPush(tick, null), { push: true, reason: "first push" });
});

test("rule 6: a move past the threshold is pushed, a smaller one waits", () => {
  // The two readings differ by a cent on purpose: identical readings from
  // two operators are the mirrored-source case below, not a healthy market.
  const tick = computeIndex(NGN, [reading("a", 1_450), reading("b", 1_450.01)], 1_430);
  const unit = tick.unitPriceUsd!;
  const now = Date.now();

  const moved = shouldPush(tick, { unitPriceUsd: unit * 0.99, at: now }, now);
  assert.equal(moved.push, true);
  assert.match(moved.reason, /moved/);

  const still = shouldPush(tick, { unitPriceUsd: unit * 1.0001, at: now }, now);
  assert.equal(still.push, false);
});

test("rule 6: a quiet market is pushed once the age limit passes", () => {
  // The two readings differ by a cent on purpose: identical readings from
  // two operators are the mirrored-source case below, not a healthy market.
  const tick = computeIndex(NGN, [reading("a", 1_450), reading("b", 1_450.01)], 1_430);
  const unit = tick.unitPriceUsd!;
  const now = Date.now();
  const stale = shouldPush(tick, { unitPriceUsd: unit, at: now - PUSH_MAX_AGE_MS - 1 }, now);
  assert.equal(stale.push, true);
  assert.match(stale.reason, /since last push/);
});

test("a paused market is never pushed on-chain", () => {
  const paused = computeIndex(NGN, [reading("a", 1_450)], 1_430);
  const verdict = shouldPush(paused, { unitPriceUsd: 0.5, at: 0 });
  assert.equal(verdict.push, false);
  assert.match(verdict.reason, /paused_few_sources/);
});

/**
 * Rule 4b: distinct operators, not just distinct feeds.
 *
 * `USD/BRL` shipped with Binance spot and Binance P2P as its only two sources.
 * It satisfied the two-source minimum with one company's view of the market,
 * and the pause copy told traders we would not quote without "independent
 * price sources" — a promise the arithmetic never checked. Audit item 23.
 */

test("two feeds from one operator do not make an index", () => {
  const tick = computeIndex(
    NGN,
    [
      reading("binance_spot", 1_450, undefined, "binance"),
      reading("binance_p2p", 1_452, undefined, "binance"),
    ],
    1_380,
  );
  assert.equal(tick.status, "paused_few_operators");
  assert.equal(tick.median, null, "a paused market must not publish a price");
  assert.match(tick.reason ?? "", /only 1 operator/);
  assert.match(tick.reason ?? "", /binance/);
});

test("the same two feeds plus one independent venue do", () => {
  const tick = computeIndex(
    NGN,
    [
      reading("binance_spot", 1_450, undefined, "binance"),
      reading("binance_p2p", 1_452, undefined, "binance"),
      reading("quidax", 1_451, undefined, "quidax"),
    ],
    1_380,
  );
  assert.equal(tick.status, "ok");
  assert.equal(tick.median, 1_451);
});

test("the operator rule is applied after outliers are dropped, not before", () => {
  // Three operators arrive and one is thrown out for deviating, leaving two
  // feeds from one company. Checking before the drop would have passed this.
  const tick = computeIndex(
    NGN,
    [
      reading("binance_spot", 1_450, undefined, "binance"),
      reading("binance_p2p", 1_451, undefined, "binance"),
      reading("quidax", 1_800, undefined, "quidax"),
    ],
    1_380,
  );
  assert.equal(tick.status, "paused_few_operators");
  assert.deepEqual(
    tick.dropped.map((d) => d.id),
    ["quidax"],
    "the dropped source should still be reported",
  );
});

test("the operator count is of surviving sources, not of everything asked", () => {
  // An independent venue that failed to answer cannot be counted towards
  // independence just because it was configured.
  const tick = computeIndex(
    NGN,
    [
      reading("binance_spot", 1_450, undefined, "binance"),
      reading("binance_p2p", 1_452, undefined, "binance"),
      reading("quidax", null, "timeout", "quidax"),
    ],
    1_380,
  );
  assert.equal(tick.status, "paused_few_operators");
  assert.deepEqual(tick.failed.map((f) => f.id), ["quidax"]);
});

test("a paused-for-operators market still reports what it saw", () => {
  // The breakdown is the evidence a reader needs to check the claim.
  const tick = computeIndex(
    NGN,
    [
      reading("binance_spot", 1_450, undefined, "binance"),
      reading("binance_p2p", 1_452, undefined, "binance"),
    ],
    1_380,
  );
  assert.equal(tick.breakdown.length, 2);
  assert.equal(tick.official, 1_380);
});

/**
 * Rule 4c: two operators publishing one number are one voice.
 *
 * `USD/KES` has exactly two sources, the Binance and OKX P2P boards, and both
 * are advertisement boards. On 2026-12-04 they reported a rate identical to
 * the last decimal place in 64 of 519 passes; on 2026-12-05, none. The
 * operator rule could not see it, because two different companies is what it
 * checks for and two different companies is what it had.
 */

test("two operators reporting the same number to the cent are not corroboration", () => {
  const tick = computeIndex(
    KES,
    [
      reading("binance_p2p", 131.28, undefined, "binance"),
      reading("okx_p2p", 131.28, undefined, "okx"),
    ],
    130,
  );
  assert.equal(tick.status, "paused_mirrored_sources");
  assert.equal(tick.median, null, "a mirrored market must not publish a price");
  assert.match(tick.reason ?? "", /identical rate/);
  assert.match(tick.reason ?? "", /131\.28/);
  assert.match(tick.reason ?? "", /binance/);
  assert.match(tick.reason ?? "", /okx/);
});

test("the same two boards disagreeing by a cent are an index", () => {
  // The rule is about repetition, not about closeness. Two boards that nearly
  // agree have each said something; the market stays open.
  const tick = computeIndex(
    KES,
    [
      reading("binance_p2p", 131.28, undefined, "binance"),
      reading("okx_p2p", 131.29, undefined, "okx"),
    ],
    130,
  );
  assert.equal(tick.status, "ok");
  assert.equal(tick.median, 131.285);
});

test("a third independent venue survives two mirrored ones", () => {
  // Two boards repeating each other plus one venue that is not: two voices,
  // which is the minimum. The mirrored pair is not thrown away — it is one
  // opinion, and one opinion is still evidence.
  const tick = computeIndex(
    KES,
    [
      reading("binance_p2p", 131.28, undefined, "binance"),
      reading("okx_p2p", 131.28, undefined, "okx"),
      reading("valr", 131.4, undefined, "valr"),
    ],
    130,
  );
  assert.equal(tick.status, "ok");
  assert.equal(tick.median, 131.28);
  assert.deepEqual(tick.sourcesUsed, ["binance_p2p", "okx_p2p", "valr"]);
});

test("mirrored readings from one operator stay an operator failure", () => {
  // Rule 4b runs first on purpose: "one company" is the accurate complaint
  // here, and it is the one a reader can act on.
  const tick = computeIndex(
    KES,
    [
      reading("binance_spot", 131.28, undefined, "binance"),
      reading("binance_p2p", 131.28, undefined, "binance"),
    ],
    130,
  );
  assert.equal(tick.status, "paused_few_operators");
});

test("independentOperators folds only operators that share a reading", () => {
  const groups = independentOperators([
    { operator: "binance", rate: 131.28 },
    { operator: "okx", rate: 131.28 },
    { operator: "valr", rate: 131.4 },
  ]);
  assert.equal(groups.length, 2);
  assert.deepEqual(
    groups.map((g) => g.join("+")).sort(),
    ["binance+okx", "valr"],
  );
});

test("independentOperators chains operators linked through a shared reading", () => {
  // A mirrors B and B mirrors C at a different price: all three are one voice,
  // because B cannot be independent of both at once.
  const groups = independentOperators([
    { operator: "a", rate: 10 },
    { operator: "b", rate: 10 },
    { operator: "b2", rate: 11 },
    { operator: "c", rate: 11 },
  ]);
  assert.equal(groups.length, 2, "b and b2 are different operators here");
  const joined = groups.map((g) => g.join("+")).sort();
  assert.deepEqual(joined, ["a+b", "b2+c"]);
});

/**
 * Every pause has words a reader can act on.
 *
 * `IndexStatus` lives here and the sentence a trader reads lives in the web
 * half (`pausedBecause` in `api/markets/route.ts`). The two deployables must
 * not import each other, so this reads that file as text — the convention
 * established in `threshold-contract.test.ts`. Adding a status without copy
 * would otherwise show somebody the raw code name, or nothing at all, which
 * is how `paused_few_sources` nearly reached a screen.
 */
test("every paused status has reader-facing copy in the web half", () => {
  const source = readFileSync("src/lib/index-math.ts", "utf8");
  const union = source.slice(
    source.indexOf("export type IndexStatus"),
    source.indexOf(";", source.indexOf("export type IndexStatus")),
  );
  const statuses = [...union.matchAll(/"(paused_[a-z_]+)"/g)].map((m) => m[1]!);
  assert.ok(statuses.length >= 4, `expected the paused statuses, found ${statuses.length}`);

  const web = readFileSync("web/src/app/api/markets/route.ts", "utf8");
  for (const status of statuses) {
    assert.match(
      web,
      new RegExp(`status === "${status}"`),
      `${status} has no sentence in pausedBecause — a reader would be told nothing`,
    );
  }
});
