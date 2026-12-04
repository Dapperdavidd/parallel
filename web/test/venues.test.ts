import { test } from "node:test";
import assert from "node:assert/strict";
import { VENUE_KINDS, indicativeOnly } from "../src/lib/server/venues";

/**
 * When the app is allowed to say a price rests only on advertisements.
 *
 * The disclosure has to be right in both directions. Claiming a market is
 * advertisement-only when an order book is in the median defames a price we
 * believe; staying quiet when it is true is the omission audit item 23 asked
 * us to fix.
 */

test("two P2P boards are advertisement-only", () => {
  assert.equal(indicativeOnly(["binance_p2p", "okx_p2p"]), true);
});

test("one order book in the median is enough to not be advertisement-only", () => {
  assert.equal(indicativeOnly(["binance_spot", "binance_p2p", "okx_p2p"]), false);
  assert.equal(indicativeOnly(["quidax", "luno", "okx_p2p"]), false);
});

test("order books alone are not advertisement-only", () => {
  assert.equal(indicativeOnly(["valr", "luno", "binance_spot"]), false);
});

test("a single P2P source still counts — the kind is the claim, not the count", () => {
  // The index would pause below MIN_SOURCES, so this median cannot reach a
  // screen. The function should not pretend to know better than its inputs.
  assert.equal(indicativeOnly(["binance_p2p"]), true);
});

test("no sources is unknown, not false", () => {
  // A paused market has no median. Answering `false` would read on screen as
  // "this one has an order book", which is a claim about nothing.
  assert.equal(indicativeOnly([]), null);
});

test("an unrecognised source makes the answer unknown", () => {
  // The service added a venue and this map has not caught up. Better to say
  // nothing than to label the market from incomplete knowledge.
  assert.equal(indicativeOnly(["binance_p2p", "newcomer_p2p"]), null);
  assert.equal(indicativeOnly(["newcomer_exchange"]), null);
});

test("BRL's real failure mode is caught", () => {
  // USD/BRL is configured with an order book and two P2P boards run by
  // different companies. If the order book is unreachable, the median clears
  // both the source and operator minimums on advertisements alone — the case
  // a per-market list of "all-P2P markets" would have shown as sound.
  assert.equal(indicativeOnly(["binance_p2p", "okx_p2p"]), true);
});

test("every classification is one of the two kinds", () => {
  for (const [id, kind] of Object.entries(VENUE_KINDS)) {
    assert.ok(kind === "exchange" || kind === "p2p", `${id} has kind ${kind}`);
  }
});
