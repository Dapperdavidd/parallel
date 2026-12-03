/**
 * How an NGN threshold market resolves, and when it refuses to.
 *
 * A prediction market is only as good as the moment it settles. These are the
 * rules for that moment, written as pure functions so they can be tested
 * without a chain, a clock, or a database — and so the proof page and the
 * resolver cannot disagree about what the answer was.
 *
 * Audit items 24 (pause, void and dispute rules) and 25 (a verifiable
 * resolution trail).
 *
 * ## The shape of the decision
 *
 * A market asks one question: will the street rate be above (or below) a
 * threshold at a stated moment? The answer comes from Parallel's own index —
 * the same measurements the perp markets price against, stored tick by tick in
 * `index_ticks` with every individual source reading kept alongside.
 *
 * ## Why a window rather than a single tick
 *
 * The naive rule is "read the index at `resolvesAt`". It is also the rule that
 * lets one bad measurement decide the outcome: the index measures every two
 * minutes from three or four venues, and a single venue glitching at the wrong
 * second should not move money. So the decision takes the **median of the
 * medians** over a window ending at `resolvesAt`. An outlier tick cannot shift
 * a median, and an attacker would have to hold a false price across the whole
 * window on a majority of sources, which is a far more expensive thing to do.
 *
 * ## Why it would rather void than guess
 *
 * Three independent conditions make a market void, and every one of them is a
 * case where answering would mean inventing a number:
 *
 *   1. too few usable measurements in the window
 *   2. no measurement in the window ever reached the chain
 *   3. the index was paused for the whole window
 *
 * The second is the one worth dwelling on. A tick that exists only in our
 * database is a number we are asserting; a tick with a `pushed_tx` is one a
 * stranger can check on a block explorer without trusting us at all. If
 * *nothing* in the window reached the chain we can still compute an answer, but
 * we cannot prove it, and a prediction market that asks to be trusted on its
 * own records is not one worth shipping. Void returns stakes. A wrong answer
 * does not.
 *
 * ## What is deliberately not here
 *
 * There is no dispute *adjudication*. `disputeWindowMs` holds settlement open
 * after publication so the trail can be read before anything is final, and a
 * void inside that window has to carry a written reason — but the operator is
 * the one who can call it, and that is a trusted role. The honest description
 * is an operator-run market with a published, independently checkable trail,
 * not a trustless oracle. See `resolutionDisclosure`.
 */

import type { StoredTick } from "./store/types.js";

/**
 * The observation window ending at `resolvesAt`.
 *
 * Thirty minutes is fifteen scheduled measurements at the two-minute index
 * cadence, which leaves room for several to fail and still clear
 * `MIN_USABLE_TICKS`, and is short enough that it describes a moment rather
 * than an average of the afternoon.
 */
export const RESOLUTION_WINDOW_MS = 30 * 60_000;

/**
 * Usable measurements required in the window.
 *
 * Five of an expected fifteen. Below this the median stops being a median and
 * starts being whichever two readings survived.
 */
export const MIN_USABLE_TICKS = 5;

/**
 * On-chain pushes required in the window.
 *
 * One. The keeper pushes on a 0.1% move or every ten minutes, so a quiet
 * half-hour legitimately carries only two or three, and demanding more would
 * void markets for being calm. One is enough to make the trail checkable
 * against something we do not control.
 */
export const MIN_ONCHAIN_PUSHES = 1;

export type Outcome = "yes" | "no" | "void";

export interface ThresholdMarket {
  /** Stable, human-readable, and safe in a URL: `ngn-1500-2026-12-10`. */
  id: string;
  /** The index market it settles against, e.g. `USD/NGN`. */
  indexMarket: string;
  /** The question as a person reads it. */
  question: string;
  /** Local currency per 1 USD — the same units as a tick's `median`. */
  thresholdLocalPerUsd: number;
  direction: "above" | "below";
  /** Positions may be taken from here... */
  opensAt: string;
  /** ...until here. */
  closesAt: string;
  /** The moment the question asks about. */
  resolvesAt: string;
  /** How long the published trail stands before settlement is final. */
  disputeWindowMs: number;
}

/** One measurement, as the proof page shows it. */
export interface EvidenceTick {
  ts: string;
  median: number;
  sourcesUsed: string[];
  /** Every reading behind that median, including the ones that failed. */
  readings: { id: string; rate: number | null; error?: string }[];
  /** Null when this measurement never reached the chain. */
  pushedTx: string | null;
  pushedSlot: number | null;
}

export interface Resolution {
  marketId: string;
  outcome: Outcome;
  /** One sentence, written for the person reading the proof page. */
  reason: string;
  /** The median of the window's medians. Null only when void. */
  observedLocalPerUsd: number | null;
  thresholdLocalPerUsd: number;
  direction: "above" | "below";
  windowFrom: string;
  windowTo: string;
  usableTicks: number;
  /** Measurements in the window that were paused or unpriced. */
  rejectedTicks: number;
  onChainPushes: number;
  /** Every measurement the decision rests on, oldest first. */
  evidence: EvidenceTick[];
}

/** The engine's own median, kept here so resolution has no import cycle. */
function medianOf(values: number[]): number {
  if (values.length === 0) throw new Error("median of empty set");
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** A measurement that produced a real price, rather than a pause. */
export function usable(tick: StoredTick): boolean {
  return tick.status === "ok" && tick.median !== null && Number.isFinite(tick.median);
}

/**
 * Narrow a set of ticks to the resolution window.
 *
 * Inclusive at both ends. A tick landing exactly on `resolvesAt` is the most
 * relevant measurement there is, and excluding it for being punctual would be
 * absurd.
 */
export function inWindow(
  ticks: StoredTick[],
  market: ThresholdMarket,
  windowMs: number = RESOLUTION_WINDOW_MS,
): StoredTick[] {
  const to = new Date(market.resolvesAt).getTime();
  const from = to - windowMs;
  return ticks
    .filter((tick) => {
      const at = new Date(tick.ts).getTime();
      return Number.isFinite(at) && at >= from && at <= to;
    })
    .sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime());
}

