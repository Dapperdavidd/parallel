import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import {
  DEFAULT_RULES,
  MIN_ONCHAIN_PUSHES,
  MIN_USABLE_TICKS,
  RESOLUTION_WINDOW_MS,
} from "../src/lib/resolution.js";
import { loadRules, THRESHOLD_MARKETS_PATH } from "../src/lib/threshold-markets.js";

/**
 * The published contract and the code that acts on it.
 *
 * `threshold-markets.json` is read by two separate deployables — the resolver
 * here and the proof page in `web/` — which cannot import each other. So the
 * file is the only thing keeping them agreed, and these tests are what stop it
 * drifting into a shape one of them silently mishandles.
 */

test("the committed contract parses and states its rules", () => {
  const raw = JSON.parse(readFileSync(THRESHOLD_MARKETS_PATH, "utf8"));
  assert.ok(Array.isArray(raw.markets), "markets must be an array");
  assert.ok(raw.rules, "the rules belong in the contract, not only in code");
  for (const key of ["windowMinutes", "minUsableTicks", "minOnChainPushes"]) {
    assert.equal(typeof raw.rules[key], "number", `rules.${key}`);
  }
});

test("the web app's fallback rules match this side's defaults", () => {
  // web/src/lib/server/data.ts repeats these three numbers as its fallback,
  // because the two halves are separate deployables. If a default changes here
  // and not there, a reader could be shown void terms the resolver would not
  // apply — so the duplication is pinned rather than trusted.
  assert.equal(DEFAULT_RULES.windowMs / 60_000, 30);
  assert.equal(DEFAULT_RULES.minUsableTicks, 5);
  assert.equal(DEFAULT_RULES.minOnChainPushes, 1);

  const web = readFileSync("web/src/lib/server/data.ts", "utf8");
  assert.match(
    web,
    /windowMinutes: parsed\.rules\?\.windowMinutes \?\? 30/,
    "the web fallback window no longer matches DEFAULT_RULES",
  );
  assert.match(web, /minUsableTicks: parsed\.rules\?\.minUsableTicks \?\? 5/);
  assert.match(web, /minOnChainPushes: parsed\.rules\?\.minOnChainPushes \?\? 1/);
});

test("the constants and the defaults are the same numbers", () => {
  assert.equal(DEFAULT_RULES.windowMs, RESOLUTION_WINDOW_MS);
  assert.equal(DEFAULT_RULES.minUsableTicks, MIN_USABLE_TICKS);
  assert.equal(DEFAULT_RULES.minOnChainPushes, MIN_ONCHAIN_PUSHES);
});

test("the rules actually in force are loadable and sane", () => {
  const rules = loadRules();
  assert.ok(rules.windowMs > 0);
  assert.ok(rules.minUsableTicks > 0);
  assert.ok(rules.minOnChainPushes >= 0);
  // A window has to hold enough two-minute measurements to clear its own floor,
  // or every market built on it voids by construction.
  const expected = Math.floor(rules.windowMs / 60_000 / 2);
  assert.ok(
    expected >= rules.minUsableTicks,
    `a ${rules.windowMs / 60_000}-minute window yields about ${expected} measurements but ` +
      `${rules.minUsableTicks} are required — every market would void`,
  );
});
