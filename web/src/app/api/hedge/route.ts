import { listMarkets, recordHedge } from "@/lib/server/data";
import { warn } from "@/lib/server/log";
import { holdQuote } from "@/lib/server/quotes";
import { CEILINGS, readJson, route } from "@/lib/server/request";
import { ok, reject } from "@/lib/server/respond";
import { calendarDay, number, shape, signature, text } from "@/lib/server/validate";
import { verifyTrade } from "@/lib/server/verify-trade";

/**
 * F9 — hedge mode.
 *
 * A hedge is not a different kind of position: it is a 1x long on the market
 * for the currency being protected, opened through the same guarded route as
 * any other trade. What this endpoint stores is the *intent* — the local
 * amount and the date it is needed by — and it will only store it against a
 * position that really exists.
 *
 * So it goes through the same two-sided verification as `/api/trades`: the
 * server's own signed quote, and the confirmed transaction. It additionally
 * requires an **open**, **long**, 1x position; a close, a short, or a levered
 * position cannot be filed as a hedge.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Reading hedges moved to `POST /api/hedge/history`, behind a wallet proof.
 *
 * The route that used to live here took a wallet address in a query string and
 * answered with that wallet's stored amounts and due dates, through a
 * service-role database connection. Any address was answerable by anyone — the
 * `hedges` table has no anon read policy precisely because this data is
 * private, and this route handed it out anyway. See
 * `api/hedge/history/route.ts`.
 */

const body = shape({
  signature: signature(),
  quoteToken: text({ max: 2_048 }),
  /** How much local currency this position is protecting. */
  amountLocal: number({ min: 0.01, max: 1e12 }),
  dueDate: calendarDay(),
});

/**
 * How far the claimed coverage may sit from what the trade actually bought.
 *
 * The browser computes the local amount from a price it was showing, and the
 * quote carries the price the trade was signed at; between the two there is
 * rounding, and a tick of index movement. One percent absorbs that and nothing
 * more — it is not room to negotiate, it is room to round.
 */
const COVERAGE_TOLERANCE = 0.01;

export const POST = route("hedge.write", { ceiling: CEILINGS.write }, async ({ request }) => {
  const input = await readJson(request, body);
  const held = holdQuote(input.quoteToken);

  // A hedge is always opened at 1x: the position is the same dollar size as
  // the savings it protects, which is what makes the two cancel out.
  if (held.payload.action !== "open") reject("conflict", "A hedge is an opening position");
  if (held.payload.side !== "long") reject("conflict", "A hedge is a long position");
  if (held.payload.leverage !== 1) reject("conflict", "A hedge is opened at 1x, without leverage");

  const trade = await verifyTrade({ signature: input.signature, quote: held.payload });

  /**
   * The receipt has to describe the position that was actually opened.
   *
   * `amountLocal` arrives from the browser and was stored as given, so a
   * client could file a 1,000 tUSDC trade as protecting ten million naira and
   * the hedge page — and any receipt built from it — would say so. Nothing
   * about the trade supported that claim.
   *
   * It is now derived from the signed quote instead of trusted: the quote
   * carries the notional and the engine price it was signed at, and the
   * registry carries how much local currency one contract is. Those give the
   * local amount this position covers, and the client's figure has to match it.
   */
  const market = (await listMarkets()).find((entry) => entry.id === held.payload.marketId);
  if (!market) reject("conflict", "That quote names a market we do not have");
  const quotedPriceUsd = Number(held.payload.priceE6) / 1e6;
  if (!Number.isFinite(quotedPriceUsd) || quotedPriceUsd <= 0) {
    reject("conflict", "That quote has no usable price");
  }
  // local per USD = local units per contract / USD per contract.
  const localPerUsd = market!.unit / quotedPriceUsd;
  const coveredLocal = held.payload.notionalUsdc * localPerUsd;
  const drift = Math.abs(input.amountLocal - coveredLocal) / coveredLocal;
  if (!Number.isFinite(drift) || drift > COVERAGE_TOLERANCE) {
    reject(
      "conflict",
      `This position covers about ${Math.round(coveredLocal).toLocaleString()} ` +
        `${market!.currency}, not ${Math.round(input.amountLocal).toLocaleString()}. ` +
        "Re-price the hedge and try again.",
    );
  }

  // Write first, spend second — same reasoning as `/api/trades`. The position
  // is already open; a failure to file the intent must leave the caller able
  // to retry rather than burning the quote behind a confirmed trade.
  try {
    await recordHedge({
      wallet: trade.wallet,
      marketId: trade.marketId,
      // The server's arithmetic, so a receipt cannot claim more than the
      // position bought. Within COVERAGE_TOLERANCE of what the client sent.
      amountLocal: coveredLocal,
      amountUsd: trade.sizeUsdc,
      dueDate: input.dueDate,
      txSignature: trade.txSignature,
      createdAt: trade.ts,
    });
  } catch (error) {
    warn({
      event: "hedge_record_failed",
      signature: trade.txSignature,
      market: trade.marketId,
      detail: error instanceof Error ? error.message : "unknown",
    });
    return new Response(
      JSON.stringify({
        hedge: { ...trade, amountLocal: coveredLocal, dueDate: input.dueDate },
        recorded: false,
        detail:
          "Your position is confirmed on chain. We could not file the hedge details yet; " +
          "the position is real either way and will appear in your portfolio.",
      }),
      { status: 202, headers: { "content-type": "application/json", "Cache-Control": "no-store" } },
    );
  }

  held.spend();
  return ok({
    hedge: { ...trade, amountLocal: coveredLocal, dueDate: input.dueDate },
    recorded: true,
  });
});
