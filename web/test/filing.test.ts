import { test } from "node:test";
import assert from "node:assert/strict";
import { confirmedButUnrecorded, fileConfirmed } from "@/lib/server/filing";

/**
 * The defect these cover, which the audit raised as item 7 and which had no
 * test until now.
 *
 * A transaction can be confirmed on devnet and the row that records it can
 * still fail to write. Two things used to go wrong at that moment:
 *
 *  1. The route answered 500. A caller reads that as "the trade did not
 *     happen" and retries, which opens a **second position** against a
 *     confirmed first one.
 *  2. The quote nonce was spent before the write. So the retry — the sensible
 *     thing to do — was refused as a reused quote, and the trade became
 *     permanently unrecordable through that route.
 *
 * The fix is ordering: write, and only then spend. These assert the ordering
 * directly, because reading the route and agreeing with it is what we did last
 * time.
 */

const context = { event: "test_record_failed", signature: "sig-1", market: "USD/NGN" };

test("a successful write spends the quote and reports it recorded", async () => {
  const calls: string[] = [];
  const filed = await fileConfirmed({
    outcome: { txSignature: "sig-1" },
    record: async () => {
      calls.push("record");
    },
    spend: () => calls.push("spend"),
    failureDetail: "unused",
    context,
  });

  assert.equal(filed.recorded, true);
  assert.deepEqual(filed.outcome, { txSignature: "sig-1" });
  assert.equal(filed.detail, undefined);
  assert.deepEqual(calls, ["record", "spend"], "the write must happen before the spend");
});

test("a failed write does NOT spend the quote, so the retry works", async () => {
  // This is the whole point. Spending here is what made a confirmed trade
  // permanently unrecordable.
  const calls: string[] = [];
  const filed = await fileConfirmed({
    outcome: { txSignature: "sig-1" },
    record: async () => {
      calls.push("record");
      throw new Error("relation \"trades\" does not exist");
    },
    spend: () => calls.push("spend"),
    failureDetail: "Your trade is confirmed on chain.",
    context,
  });

  assert.equal(filed.recorded, false);
  assert.deepEqual(calls, ["record"], "the quote was spent behind a failed write");
});

test("a failed write still returns what happened, not an error", async () => {
  // The caller needs the outcome and the signature: the position is real, and
  // `npm run reconcile -- --write` rebuilds the row from that signature.
  const filed = await fileConfirmed({
    outcome: { txSignature: "sig-1", marketId: "USD/NGN" },
    record: async () => {
      throw new Error("down");
    },
    spend: () => assert.fail("must not spend"),
    failureDetail: "Your trade is confirmed on chain. We could not file it yet.",
    context,
  });

  assert.deepEqual(filed.outcome, { txSignature: "sig-1", marketId: "USD/NGN" });
  assert.match(filed.detail ?? "", /confirmed on chain/);
});

test("a write failure does not propagate as a thrown error", async () => {
  // If it threw, the route's error handler would answer 500 and we would be
  // back to telling the caller the trade did not happen.
  await assert.doesNotReject(
    fileConfirmed({
      outcome: {},
      record: async () => {
        throw new Error("boom");
      },
      spend: () => {},
      failureDetail: "detail",
      context,
    }),
  );
});

test("a non-Error thrown value is still handled", async () => {
  const filed = await fileConfirmed({
    outcome: {},
    record: async () => {
      throw "a string, because drivers do that";
    },
    spend: () => assert.fail("must not spend"),
    failureDetail: "detail",
    context,
  });
  assert.equal(filed.recorded, false);
});

test("the unrecorded response is 202, not 200 and not 500", async () => {
  // 200 would let the client call it filed; 500 would let it call the trade
  // failed. Both have been shipped and both were wrong.
  const response = confirmedButUnrecorded({ recorded: false, detail: "later" });
  assert.equal(response.status, 202);
  assert.equal(response.headers.get("content-type"), "application/json");
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await response.json(), { recorded: false, detail: "later" });
});
