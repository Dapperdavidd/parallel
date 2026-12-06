import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readSource, SOURCES, sourcesFor } from "../src/lib/sources.js";
import { LAUNCH_MARKETS } from "../src/lib/markets.js";
import { MIN_OPERATORS, MIN_SOURCES } from "../src/lib/index-math.js";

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

/**
 * Independence, as configured rather than as hoped.
 *
 * `USD/BRL` shipped with Binance spot and Binance P2P as its only sources: two
 * feeds, one company, and a pause message promising traders "independent price
 * sources". `computeIndex` now refuses to publish a median over fewer than
 * `MIN_OPERATORS` operators, which is the right behaviour at runtime — but a
 * market configured that way would simply be dark forever, and nothing would
 * say why until somebody read the logs. These fail at build time instead.
 */

test("every market can reach at least two independent operators", () => {
  const markets = new Set(SOURCES.map((s) => s.market));
  for (const market of markets) {
    const operators = new Set(
      SOURCES.filter((s) => s.market === market).map((s) => s.operator),
    );
    assert.ok(
      operators.size >= MIN_OPERATORS,
      `${market} has ${operators.size} operator(s) (${[...operators].join(", ")}). ` +
        `It can never publish a price: computeIndex needs ${MIN_OPERATORS}. ` +
        "Add a venue run by somebody else, or take the market out of the board.",
    );
  }
});

test("every source declares who runs it", () => {
  for (const source of SOURCES) {
    assert.ok(
      typeof source.operator === "string" && source.operator.length > 0,
      `${source.id} has no operator, so it cannot be counted for independence`,
    );
  }
});

test("Binance spot and Binance P2P are known to be the same operator", () => {
  // The specific pair that caused this. If somebody splits them apart, the
  // operator rule stops meaning anything.
  const binance = SOURCES.filter((s) => s.id === "binance_spot" || s.id === "binance_p2p");
  assert.ok(binance.length > 0, "neither Binance feed is configured any more");
  for (const source of binance) {
    assert.equal(source.operator, "binance", `${source.id} must be attributed to binance`);
  }
});

test("a market resting entirely on P2P boards is declared, not discovered", () => {
  /**
   * These four have two operators but both are advertisement boards, where a
   * price is what somebody is asking rather than what anybody traded. That is
   * a weaker claim than an order book and the audit asks for it to be said out
   * loud, so the list is pinned here: adding to it should be a deliberate act
   * with a disclosure to match, not a side effect of adding a source.
   */
  const indicativeOnly = [...new Set(SOURCES.map((s) => s.market))].filter((market) =>
    SOURCES.filter((s) => s.market === market).every((s) => s.kind === "p2p"),
  );
  assert.deepEqual(indicativeOnly.sort(), ["USD/EGP", "USD/GHS", "USD/KES", "USD/PKR"]);
});

/**
 * The web app's copy of the venue kinds.
 *
 * `src/` and `web/` are separate deployables and must not import each other,
 * so `web/src/lib/server/venues.ts` repeats the `kind` of every source in
 * order to tell a reader when a median rests only on advertisement boards.
 * A source added here and not classified there would be silently excluded
 * from that disclosure, which is the failure the disclosure exists to prevent
 * — so the duplication is pinned rather than trusted.
 */

test("the web app classifies every source this side declares", () => {
  const web = readFileSync("web/src/lib/server/venues.ts", "utf8");
  const body = web.match(/VENUE_KINDS: Record<string, VenueKind> = \{([\s\S]*?)\n\};/);
  assert.ok(body, "VENUE_KINDS is no longer a literal this test can read");

  const mapped = new Map<string, string>();
  for (const line of body[1]!.split("\n")) {
    const entry = line.match(/^\s*(\w+):\s*"(exchange|p2p)",/);
    if (entry) mapped.set(entry[1]!, entry[2]!);
  }

  for (const source of SOURCES) {
    assert.equal(
      mapped.get(source.id),
      source.kind,
      `web/src/lib/server/venues.ts classifies ${source.id} as ` +
        `${mapped.get(source.id) ?? "nothing"}, but it is a ${source.kind} here. ` +
        "An unclassified source is left out of the advertisement-board disclosure.",
    );
  }

  // The other direction: a venue removed here but left there would keep a
  // stale classification alive for an id that can never arrive.
  const live = new Set(SOURCES.map((s) => s.id));
  for (const id of mapped.keys()) {
    assert.ok(live.has(id), `${id} is classified in the web app but no longer a source here`);
  }
});

