/**
 * The threshold markets, defined in code on purpose.
 *
 * A prediction market's question, threshold and resolution moment have to be
 * fixed *before* it opens, and fixed in a way the operator cannot quietly
 * revise afterwards. A database row fails that test: anybody with service-role
 * access could move a threshold after seeing where the rate went, and nothing
 * would show it had happened. A definition in git is timestamped by a commit,
 * published with the source, and diffable by anyone.
 *
 * So this file is the contract. `threshold_resolutions` holds only computed
 * output. See DECISIONS.md §7.37.
 *
 * ## The December markets

 * `ngn-1450-2026-12-04` — settled end to end, with a public proof page. It
 * resolved the day before submission so the page shows a real outcome with a
 * real trail rather than a worked example. Its threshold was set close to the
 * prevailing rate deliberately: over the forty hours before it was written the
 * index ranged 1,439.65 to 1,450.88, so 1,450 was a genuine question rather
 * than a foregone one — and a near-the-money threshold is the case where the
 * resolution *rules* actually matter, which is the thing being demonstrated.
 *
 * `ngn-1465-2026-12-09` — the open one. A settled question proves the
 * machinery; it cannot be interacted with, and a reader who arrives after
 * publication has nothing live to look at. This one is open, and its terms
 * were fixed by the commit that added it, before `opensAt`, which is the whole
 * point of keeping them in git.
 *
 * Its threshold is sized from measurement, not taste. Over the 48 hours before
 * it was written the index ranged 1,452.27 to 1,461.24 and drifted +0.15% a
 * day, so 1,465 sits just above everything observed and about where three days
 * of that drift would land. Neither answer was obvious when it was written —
 * which is the only honest way to set one.
 */

import { readFileSync } from "node:fs";
import { DEFAULT_RULES, type Rules, type ThresholdMarket } from "./resolution.js";

/**
 * Where the definitions live.
 *
 * `threshold-markets.json` at the repository root, not in this file and not in
 * a table. Both halves of the deployment read the same file — the resolver
 * from here, the proof page from the web app — so the question a person was
 * shown and the question that gets resolved cannot drift apart. It is in git,
 * which is the part that matters: a threshold is fixed by the commit that adds
 * it and any later change is a visible diff.
 */
export const THRESHOLD_MARKETS_PATH =
  process.env.PARALLEL_THRESHOLD_MARKETS ?? "threshold-markets.json";

interface Definitions {
  rules?: { windowMinutes?: number; minUsableTicks?: number; minOnChainPushes?: number };
  markets: ThresholdMarket[];
}

/**
 * The rules in force, from the same published file as the markets.
 *
 * The void thresholds are part of what a person is promised, so they belong in
 * the contract a reader can see rather than in a constant only a developer
 * can. The defaults still live in `resolution.ts` and apply when the file
 * omits them.
 */
export function loadRules(): Rules {
  const raw = JSON.parse(readFileSync(THRESHOLD_MARKETS_PATH, "utf8")) as Definitions;
  const r = raw.rules ?? {};
  const rules: Rules = {
    windowMs: (r.windowMinutes ?? DEFAULT_RULES.windowMs / 60_000) * 60_000,
    minUsableTicks: r.minUsableTicks ?? DEFAULT_RULES.minUsableTicks,
    minOnChainPushes: r.minOnChainPushes ?? DEFAULT_RULES.minOnChainPushes,
  };
  if (!(rules.windowMs > 0)) throw new Error("rules.windowMinutes must be positive");
  if (!(rules.minUsableTicks > 0)) throw new Error("rules.minUsableTicks must be positive");
  if (rules.minOnChainPushes < 0) throw new Error("rules.minOnChainPushes cannot be negative");
  return rules;
}

function load(): ThresholdMarket[] {
  const raw = JSON.parse(readFileSync(THRESHOLD_MARKETS_PATH, "utf8")) as Definitions;
  const markets = raw.markets ?? [];
  for (const m of markets) {
    // A malformed definition must fail loudly at load, not quietly produce a
    // market that resolves on nonsense.
    const opens = new Date(m.opensAt).getTime();
    const closes = new Date(m.closesAt).getTime();
    const resolves = new Date(m.resolvesAt).getTime();
    if (!Number.isFinite(opens) || !Number.isFinite(closes) || !Number.isFinite(resolves)) {
      throw new Error(`${m.id}: an unparseable date in the definition`);
    }
    if (!(opens < closes)) throw new Error(`${m.id}: it must open before it closes`);
    if (!(closes <= resolves)) {
      throw new Error(
        `${m.id}: positions close at ${m.closesAt}, after the ${m.resolvesAt} moment they are ` +
          `judged on — somebody could stake while watching the deciding window`,
      );
    }
    if (!(m.thresholdLocalPerUsd > 0)) throw new Error(`${m.id}: threshold must be positive`);
    if (!(m.disputeWindowMs > 0)) throw new Error(`${m.id}: dispute window must be positive`);
    if (m.direction !== "above" && m.direction !== "below") {
      throw new Error(`${m.id}: direction must be "above" or "below"`);
    }
  }
  return markets;
}

export const THRESHOLD_MARKETS: ThresholdMarket[] = load();

export function getThresholdMarket(id: string): ThresholdMarket {
  const found = THRESHOLD_MARKETS.find((m) => m.id === id);
  if (!found) {
    throw new Error(
      `no threshold market "${id}" — known: ${THRESHOLD_MARKETS.map((m) => m.id).join(", ")}`,
    );
  }
  return found;
}

export type Phase = "upcoming" | "open" | "closed" | "resolvable";

/**
 * Where a market is in its life, from the clock alone.
 *
 * `resolvable` means the resolution moment has passed, not that a resolution
 * exists — whether one has been published is a question for the store, and
 * keeping the two separate is what lets the page say "resolution due" honestly
 * instead of implying an answer it does not have.
 */
export function phaseOf(market: ThresholdMarket, now = Date.now()): Phase {
  if (now < new Date(market.opensAt).getTime()) return "upcoming";
  if (now < new Date(market.closesAt).getTime()) return "open";
  if (now < new Date(market.resolvesAt).getTime()) return "closed";
  return "resolvable";
}
