import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  THRESHOLD_MARKETS,
  getThresholdMarket,
  phaseOf,
} from "../src/lib/threshold-markets.js";
import { FileStore } from "../src/lib/store/file-store.js";
import type { ResolutionRow } from "../src/lib/store/types.js";

test("every defined market has a coherent timeline", () => {
  for (const m of THRESHOLD_MARKETS) {
    const opens = new Date(m.opensAt).getTime();
    const closes = new Date(m.closesAt).getTime();
    const resolves = new Date(m.resolvesAt).getTime();
    assert.ok(Number.isFinite(opens), `${m.id} opensAt`);
    assert.ok(opens < closes, `${m.id}: it must open before it closes`);
    assert.ok(
      closes <= resolves,
      `${m.id}: positions must close no later than the moment resolved on, or somebody ` +
        `can stake while watching the window that decides it`,
    );
    assert.ok(m.thresholdLocalPerUsd > 0, `${m.id} threshold`);
    assert.ok(m.disputeWindowMs > 0, `${m.id} dispute window`);
    assert.ok(
      m.question.includes(String(m.thresholdLocalPerUsd).slice(0, 1)),
      `${m.id}: the question should state the threshold it is judged on`,
    );
  }
});

test("market ids are unique and URL-safe", () => {
  const ids = THRESHOLD_MARKETS.map((m) => m.id);
  assert.equal(new Set(ids).size, ids.length, "duplicate id");
  for (const id of ids) assert.match(id, /^[a-z0-9-]+$/, `${id} is not URL-safe`);
});

test("an unknown market id names the ones that exist", () => {
  assert.throws(() => getThresholdMarket("nope"), /known: /);
});

test("the phases follow the clock in order", () => {
  const m = THRESHOLD_MARKETS[0]!;
  const t = (iso: string): number => new Date(iso).getTime();
  assert.equal(phaseOf(m, t(m.opensAt) - 1), "upcoming");
  assert.equal(phaseOf(m, t(m.opensAt)), "open");
  assert.equal(phaseOf(m, t(m.closesAt) - 1), "open");
  assert.equal(phaseOf(m, t(m.closesAt)), "closed");
  assert.equal(phaseOf(m, t(m.resolvesAt) - 1), "closed");
  assert.equal(phaseOf(m, t(m.resolvesAt)), "resolvable");
});

const row = (outcome: ResolutionRow["outcome"]): ResolutionRow => ({
  thresholdMarketId: "ngn-test",
  indexMarket: "USD/NGN",
  outcome,
  observedLocalPerUsd: outcome === "void" ? null : 1_448,
  thresholdLocalPerUsd: 1_450,
  resolvesAt: "2026-12-04T16:00:00.000Z",
  publishedAt: "2026-12-04T16:01:00.000Z",
  resolution: { outcome },
});

test("a published outcome cannot be quietly replaced", async () => {
  // The guarantee the whole proof page rests on. If a resolution could be
  // rewritten, anything a person read on that page yesterday is worthless.
  const dir = mkdtempSync(join(tmpdir(), "parallel-res-"));
  try {
    const store = new FileStore(dir);
    await store.saveResolution(row("no"));
    await assert.rejects(() => store.saveResolution(row("yes")), /already published as "no"/);
    assert.equal((await store.resolution("ngn-test"))!.outcome, "no");
    await store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("republishing the same outcome is a no-op, not an error", async () => {
  // The resolver has to be safe to re-run — a crash between publishing and
  // reading back must not leave it unable to finish.
  const dir = mkdtempSync(join(tmpdir(), "parallel-res-"));
  try {
    const store = new FileStore(dir);
    await store.saveResolution(row("no"));
    await store.saveResolution(row("no"));
    assert.equal((await store.resolutions()).length, 1);
    await store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a window query returns only the ticks inside it, oldest first", async () => {
  const dir = mkdtempSync(join(tmpdir(), "parallel-res-"));
  try {
    const store = new FileStore(dir);
    const at = (iso: string) =>
      ({
        market: "USD/NGN",
        ts: iso,
        median: 1_448,
        unitPriceUsd: 0.69,
        official: 1_480,
        premiumPct: 1,
        sourcesUsed: ["luno"],
        dropped: [],
        failed: [],
        breakdown: [],
        status: "ok",
        pushedTx: null,
        pushedSlot: null,
      }) as never;
    await store.saveTicks([
      at("2026-12-04T15:20:00.000Z"),
      at("2026-12-04T15:45:00.000Z"),
      at("2026-12-04T15:35:00.000Z"),
      at("2026-12-04T16:10:00.000Z"),
    ]);
    const got = await store.ticksBetween(
      "USD/NGN",
      "2026-12-04T15:30:00.000Z",
      "2026-12-04T16:00:00.000Z",
    );
    assert.deepEqual(
      got.map((t) => t.ts),
      ["2026-12-04T15:35:00.000Z", "2026-12-04T15:45:00.000Z"],
    );
    await store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
