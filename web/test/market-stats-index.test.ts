import { test } from "node:test";
import assert from "node:assert/strict";
import { indexState } from "@/components/trade/MarketStats";
import type { MarketView } from "@/lib/live";

/**
 * The red "Index · 30s ago · 3/3 sources".
 *
 * Reported as a pill that opened red and went green on refresh. The cause was
 * not hydration and not the index: the pill took its colour from
 * `market.paused`, which is `!acceptingPositions`, and its words from
 * `market.live`. Once the engine's settlement gate reached the board those
 * came apart — a market measured seconds ago from every source it has, whose
 * engine was briefly behind its settlement clock, was painted as a dead price
 * feed. The keeper caught up within the minute, so a refresh "fixed" it
 * without the index ever having changed.
 *
 * These assert the two halves that must not be confused again, and that a
 * genuinely unpriced market still reads as down.
 */

const view = (over: Partial<MarketView>): MarketView =>
  ({
    live: true,
    paused: false,
    loading: false,
    priceIsSample: false,
    priceIsLastObserved: false,
    ageSeconds: 30,
    priceAgeSeconds: 30,
    sourceCount: 3,
    sourcesTried: 3,
    ...over,
  }) as MarketView;

test("a fresh index on a market the engine is refusing stays green", () => {
  const state = indexState(
    view({
      paused: true,
      pausedBecause:
        "Settlement is behind its clock, so this market is not accepting new positions yet.",
    }),
    false,
  );
  assert.equal(state.tone, "live", "the price feed is perfect; only the engine is busy");
  assert.equal(state.words, "30s ago · 3/3 sources");
});

test("an index that has stopped publishing reads as down, paused or not", () => {
  const stopped = view({
    live: false,
    priceIsLastObserved: true,
    priceAgeSeconds: 1_900,
    paused: true,
  });
  assert.equal(indexState(stopped, true).tone, "down");
  assert.match(indexState(stopped, true).words, /No current price · last seen 32m ago/);

  // Paused with nothing ever measured is still down, not "no price yet".
  assert.equal(indexState(view({ live: false, paused: true }), false).tone, "down");
});

test("a stale but publishing index is amber, not red", () => {
  const state = indexState(view({ ageSeconds: 700 }), true);
  assert.equal(state.tone, "stale");
  assert.equal(state.words, "12m ago · 3/3 sources");
});

test("a market the index has never priced is neither live nor down", () => {
  const state = indexState(view({ live: false, priceIsSample: true, ageSeconds: null }), false);
  assert.equal(state.tone, "sample");
  assert.equal(state.words, "No price yet");
});
