/**
 * F2 and F8 — the oracle push and the crank.
 *
 *   F2  "Median pushed when it moves more than 0.1% or 10 minutes pass;
 *        failed or paused markets stop accepting new positions."
 *   F8  "Funding and liquidations run on schedule."
 *
 * One loop does both, because they share the same cadence and the same
 * authority key: every two minutes it runs the index, pushes the markets that
 * the rule says should move, and cranks so funding and liquidations settle.
 *
 * Three things this deliberately does NOT do:
 *
 *   - It never pushes a paused market. A market that lost its sources keeps
 *     its last mark; the engine's own staleness handling takes over. Pushing a
 *     guessed price would be the one failure mode the index exists to prevent.
 *   - It never pushes a price it did not compute this pass. Stale is better
 *     than invented.
 *   - It does not crank a market with no open interest. There is nothing to
 *     settle and the engine answers EngineNonProgress, which would fill the
 *     log with noise that looks like failure.
 *
 *   npm run keeper              # one pass
 *   npm run keeper -- --loop
 *   npm run keeper -- --loop --every=120
 */

import { PublicKey } from "@solana/web3.js";
import {
  getAccountData,
  getConnection,
  loadOrCreateWallet,
  nowSlot,
  send,
} from "../lib/solana.js";
import {
  assetEngineOffset,
  assetSlotOffset,
  encPushAuthMark,
  ixAuthMark,
  ixCrank,
  MAX_ACCRUAL_DT_SLOTS,
  readAssetControlSequences,
} from "../lib/percolator.js";
import { PERCOLATOR_PROGRAM_ID } from "../lib/solana.js";
import { PORTFOLIO_ACCOUNT_LEN } from "../vendor/percolator-v16/constants.js";
import {
  parseAsset,
  parseAssetOracleProfile,
  parseMarketGroup,
} from "../vendor/percolator-v16/index.js";
import { getMarket } from "../lib/markets.js";
import { shouldPush, type IndexTick } from "../lib/index-math.js";
import { openStore, type Store } from "../lib/store/index.js";
import { stayAlive, withDeadline } from "../lib/stay-alive.js";
import { runOnce, rollAllCandles, TICK_INTERVAL_MS } from "./index-service.js";
import { loadRegistry, type RegistryEntry } from "../lib/registry.js";

const DIM = "\x1b[2m", OFF = "\x1b[0m", GREEN = "\x1b[32m", RED = "\x1b[31m", YELLOW = "\x1b[33m";

const toE6 = (usd: number): bigint => BigInt(Math.round(usd * 1_000_000));

export interface PushOutcome {
  market: string;
  pushed: boolean;
  reason: string;
  signature?: string;
  slot?: number;
  error?: string;
}

/**
 * Push one market's price, if the rule says to.
 *
 * The observation sequence has to be read immediately before sending: another
 * push (a retry that actually landed, say) moves it, and a stale sequence is
 * rejected by the program rather than silently applied.
 */
