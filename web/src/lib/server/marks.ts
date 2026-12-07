import "server-only";

import { Connection, PublicKey } from "@solana/web3.js";
import { listMarkets } from "./data";
import { rpcUrl } from "./env";
import { marketRiskState, settlementBlocked } from "./percolator";
import { warn } from "./log";

/**
 * The engine's own price for every market, in one read.
 *
 * The terminal has always shown a "Mark" stat labelled *the engine's
 * effective price, positions are marked against this* — and filled it with
 * the index median, which is a different number. They are close, because the
 * keeper pushes on a 0.1% move or every ten minutes, but close is not the
 * same, and the gap between them is exactly what a perps trader needs to see:
 * it is the basis, and it is where a fill lands relative to the street.
 *
 * Reading it costs one batched account fetch for all thirteen markets, so it
 * is memoised for a few seconds. A burst of requests shares one RPC call, and
 * the route's own cache header absorbs the rest.
 *
 * Each mark also carries the one verdict only the chain can give: whether the
 * engine would refuse a new position on that market. That makes a failure here
 * more than cosmetic — a board with no mark cannot say a market is tradable —
 * so a mark too old to trust is reported as such rather than rendered as
 * though it were current.
 */

export interface EngineMark {
  /** When this chain account was read. Past `MARK_MAX_AGE_MS` it gates nothing. */
  readAt: number;
  /** The engine is behind its settlement clock here and will refuse to open. */
  settlementBlocked: boolean;
  /** The asset carries risk, so the settlement clock is live for it. */
  exposed: boolean;
  /** USD per contract, as the engine holds it. */
  unitPriceUsd: number;
  effectivePriceE6: string;
  openInterestLongUsdc: number;
  openInterestShortUsdc: number;
}

const FRESH_MS = 5_000;

/**
 * How long a chain read may stand in for the present when the answer decides
 * whether a trade is allowed. Longer than the memo window above, so an ordinary
 * cache hit is still authoritative, but short enough that a run of failed reads
 * stops the board claiming a market is open on minute-old evidence.
 */
export const MARK_MAX_AGE_MS = 15_000;

/** Fresh enough to gate a trade on. A missing mark never is. */
export const markUsable = (mark: { readAt: number } | null, now: number): boolean =>
  mark !== null && now - mark.readAt < MARK_MAX_AGE_MS;

let cache: { at: number; marks: Map<string, EngineMark> } | null = null;
let inFlight: Promise<Map<string, EngineMark>> | null = null;

async function read(): Promise<Map<string, EngineMark>> {
  const markets = await listMarkets();
  const out = new Map<string, EngineMark>();
  if (markets.length === 0) return out;

  const conn = new Connection(rpcUrl(), "confirmed");
  const infos = await conn.getMultipleAccountsInfo(
    markets.map((market) => new PublicKey(market.market)),
    "confirmed",
  );

  markets.forEach((market, index) => {
    const info = infos[index];
    if (!info) return;
    try {
      const risk = marketRiskState(info.data);
      const priceE6 = Number(risk.effectivePriceE6);
      if (!(priceE6 > 0)) return;
      const scale = priceE6 / 1e6;
      out.set(market.id, {
        readAt: Date.now(),
        settlementBlocked: settlementBlocked(risk),
        exposed: risk.exposed,
        unitPriceUsd: scale,
        effectivePriceE6: risk.effectivePriceE6.toString(),
        // Open interest in contracts times the price, in whole tUSDC.
        openInterestLongUsdc: Number(risk.openInterestLongQ / 1_000_000n) * scale,
        openInterestShortUsdc: Number(risk.openInterestShortQ / 1_000_000n) * scale,
      });
    } catch (error) {
      // A single unparseable account must not take the whole board down.
      warn({ event: "mark_unreadable", marketId: market.id, error });
    }
  });
  return out;
}

export async function engineMarks(): Promise<Map<string, EngineMark>> {
  const now = Date.now();
  if (cache && now - cache.at < FRESH_MS) return cache.marks;
  if (inFlight) return inFlight;

  inFlight = read()
    .then((marks) => {
      cache = { at: Date.now(), marks };
      return marks;
    })
    .catch((error: unknown) => {
      warn({ event: "marks_unavailable", error });
      // Last known marks are better than none; an empty map if there are none.
      return cache?.marks ?? new Map<string, EngineMark>();
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}
