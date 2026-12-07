/**
 * Which published questions have matured and still need an outcome.
 *
 * Pure, and separate from the supervisor that acts on it, because the only
 * interesting part is the arithmetic: a question swept too early reads a
 * window whose last measurements have not landed, and one swept forever keeps
 * re-deciding a question that was settled days ago.
 */

/** Long enough for the final measurement inside the window to be stored. */
export const RESOLVE_GRACE_MS = 5 * 60 * 1000;

/** Past this, a question is somebody's history, not pending work. */
export const RESOLVE_LOOKBACK_MS = 48 * 60 * 60 * 1000;

export function dueThresholdMarkets(markets, now, settled = new Set()) {
  return (markets ?? [])
    .filter((market) => {
      const at = Date.parse(market?.resolvesAt);
      if (!Number.isFinite(at)) return false;
      const since = now - at;
      return since >= RESOLVE_GRACE_MS && since <= RESOLVE_LOOKBACK_MS;
    })
    .map((market) => market.id)
    .filter((id) => typeof id === "string" && id.length > 0 && !settled.has(id));
}
