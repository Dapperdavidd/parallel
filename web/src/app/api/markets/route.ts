import {
  dayChangeReference,
  lastPricedTick,
  latestTicks,
  listMarkets,
  registryMeta,
} from "@/lib/server/data";
import {
  MAX_TRADABLE_AGE_SECONDS,
  openable,
} from "@/lib/server/freshness";
import { engineMarks, markUsable } from "@/lib/server/marks";
import { SETTLEMENT_LOCK_REASON } from "@/lib/server/percolator";
import { CEILINGS, route } from "@/lib/server/request";
import { ok } from "@/lib/server/respond";
import { indicativeOnly } from "@/lib/server/venues";

/**
 * F7 — the market board, from the live index.
 *
 * Returns only what actually comes from the pipeline: the street median, the
 * official rate, the premium, the sources in the median, whether the market is
 * accepting positions, and when it was last written on-chain. Presentation
 * metadata (symbol, long name, region, decimal places) stays in the client,
 * so a market that is briefly unpriced renders as "paused" rather than blank.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

export interface LiveMarket {
  code: string;
  id: string;
  /** Street median, local currency per USD. Null when the market is paused. */
  median: number | null;
  official: number | null;
  premiumPct: number | null;
  /** USD price of one contract — what Percolator is told. */
  unitPriceUsd: number | null;
  /**
   * The engine's own effective price for one contract, read from the chain.
   * Null when the market account is unreadable. Close to `unitPriceUsd` but
   * not equal to it — the difference is the basis.
   */
  markUnitPriceUsd: number | null;
  /** The engine's price in the familiar quote scale, local currency per USD. */
  mark: number | null;
  /** Mark against index, in basis points. Null when either is missing. */
  basisBps: number | null;
  /** Open interest the engine is actually carrying, in tUSDC. */
  openInterestLongUsdc: number | null;
  openInterestShortUsdc: number | null;
  unitLabel: string;
  maxLeverage: number;
  status: string;
  /**
   * PRD F2: a paused market accepts no new positions — and neither does one
   * whose price has gone stale. `status: "ok"` is a claim about the sources
   * that produced the last tick, not about when; a dead keeper leaves every
   * market reading `ok` forever. See `lib/server/freshness.ts`.
   */
  acceptingPositions: boolean;
  /** Whether the last tick is recent enough to trade on. */
  fresh: boolean;
  /** The age at which this market stops accepting positions. */
  maxAgeSeconds: number;
  reason: string | null;
  sources: string[];
  /** How many sources were in the median, and how many we tried. */
  sourceCount: number;
  sourcesTried: number;
  /**
   * True when every source in this median is a P2P advertisement board rather
   * than an order book — a weaker measurement, and one a reader is entitled to
   * be told about. Null when there is no median, or when a source id is not
   * one this half of the app can classify. See `lib/server/venues.ts`.
   */
  indicativeOnly: boolean | null;
  /**
   * The engine is actively settling this market, because it carries exposure.
   *
   * Percolator advances an asset's settlement clock only while it holds a
   * position. A flat market accrues latent staleness, and its *first* trade
   * opens a gap the size of it — which the engine then refuses to increase
   * risk against until the keeper catches up. So "accepting positions" is true
   * for one trade and may be false for the next, and that difference is worth
   * telling somebody before they open the first one.
   *
   * Derived from open interest read off the chain, not a hardcoded list, so it
   * stops claiming anything the moment a market actually carries a position.
   * Null when the market account was unreadable.
   *
   * The exposure flag reads exact contract units from the chain, including
   * positions below one whole tUSDC.
   */
  activelySettled: boolean | null;
  ts: string | null;
  /** Seconds since the index last produced a figure for this market. */
  ageSeconds: number | null;
  /**
   * The last price we actually measured, for a market with none right now.
   *
   * Null while the market is live, because `median` above is the answer then.
   * A paused market used to fall through to the sample price in the client's
   * mock file — a figure measured on 2026-11-20 — and show a premium computed
   * from it. This is what we really last saw, and `lastPriceAt` is when.
   */
  lastPrice: number | null;
  lastPriceAt: string | null;
  /** Seconds since that measurement, computed here so no screen needs a clock. */
  lastPriceAgeSeconds: number | null;
  lastPricePremiumPct: number | null;
  /** Plain words for why a market is not accepting positions. */
  pausedBecause: string | null;
  /** Percent change over the last 24h of index history. */
  change24hPct: number | null;
  lastPushTx: string | null;
  marketAccount: string;
  collateralVault: string;
  maxNotionalUsdc: number | null;
  maxOpenInterestUsdc: number | null;
}

