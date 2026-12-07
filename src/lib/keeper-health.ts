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
 *   4. Is any market loss-stale — settled behind its own clock, and therefore
 *      refusing every new position while closes still work?
 *
 * The fourth is here because its absence cost days. USD/NGN refused every
 * opening trade for about a week while the index was fresh, the keeper logged
 * healthy passes, and every probe we had reported green: nothing looked at the
 * one number that was wrong. See DECISIONS.md §7.33.
 *
 * Kept deliberately free of HTTP so it can be tested without a server.
 */

import { Connection, PublicKey } from "@solana/web3.js";
import { assetEngineOffset } from "./percolator.js";
import { parseAsset, parseMarketGroup } from "../vendor/percolator-v16/index.js";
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

/**
 * What the fee payer must hold, in lamports.
 *
 * On 2026-12-06 at 00:10 UTC the oracle authority ran out of SOL. Pushes
 * stopped there and did not resume for 2,287 minutes, until it was refunded by
 * hand on the 7th at 14:17. Nothing anywhere said *why*: `/health` reported
 * "no on-chain push for N minutes", which is the symptom, so the monitor
 * opened an incident naming the wrong thing and the real cause went unread for
 * a day and a half.
 *
 * A balance is the one fault that announces itself in advance, so it should be
 * read before it bites. At the observed burn — about 78 pushes an hour across
 * thirteen markets, 5,000 lamports each — the warning floor is roughly two
 * days of warning and the problem floor about twelve hours. The problem floor
 * is deliberately *before* zero: a push that fails has already cost the index
 * its trail.
 */
export const FEE_PAYER_WARN_LAMPORTS = 20_000_000;
export const FEE_PAYER_PROBLEM_LAMPORTS = 5_000_000;

const LAMPORTS_PER_SOL = 1_000_000_000;
const sol = (lamports: number): string => (lamports / LAMPORTS_PER_SOL).toFixed(4);

