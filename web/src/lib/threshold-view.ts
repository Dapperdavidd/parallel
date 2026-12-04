/**
 * Which side of the perp expresses a view on a threshold question.
 *
 * Pulled out of the page and tested because an inversion here is the worst
 * defect this feature could have: the page would calmly tell somebody that
 * the way to back "the naira weakens past ₦1,450" is to take the position
 * that profits if it strengthens. Nothing on the screen would look wrong, the
 * trade would succeed, and they would lose money for agreeing with us.
 *
 * The mapping, stated once:
 *
 *   The index is **local currency per USD**. So "above the threshold" means
 *   more naira per dollar — the local currency weaker, the dollar stronger —
 *   and the position that gains from that is a **long on USD/NGN**.
 *
 * Everything else follows by inversion.
 */

export type Direction = "above" | "below";
export type Answer = "yes" | "no";
export type Side = "long" | "short";

export function sideFor(direction: Direction, answer: Answer): Side {
  // Backing "above" means backing the local currency per USD rate to rise.
  const yesSide: Side = direction === "above" ? "long" : "short";
  if (answer === "yes") return yesSide;
  return yesSide === "long" ? "short" : "long";
}

/**
 * How far the measured rate sits from the threshold.
 *
 * Positive means above it. Returns null rather than zero when there is no
 * measurement, because "no data" and "exactly at the threshold" are different
 * answers and the second one decides a market.
 */
export function distanceFrom(
  observedLocalPerUsd: number | null,
  thresholdLocalPerUsd: number,
): number | null {
  if (observedLocalPerUsd === null || !Number.isFinite(observedLocalPerUsd)) return null;
  return observedLocalPerUsd - thresholdLocalPerUsd;
}

/**
 * Whether the measured rate currently satisfies the question.
 *
 * `above` is **strictly** above, matching the resolver — a rate exactly on the
 * threshold answers no. Kept consistent with `src/lib/resolution.ts`, which is
 * the one that actually settles it.
 */
export function currentlySatisfies(
  direction: Direction,
  observedLocalPerUsd: number | null,
  thresholdLocalPerUsd: number,
): boolean | null {
  const distance = distanceFrom(observedLocalPerUsd, thresholdLocalPerUsd);
  if (distance === null) return null;
  return direction === "above" ? distance > 0 : distance < 0;
}
