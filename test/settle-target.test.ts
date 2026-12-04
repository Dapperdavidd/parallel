import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_ACCRUAL_DT_SLOTS } from "../src/lib/percolator.js";
import { settleTarget } from "../src/services/keeper.js";

/**
 * What a crank may ask for, pinned against the real function.
 *
 * This file used to **reimplement** `settleTarget` rather than import it, with
 * a comment admitting the two could drift. They drifted. The keeper's version
 * was changed to clamp to `slot_last + 10`, which stops a gap opening but is
 * rejected outright by the engine once a gap already exists — and the copy
 * here kept passing while thirteen live markets reached a gap of 19,000 with a
 * keeper cranking them every two minutes. A test that reimplements its subject
 * cannot catch that, so now it imports it.
 *
 * The two rules the engine enforces, from
 * `accrue_asset_to_not_atomic`:
 *
 *   - `now_slot < header.current_slot` → refused
 *   - the asset accrues forward by at most `max_accrual_dt_slots` (ten)
 *
 * and `current_slot` is then set to `now_slot`.
 */

test("with no gap, it steps one accrual forward and keeps the gap at zero", () => {
  const slotLast = 1_000_000n;
  const target = settleTarget(slotLast, slotLast, 9_000_000n);
  assert.equal(target, slotLast + MAX_ACCRUAL_DT_SLOTS);
  // current_slot becomes the target and slot_last accrues to the same place.
  assert.equal(target - (slotLast + MAX_ACCRUAL_DT_SLOTS), 0n);
});

test("asking for the wall clock is still the original bug", () => {
  const slotLast = 526_925_438n;
  const wall = 528_954_604n;
  assert.notEqual(settleTarget(slotLast, slotLast, wall), wall);
});

test("with a gap, it asks for current_slot — the only value the engine accepts", () => {
  // The live state: slot_last 19,000 behind its own current_slot.
  const slotLast = 529_300_000n;
  const currentSlot = slotLast + 19_000n;
  const target = settleTarget(slotLast, currentSlot, currentSlot + 800n);
  assert.equal(target, currentSlot, "below current_slot the crank is refused");
});

test("with a gap, the gap shrinks and cannot widen", () => {
  const slotLast = 1_000_000n;
  const currentSlot = slotLast + 19_000n;
  const target = settleTarget(slotLast, currentSlot, currentSlot + 500n);
  // current_slot is set to the target, which it already equals, so it does not
  // move; slot_last accrues ten.
  const newCurrent = target;
  const newSlotLast = slotLast + MAX_ACCRUAL_DT_SLOTS;
  assert.equal(newCurrent, currentSlot, "current_slot must not rise");
  assert.equal(newCurrent - newSlotLast, 19_000n - MAX_ACCRUAL_DT_SLOTS);
});

test("it never asks below current_slot, whatever it is handed", () => {
  const currentSlot = 5_000_000n;
  for (const slotLast of [1n, 4_999_999n, 5_000_000n]) {
    for (const wall of [0n, 4_000_000n, 5_000_000n, 9_000_000n]) {
      assert.ok(
        settleTarget(slotLast, currentSlot, wall) >= currentSlot,
        `settleTarget(${slotLast}, ${currentSlot}, ${wall}) went below current_slot`,
      );
    }
  }
});

test("a lagging RPC cannot rewind settlement", () => {
  // The old version returned the wall clock here, which is below both the
  // asset and its market clock — a guaranteed rejection, and the test that
  // covered it asserted the rewind rather than preventing it.
  const slotLast = 5_000_000n;
  assert.equal(settleTarget(slotLast, slotLast, 4_999_000n), slotLast);
});

test("close to the present it settles exactly to now, not past it", () => {
  const slotLast = 1_000_000n;
  const wall = slotLast + 3n;
  assert.equal(settleTarget(slotLast, slotLast, wall), wall);
});

test("already current asks for nothing more", () => {
  const slot = 5_000_000n;
  assert.equal(settleTarget(slot, slot, slot), slot);
});

test("a pass closes more gap than the oracle push opens", () => {
  // Why the keeper can now dig a market out rather than losing ground. The
  // budget is 64 cranks a pass at ten slots each; a pass is two minutes, in
  // which devnet advances roughly 300 slots.
  const perPass = 64n * MAX_ACCRUAL_DT_SLOTS;
  assert.equal(perPass, 640n);
  assert.ok(perPass > 300n, "a pass that closes less than it drifts never recovers");
});
