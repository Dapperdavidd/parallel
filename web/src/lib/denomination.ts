/**
 * What "USD" means on these screens, said plainly.
 *
 * Every price Parallel measures comes from a **USDT** pair. Luno quotes
 * `USDTNGN`, Binance P2P is asked for `asset=USDT`, OKX for
 * `baseCurrency=USDT`, CriptoYa's `cripto.usdt` leg. There is no fiat-dollar
 * order book in these corridors deep enough to measure — the dollar people
 * actually buy on the street in Lagos or Buenos Aires is very often a tether.
 *
 * That is a defensible choice and it was not a disclosed one. The interface
 * said "USD", labelled the market `USD/NGN`, and compared the result against a
 * central bank's **fiat** USD rate to produce a headline premium. Three
 * different things were being treated as one, and the difference between them
 * is exactly where a dispute would land if this index ever settled money.
 *
 * So the proxy is named wherever the number is shown. `src/lib/sources.ts`
 * declares the denomination per source and `test/sources.test.ts` fails if a
 * source stops being a USDT pair, which would make this copy wrong.
 */

/** The short form, for a label beside a price. */
export const PROXY_SHORT = "USDT proxy";

/** One sentence, for a tooltip. */
export const PROXY_SENTENCE =
  "Measured in USDT, not fiat dollars: every venue we read quotes a USDT pair, " +
  "because that is the dollar the street actually trades.";

/** The full explanation, for a docs page or a disclosure panel. */
export const PROXY_PARAGRAPHS: readonly string[] = [
  "Every source behind this price quotes tether (USDT), not fiat US dollars. " +
    "That is deliberate: in these corridors there is no fiat-dollar order book " +
    "liquid enough to measure, while the USDT market is where people actually " +
    "buy and sell dollar exposure. When somebody in Lagos says they bought " +
    "dollars at ₦1,440, a USDT trade is very often what happened.",

  "It does mean three effects sit between this number and a fiat dollar. " +
    "USDT can trade at a premium or discount to a dollar — usually a fraction " +
    "of a percent, occasionally much more under stress, which is a depeg. " +
    "Each venue has its own spread between what buyers and sellers will take, " +
    "and we use a mid or a best offer rather than a traded price. And venues " +
    "differ from each other, which is why the index needs at least two of them " +
    "and drops any that sits more than 3% from the median.",

  "The official rate we compare against is a fiat US dollar rate published by " +
    "a central bank. So the premium on these screens is the gap between a " +
    "street USDT rate and an official fiat rate. That gap is real and it is the " +
    "thing this product exists to show, but it is not a pure fiat-to-fiat " +
    "spread, and we will not describe it as one.",
];
