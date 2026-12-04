import { test } from "node:test";
import assert from "node:assert/strict";
import {
  currentlySatisfies,
  distanceFrom,
  sideFor,
} from "../src/lib/threshold-view";

/**
 * The defect these exist to prevent.
 *
 * The threshold view offers two sides and sends somebody into the terminal
 * with one of them already selected. If that mapping inverts, the page tells
 * a reader that the way to back "the naira weakens past ₦1,450" is to take
 * the position that profits when it strengthens. Nothing on screen would look
 * wrong and the trade would succeed. They would lose money for agreeing with
 * us, which is worse than an outage.
 *
 * The index is local currency per USD throughout.
 */

test("backing 'above' is a long, because above means more naira per dollar", () => {
  assert.equal(sideFor("above", "yes"), "long");
  assert.equal(sideFor("above", "no"), "short");
});

test("backing 'below' is the mirror image", () => {
  assert.equal(sideFor("below", "yes"), "short");
  assert.equal(sideFor("below", "no"), "long");
});

test("the two sides of a question are never the same side", () => {
  for (const direction of ["above", "below"] as const) {
    assert.notEqual(
      sideFor(direction, "yes"),
      sideFor(direction, "no"),
      `${direction} offered the same side for both answers`,
    );
  }
});

test("distance is signed, and above the threshold is positive", () => {
  assert.equal(distanceFrom(1460, 1450), 10);
  assert.equal(distanceFrom(1440, 1450), -10);
  assert.equal(distanceFrom(1450, 1450), 0);
});

test("no measurement is null, not zero", () => {
  // Zero would read as "exactly at the threshold", which is a real answer to
  // the question and decides a market. Absence has to stay distinguishable.
  assert.equal(distanceFrom(null, 1450), null);
  assert.equal(distanceFrom(Number.NaN, 1450), null);
});

test("'above' is strictly above, matching the resolver", () => {
  // A rate sitting exactly on the threshold answers no. The page must not
  // claim otherwise while the resolver that settles it disagrees.
  assert.equal(currentlySatisfies("above", 1450, 1450), false);
  assert.equal(currentlySatisfies("above", 1450.01, 1450), true);
  assert.equal(currentlySatisfies("below", 1450, 1450), false);
  assert.equal(currentlySatisfies("below", 1449.99, 1450), true);
});

test("with no measurement, the question is unanswered rather than no", () => {
  assert.equal(currentlySatisfies("above", null, 1450), null);
});
