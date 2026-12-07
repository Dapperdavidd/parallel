import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import {
  AS,
  MARKET_GROUP_HEADER_LEN,
  MARKET_GROUP_OFF,
  MG,
  ASSET_ORACLE_WRAPPER_LEN,
} from "../src/vendor/percolator-v16/constants.js";

/**
 * One account layout, read by two deployables.
 *
 * `src/vendor/percolator-v16/constants.ts` is the canon: it was taken from the
 * program's own structs. The web app reads the same market accounts to answer
 * `/api/markets`, `/api/trade/quote` and `/api/trade/prepare`, and it cannot
 * import this half — so it repeats the offsets, and this is what stops the two
 * copies drifting. A silent drift here does not fail loudly; it mis-reads a
 * number and shows a wrong price or a wrong verdict, which is worse.
 */

const WEB = "web/src/lib/server/percolator.ts";

const offsetOf = (name: string, base: "MARKET_GROUP_OFF" | "ASSET_STATE_OFF"): number => {
  const web = readFileSync(WEB, "utf8");
  const found = web.match(new RegExp(`const ${name} = ${base} \\+ (\\d+);`));
  assert.ok(found, `${name} is no longer declared in ${WEB} as an offset from ${base}`);
  return Number(found[1]);
};

test("the web app's market-header offsets match the vendored canon", () => {
  const web = readFileSync(WEB, "utf8");
  const base = web.match(/const MARKET_GROUP_OFF = (\d+);/);
  assert.ok(base, "the web copy no longer states where the market group begins");
  assert.equal(Number(base[1]), MARKET_GROUP_OFF);
  assert.equal(offsetOf("CURRENT_SLOT_OFF", "MARKET_GROUP_OFF"), MG.current_slot);
  assert.equal(offsetOf("LOSS_STALE_ACTIVE_OFF", "MARKET_GROUP_OFF"), MG.loss_stale_active);
});

test("the web app's asset-0 offsets match the vendored canon", () => {
  const web = readFileSync(WEB, "utf8");
  // Asset 0's engine state sits past the header and the oracle wrapper. Every
  // market we run uses asset 0, which is why the web copy can assume it.
  assert.match(web, new RegExp(`const MARKET_GROUP_HEADER_LEN = ${MARKET_GROUP_HEADER_LEN};`));
  assert.match(web, new RegExp(`const ASSET_ORACLE_WRAPPER_LEN = ${ASSET_ORACLE_WRAPPER_LEN};`));
  assert.equal(offsetOf("EFFECTIVE_PRICE_OFF", "ASSET_STATE_OFF"), AS.effective_price);
  assert.equal(offsetOf("ASSET_SLOT_LAST_OFF", "ASSET_STATE_OFF"), AS.slot_last);
  assert.equal(offsetOf("OI_LONG_OFF", "ASSET_STATE_OFF"), AS.oi_eff_long_q);
  assert.equal(offsetOf("OI_SHORT_OFF", "ASSET_STATE_OFF"), AS.oi_eff_short_q);
  assert.equal(offsetOf("STORED_POS_LONG_OFF", "ASSET_STATE_OFF"), AS.stored_pos_count_long);
  assert.equal(offsetOf("STORED_POS_SHORT_OFF", "ASSET_STATE_OFF"), AS.stored_pos_count_short);
});

test("both halves refuse a new position by the same rule", () => {
  // The status page puts these two answers side by side — the keeper's, from
  // its own RPC read, and the app's. If they ever disagree, one of the two
  // screens is lying to a trader about whether a trade can be placed.
  assert.match(
    readFileSync(WEB, "utf8"),
    /return risk\.exposed && risk\.assetSlotLast < risk\.currentSlot;/,
    "the web app's settlement gate is no longer exposure plus a slot gap",
  );
  assert.match(
    readFileSync("src/lib/keeper-health.ts", "utf8"),
    /if \(exposed && asset\.slotLast < group\.currentSlot\) stale\.push\(entry\.id\);/,
    "the keeper's settlement gate is no longer exposure plus a slot gap",
  );
});