const evidenceOf = (tick: StoredTick): EvidenceTick => ({
  ts: tick.ts,
  median: tick.median!,
  sourcesUsed: tick.sourcesUsed,
  readings: [
    ...tick.breakdown.map((reading) => ({
      id: reading.id,
      rate: reading.rate ?? null,
    })),
    ...tick.failed.map((failure) => ({ id: failure.id, rate: null, error: failure.error })),
  ],
  pushedTx: tick.pushedTx,
  pushedSlot: tick.pushedSlot,
});

/**
 * Decide a market, or decline to.
 *
 * `ticks` may be any superset of the window — the market's whole history is
 * fine. Nothing here reads the clock: whether `resolvesAt` has arrived is the
 * caller's business, which is what makes this testable.
 */
export interface Rules {
  windowMs: number;
  minUsableTicks: number;
  minOnChainPushes: number;
}

/** The defaults, when a contract does not state its own. */
export const DEFAULT_RULES: Rules = {
  windowMs: RESOLUTION_WINDOW_MS,
  minUsableTicks: MIN_USABLE_TICKS,
  minOnChainPushes: MIN_ONCHAIN_PUSHES,
};

export function resolve(
  market: ThresholdMarket,
  ticks: StoredTick[],
  rules: Rules = DEFAULT_RULES,
): Resolution {
  const to = new Date(market.resolvesAt).getTime();
  const from = to - rules.windowMs;
  const window = inWindow(ticks, market, rules.windowMs);
  const good = window.filter(usable);
  const pushes = good.filter((tick) => tick.pushedTx !== null);

  const base = {
    marketId: market.id,
    thresholdLocalPerUsd: market.thresholdLocalPerUsd,
    direction: market.direction,
    windowFrom: new Date(from).toISOString(),
    windowTo: new Date(to).toISOString(),
    usableTicks: good.length,
    rejectedTicks: window.length - good.length,
    onChainPushes: pushes.length,
    evidence: good.map(evidenceOf),
  };

  if (good.length < rules.minUsableTicks) {
    return {
      ...base,
      outcome: "void",
      observedLocalPerUsd: null,
      reason:
        `Void: ${good.length} usable ${good.length === 1 ? "measurement" : "measurements"} ` +
        `in the ${rules.windowMs / 60_000}-minute window, and this market needs ` +
        `${rules.minUsableTicks}. Stakes are returned rather than settled on too little data.`,
    };
  }

  if (pushes.length < rules.minOnChainPushes) {
    return {
      ...base,
      outcome: "void",
      observedLocalPerUsd: null,
      reason:
        "Void: no measurement in the window reached the chain, so the price could not be " +
        "verified by anybody who does not already trust our records. Stakes are returned.",
    };
  }

  const observed = medianOf(good.map((tick) => tick.median!));
  const above = observed > market.thresholdLocalPerUsd;
  const yes = market.direction === "above" ? above : !above;

  return {
    ...base,
    outcome: yes ? "yes" : "no",
    observedLocalPerUsd: observed,
    reason:
      `The median of ${good.length} measurements was ` +
      `${observed.toFixed(2)} NGN/USD, which is ` +
      `${above ? "above" : "at or below"} the ${market.thresholdLocalPerUsd.toFixed(2)} threshold. ` +
      `${pushes.length} of them are on chain.`,
  };
}

/**
 * Whether settlement is final, or the trail is still standing open.
 *
 * `publishedAt` is when the resolution was posted, not when it was computed.
 */
export function settlementFinal(
  market: ThresholdMarket,
  publishedAt: string,
  now = Date.now(),
): boolean {
  const at = new Date(publishedAt).getTime();
  if (!Number.isFinite(at)) return false;
  return now - at >= market.disputeWindowMs;
}

/**
 * What a person is owed before they stake anything.
 *
 * Kept next to the rules rather than in a page, so a change to the rules and a
 * change to the claim about them happen in the same commit. Every sentence
 * here is checked by a test against the constants above.
 */
export function resolutionDisclosure(
  market: ThresholdMarket,
  rules: Rules = DEFAULT_RULES,
): string[] {
  return [
    `Resolves from Parallel's own ${market.indexMarket} index, not a third-party oracle.`,
    `The outcome is the median of every usable measurement in the ` +
      `${rules.windowMs / 60_000} minutes ending ${market.resolvesAt}, ` +
      `so no single reading decides it.`,
    `At least ${rules.minUsableTicks} usable measurements and ` +
      `${rules.minOnChainPushes} on-chain price push are required. Short of either, ` +
      `the market is void and stakes are returned.`,
    `Every measurement behind the outcome is published with its individual source ` +
      `readings and its Solana transaction, so the result can be checked ` +
      `without trusting us.`,
    `All sources quote against USDT and are treated as a US dollar proxy. A USDT ` +
      `depeg would move this index.`,
    `Settlement is held open for ${Math.round(market.disputeWindowMs / 60_000)} minutes ` +
      `after the result is published.`,
    `Resolution is run by Parallel. The trail is independently checkable; the ` +
      `decision to publish or void is not. This is a devnet demonstration.`,
  ];
}
