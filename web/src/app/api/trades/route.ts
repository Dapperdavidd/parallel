import { recordTrade, tradePage } from "@/lib/server/data";
import { warn } from "@/lib/server/log";
import { holdQuote } from "@/lib/server/quotes";
import { CEILINGS, readJson, route } from "@/lib/server/request";
import { ok } from "@/lib/server/respond";
import {
  address,
  integer,
  isoTimestamp,
  optional,
  shape,
  signature,
  text,
  withDefault,
} from "@/lib/server/validate";
import { verifyTrade } from "@/lib/server/verify-trade";

/**
 * The trade history.
 *
 * GET reads what has been stored. POST adds a row, and only ever from two
 * things the caller cannot forge: a quote this server signed, and a
 * transaction devnet confirmed. See `lib/server/verify-trade.ts` — a client
 * cannot author history here, and can no longer colour it in either.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_PAGE = 100;

export const GET = route(
  "trades.read",
  { ceiling: CEILINGS.read, sameOrigin: false },
  async ({ url }) => {
    const wallet = optional(address())(url.searchParams.get("wallet") ?? undefined, "wallet");
    const marketId = optional(text({ max: 16, pattern: /^USD\/[A-Z]{3}$/ }))(
      url.searchParams.get("marketId") ?? undefined,
      "marketId",
    );
    const before = optional(isoTimestamp())(url.searchParams.get("before") ?? undefined, "before");
    const limit = withDefault(integer({ min: 1, max: MAX_PAGE }), 40)(
      url.searchParams.get("limit") ?? undefined,
      "limit",
    );

    // Filtered and paged in the database. This used to read the most recent
    // two hundred trades globally and filter afterwards, so a wallet whose
    // last trade was two hundred trades ago saw nothing at all.
    const page = await tradePage({ wallet: wallet?.toBase58(), marketId, before, limit });

    return ok(
      page,
      wallet
        // One wallet's own history: never shared between callers.
        ? { "Cache-Control": "private, no-store" }
        : { "Cache-Control": "public, max-age=2, stale-while-revalidate=10" },
    );
  },
);

const body = shape({
  signature: signature(),
  /** The signed quote from a prepare route. Everything recorded comes from it. */
  quoteToken: text({ max: 2_048 }),
});

/**
 * A confirmed trade that we failed to file is not a failed trade.
 *
 * By the time this runs the transaction is on devnet and the position exists.
 * If the row cannot be written — the database is down, a permission expired —
 * then answering 500 is a lie in the other direction: the caller reads it as
 * "the trade did not happen" and may try again, which would open a second
 * position.
 *
 * So the chain outcome and the bookkeeping outcome are reported separately.
 * 202 with `recorded: false` says: it happened, we have not written it down
 * yet, and the signature below is the thing to reconcile from. `npm run
 * reconcile -- --write` rebuilds exactly these rows from the chain.
 */
function confirmedButUnrecorded(trade: unknown, detail: string): Response {
  return new Response(
    JSON.stringify({
      trade,
      recorded: false,
      detail,
    }),
    { status: 202, headers: { "content-type": "application/json", "Cache-Control": "no-store" } },
  );
}

export const POST = route("trades.write", { ceiling: CEILINGS.write }, async ({ request }) => {
  const input = await readJson(request, body);
  const held = holdQuote(input.quoteToken);

  const trade = await verifyTrade({ signature: input.signature, quote: held.payload });

  /**
   * Write first, spend second.
   *
   * The quote used to be spent the moment the chain agreed, before the row was
   * written. A database failure then burned the nonce, so the retry the client
   * would naturally make was refused as a reused quote — and the trade became
   * permanently unrecordable through this route. `recordTrade` is idempotent
   * on the transaction signature, so leaving the quote unspent on failure
   * costs nothing and makes the retry work.
   */
  try {
    await recordTrade(trade);
  } catch (error) {
    warn({
      event: "trade_record_failed",
      signature: trade.txSignature,
      market: trade.marketId,
      detail: error instanceof Error ? error.message : "unknown",
    });
    return confirmedButUnrecorded(
      trade,
      "Your trade is confirmed on chain. We could not file it in your history yet; " +
        "it will appear once the store recovers.",
    );
  }

  held.spend();
  return ok({ trade, recorded: true });
});