/**
 * Change over the last 24 hours of index history.
 *
 * Null rather than zero when the history is shorter than a day: a market that
 * launched an hour ago has no 24h change, and showing "0.00%" would be a
 * number we made up.
 */
function change24h(
  day: { reference: number | null; hasFullDay: boolean },
  latest: number | null,
): number | null {
  if (latest === null || !day.hasFullDay) return null;
  if (day.reference === null || day.reference === 0) return null;
  return ((latest - day.reference) / day.reference) * 100;
}

/**
 * Why this market is not accepting positions, in words a trader can act on.
 *
 * The status codes are the index service's own vocabulary. A screen showing
 * "paused_few_sources" is telling somebody their money is unavailable and
 * refusing to say why.
 */
function pausedBecause(status: string, reason: string | null): string | null {
  if (status === "ok") return null;
  if (status === "paused_few_sources") {
    return (
      "Not enough independent price sources are reachable right now, so we will not " +
      "quote a price. Trading reopens by itself when they come back."
    );
  }
  if (status === "paused_few_operators") {
    // Said as a different thing from "not enough sources", because it is one:
    // the venues answered, they just all belong to the same company, and a
    // median over one operator is a quote rather than agreement.
    return (
      "The prices we can reach for this market all come from the same operator, so we " +
      "cannot check them against an independent venue. We will not quote a price we " +
      "cannot corroborate."
    );
  }
  if (status === "paused_mirrored_sources") {
    // Distinct from "same operator": these are different companies. They are
    // simply reporting the same number to the last decimal place, which means
    // neither is confirming the other.
    return (
      "The venues we can reach for this market are reporting exactly the same price, " +
      "down to the last decimal place. Different companies arriving at an identical " +
      "figure are not confirming each other, so we will not treat it as agreement. " +
      "Trading reopens by itself when they move apart."
    );
  }
  if (status === "paused_official_band") {
    return (
      "The street price has moved far enough from the published official rate that we " +
      "treat it as unreliable until it settles."
    );
  }
  if (status === "unknown") {
    return "This market has not produced a price yet.";
  }
  return reason ?? "This market is paused.";
}