/**
 * The one venue that is posted to rather than fetched.
 *
 * Bybit's P2P board has no GET form, so `SourceDef` carries an optional body
 * and `readSource` hands it to `fetchJson`. The risk in that plumbing is
 * silent: a body that never reaches the request produces a GET, which this
 * endpoint answers with a connection failure rather than an error anybody
 * would read as "the body was dropped". So the shape is pinned here, and the
 * parse is exercised against a recorded response.
 */
test("the posted source carries a body and every other source does not", () => {
  const posted = SOURCES.filter((s) => s.post !== undefined);
  assert.ok(posted.length > 0, "the bybit board should be configured somewhere");
  for (const s of posted) {
    assert.equal(s.id, "bybit_p2p", `${s.id} posts a body — is that deliberate?`);
    const body = s.post as Record<string, unknown>;
    assert.equal(body.tokenId, "USDT", "the board must be asked for the USDT pair");
    assert.equal(body.side, "1", "side 1 is the sell-ads list, the side a buyer pays");
    assert.equal(
      typeof body.currencyId,
      "string",
      "the currency has to travel in the body, not the url",
    );
  }
  for (const s of SOURCES) {
    if (s.id !== "bybit_p2p") {
      assert.equal(s.post, undefined, `${s.id} (${s.market}) should be a plain GET`);
    }
  }
});

test("the posted source reads the cheapest advertisement", () => {
  const bybit = SOURCES.find((s) => s.id === "bybit_p2p");
  assert.ok(bybit, "no bybit source configured");
  // Trimmed from a real response on 2026-12-06, out of order on purpose.
  const recorded = {
    result: {
      items: [
        { price: "12.49", id: "a" },
        { price: "12.47", id: "b" },
        { price: "12.50", id: "c" },
      ],
    },
  };
  assert.equal(bybit.parse(recorded), 12.47);
  assert.throws(() => bybit.parse({ result: { items: [] } }), /empty P2P board/);
  assert.throws(() => bybit.parse({ result: {} }), /not an array/);
  assert.throws(() => bybit.parse({}), /not an object/);
});

test("a source with a body is actually POSTed, with the body", async () => {
  // The shape tests above pin the definition; this one pins the plumbing,
  // which is the part that can be removed without any test noticing. A local
  // server records what arrived.
  const seen: { method?: string; body: string; contentType?: string }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({
        method: req.method,
        body,
        contentType: req.headers["content-type"],
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ result: { items: [{ price: "7.5" }] } }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;

  try {
    const bybit = SOURCES.find((s) => s.id === "bybit_p2p")!;
    const reading = await readSource(
      { ...bybit, url: `http://127.0.0.1:${port}/board` },
      { retries: 0 },
    );
    assert.equal(reading.ok, true, reading.error);
    assert.equal(reading.rate, 7.5);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.method, "POST", "the body never made it into the request");
    assert.equal(seen[0]!.contentType, "application/json");
    assert.deepEqual(JSON.parse(seen[0]!.body), bybit.post);

    // And the ordinary case is still a GET with no body at all.
    const plain = SOURCES.find((s) => s.id === "binance_spot")!;
    await readSource({ ...plain, url: `http://127.0.0.1:${port}/plain` }, { retries: 0 });
    assert.equal(seen[1]!.method, "GET");
    assert.equal(seen[1]!.body, "");
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
});
