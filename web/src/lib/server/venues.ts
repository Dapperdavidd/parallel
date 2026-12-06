/**
 * What kind of place each price came from, and when that weakens the claim.
 *
 * Two kinds of venue feed the index, and they do not mean the same thing:
 *
 *  - an **exchange** publishes an order book. A price there is a trade that
 *    happened, or one somebody is standing behind with funds on the venue.
 *  - a **p2p** board publishes advertisements. A price there is what somebody
 *    is *asking*, and nothing guarantees anyone took it, or that the size next
 *    to it is real.
 *
 * Both are street prices, which is why both are allowed in the median. But a
 * median built only from advertisement boards is a weaker measurement than one
 * built from order books, and audit item 23 asks for that to be said to a
 * reader rather than left for somebody to work out from the source names.
 *
 * ## Why this is computed per measurement, not per market
 *
 * The obvious implementation reads the configuration: USD/KES, USD/GHS,
 * USD/EGP and USD/PKR are configured with two P2P boards and nothing else, so
 * mark those four and be done. That would be wrong in a way that matters.
 *
 * USD/BRL is configured with Binance spot *and* two P2P boards (Binance and
 * OKX). Two of its three sources are advertisements, run by different
 * companies — so if the spot book is unreachable, BRL publishes a median from
 * two advertisement boards while its configuration still looks mixed. A
 * per-market list would show that median as though an order book were in it.
 *
 * So the question asked here is about the sources that actually survived into
 * *this* median, which is a fact about the measurement in front of the reader.
 *
 * ## Kept in step by a test, not by hope
 *
 * `src/` and `web/` are separate deployables and must not import each other,
 * so this map repeats what `src/lib/sources.ts` declares. `test/sources.test.ts`
 * reads this file and fails if a source is missing or its kind disagrees —
 * adding a venue on the service side breaks the build until it is classified
 * here.
 */

export type VenueKind = "exchange" | "p2p";

/** Source id to the kind of venue it is. Pinned against `src/lib/sources.ts`. */
export const VENUE_KINDS: Record<string, VenueKind> = {
  binance_p2p: "p2p",
  binance_spot: "exchange",
  bybit_p2p: "p2p",
  bitso: "exchange",
  btcturk: "exchange",
  coinsph: "exchange",
  criptoya: "exchange",
  foxbit: "exchange",
  luno: "exchange",
  okx_p2p: "p2p",
  quidax: "exchange",
  valr: "exchange",
  wazirx: "exchange",
};

/**
 * Was this median built only from advertisement boards?
 *
 * `null` when it cannot be answered: no sources, or a source this half of the
 * app has never heard of. An unrecognised id means the map above has fallen
 * behind the service, and the honest response to not knowing is to say nothing
 * rather than to label the market either way. The pinning test exists so that
 * state does not survive a build.
 */
export function indicativeOnly(sourcesUsed: readonly string[]): boolean | null {
  if (sourcesUsed.length === 0) return null;
  const kinds = sourcesUsed.map((id) => VENUE_KINDS[id]);
  if (kinds.some((k) => k === undefined)) return null;
  return kinds.every((k) => k === "p2p");
}
