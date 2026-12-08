/**
 * Waiting out a settlement block, in the browser, where waiting is free.
 *
 * USD/NGN is the only market carrying exposure, so it is the only one the
 * engine can refuse a new position on: an exposed asset whose `slot_last` has
 * fallen behind the market's `current_slot` holds unsettled loss state and
 * every risk-increasing trade is rejected with `EngineLockActive` (0x15).
 * Closes are never refused.
 *
 * That block is not a condition the market rests in. It is the keeper catching
 * up with itself — each pass pushes a price, moving `current_slot` about two
 * minutes of slots forward, and the asset then accrues ten slots per crank
 * until the two are level. Measured against the live market account every
 * three seconds for seven minutes on 2026-12-08: two bursts, one per keeper
 * pass, of 15 s and about 23 s, the gap draining visibly
 * (584 → 568 → 522 → 478 → 310 → 0), and ten of 101 reads blocked.
 *
 * So the honest thing to do when somebody taps Long inside one of those bursts
 * is to hold their order for a few seconds and ask again, not to refuse a
 * trade that will be accepted shortly. The wait lives here, in the client,
 * because a browser can wait half a minute and *show* that it is waiting,
 * while a serverless function has a request timeout and no way to say so.
 * `/api/trade/prepare` keeps a much shorter re-read of its own for the gap
 * reopening between the quote that said yes and the signature.
 *
 * The budget covers the longest burst measured, with room: a trader is told
 * what is happening and how long is left, and a block that outlives it is
 * reported as the refusal it is.
 */

/** Long enough for the longest drain measured (~23 s), with margin. */
export const SETTLING_WAIT_MS = 30_000;

/** Between re-quotes. Each one is a fresh price, which is the point. */
export const SETTLING_POLL_MS = 2_500;

export interface SettlingQuote {
  tradable: boolean;
  /**
   * True only when settlement is the one thing in the way. A stale price or an
   * unready liquidity vault also sets `tradable: false`, and neither of those
   * drains by waiting, so neither is waited on.
   */
  settling?: boolean;
}

/**
 * Re-ask for a price while the market is settling, up to a bounded wait.
 *
 * Returns the first quote that can be traded, or the last one read when the
 * budget runs out — so the caller still refuses, with a current answer rather
 * than a stale one. A failed re-ask does not end the wait: the burst is
 * seconds long and a single dropped request should not cost the trade. The
 * loop never runs for a market that is not settling, so the ordinary path
 * costs nothing.
 */
export async function waitForSettlement<Q extends SettlingQuote>(
  first: Q,
  ask: () => Promise<Q>,
  deps: {
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    waitMs?: number;
    pollMs?: number;
    onWait?: (elapsedMs: number) => void;
  } = {},
): Promise<Q> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const waitMs = deps.waitMs ?? SETTLING_WAIT_MS;
  const pollMs = deps.pollMs ?? SETTLING_POLL_MS;
  const started = now();
  let latest = first;

  while (!latest.tradable && latest.settling === true && now() - started < waitMs) {
    deps.onWait?.(now() - started);
    await sleep(pollMs);
    try {
      latest = await ask();
    } catch {
      // Keep the last answer and keep waiting. The alternative — failing the
      // trade on one dropped request inside a burst that lasts seconds — is
      // the outcome this whole module exists to avoid.
    }
  }
  return latest;
}
