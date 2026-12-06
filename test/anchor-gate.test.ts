import { test } from "node:test";
import assert from "node:assert/strict";
import { blockers } from "../src/tools/anchor-check.js";

/**
 * The asset-0 clause is the whole finding, so it is pinned.
 *
 * `require_asset_active_for_oracle_reconfiguration_view` treats asset 0
 * differently from every other asset: a permissionless asset need only be
 * active and flat, while asset 0 — which is every market Parallel runs —
 * also requires the market to be quiet. DECISIONS §7.41 planned on the first
 * reading and the plan did not survive the second. If this list ever stops
 * naming the market-wide clauses, the tool will report a path as reachable
 * that the program refuses with 0x15.
 */

const quietMarket = {
  mode: 0,
  bankruptcyHlockActive: 0,
  thresholdStressActive: 0,
  pnlPosTot: 0n,
  staleCertificateCount: 0n,
  bStaleAccountCount: 0n,
  negativePnlAccountCount: 0n,
  lossStaleActive: 0,
} as unknown as Parameters<typeof blockers>[0];

const flatAsset = {
  lifecycle: 2,
  oiEffLongQ: 0n,
  oiEffShortQ: 0n,
  storedPosCountLong: 0n,
  storedPosCountShort: 0n,
} as unknown as Parameters<typeof blockers>[1];

test("a flat asset in a quiet market is reachable", () => {
  assert.deepEqual(blockers(quietMarket, flatAsset), []);
});

test("exposure on the asset blocks it", () => {
  const held = { ...flatAsset, oiEffLongQ: 1n } as typeof flatAsset;
  assert.deepEqual(blockers(quietMarket, held), ["asset holds open interest"]);
});

test("the market-wide clauses block asset 0 even when the asset is flat", () => {
  // This is the case every Parallel market is actually in.
  const busy = { ...quietMarket, pnlPosTot: 369_330n, lossStaleActive: 1 } as typeof quietMarket;
  const why = blockers(busy, flatAsset);
  assert.deepEqual(why, ["pnl_pos_tot 369330", "loss_stale_active"]);
});

test("every clause of the gate is checked", () => {
  // One at a time, so a dropped clause cannot hide behind another.
  const cases: [Partial<Record<string, unknown>>, Partial<Record<string, unknown>>, string][] = [
    [{}, { lifecycle: 3 }, "lifecycle 3 (needs 2)"],
    [{}, { storedPosCountLong: 1n }, "asset holds stored positions"],
    [{ mode: 1 }, {}, "market mode 1"],
    [{ bankruptcyHlockActive: 1 }, {}, "bankruptcy lock active"],
    [{ thresholdStressActive: 1 }, {}, "threshold stress active"],
    [{ staleCertificateCount: 2n }, {}, "stale_certificate_count 2"],
    [{ bStaleAccountCount: 3n }, {}, "b_stale_account_count 3"],
    [{ negativePnlAccountCount: 4n }, {}, "negative_pnl_account_count 4"],
  ];
  for (const [groupPatch, assetPatch, expected] of cases) {
    const why = blockers(
      { ...quietMarket, ...groupPatch } as typeof quietMarket,
      { ...flatAsset, ...assetPatch } as typeof flatAsset,
    );
    assert.deepEqual(why, [expected], `clause for ${expected} is not checked`);
  }
});
