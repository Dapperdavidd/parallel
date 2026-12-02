import { test } from "node:test";
import assert from "node:assert/strict";
import { SOURCES, sourcesFor } from "../src/lib/sources.js";
import { LAUNCH_MARKETS } from "../src/lib/markets.js";
import { MIN_SOURCES } from "../src/lib/index-math.js";

/**
 * What a price source is allowed to be.
 *
 * The product's entire claim is that it measures the *street* rate — the one
 * people actually transact at — and publishes the gap to the official rate.
 * A source that reports the official rate while being counted as a street
 * source does not make the index slightly wrong; it collapses the thing the
 * index exists to measure.
 *
 * That is not hypothetical. While looking for a second source for the four
 * paused markets, CoinGecko's fiat prices were measured against the
 * published official rates on 2026-11-27:
 *
 *   currency   CoinGecko   official   street (Binance P2P)
 *   KES          130.08     130.10      131.30
 *   GHS           11.87      11.88       12.49
 *   EGP           54.78      54.82       55.95
 *   PKR          276.13     276.18      288.00
 *   NGN         1360.83    1365.96     1440.00
 *
 * CoinGecko is converting USD to fiat at the official rate to four
 * significant figures. Adding it as a street source would have pulled the
 * naira median down by about 5.5% — toward precisely the number this product
 * exists to say is not the real one — and every chart, premium and position
 * would have been quietly wrong.
 *
 * So the rule is enforced by *what a source is*, not by what it returns on
 * any given day. Several of these currencies legitimately trade at close to
 * parity (TRY, ZAR, PHP), so "it matches the official rate" is evidence of
 * nothing on its own.
 */

/**
 * Hosts that answer with an FX conversion rather than a traded price.
 *
 * Add to this list; do not remove from it without evidence that the host has
 * started publishing a real order book or P2P quote.
 */
const FX_AGGREGATORS = [
  "api.coingecko.com",
  "coingecko.com",
  "api.coinmarketcap.com",
  "coinmarketcap.com",
  "open.er-api.com",
  "api.exchangerate.host",
  "exchangerate.host",
  "api.exchangeratesapi.io",
  "openexchangerates.org",
  "api.fixer.io",
  "api.currencyapi.com",
  "api.frankfurter.app",
];

const hostOf = (url: string): string => new URL(url).hostname.toLowerCase();

test("no source is an exchange-rate aggregator", () => {
  // Every entry in SOURCES is a street price by construction — the kinds are
  // `exchange` and `p2p`, both of which are venues where the asset actually
  // changes hands. The official rate is not a source; it arrives separately
  // (see the resolver and the committed official-rate series) precisely so
  // the two can never be averaged together.
  for (const source of SOURCES) {
    const host = hostOf(source.url);
    const offender = FX_AGGREGATORS.find((fx) => host === fx || host.endsWith(`.${fx}`));
    assert.equal(
      offender,
      undefined,
      `${source.id} (${host}) reports a converted official rate, not a traded price. ` +
        "Counting it as a street source would put the official rate inside the street median.",
    );
  }
});

test("every launch market has enough sources configured to ever be live", () => {
  // Configured, not reachable — reachability is `npm run egress:check`, which
  // needs a network. This catches a market that could never clear the floor
  // no matter whose network it runs on.
  for (const market of LAUNCH_MARKETS) {
    const sources = sourcesFor(market.id);
    assert.ok(
      sources.length >= MIN_SOURCES,
      `${market.id} has ${sources.length} source(s) and needs ${MIN_SOURCES}; it would pause permanently`,
    );
  }
});

test("a market's sources are independent venues", () => {
  // Two readings from one company are one opinion. The median of a market
  // whose sources are all Binance is just Binance, and the outlier rule
  // cannot do anything useful with it.
  for (const market of LAUNCH_MARKETS) {
    const hosts = sourcesFor(market.id).map((source) => {
      const host = hostOf(source.url);
      // Group by registrable-ish name so binance.com and p2p.binance.com
      // count once.
      return host.split(".").slice(-2).join(".");
    });
    const distinct = new Set(hosts);
    assert.ok(
      distinct.size >= MIN_SOURCES,
      `${market.id} draws from ${distinct.size} independent operator(s) (${[...distinct].join(", ")}); ` +
        `${MIN_SOURCES} are needed for a median to mean anything`,
    );
  }
});

test("every source declares which kind of venue it is", () => {
  // `exchange` is an order book, `p2p` is a peer-to-peer desk. Both are
  // places a trade happens, which is the whole requirement.
  for (const source of SOURCES) {
    assert.ok(
      source.kind === "exchange" || source.kind === "p2p",
      `${source.id} has an unrecognised kind: ${String(source.kind)}`,
    );
  }
});

test("every source url is https", () => {
  // These are read by a server holding an oracle key. A plaintext price feed
  // is a price anybody on the path can choose.
  for (const source of SOURCES) {
    assert.equal(
      new URL(source.url).protocol,
      "https:",
      `${source.id} is not fetched over https`,
    );
  }
});

test("every source is a USDT pair, which is what the interface claims", () => {
  // The user-facing copy in `web/src/lib/denomination.ts` says, in as many
  // words, that every venue quotes USDT and that the headline premium is a
  // street-USDT rate against an official fiat rate. If a fiat-USD source is
  // ever added, that disclosure becomes wrong — so adding one has to break
  // this test and send somebody to rewrite it.
  for (const source of SOURCES) {
    assert.equal(
      source.quotes,
      "USDT",
      `${source.id} quotes ${source.quotes}. The index and its disclosure assume USDT ` +
        "throughout: update web/src/lib/denomination.ts and the premium wording before " +
        "relaxing this.",
    );
  }
});

test("every source declares a denomination at all", () => {
  for (const source of SOURCES) {
    assert.ok(
      source.quotes === "USDT" || source.quotes === "USD",
      `${source.id} has no usable denomination: ${String(source.quotes)}`,
    );
  }
});