export async function pushMarket(
  conn: ReturnType<typeof getConnection>,
  admin: ReturnType<typeof loadOrCreateWallet>,
  entry: RegistryEntry,
  tick: IndexTick,
  store: Store,
): Promise<PushOutcome> {
  const last = await store.lastPush(entry.id);
  const decision = shouldPush(tick, last);
  if (!decision.push) {
    return { market: entry.id, pushed: false, reason: decision.reason };
  }

  const market = new PublicKey(entry.market);
  const data = await getAccountData(conn, market);
  const asset = parseAsset(data, assetEngineOffset(entry.assetIndex), entry.assetIndex);
  const seqs = readAssetControlSequences(data, entry.assetIndex);
  const slot = await nowSlot(conn);

  try {
    const sig = await send(
      conn,
      [admin],
      [
        ixAuthMark(
          admin.publicKey,
          market,
          encPushAuthMark(
            {
              assetIndex: entry.assetIndex,
              marketId: asset.marketId,
              nowSlot: slot,
              markE6: toE6(tick.unitPriceUsd!),
              observationSequence: seqs.oracleObservation + 1n,
              authorityEpoch: seqs.authorityEpoch,
            },
            entry.authMarkWire,
          ),
        ),
      ],
      { label: `PushAuthMark ${entry.id}` },
    );
    await store.markPushed(entry.id, tick.ts, String(sig), Number(slot));
    return {
      market: entry.id,
      pushed: true,
      reason: decision.reason,
      signature: String(sig),
      slot: Number(slot),
    };
  } catch (err) {
    return {
      market: entry.id,
      pushed: false,
      reason: decision.reason,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * How many cranks to put in one transaction.
 *
 * Each is ~90 bytes of data and three accounts; sixteen fit inside the
 * 1,232-byte transaction limit and twenty-four do not.
 */
const CRANKS_PER_TX = 16;

/**
 * How long one pass will spend grinding a market's settlement backlog.
 *
 * This was a fixed 64 cranks — 640 slots — on the reasoning that anything
 * larger is a job for `npm run crank:recover`. That reasoning assumed a human
 * would be watching. On 2026-12-07 the host suspended the whole unit for 757
 * minutes; USD/NGN came back more than 512,000 slots behind its own clock,
 * refusing every new position, and 640 slots a pass would have taken **two and
 * a half days** to clear it — longer than the market had before the open
 * question it settles was due.
 *
 * A clock is the honest budget. It spends what the cadence can afford, scales
 * with however fast the RPC happens to be, and turns a day-long backlog into
 * a few hours without anybody being awake for it. The per-pass deadline in
 * `main` is still the outer bound, and `crank:recover` still exists for when
 * somebody wants it finished now.
 */
const CATCHUP_BUDGET_MS = 30_000;

/**
 * The slot to ask a crank to settle to.
 *
 * **Never the wall clock.** This is the whole of the bug that locked USD/NGN
 * out of new positions for days, and it is worth stating plainly because the
 * wrong version looks more correct than the right one.
 *
 * A crank sets `header.current_slot` to whatever `now_slot` it is given, but
 * the asset only accrues forward by `max_accrual_dt_slots` — ten for our
 * markets. So asking to settle to the present on an asset that is behind does
 * not catch the asset up. It moves the finish line to the present and leaves
 * the asset where it was, and the engine then refuses every risk-increasing
 * trade on that asset with `EngineLockActive` (0x15), because
 * `slot_last < current_slot` on an exposed asset is exactly its definition of
 * loss-stale. Closes still work, which is why this looked like a trading bug
 * rather than a settlement one.
 *
 * Asking for no more than the asset can reach keeps the two in step, so the
 * gap never opens. See DECISIONS.md §7.33.
 */
export function settleTarget(
  slotLast: bigint,
  currentSlot: bigint,
  wallClock: bigint,
): bigint {
  /**
   * Two floors and a ceiling, and the first floor is the one §7.33 missed.
   *
   * The engine refuses a crank whose `now_slot` is below `header.current_slot`
   * (`accrue_asset_to_not_atomic` → `InvalidConfig`). So on a market that has
   * *already* opened a gap, asking for `slot_last + 10` — far below
   * `current_slot` — is rejected outright. Every catch-up crank the keeper
   * sent failed, the loop's `catch` swallowed it, and the gap grew unchecked
   * while the logs looked quiet. That is how thirteen markets reached a gap of
   * 19,000 with a keeper cranking them every two minutes.
   *
   * Asking for exactly `current_slot` is accepted, accrues `slot_last` by up
   * to ten, and cannot raise `current_slot` because the value is already
   * there. So the gap falls by ten per crank and can never widen — which is
   * what `crank:recover` has always done, and what the keeper should have been
   * doing.
   *
   * With no gap, one accrual step past `slot_last` moves both together, so a
   * market that is merely behind the wall clock catches up without ever
   * opening a gap.
   *
   * Never returns less than `current_slot`, so a lagging RPC cannot rewind
   * settlement or produce a rejected crank.
   */
  const step = slotLast + MAX_ACCRUAL_DT_SLOTS;
  const reachable = step < wallClock ? step : wallClock;
  return reachable > currentSlot ? reachable : currentSlot;
}

/** How far behind its own clock a market's asset is. Zero is healthy. */
export function settlementGap(data: Buffer, assetIndex: number): bigint {
  const group = parseMarketGroup(data);
  const asset = parseAsset(data, assetEngineOffset(assetIndex), assetIndex);
  return group.currentSlot - asset.slotLast;
}

/**
 * Crank a market so funding and liquidations settle.
 *
 * A crank progresses exactly one portfolio, so every known portfolio gets one.
 * With no open interest there is nothing to progress and the engine says so;
 * that is reported as "idle", not as an error.
 *
 * After the per-portfolio pass it closes any settlement gap, in batches, up to
 * a budget. A market that is only a few hundred slots behind recovers inside
 * one pass; a market with a real backlog needs `npm run crank:recover`, and
 * reports `behind` so somebody can see that it does.
 */
export async function crankMarket(
  conn: ReturnType<typeof getConnection>,
  admin: ReturnType<typeof loadOrCreateWallet>,
  entry: RegistryEntry,
  portfolios: PublicKey[],
): Promise<{ cranked: number; idle: number; behind: bigint }> {
  const market = new PublicKey(entry.market);
  const data = await getAccountData(conn, market);
  const asset = parseAsset(data, assetEngineOffset(entry.assetIndex), entry.assetIndex);

  // Nothing open means nothing to settle — and, just as important, nothing to
  /**
   * Nothing open means nothing to settle. It does not mean nothing is wrong.
   *
   * An unexposed asset cannot be loss-stale however far behind it is, so
   * skipping it is correct. But it is *not* evidence of health, which is how
   * this was read for a week: twelve untraded markets looked fine and each was
   * holding a latent gap the size of its idle time, waiting for a first trade
   * to arm it. See DECISIONS.md §7.41.
   */
  if (asset.oiEffLongQ === 0n && asset.oiEffShortQ === 0n) {
    return { cranked: 0, idle: portfolios.length, behind: 0n };
  }

  let cranked = 0;
  let idle = 0;
  for (const pf of portfolios) {
    try {
      const current = await getAccountData(conn, market);
      const latest = parseAsset(current, assetEngineOffset(entry.assetIndex), entry.assetIndex);
      const group = parseMarketGroup(current);
      const target = settleTarget(latest.slotLast, group.currentSlot, await nowSlot(conn));
      await send(conn, [admin], [ixCrank(admin.publicKey, market, pf, { nowSlot: target })], {
        label: `Crank ${entry.id}`,
      });
      cranked += 1;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/custom program error: 0x17\b/i.test(message)) {
        idle += 1;
      } else {
        throw err;
      }
    }
  }

  // Close whatever gap is left, within this pass's budget.
  const first = portfolios[0];
  if (first) {
    let spent = 0;
    const until = Date.now() + CATCHUP_BUDGET_MS;
    while (Date.now() < until) {
      const current = await getAccountData(conn, market);
      if (settlementGap(current, entry.assetIndex) <= 0n) break;
      const latest = parseAsset(current, assetEngineOffset(entry.assetIndex), entry.assetIndex);
      const group = parseMarketGroup(current);
      const wall = await nowSlot(conn);
      /**
       * While a gap exists every instruction in the batch carries the same
       * target — `current_slot` — because that is the only value the engine
       * accepts, and identical targets make the cranks order-independent. Once
       * the gap is closed the same function starts stepping forward instead.
       */
      const batch = [];
      for (let i = 0; i < CRANKS_PER_TX; i += 1) {
        batch.push(
          ixCrank(admin.publicKey, market, first, {
            assetIndex: entry.assetIndex,
            nowSlot: settleTarget(
              latest.slotLast + BigInt(i) * MAX_ACCRUAL_DT_SLOTS,
              group.currentSlot,
              wall,
            ),
          }),
        );
      }
      try {
        await send(conn, [admin], batch, { label: `Settle ${entry.id}` });
        cranked += CRANKS_PER_TX;
        spent += CRANKS_PER_TX;
      } catch (err) {
        /**
         * Say why it stopped.
         *
         * This used to be a bare `catch { break }`. Every catch-up crank was
         * being rejected by the engine for asking below `current_slot`, and
         * because the failure was swallowed the keeper reported a clean pass
         * while thirteen markets drifted into refusing trades. A loop that
         * gives up silently is indistinguishable from one with nothing to do.
         */
        const message = err instanceof Error ? err.message : String(err);
        console.warn(
          `[keeper] settle ${entry.id} stopped after ${spent} cranks: ${message.split("\n")[0]}`,
        );
        break;
      }
    }
  }

  const after = await getAccountData(conn, market);
  return { cranked, idle, behind: settlementGap(after, entry.assetIndex) };
}

/** Find every Percolator portfolio bound to this market group. */
export async function discoverMarketPortfolios(
  conn: ReturnType<typeof getConnection>,
  entry: RegistryEntry,
): Promise<PublicKey[]> {
  const accounts = await conn.getProgramAccounts(PERCOLATOR_PROGRAM_ID, {
    commitment: "confirmed",
    filters: [
      { dataSize: PORTFOLIO_ACCOUNT_LEN },
      { memcmp: { offset: 16, bytes: entry.market } },
    ],
    // Only the keys are used. Without this the RPC ships every matching
    // portfolio in full — kilobytes each — which is slow enough on devnet to
    // time the whole call out once a market has a few traders.
    dataSlice: { offset: 0, length: 0 },
  });
  return accounts.map((account) => account.pubkey);
}

async function hasOpenInterest(
  conn: ReturnType<typeof getConnection>,
  entry: RegistryEntry,
): Promise<boolean> {
  const data = await getAccountData(conn, new PublicKey(entry.market));
  const asset = parseAsset(data, assetEngineOffset(entry.assetIndex), entry.assetIndex);
  return asset.oiEffLongQ !== 0n || asset.oiEffShortQ !== 0n;
}

/** Is this market currently accepting new positions? F2's second half. */
export function acceptingPositions(tick: IndexTick | null): boolean {
  return tick !== null && tick.status === "ok";
}

/* ------------------------------------------------------------------ CLI -- */

async function pass(
  conn: ReturnType<typeof getConnection>,
  admin: ReturnType<typeof loadOrCreateWallet>,
  store: Store,
  registry: NonNullable<ReturnType<typeof loadRegistry>>,
): Promise<void> {
  const defs = registry.markets.map((m) => getMarket(m.id));
  const res = await runOnce(store, defs);
  await rollAllCandles(store, defs);

  console.log(`${DIM}── ${new Date().toISOString()} · index ${res.elapsedMs} ms ──${OFF}`);

  for (const entry of registry.markets) {
    const tick = res.ticks.find((t) => t.market === entry.id);
    if (!tick) continue;

    if (tick.status !== "ok") {
      // Not a failure of ours: the market pauses by design and keeps its mark.
      console.log(
        `${entry.id.padEnd(9)} ${YELLOW}paused${OFF}  ${DIM}${tick.reason ?? tick.status} · ` +
          `no push, no new positions${OFF}`,
      );
    } else {
      const out = await pushMarket(conn, admin, entry, tick, store);
      if (out.error) {
        console.log(`${entry.id.padEnd(9)} ${RED}push failed${OFF} ${DIM}${out.error}${OFF}`);
      } else if (out.pushed) {
        console.log(
          `${entry.id.padEnd(9)} ${GREEN}pushed${OFF}  $${tick.unitPriceUsd!.toFixed(6)} ` +
            `${DIM}${out.reason} · slot ${out.slot}${OFF}`,
        );
      } else {
        console.log(`${entry.id.padEnd(9)} ${DIM}held    ${out.reason}${OFF}`);
      }
    }

    // Cranking is independent of whether this pass produced a safe new mark.
    // A paused index must not freeze funding or an already-eligible liquidation.
    try {
      if (await hasOpenInterest(conn, entry)) {
        const portfolios = await discoverMarketPortfolios(conn, entry);
        const result = await crankMarket(conn, admin, entry, portfolios);
        // `behind` is the number that matters. Anything above zero means the
        // market is loss-stale and refusing new positions right now, however
        // healthy the rest of the line looks.
        const behind =
          result.behind > 0n
            ? ` ${RED}${result.behind} slots behind — refusing new positions${OFF}`
            : "";
        console.log(
          `${entry.id.padEnd(9)} ${GREEN}cranked${OFF} ${result.cranked}/${portfolios.length} ` +
            `${DIM}${result.idle} idle${OFF}${behind}`,
        );
      }
    } catch (err) {
      console.log(
        `${entry.id.padEnd(9)} ${RED}crank failed${OFF} ` +
          `${DIM}${err instanceof Error ? err.message : String(err)}${OFF}`,
      );
    }
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const loop = argv.includes("--loop");
  const everyArg = argv.find((a) => a.startsWith("--every="));
  const everyMs = everyArg ? Number(everyArg.slice(8)) * 1000 : TICK_INTERVAL_MS;

  const registry = loadRegistry();
  if (!registry || registry.markets.length === 0) {
    console.error("no markets — run `npm run markets:create` first");
    process.exit(1);
  }

  const conn = getConnection();
  const admin = loadOrCreateWallet("oracle-authority");
  const store = openStore();

  console.log(`\n${DIM}Parallel — keeper · store: ${store.name}${OFF}`);
  console.log(
    `${DIM}${registry.markets.length} market(s) · oracle ${admin.publicKey.toBase58()} · ` +
      `${loop ? `every ${everyMs / 1000}s` : "single pass"}${OFF}\n`,
  );

  // Verify we actually hold the authority before trying to push with it.
  const first = registry.markets[0]!;
  const data = await getAccountData(conn, new PublicKey(first.market));
  const profile = parseAssetOracleProfile(data, assetSlotOffset(first.assetIndex), first.assetIndex);
  if (!profile.oracleAuthority.equals(admin.publicKey)) {
    console.error(
      `${RED}oracle authority mismatch: market expects ${profile.oracleAuthority.toBase58()}, ` +
        `wallet is ${admin.publicKey.toBase58()}${OFF}`,
    );
    process.exit(1);
  }

  let stopping = false;
  const onSignal = (): void => {
    if (stopping) process.exit(130);
    stopping = true;
    console.log(`\n${DIM}finishing this pass, then stopping…${OFF}`);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  // A keeper that exits is an index that stops, and a stopped index reads as
  // "every market is paused" in the app. In a loop, nothing short of a signal
  // may end this process.
  if (loop) stayAlive("keeper");

  // A pass has to finish before the next one is due. The sources are already
  // individually bounded; this bounds everything else, including the case
  // where the host suspends mid-pass and wakes with dead sockets.
  const passDeadlineMs = Math.max(90_000, everyMs * 3);

  for (;;) {
    try {
      await withDeadline(pass(conn, admin, store, registry), passDeadlineMs, "pass");
    } catch (err) {
      // A bad pass must not kill the keeper: the next one is two minutes away.
      console.error(`${RED}pass failed:${OFF} ${err instanceof Error ? err.message : err}`);
    }
    if (!loop || stopping) break;
    await new Promise((r) => setTimeout(r, everyMs));
    if (stopping) break;
  }

  await store.close();
  console.log();
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url.endsWith(process.argv[1].split("/").pop() ?? "");
if (invokedDirectly) {
  main().catch((err) => {
    console.error("keeper failed:", err);
    process.exit(1);
  });
}
