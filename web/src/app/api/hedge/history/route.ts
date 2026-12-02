import { recentHedges, tradePage } from "@/lib/server/data";
import {
  applyChainPositions,
  hedgeStatuses,
  type HedgeRecord,
} from "@/lib/server/hedge-status";
import { CEILINGS, readJson, route } from "@/lib/server/request";
import { ok } from "@/lib/server/respond";
import { address, base64Bytes, optional, shape, text } from "@/lib/server/validate";
import { verifyChallenge } from "@/lib/server/wallet-proof";

/**
 * One wallet's own hedge records — and only its own.
 *
 * This replaces `GET /api/hedge?wallet=…`, which took any address in a query
 * string and answered with that wallet's protected amounts and payment dates
 * through a service-role database connection. The `hedges` table has no anon
 * read policy exactly because the data is private; the route handed it out to
 * anybody who could type an address.
 *
 * It is a POST because a proof belongs in a body, not in a URL that lands in
 * every access log along the way.
 *
 * Two things come back that did not before. Each record now carries whether it
 * is still **open**, because the page used to total every hedge ever filed and
 * call it current protection — including positions the user had closed. And
 * each carries whether it is **overdue**, because a hedge past its date needs
 * the user to act and silence is not an answer.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const body = shape({
  wallet: address(),
  /** The challenge token from `POST /api/auth/challenge`. */
  proof: text({ max: 2_048 }),
  signature: base64Bytes({ bytes: 64 }),
  /**
   * Markets this wallet currently holds a position on, read from the chain by
   * the caller.
   *
   * The chain can only ever *close* a hedge here, never reopen one, so a
   * client cannot use this to claim coverage it does not have — the worst a
   * dishonest value achieves is hiding the caller's own hedges from
   * themselves. Omitted entirely when the chain read failed, in which case the
   * recorded trades decide alone.
   */
  openMarkets: optional(text({ max: 512 })),
});

export const POST = route("hedge.history", { ceiling: CEILINGS.read }, async ({ request }) => {
  const input = await readJson(request, body);
  verifyChallenge({
    wallet: input.wallet,
    purpose: "hedge-history",
    token: input.proof,
    signature: input.signature,
  });

  const owner = input.wallet.toBase58();
  const [hedges, trades] = await Promise.all([
    recentHedges(owner),
    // Closes only matter per market, and a wallet's own history is indexed.
    tradePage({ wallet: owner, limit: 200 }),
  ]);

  const records: HedgeRecord[] = hedges.map((hedge) => ({
    marketId: hedge.marketId,
    txSignature: hedge.txSignature,
    createdAt: hedge.createdAt,
    dueDate: hedge.dueDate,
  }));

  const today = new Date().toISOString().slice(0, 10);
  const fromRecords = hedgeStatuses(
    records,
    trades.trades.map((trade) => ({
      marketId: trade.marketId,
      action: trade.action,
      ts: trade.ts,
      txSignature: trade.txSignature,
    })),
    today,
  );

  const openMarkets =
    input.openMarkets === undefined
      ? null
      : new Set(
          input.openMarkets
            .split(",")
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0),
        );
  const statuses = applyChainPositions(fromRecords, records, openMarkets);

  return ok(
    {
      hedges: hedges.map((hedge) => {
        const status = statuses.get(hedge.txSignature);
        return {
          ...hedge,
          state: status?.state ?? "open",
          closedByTx: status?.closedByTx ?? null,
          overdue: status?.overdue ?? false,
        };
      }),
      /**
       * What is actually protected right now: open hedges only.
       *
       * Totalled here rather than in the browser, so the number on the page
       * and the number in a receipt come from the same arithmetic.
       */
      openCoverage: hedges
        .filter((hedge) => (statuses.get(hedge.txSignature)?.state ?? "open") === "open")
        .reduce(
          (total, hedge) => ({
            local: total.local + hedge.amountLocal,
            usd: total.usd + hedge.amountUsd,
          }),
          { local: 0, usd: 0 },
        ),
      at: new Date().toISOString(),
    },
    { "Cache-Control": "private, no-store" },
  );
});
