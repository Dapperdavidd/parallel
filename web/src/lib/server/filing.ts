import "server-only";

import { warn } from "./log";

/**
 * Filing something the chain has already done.
 *
 * By the time either record route reaches this point the transaction is on
 * devnet and the position exists. Three rules follow from that, and they were
 * all got wrong once:
 *
 *  1. **A write failure is not a trade failure.** Answering 500 reads to the
 *     caller as "it did not happen", and the natural response — try again —
 *     opens a second position. So the chain outcome and the bookkeeping
 *     outcome are reported separately: 202 with `recorded: false` means it
 *     happened and we have not written it down yet.
 *
 *  2. **Write first, spend second.** The quote nonce used to be spent as soon
 *     as the chain agreed, before the row was written. A database failure then
 *     burned the nonce, so the retry was refused as a reused quote and the
 *     trade became permanently unrecordable through that route. The record
 *     writes are idempotent on the transaction signature, so leaving a quote
 *     unspent after a failure costs nothing and makes the retry work.
 *
 *  3. **Say which signature to reconcile from.** `npm run reconcile -- --write`
 *     rebuilds exactly these rows from the chain, and it needs the signature.
 *
 * Both record routes share this because having the ordering written twice is
 * how one of them drifts back. `web/test/filing.test.ts` pins it.
 */

export interface FiledResult<T> {
  /** What happened, as the server computed it. Always present. */
  outcome: T;
  /** Whether the row was stored. False does not mean the trade failed. */
  recorded: boolean;
  /** Present only when `recorded` is false: what to tell the caller. */
  detail?: string;
}

export interface FileOptions<T> {
  /** The server's own description of what the chain did. */
  outcome: T;
  /** Writes the row. Must be idempotent on the transaction signature. */
  record: () => Promise<void>;
  /** Spends the quote. Called **only** after `record` resolves. */
  spend: () => void;
  /** What to say if the write fails. Shown to the caller. */
  failureDetail: string;
  /** For the log line, so a failure is findable afterwards. */
  context: { event: string; signature: string; market: string };
}

export async function fileConfirmed<T>({
  outcome,
  record,
  spend,
  failureDetail,
  context,
}: FileOptions<T>): Promise<FiledResult<T>> {
  try {
    await record();
  } catch (error) {
    warn({
      event: context.event,
      signature: context.signature,
      market: context.market,
      detail: error instanceof Error ? error.message : "unknown",
    });
    // Deliberately no `spend()` on this path. See rule 2.
    return { outcome, recorded: false, detail: failureDetail };
  }

  spend();
  return { outcome, recorded: true };
}

/** 202, because the chain did its part and we have not done ours yet. */
export function confirmedButUnrecorded(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 202,
    headers: { "content-type": "application/json", "Cache-Control": "no-store" },
  });
}
