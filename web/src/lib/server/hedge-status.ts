import "server-only";

/**
 * Is a hedge still protecting anything?
 *
 * The hedge page summed every record it had ever written and called the total
 * "already protected" — including hedges whose position the user had since
 * closed. So a trader who opened a ₦2,000,000 hedge in November and closed it
 * the same week was told, in December, that ₦2,000,000 of their next payment
 * was covered. It was not. Nothing was.
 *
 * A hedge record is an *intent*; the protection is the position. So the status
 * has to come from the position, and the two sources that know about it are
 * the recorded trades and the chain itself. This module does the first half:
 * match recorded closes to the hedges they ended.
 *
 * Matching is first-in-first-out per market, which is the same rule the cost
 * basis uses (`lib/portfolio.ts`). A trader with two hedges on NGN who closes
 * one has ended the older one — there is no way to tell from the chain which
 * *intent* a close belonged to, and FIFO is the convention the rest of the app
 * already settled on. Where a stronger answer is available — the wallet holds
 * no position on that market at all — the caller applies it on top; see
 * `applyChainPositions`.
 */

export type HedgeState = "open" | "closed";

export interface HedgeRecord {
  marketId: string;
  txSignature: string;
  createdAt: string;
  dueDate: string;
}

export interface CloseRecord {
  marketId: string;
  action: string;
  ts: string;
}

export interface HedgeStatus {
  state: HedgeState;
  /** The close that ended it, when one is recorded. */
  closedByTx: string | null;
  /** Past its due date and still open: the user needs to act. */
  overdue: boolean;
}

const asTime = (iso: string): number => {
  const at = new Date(iso).getTime();
  return Number.isFinite(at) ? at : 0;
};

/**
 * Status for each hedge, keyed by its transaction signature.
 *
 * `today` is a calendar day (YYYY-MM-DD) rather than a timestamp: a due date
 * is a day, and a hedge due today is not overdue at one minute past midnight
 * in whichever timezone the server happens to run in.
 */
export function hedgeStatuses(
  hedges: HedgeRecord[],
  trades: (CloseRecord & { txSignature?: string })[],
  today: string,
): Map<string, HedgeStatus> {
  const out = new Map<string, HedgeStatus>();

  // Group by market, oldest first, so FIFO means what it says.
  const byMarket = new Map<string, HedgeRecord[]>();
  for (const hedge of hedges) {
    const list = byMarket.get(hedge.marketId) ?? [];
    list.push(hedge);
    byMarket.set(hedge.marketId, list);
  }
  for (const list of byMarket.values()) {
    list.sort((a, b) => asTime(a.createdAt) - asTime(b.createdAt));
  }

  const closesByMarket = new Map<string, (CloseRecord & { txSignature?: string })[]>();
  for (const trade of trades) {
    if (trade.action !== "close") continue;
    const list = closesByMarket.get(trade.marketId) ?? [];
    list.push(trade);
    closesByMarket.set(trade.marketId, list);
  }
  for (const list of closesByMarket.values()) {
    list.sort((a, b) => asTime(a.ts) - asTime(b.ts));
  }

  for (const [marketId, list] of byMarket) {
    const closes = [...(closesByMarket.get(marketId) ?? [])];
    for (const hedge of list) {
      // A close can only end a hedge that already existed when it happened.
      const index = closes.findIndex((close) => asTime(close.ts) > asTime(hedge.createdAt));
      if (index >= 0) {
        const close = closes.splice(index, 1)[0]!;
        out.set(hedge.txSignature, {
          state: "closed",
          closedByTx: close.txSignature ?? null,
          overdue: false,
        });
      } else {
        out.set(hedge.txSignature, {
          state: "open",
          closedByTx: null,
          // String comparison is correct and timezone-free for YYYY-MM-DD.
          overdue: hedge.dueDate < today,
        });
      }
    }
  }

  return out;
}

/**
 * The chain's veto.
 *
 * A close that never reached the store leaves a hedge looking open forever,
 * and the records alone cannot see that. Where the wallet demonstrably holds
 * no position on a market, every hedge on that market is closed whatever the
 * trade rows say — the position is the protection, and there is no position.
 *
 * It only ever closes hedges, never reopens them: a market the chain read
 * failed for is absent from `marketsWithPosition`, and must not be allowed to
 * resurrect coverage that the records say has ended.
 */
export function applyChainPositions(
  statuses: Map<string, HedgeStatus>,
  hedges: HedgeRecord[],
  marketsWithPosition: Set<string> | null,
): Map<string, HedgeStatus> {
  if (marketsWithPosition === null) return statuses;
  const out = new Map(statuses);
  for (const hedge of hedges) {
    const status = out.get(hedge.txSignature);
    if (!status || status.state === "closed") continue;
    if (!marketsWithPosition.has(hedge.marketId)) {
      out.set(hedge.txSignature, { state: "closed", closedByTx: null, overdue: false });
    }
  }
  return out;
}
