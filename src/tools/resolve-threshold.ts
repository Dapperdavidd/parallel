/**
 * Resolve a threshold market from the stored index, and publish the trail.
 *
 *   npm run threshold:resolve -- --market=ngn-1450-2026-12-04 --dry-run
 *   npm run threshold:resolve -- --market=ngn-1450-2026-12-04
 *   npm run threshold:resolve -- --market=ngn-1450-2026-12-04 --as-of=2026-12-03T12:00:00Z
 *
 * `--as-of` resolves against a *past* moment instead of the market's real
 * `resolvesAt`, and forces `--dry-run`. It exists so the whole path can be
 * exercised on real stored measurements before the market it is meant for has
 * matured — a resolver first run on the day it matters is a resolver nobody
 * has tested.
 *
 * Publishing is append-only. The store refuses to replace a published outcome
 * with a different one, and a database trigger refuses it again, because a
 * proof page that could change retroactively proves nothing.
 */

import { resolve as decide, resolutionDisclosure } from "../lib/resolution.js";
import {
  getThresholdMarket,
  loadRules,
  phaseOf,
  THRESHOLD_MARKETS,
} from "../lib/threshold-markets.js";
import { openStore } from "../lib/store/index.js";
import type { ResolutionRow } from "../lib/store/types.js";

const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const AMBER = "\x1b[33m";
const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const OFF = "\x1b[0m";

const args = process.argv.slice(2);
const asOf = args.find((a) => a.startsWith("--as-of="))?.slice("--as-of=".length);
const dryRun = args.includes("--dry-run") || asOf !== undefined;
const wanted =
  args.find((a) => a.startsWith("--market="))?.slice("--market=".length) ??
  THRESHOLD_MARKETS[0]?.id;
if (!wanted) throw new Error("no threshold markets are defined");

const defined = getThresholdMarket(wanted);
// `--as-of` only moves the resolution moment. Everything else about the market
// — its threshold, its direction, its rules — stays exactly as published.
const market = asOf ? { ...defined, resolvesAt: new Date(asOf).toISOString() } : defined;

const rules = loadRules();
const store = openStore();
const windowTo = new Date(market.resolvesAt).getTime();
const windowFrom = windowTo - rules.windowMs;

console.log(`\n${BOLD}${market.question}${OFF}`);
console.log(`${DIM}${market.id} · ${store.name}${OFF}`);
if (asOf) {
  console.log(
    `${AMBER}--as-of: resolving against ${market.resolvesAt} instead of ` +
      `${defined.resolvesAt}. Nothing will be published.${OFF}`,
  );
}

const phase = phaseOf(defined);
console.log(`\n  phase       ${phase}`);
console.log(`  threshold   ${market.thresholdLocalPerUsd.toFixed(2)} NGN/USD, ${market.direction}`);
console.log(
  `  window      ${new Date(windowFrom).toISOString()} → ${new Date(windowTo).toISOString()} ` +
    `${DIM}(${rules.windowMs / 60_000} min)${OFF}`,
);

if (phase !== "resolvable" && !asOf) {
  console.log(
    `\n${AMBER}Not resolvable yet — the moment this market asks about is ` +
      `${defined.resolvesAt}.${OFF}\n` +
      `${DIM}Use --as-of=<past ISO time> to exercise the path against stored measurements.${OFF}\n`,
  );
  await store.close();
  process.exit(0);
}

const ticks = await store.ticksBetween(
  market.indexMarket,
  new Date(windowFrom).toISOString(),
  new Date(windowTo).toISOString(),
);
console.log(`  measurements ${ticks.length} found in the window`);

const resolution = decide(market, ticks, rules);

const colour =
  resolution.outcome === "void" ? AMBER : resolution.outcome === "yes" ? GREEN : RED;
console.log(`\n${BOLD}${colour}${resolution.outcome.toUpperCase()}${OFF}`);
console.log(`  ${resolution.reason}`);
console.log(
  `\n  ${DIM}usable ${resolution.usableTicks} · rejected ${resolution.rejectedTicks} · ` +
    `on chain ${resolution.onChainPushes}${OFF}`,
);

if (resolution.evidence.length > 0) {
  console.log(`\n${BOLD}the measurements it rests on${OFF}`);
  for (const tick of resolution.evidence) {
    const sources = tick.readings
      .map((r) => `${r.id} ${r.rate === null ? (r.error ?? "failed") : r.rate.toFixed(2)}`)
      .join("  ");
    console.log(
      `  ${tick.ts.slice(11, 19)}  ${tick.median.toFixed(2)}  ${DIM}${sources}${OFF}` +
        `${tick.pushedTx ? `  ${GREEN}on chain${OFF}` : ""}`,
    );
  }
}

console.log(`\n${BOLD}what a person is told before staking${OFF}`);
for (const line of resolutionDisclosure(market, rules)) console.log(`  ${DIM}·${OFF} ${line}`);

if (dryRun) {
  console.log(`\n${DIM}${asOf ? "--as-of" : "--dry-run"}: nothing was published.${OFF}\n`);
  await store.close();
  process.exit(0);
}

const row: ResolutionRow = {
  thresholdMarketId: market.id,
  indexMarket: market.indexMarket,
  outcome: resolution.outcome,
  observedLocalPerUsd: resolution.observedLocalPerUsd,
  thresholdLocalPerUsd: market.thresholdLocalPerUsd,
  resolvesAt: market.resolvesAt,
  publishedAt: new Date().toISOString(),
  resolution,
};

await store.saveResolution(row);
const readBack = await store.resolution(market.id);
if (!readBack || readBack.outcome !== resolution.outcome) {
  console.log(`\n${RED}published, but it did not read back as ${resolution.outcome}.${OFF}\n`);
  await store.close();
  process.exit(1);
}

console.log(
  `\n${GREEN}Published${OFF} ${DIM}at ${readBack.publishedAt} · settlement is held open for ` +
    `${Math.round(market.disputeWindowMs / 60_000)} minutes${OFF}\n`,
);
await store.close();
process.exit(0);
