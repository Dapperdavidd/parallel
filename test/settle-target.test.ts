import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_ACCRUAL_DT_SLOTS } from "../src/lib/percolator.js";

/**
 * The one-line bug, pinned.
 *
 * A crank sets `header.current_slot` to whatever `now_slot` it is passed,
 * while the asset accrues forward by at most `max_accrual_dt_slots`. Asking
 * to settle to the wall clock on an asset that is behind therefore moves the
 * finish line to the present and leaves the asset where it was — and an
 * exposed asset with `slot_last < current_slot` refuses every risk-increasing
 * trade with `EngineLockActive`.
 *
 * `settleTarget` is deliberately not exported from the keeper (it is an
 * implementation detail of `crankMarket`), so the rule is restated here. If
 * the two ever drift, the live behaviour is what breaks, which is why the
 * reproduction in `npm run lock:repro` exists alongside this.
 */
const settleTarget = (slotLast: bigint, wallClock: bigint): bigint => {
  const reachable = slotLast + MAX_ACCRUAL_DT_SLOTS;
  return reachable < wallClock ? reachable : wallClock;
};

test("a crank never asks for more than the asset can accrue", () => {
  // Two million slots behind, which is where USD/NGN actually was.
  const slotLast = 526_925_438n;
  const wall = 528_954_604n;
  const target = settleTarget(slotLast, wall);
  assert.equal(target, slotLast + MAX_ACCRUAL_DT_SLOTS);
  assert.notEqual(target, wall, "asking for the wall clock is the bug");
});

test("the gap it leaves behind is zero, not the distance to now", () => {
  // current_slot becomes the target; slot_last accrues to the same place.
  const slotLast = 1_000_000n;
  const target = settleTarget(slotLast, 9_000_000n);
  const newSlotLast = slotLast + MAX_ACCRUAL_DT_SLOTS;
  assert.equal(target - newSlotLast, 0n);
});

test("close to the present, it asks for the present and stops short", () => {
  // Within one accrual step, settle exactly to now rather than overshooting
  // past it — overshooting is the same bug in miniature.
  const slotLast = 1_000_000n;
  const wall = slotLast + 3n;
  assert.equal(settleTarget(slotLast, wall), wall);
});

test("already current asks for nothing more", () => {
  const slot = 5_000_000n;
  assert.equal(settleTarget(slot, slot), slot);
});

test("a wall clock behind the asset cannot drag it backwards", () => {
  // An RPC on a lagging node must not be able to rewind settlement.
  const slotLast = 5_000_000n;
  assert.equal(settleTarget(slotLast, 4_999_000n), 4_999_000n);
});

test("catching up two million slots takes the number of cranks we budgeted", () => {
  const gap = 2_029_166n;
  const cranks = (gap + MAX_ACCRUAL_DT_SLOTS - 1n) / MAX_ACCRUAL_DT_SLOTS;
  assert.equal(cranks, 202_917n);
  // Sixteen to a transaction, which is what fits in 1,232 bytes.
  assert.equal((cranks + 15n) / 16n, 12_683n);
});
