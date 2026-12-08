import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  SETTLING_POLL_MS,
  SETTLING_WAIT_MS,
  type SettlingQuote,
  waitForSettlement,
} from "../src/lib/settling";

/**
 * Waiting out a settlement burst.
 *
 * The engine refuses a new position on an exposed asset whose settlement clock
 * is behind the market's, and on USD/NGN that happens for 15–25 seconds after
 * each keeper pass while the asset accrues back up. Measured on 2026-12-08:
 * two bursts in seven minutes, 15 s and ~23 s, ten of 101 reads blocked.
 *
 * The clock and the sleep are injected, so these run instantly and do not
 * depend on a real market being mid-burst.
 */

/** A fake clock that only moves when something sleeps on it. */
function fakeClock() {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
    set: (ms: number) => {
      t = ms;
    },
  };
}

test("a quote that can be traded is returned without a single re-ask", async () => {
  const clock = fakeClock();
  let asks = 0;
  const out = await waitForSettlement(
    { tradable: true, settling: false },
    async () => {
      asks += 1;
      return { tradable: true, settling: false };
    },
    { now: clock.now, sleep: clock.sleep },
  );
  assert.equal(out.tradable, true);
  assert.equal(asks, 0, "the ordinary path must cost nothing");
  assert.equal(clock.now(), 0, "and must not wait");
});

test("a settling market is re-asked until it clears, then traded", async () => {
  const clock = fakeClock();
  const answers = [
    { tradable: false, settling: true },
    { tradable: false, settling: true },
    { tradable: true, settling: false },
  ];
  let asks = 0;
  const out = await waitForSettlement(
    { tradable: false, settling: true },
    async () => answers[asks++]!,
    { now: clock.now, sleep: clock.sleep },
  );
  assert.equal(out.tradable, true, "the trade should go through, not be refused");
  assert.equal(asks, 3);
  assert.ok(clock.now() <= SETTLING_WAIT_MS, "it cleared inside the budget");
});

test("the wait is bounded, and reports the newest answer when it runs out", async () => {
  const clock = fakeClock();
  let asks = 0;
  const out = await waitForSettlement(
    { tradable: false, settling: true, at: 0 },
    async () => {
      asks += 1;
      return { tradable: false, settling: true, at: asks };
    },
    { now: clock.now, sleep: clock.sleep },
  );
  assert.equal(out.tradable, false, "an unending block is still a refusal");
  assert.ok(
    clock.now() >= SETTLING_WAIT_MS && clock.now() < SETTLING_WAIT_MS + SETTLING_POLL_MS,
    `stopped at ${clock.now()}ms, outside one poll of the ${SETTLING_WAIT_MS}ms budget`,
  );
  assert.equal(out.at, asks, "the answer handed back must be the last one read");
});

test("a block for any other reason is refused immediately, not waited on", async () => {
  const clock = fakeClock();
  let asks = 0;
  const notSettling: SettlingQuote[] = [{ tradable: false, settling: false }, { tradable: false }];
  for (const first of notSettling) {
    const out = await waitForSettlement(
      first,
      async () => {
        asks += 1;
        return { tradable: true };
      },
      { now: clock.now, sleep: clock.sleep },
    );
    assert.equal(out.tradable, false);
  }
  assert.equal(asks, 0, "a stale price does not drain by waiting");
  assert.equal(clock.now(), 0);
});

test("one dropped request does not cost the trade", async () => {
  const clock = fakeClock();
  let asks = 0;
  const out = await waitForSettlement<SettlingQuote>(
    { tradable: false, settling: true },
    async () => {
      asks += 1;
      if (asks === 1) throw new Error("network");
      return { tradable: true, settling: false };
    },
    { now: clock.now, sleep: clock.sleep },
  );
  assert.equal(out.tradable, true);
  assert.equal(asks, 2, "it should have tried again after the failure");
});

/**
 * The budget has to cover the drain that was actually measured. Pinned because
 * the number is evidence, not taste: bursts of 15 s and ~23 s were recorded
 * against the live market, so a budget below that would refuse trades the
 * engine accepts seconds later.
 */
test("the budget covers the longest burst measured, and the poll is not a busy loop", () => {
  assert.ok(
    SETTLING_WAIT_MS >= 25_000,
    `${SETTLING_WAIT_MS}ms is under the ~23s drain measured on 2026-12-08`,
  );
  assert.ok(SETTLING_WAIT_MS <= 45_000, "holding an order longer than this is its own problem");
  assert.ok(
    SETTLING_POLL_MS >= 1_000 && SETTLING_POLL_MS <= 5_000,
    `${SETTLING_POLL_MS}ms between re-quotes is outside the useful range`,
  );
});

/**
 * The ticket must actually use it, and must not wait on blocks that do not
 * drain. Checked as source text because the component evaluates JSX at module
 * scope and the test runner has no React runtime — the trap documented in
 * `chart-live.test.ts`.
 */
test("the ticket holds the order rather than refusing a settling market", () => {
  const ticket = readFileSync("src/components/trade/TradeTicket.tsx", "utf8");
  assert.match(ticket, /waitForSettlement\(priced, askForQuote\)/, "the hold is not wired in");
  assert.match(
    ticket,
    /!quote\.tradable && quote\.settling !== true/,
    "the submit button must stay enabled when the only block is settlement",
  );
  assert.match(ticket, /setStage\("settling"\)/, "the wait must be visible to the trader");
});

test("the quote route says whether settlement is the only thing in the way", () => {
  const route = readFileSync("src/app/api/trade/quote/route.ts", "utf8");
  assert.match(
    route,
    /settling: blocked && open\.ok && Boolean\(vault\)/,
    "the flag must mean 'only settlement', or the ticket will wait on a stale price",
  );
});