export const GET = route(
  "markets",
  { ceiling: CEILINGS.read, sameOrigin: false },
  async (): Promise<Response> => {
    const [markets, ticks, meta, marks] = await Promise.all([
      listMarkets(),
      latestTicks(),
      registryMeta(),
      // One batched account read for all thirteen, memoised — the engine's
      // price is a different quantity from the index and the terminal
      // labels it as one.
      engineMarks(),
    ]);

    /**
     * When the chain read happened — not when this response finished.
     *
     * The mark's age decides whether a market may be called open, and it was
     * being compared against a clock read after the two rounds of per-market
     * store queries below. Those are fast in production and slow on a bad
     * link, so the check was partly measuring this route's own duration: a
     * slow database could age out a perfectly good chain read and report all
     * thirteen markets as "the devnet market account is not readable", which
     * is a statement about the chain and would have been false. The question
     * is whether the mark came from a recent read, so it is asked at the
     * moment the read returned.
     */
    const marksAt = Date.now();

    // Two small indexed lookups per market, rather than a day of ticks each.
    const days = await Promise.all(
      markets.map((m) =>
        dayChangeReference(m.id).catch(() => ({ reference: null, hasFullDay: false })),
      ),
    );

    // One more, and only for the markets that need it: what we last saw on a
    // market that has no price now.
    const lastPrices = await Promise.all(
      markets.map((m) =>
        (ticks.get(m.id)?.median ?? null) === null
          ? lastPricedTick(m.id).catch(() => null)
          : Promise.resolve(null),
      ),
    );

    const now = Date.now();
    const rows: LiveMarket[] = markets.map((m, i) => {
      const t = ticks.get(m.id);
      const status = t?.status ?? "unknown";
      // One definition of tradable, shared with the quote and prepare routes.
      const open = openable(t ?? null, now);
      const mark = marks.get(m.id) ?? null;
      // Two separate conditions, and both have to hold before this row may
      // claim a position can be opened: a chain read recent enough to trust,
      // and an engine that is not refusing new positions on this market.
      const usable = markUsable(mark, marksAt);
      const blocked = mark?.settlementBlocked === true;
      const basisBps =
        mark && t?.unitPriceUsd
          ? Math.round((mark.unitPriceUsd / t.unitPriceUsd - 1) * 10_000)
          : null;
      return {
        code: m.currency,
        id: m.id,
        median: t?.median ?? null,
        official: t?.official ?? null,
        premiumPct: t?.premiumPct ?? null,
        unitPriceUsd: t?.unitPriceUsd ?? null,
        markUnitPriceUsd: mark?.unitPriceUsd ?? null,
        // The engine holds USD per contract; every screen shows the familiar
        // quote. They are reciprocals scaled by the contract size.
        mark: mark && mark.unitPriceUsd > 0 ? m.unit / mark.unitPriceUsd : null,
        basisBps,
        openInterestLongUsdc: mark?.openInterestLongUsdc ?? null,
        openInterestShortUsdc: mark?.openInterestShortUsdc ?? null,
        unitLabel: m.unitLabel,
        maxLeverage: m.maxLeverage,
        status,
        acceptingPositions: open.ok && usable && !blocked,
        fresh: open.freshness.fresh,
        maxAgeSeconds: MAX_TRADABLE_AGE_SECONDS,
        reason: t?.reason ?? null,
        sources: t?.sourcesUsed ?? [],
        sourceCount: t?.sourcesUsed?.length ?? 0,
        sourcesTried: t?.breakdown?.length ?? t?.sourcesUsed?.length ?? 0,
        indicativeOnly: indicativeOnly(t?.sourcesUsed ?? []),
        activelySettled: mark?.exposed ?? null,
        lastPrice: lastPrices[i]?.median ?? null,
        lastPriceAt: lastPrices[i]?.ts ?? null,
        lastPriceAgeSeconds: lastPrices[i]?.ts
          ? Math.max(0, Math.round((now - new Date(lastPrices[i]!.ts).getTime()) / 1000))
          : null,
        lastPricePremiumPct: lastPrices[i]?.premiumPct ?? null,
        ts: t?.ts ?? null,
        ageSeconds: t?.ts ? Math.max(0, Math.round((now - new Date(t.ts).getTime()) / 1000)) : null,
        // A market whose sources failed explains itself in the index
        // service's vocabulary; one whose sources were fine but whose price
        // has aged out needs the other sentence.
        pausedBecause: !open.ok
          ? status === "ok"
            ? open.because
            : pausedBecause(status, t?.reason ?? null)
          : !usable
            ? "The devnet market account is not readable right now. New positions are paused."
            : blocked
              ? SETTLEMENT_LOCK_REASON
              : null,
        change24hPct: change24h(days[i] ?? { reference: null, hasFullDay: false }, t?.median ?? null),
        lastPushTx: t?.pushedTx ?? null,
        marketAccount: m.market,
        collateralVault: m.vault,
        maxNotionalUsdc: m.liquidityVault?.maxNotionalUsdc ?? null,
        maxOpenInterestUsdc: m.liquidityVault?.maxOpenInterestUsdc ?? null,
      };
    });

    return ok(
      { markets: rows, collateralMint: meta?.collateralMint ?? null, at: new Date().toISOString() },
      // The index moves every two minutes, so a few seconds of shared cache
      // costs nothing and takes the repeat polling off the database.
      { "Cache-Control": "public, max-age=5, stale-while-revalidate=55" },
    );
  },
);