export interface KeeperHealth {
  /** False when something a monitor should wake somebody for is wrong. */
  ok: boolean;
  /** One short phrase per problem. Empty when ok. */
  problems: string[];
  /**
   * Things wrong that are not an outage.
   *
   * A warning does not clear `ok`, so it does not page anybody. The
   * distinction exists because one market in a bad state is not the
   * deployment being down: a monitor that fires on it teaches its reader to
   * ignore the alert, which costs more than the warning conveys.
   */
  warnings: string[];
  /** When the index was last written, whatever its status. */
  lastTickAt: string | null;
  lastTickAgeSeconds: number | null;
  /**
   * What the oracle fee payer holds, in lamports, or null when it was not
   * read. Null is not a fault: an unread balance is not a low one.
   */
  feePayerLamports: number | null;
  /** When a tick last reached the chain, and which transaction. */
  lastPushAt: string | null;
  lastPushAgeSeconds: number | null;
  lastPushTx: string | null;
  /** Markets with a fresh, healthy price — ones a position could be opened on. */
  marketsTradable: number;
  marketsTotal: number;
  /** Markets whose last pass failed to produce a price. */
  marketsPaused: number;
  /**
   * Markets settled behind their own `current_slot` while carrying exposure.
   *
   * Such a market refuses every risk-increasing trade with `EngineLockActive`
   * and accepts closes, so it looks alive from the outside and cannot be
   * traded. Populated by the caller, which has the chain reads.
   */
  marketsLossStale: string[];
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
  lossStale: string[] = [],
  /**
   * The newest tick that reached the chain, found over a wider window than
   * `ticks`.
   *
   * It has to come from outside, because `ticks` is the latest tick per market
   * and a push is sparser than a tick: the keeper writes an index tick every
   * two minutes and pushes on a 0.1% move or every ten. So the latest tick
   * usually carries no `pushedTx` at all, and scanning only those reported
   * "no tick has ever reached the chain" on a perfectly healthy keeper — a
   * 503 on the endpoint UptimeRobot watches, every few minutes.
   */
  lastPush: { ts: string; tx: string } | null = null,
  /** What the fee payer holds, when it was read. See the floors above. */
  feePayerLamports: number | null = null,
): KeeperHealth {
  const problems: string[] = [];
  const warnings: string[] = [];

  let lastTickAt: string | null = null;
  let lastPushAt: string | null = null;
  let lastPushTx: string | null = null;
  let tradable = 0;
  let paused = 0;

  for (const tick of ticks) {
    const at = new Date(tick.ts).getTime();
    if (!Number.isFinite(at)) continue;

    if (lastTickAt === null || at > new Date(lastTickAt).getTime()) lastTickAt = tick.ts;

    if (lastPush === null && tick.pushedTx) {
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

  if (lastPush !== null) {
    lastPushAt = lastPush.ts;
    lastPushTx = lastPush.tx;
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

  // Named as a cause, not a symptom: "no on-chain push" is what a dry fee
  // payer looks like from the outside, and reading that phrase cost a day.
  if (feePayerLamports !== null) {
    if (feePayerLamports < FEE_PAYER_PROBLEM_LAMPORTS) {
      problems.push(
        `the oracle fee payer holds ${sol(feePayerLamports)} SOL — pushes are about to fail`,
      );
    } else if (feePayerLamports < FEE_PAYER_WARN_LAMPORTS) {
      warnings.push(`the oracle fee payer holds ${sol(feePayerLamports)} SOL — fund it soon`);
    }
  }

  /**
   * A loss-stale market warns; every market loss-stale is an outage.
   *
   * Such a market refuses risk-increasing trades and accepts closes, so one of
   * them is a degraded exchange rather than a stopped one — the other twelve
   * trade normally and the positions on the bad one can still be closed.
   * Failing the whole probe on it meant UptimeRobot opened an incident every
   * few minutes, for days, about a deployment that was otherwise entirely
   * healthy. If *nothing* can be opened, that is no longer a degradation, and
   * it is caught here rather than left to the `tradable === 0` test above,
   * which counts fresh prices and would still read thirteen.
   */
  if (lossStale.length > 0) {
    const phrase = `settled behind its own clock, refusing new positions: ${lossStale.join(", ")}`;
    if (marketsTotal > 0 && lossStale.length >= marketsTotal) problems.push(phrase);
    else warnings.push(phrase);
  }

  return {
    ok: problems.length === 0,
    problems,
    warnings,
    lastTickAt,
    lastTickAgeSeconds: seconds(tickAge),
    feePayerLamports,
    lastPushAt,
    lastPushAgeSeconds: seconds(pushAge),
    lastPushTx,
    marketsTradable: tradable,
    marketsTotal,
    marketsPaused: paused,
    marketsLossStale: lossStale,
  };
}

/** Read the latest tick for every market and judge them. */
export async function keeperHealth(
  store: Store,
  marketIds: string[],
  now: number = Date.now(),
  lossStale: string[] = [],
  feePayerLamports: number | null = null,
): Promise<KeeperHealth> {
  /**
   * Two windows, because the two questions have different cadences.
   *
   * Freshness is about the newest tick per market. A push is sparser — a 0.1%
   * move or ten minutes — so finding the newest one needs a look back over
   * several ticks, not just the last. Thirty covers an hour at the two-minute
   * cadence, comfortably past the twenty-five-minute push budget.
   */
  const windows = await Promise.all(
    marketIds.map((id) => store.recentTicks(id, 30).catch(() => [] as StoredTick[])),
  );

  const latest: StoredTick[] = [];
  let lastPush: { ts: string; tx: string } | null = null;
  for (const window of windows) {
    if (window.length === 0) continue;
    const newest = window.reduce((best, tick) => (tick.ts > best.ts ? tick : best));
    latest.push(newest);
    for (const tick of window) {
      if (!tick.pushedTx) continue;
      if (lastPush === null || tick.ts > lastPush.ts) {
        lastPush = { ts: tick.ts, tx: tick.pushedTx };
      }
    }
  }

  return judgeKeeper(latest, marketIds.length, now, lossStale, lastPush, feePayerLamports);
}

// ------------------------------------------------------------ loss-stale --

/**
 * Which markets are settled behind their own clock while carrying exposure.
 *
 * This is the condition that refuses every new position with
 * `EngineLockActive` (0x15) while letting closes through, so a market in it
 * looks alive to every other probe. It is read from the chain because it is
 * not derivable from anything the store holds.
 *
 * An asset with no exposure cannot be loss-stale however far behind it is —
 * which is why twelve of our markets sit two million slots back and trade
 * perfectly. See DECISIONS.md §7.33.
 */
export async function lossStaleMarkets(
  conn: Connection,
  markets: { id: string; market: string; assetIndex: number }[],
): Promise<string[]> {
  const stale: string[] = [];
  for (const entry of markets) {
    try {
      const info = await conn.getAccountInfo(new PublicKey(entry.market), "confirmed");
      if (!info) continue;
      const group = parseMarketGroup(info.data);
      const asset = parseAsset(info.data, assetEngineOffset(entry.assetIndex), entry.assetIndex);
      const exposed =
        asset.oiEffLongQ > 0n ||
        asset.oiEffShortQ > 0n ||
        asset.storedPosCountLong > 0n ||
        asset.storedPosCountShort > 0n;
      if (exposed && asset.slotLast < group.currentSlot) stale.push(entry.id);
    } catch {
      // A market we cannot read is reported by the checks that own
      // reachability, not misreported as healthy or as stale here.
    }
  }
  return stale;
}
