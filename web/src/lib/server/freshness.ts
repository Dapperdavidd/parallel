import "server-only";

/**
 * How old a price may be before we refuse to trade on it.
 *
 * There was no answer to this question anywhere in the app. Every route asked
 * only whether a stored tick said `status: "ok"`, which is a statement about
 * the sources that produced it and says nothing about *when*. A keeper that
 * died on Sunday left thirteen markets reading `ok` on Wednesday: the board
 * quoted them, the quote route priced them, the prepare route signed them, and
 * `/api/ready` reported the deployment healthy throughout. A trader would have
 * opened a leveraged position against a three-day-old price and the engine
 * would have filled it against an equally stale on-chain mark.
 *
 * Six minutes is three times the keeper's two-minute measurement interval, so
 * a single missed pass — a slow source, one Supabase timeout, a Render cold
 * start — does not stop the market, and a keeper that has actually stopped
 * stops trading within two passes.
 *
 * It is one constant on purpose, and deliberately not an environment variable.
 * A number that can be widened under pressure is not a safety limit; it is a
 * suggestion. If six minutes is wrong, the fix is to change it here, with a
 * reason, and let the tests argue about it.
 */
export const MAX_TRADABLE_AGE_MS = 6 * 60_000;

/** The same figure in the units each caller wants to print. */
export const MAX_TRADABLE_AGE_SECONDS = MAX_TRADABLE_AGE_MS / 1000;

export interface Freshness {
  /** When the evidence was produced, or null when there is none at all. */
  asOf: string | null;
  ageMs: number | null;
  ageSeconds: number | null;
  /** Recent enough to open a position against. */
  fresh: boolean;
  /** Why not, in words a trader can act on. Null when fresh. */
  staleBecause: string | null;
}

/** "14 minutes", "3 hours", "2 days" — for a sentence, not a table. */
export function describeAge(ageMs: number): string {
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 1) return "less than a minute";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"}`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"}`;
}

/**
 * How old a tick is, and whether that is too old.
 *
 * A timestamp in the future is treated as age zero rather than as negative
 * age. Clock skew between the keeper's host and this one is real and small;
 * reading it as "fresher than now" is harmless, while letting it go negative
 * would make a skewed clock able to *extend* the window.
 */
export function tickFreshness(
  ts: string | null | undefined,
  now: number = Date.now(),
): Freshness {
  if (!ts) {
    return {
      asOf: null,
      ageMs: null,
      ageSeconds: null,
      fresh: false,
      staleBecause: "This market has not produced a price yet.",
    };
  }

  const at = new Date(ts).getTime();
  if (!Number.isFinite(at)) {
    return {
      asOf: ts,
      ageMs: null,
      ageSeconds: null,
      fresh: false,
      staleBecause: "This market's last price has no usable timestamp.",
    };
  }

  const ageMs = Math.max(0, now - at);
  const fresh = ageMs <= MAX_TRADABLE_AGE_MS;
  return {
    asOf: ts,
    ageMs,
    ageSeconds: Math.round(ageMs / 1000),
    fresh,
    staleBecause: fresh
      ? null
      : `This market's price is ${describeAge(ageMs)} old. We will not open a ` +
        "position against a price we cannot confirm is current. Trading reopens " +
        "by itself when the index starts publishing again.",
  };
}

export interface Openable {
  /** True when a *new* position may be opened against this tick. */
  ok: boolean;
  /** Why not, in words. Null when it may. */
  because: string | null;
  freshness: Freshness;
}

/**
 * Everything that must be true before a new position is opened.
 *
 * Closing is deliberately not subject to this. A trader holding a position on
 * a market whose index has gone quiet is the person most in need of getting
 * out, and refusing them would turn an index outage into a trap — so
 * `/api/trade/close/prepare` prices from the chain and does not consult this
 * function. The asymmetry is the point: stale prices stop us taking new risk,
 * never stop somebody shedding theirs.
 */
export function openable(
  tick:
    | { ts: string | null; status: string; median: number | null; unitPriceUsd: number | null }
    | null
    | undefined,
  now: number = Date.now(),
): Openable {
  const freshness = tickFreshness(tick?.ts ?? null, now);

  if (!tick) return { ok: false, because: freshness.staleBecause, freshness };

  if (tick.status !== "ok" || tick.median === null || tick.unitPriceUsd === null) {
    return {
      ok: false,
      because:
        "This market is paused: its index does not have enough healthy sources.",
      freshness,
    };
  }

  if (!freshness.fresh) return { ok: false, because: freshness.staleBecause, freshness };

  return { ok: true, because: null, freshness };
}

/**
 * Is the index still being written at all?
 *
 * Readiness needs a different question from any single market's: not "is NGN
 * tradable" but "is the keeper alive". The newest tick across every market
 * answers it, because the keeper writes all thirteen in one pass — so if the
 * freshest thing in the store is an hour old, the keeper is not running,
 * whatever each individual row claims about its sources.
 */
export function keeperFreshness(
  ticks: Iterable<{ ts: string | null }>,
  now: number = Date.now(),
): Freshness {
  let newest: string | null = null;
  let newestAt = -Infinity;
  for (const tick of ticks) {
    if (!tick.ts) continue;
    const at = new Date(tick.ts).getTime();
    if (Number.isFinite(at) && at > newestAt) {
      newestAt = at;
      newest = tick.ts;
    }
  }
  if (newest === null) {
    return {
      asOf: null,
      ageMs: null,
      ageSeconds: null,
      fresh: false,
      staleBecause: "The index has never published a price.",
    };
  }
  const freshness = tickFreshness(newest, now);
  return {
    ...freshness,
    staleBecause: freshness.fresh
      ? null
      : `The index last published ${describeAge(freshness.ageMs ?? 0)} ago, so the ` +
        "keeper has stopped.",
  };
}
