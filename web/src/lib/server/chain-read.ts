import type { AccountInfo, Connection, PublicKey } from "@solana/web3.js";

/**
 * Reads from devnet that answer `null` instead of throwing.
 *
 * A dropped RPC call is not a bug in this application, but it was reported as
 * one: `getAccountInfo` and `getLatestBlockhash` throw `TypeError: fetch
 * failed` when the node is slow or unreachable, the throw escaped the trade
 * routes, and the trader was told "Something failed on our side" with a
 * reference to quote — a 500, which says *we* are broken and invites a bug
 * report. Observed three times in one afternoon against a flaky local
 * connection: a quote dying after sixteen seconds, a prepare losing its
 * blockhash, a faucet mint expiring.
 *
 * Every caller here already has a `503 unavailable` path for an account it
 * cannot read, with words that say what is actually true — devnet did not
 * answer, try again. These helpers route a failed read into that path rather
 * than into the unhandled-error one. Nothing is retried and nothing is
 * invented: a null is "we do not know", and the caller decides.
 *
 * Only for reads. A failed *send* must never be flattened into a null,
 * because a transaction may have landed anyway. `tryChain` takes a whole
 * batch — several routes read a slot and a set of accounts together, and one
 * dropped leg of that `Promise.all` is the same problem.
 */
export async function tryChain<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch {
    return null;
  }
}

export async function readAccount(
  conn: Connection,
  key: PublicKey,
): Promise<AccountInfo<Buffer> | null> {
  return tryChain(() => conn.getAccountInfo(key, "confirmed"));
}

/** The blockhash a transaction needs, or null when devnet did not answer. */
export async function readBlockhash(conn: Connection): Promise<string | null> {
  const latest = await tryChain(() => conn.getLatestBlockhash("confirmed"));
  return latest?.blockhash ?? null;
}
