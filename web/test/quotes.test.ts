import { test } from "node:test";
import assert from "node:assert/strict";
import { QUOTE_TTL_MS, holdQuote, issueQuote, type QuotePayload } from "@/lib/server/quotes";
import { resetSpentNonces, sign } from "@/lib/server/tokens";
import { Rejection } from "@/lib/server/respond";

/**
 * The defects these cover, raised as audit items 6 and 7.
 *
 * A quote puts a clock on a price and carries the server's own arithmetic from
 * the prepare route to the record route. Three things have to hold, and the
 * token tests next door only cover the generic envelope:
 *
 *  1. An expired quote is refused at the moment of filing, so a terminal left
 *     open cannot file at a price from four minutes ago.
 *  2. Opening a quote does **not** spend it. A verification that fails for an
 *     unrelated reason has to leave the caller able to retry.
 *  3. A quote files exactly once.
 */

const payload: QuotePayload = {
  action: "open",
  marketId: "USD/NGN",
  wallet: "11111111111111111111111111111111",
  portfolio: "11111111111111111111111111111112",
  side: "long",
  leverage: 3,
  marginUsdc: 200,
  notionalUsdc: 600,
  sizeQ: "-100000000",
  priceE6: "690608",
};

test("a quote carries the server's arithmetic, not the client's", () => {
  resetSpentNonces();
  const held = holdQuote(issueQuote(payload));
  assert.deepEqual(held.payload, payload);
  // The numbers a row is written from are these, so an edited client value
  // cannot reach the store.
  assert.equal(held.payload.leverage, 3);
  assert.equal(held.payload.sizeQ, "-100000000");
});

test("an expired quote cannot be filed", () => {
  resetSpentNonces();
  // Signed with the quote's own kind so it is a real quote, only an old one.
  const stale = sign("trade-quote", payload, -1);
  assert.throws(
    () => holdQuote(stale),
    (error: unknown) => {
      assert.ok(error instanceof Rejection);
      assert.equal(error.code, "conflict");
      assert.match(error.message, /expired/i);
      return true;
    },
  );
});

test("opening a quote does not spend it", () => {
  // The ordering this protects: verification happens between opening and
  // spending, and a verification failure must not burn the quote.
  resetSpentNonces();
  const token = issueQuote(payload);
  holdQuote(token);
  holdQuote(token);
  // Still spendable after two opens, because neither consumed the nonce.
  assert.doesNotThrow(() => holdQuote(token).spend());
});

test("a quote files exactly once", () => {
  resetSpentNonces();
  const held = holdQuote(issueQuote(payload));
  held.spend();
  assert.throws(
    () => held.spend(),
    (error: unknown) => {
      assert.ok(error instanceof Rejection);
      assert.equal(error.code, "conflict");
      assert.match(error.message, /already been filed/);
      return true;
    },
  );
});

test("two opens of the same quote cannot both file it", () => {
  // Two tabs, or a double submit. The second must lose.
  resetSpentNonces();
  const token = issueQuote(payload);
  holdQuote(token).spend();
  assert.throws(() => holdQuote(token).spend(), Rejection);
});

test("the quote expires before the blockhash it was prepared with", () => {
  // A prepared transaction dies with its blockhash — roughly 60-90 seconds on
  // Solana. The quote has to expire first so the caller is told the price is
  // stale, rather than being handed an opaque chain failure.
  assert.equal(QUOTE_TTL_MS, 75_000);
  assert.ok(QUOTE_TTL_MS < 90_000, "a quote outliving its blockhash reports the wrong error");
});
