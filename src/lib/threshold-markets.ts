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
 * ## The one December market
 *
 * One market, settled end to end, with a public proof page — the scope the
 * owner chose over a broader build. It resolves the day before submission so
 * the page shows a real outcome with a real trail rather than a worked example.
 *
 * The threshold is set close to the prevailing rate deliberately. Over the
 * forty hours before it was written the index ranged 1,439.65 to 1,450.88, so
 * 1,450 is a genuine question rather than a foregone one — and a near-the-money
 * threshold is the case where the resolution *rules* actually matter, which is
 * the thing being demonstrated.
 */

import type { ThresholdMarket } from "./resolution.js";

/** An hour of published trail before settlement is final. */
const DISPUTE_WINDOW_MS = 60 * 60_000;

export const THRESHOLD_MARKETS: ThresholdMarket[] = [
  {
    id: "ngn-1450-2026-12-04",
    indexMarket: "USD/NGN",
    question: "Will the USD/NGN street rate be above ₦1,450 at 16:00 UTC on 4 December 2026?",
    thresholdLocalPerUsd: 1_450,
    direction: "above",
    opensAt: "2026-12-03T16:00:00.000Z",
    closesAt: "2026-12-04T15:00:00.000Z",
    resolvesAt: "2026-12-04T16:00:00.000Z",
    disputeWindowMs: DISPUTE_WINDOW_MS,
  },
];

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
