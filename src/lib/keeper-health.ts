/**
 * Is the keeper actually working?
 *
 * The signer's `/health` endpoint is what the uptime monitor watches, and it
 * used to answer `{"ok":true}` as long as the HTTP server was listening. The
 * keeper runs beside it as a separate child of the same supervisor, so a
 * keeper that had stopped measuring — or was measuring and failing to push —
 * left the monitor green and the owner's inbox quiet while every price on the
 * exchange froze.
 *
 * That is the same defect as the web app counting week-old `ok` ticks as
 * healthy (`web/src/lib/server/freshness.ts`), one layer further out. The
 * monitor has to fail on the condition that matters, not on the condition
 * that is easy to observe.
 *
 * So health is now three questions:
 *
 *   1. Is the index being written at all? The newest tick across every market
 *      answers it, because one pass writes all of them.
 *   2. Is anything reaching the chain? A keeper can measure happily and fail
 *      every push — wrong authority, no SOL, an RPC refusing — and the index
 *      would look perfect while the engine's price stood still.
 *   3. How many markets could actually be traded right now?
 *
 * Kept deliberately free of HTTP so it can be tested without a server.
 */

import type { Store, StoredTick } from "./store/index.js";

/**
 * The same six minutes the web app enforces, for the same reason: three
 * keeper measurement intervals, so one missed pass is not an outage and a
 * stopped keeper is caught within two.
 *
 * Duplicated rather than shared because the two halves are separate
 * deployables that must not import each other's code — see
 * `web/src/lib/server/data.ts`. `test/keeper-health.test.ts` pins the number
 * so the two cannot drift silently.
 */
export const MAX_TICK_AGE_MS = 6 * 60_000;

/**
 * How long a push may be missing before it is a fault.
 *
 * Longer than the tick budget on purpose: the keeper pushes on a 0.1% move or
 * every ten minutes, so a quiet market legitimately goes a while without
 * touching the chain. Twenty-five minutes is past two scheduled pushes.
 */
export const MAX_PUSH_AGE_MS = 25 * 60_000;

export interface KeeperHealth {
  /** False when something a monitor should wake somebody for is wrong. */
  ok: boolean;
  /** One short phrase per problem. Empty when ok. */
  problems: string[];
  /** When the index was last written, whatever its status. */
  lastTickAt: string | null;
  lastTickAgeSeconds: number | null;
  /** When a tick last reached the chain, and which transaction. */
  lastPushAt: string | null;
  lastPushAgeSeconds: number | null;
  lastPushTx: string | null;
  /** Markets with a fresh, healthy price — ones a position could be opened on. */
  marketsTradable: number;
  marketsTotal: number;
  /** Markets whose last pass failed to produce a price. */
  marketsPaused: number;
}

const ageMs = (iso: string | null, now: number): number | null => {
  if (!iso) return null;
  const at = new Date(iso).getTime();
  if (!Number.isFinite(at)) return null;
  return Math.max(0, now - at);
};

const seconds = (ms: number | null): number | null =>
  ms === null ? null : Math.round(ms / 1000);

/**
 * Judge a set of latest-per-market ticks.
 *
 * Pure, so the HTTP layer is a formatting detail and the thresholds can be
 * tested directly.
 */
export function judgeKeeper(
  ticks: StoredTick[],
  marketsTotal: number,
  now: number = Date.now(),
): KeeperHealth {
  const problems: string[] = [];

  let lastTickAt: string | null = null;
  let lastPushAt: string | null = null;
  let lastPushTx: string | null = null;
  let tradable = 0;
  let paused = 0;

  for (const tick of ticks) {
    const at = new Date(tick.ts).getTime();
    if (!Number.isFinite(at)) continue;

    if (lastTickAt === null || at > new Date(lastTickAt).getTime()) lastTickAt = tick.ts;

    if (tick.pushedTx) {
      if (lastPushAt === null || at > new Date(lastPushAt).getTime()) {
        lastPushAt = tick.ts;
        lastPushTx = tick.pushedTx;
      }
    }

    const fresh = now - at <= MAX_TICK_AGE_MS;
    const priced = tick.status === "ok" && tick.median !== null;
    if (priced && fresh) tradable += 1;
    if (!priced) paused += 1;
  }

  const tickAge = ageMs(lastTickAt, now);
  const pushAge = ageMs(lastPushAt, now);

  if (lastTickAt === null) {
    problems.push("the index has never been written");
  } else if (tickAge !== null && tickAge > MAX_TICK_AGE_MS) {
    problems.push(`no index write for ${Math.round(tickAge / 60_000)} minutes`);
  }

  if (lastPushAt === null) {
    problems.push("no tick has ever reached the chain");
  } else if (pushAge !== null && pushAge > MAX_PUSH_AGE_MS) {
    problems.push(`no on-chain push for ${Math.round(pushAge / 60_000)} minutes`);
  }

  if (tradable === 0) problems.push("no market is tradable");

  return {
    ok: problems.length === 0,
    problems,
    lastTickAt,
    lastTickAgeSeconds: seconds(tickAge),
    lastPushAt,
    lastPushAgeSeconds: seconds(pushAge),
    lastPushTx,
    marketsTradable: tradable,
    marketsTotal,
    marketsPaused: paused,
  };
}

/** Read the latest tick for every market and judge them. */
export async function keeperHealth(
  store: Store,
  marketIds: string[],
  now: number = Date.now(),
): Promise<KeeperHealth> {
  const ticks = await Promise.all(
    marketIds.map((id) => store.latestTick(id).catch(() => null)),
  );
  return judgeKeeper(
    ticks.filter((tick): tick is StoredTick => tick !== null),
    marketIds.length,
    now,
  );
}
