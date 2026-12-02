import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyChainPositions,
  hedgeStatuses,
  type HedgeRecord,
} from "../src/lib/server/hedge-status";

/**
 * The defect: the hedge page totalled every record it had ever written and
 * called it current protection, including hedges whose position the user had
 * closed. Somebody who opened and closed a ₦2,000,000 hedge was still being
 * told, weeks later, that ₦2,000,000 of their next payment was covered.
 */

const hedge = (over: Partial<HedgeRecord> = {}): HedgeRecord => ({
  marketId: "USD/NGN",
  txSignature: "open-1",
  createdAt: "2026-11-01T10:00:00.000Z",
  dueDate: "2026-12-31",
  ...over,
});

const close = (ts: string, marketId = "USD/NGN", txSignature = "close-1") => ({
  marketId,
  action: "close",
  ts,
  txSignature,
});

const open = (ts: string, marketId = "USD/NGN") => ({
  marketId,
  action: "open",
  ts,
  txSignature: "other-open",
});

const TODAY = "2026-12-02";

test("a hedge with no close is open", () => {
  const status = hedgeStatuses([hedge()], [], TODAY).get("open-1");
  assert.equal(status?.state, "open");
  assert.equal(status?.closedByTx, null);
});

test("a hedge whose position was closed is closed, and names the close", () => {
  const status = hedgeStatuses([hedge()], [close("2026-11-10T09:00:00.000Z")], TODAY).get("open-1");
  assert.equal(status?.state, "closed");
  assert.equal(status?.closedByTx, "close-1");
  // A closed hedge is never overdue: there is nothing left to settle.
  assert.equal(status?.overdue, false);
});

test("a close that predates the hedge does not close it", () => {
  // Closing an older position does not retire a hedge opened afterwards.
  const status = hedgeStatuses(
    [hedge({ createdAt: "2026-11-20T10:00:00.000Z" })],
    [close("2026-11-10T09:00:00.000Z")],
    TODAY,
  ).get("open-1");
  assert.equal(status?.state, "open");
});

test("a close on another market does not close this one", () => {
  const status = hedgeStatuses([hedge()], [close("2026-11-10T09:00:00.000Z", "USD/KES")], TODAY).get(
    "open-1",
  );
  assert.equal(status?.state, "open");
});

test("opens are not closes", () => {
  const status = hedgeStatuses([hedge()], [open("2026-11-10T09:00:00.000Z")], TODAY).get("open-1");
  assert.equal(status?.state, "open");
});

test("one close retires one hedge, oldest first", () => {
  // Two hedges, one close. Exactly one must stop counting as protection, and
  // it has to be the same one every time the page loads.
  const statuses = hedgeStatuses(
    [
      hedge({ txSignature: "newer", createdAt: "2026-11-15T10:00:00.000Z" }),
      hedge({ txSignature: "older", createdAt: "2026-11-01T10:00:00.000Z" }),
    ],
    [close("2026-11-20T09:00:00.000Z")],
    TODAY,
  );
  assert.equal(statuses.get("older")?.state, "closed");
  assert.equal(statuses.get("newer")?.state, "open");
});

test("two closes retire two hedges", () => {
  const statuses = hedgeStatuses(
    [
      hedge({ txSignature: "a", createdAt: "2026-11-01T10:00:00.000Z" }),
      hedge({ txSignature: "b", createdAt: "2026-11-05T10:00:00.000Z" }),
    ],
    [
      close("2026-11-10T09:00:00.000Z", "USD/NGN", "c1"),
      close("2026-11-11T09:00:00.000Z", "USD/NGN", "c2"),
    ],
    TODAY,
  );
  assert.equal(statuses.get("a")?.state, "closed");
  assert.equal(statuses.get("b")?.state, "closed");
});

test("a hedge past its date is flagged overdue while it is still open", () => {
  const status = hedgeStatuses([hedge({ dueDate: "2026-11-30" })], [], TODAY).get("open-1");
  assert.equal(status?.state, "open");
  assert.equal(status?.overdue, true);
});

test("a hedge due today is not overdue", () => {
  // String comparison on YYYY-MM-DD, so no timezone can make this fire early.
  const status = hedgeStatuses([hedge({ dueDate: TODAY })], [], TODAY).get("open-1");
  assert.equal(status?.overdue, false);
});

test("the chain closes a hedge whose close never reached the store", () => {
  // The exact gap the records cannot see: position gone, no close row.
  const records = [hedge()];
  const fromRecords = hedgeStatuses(records, [], TODAY);
  assert.equal(fromRecords.get("open-1")?.state, "open");

  const withChain = applyChainPositions(fromRecords, records, new Set<string>());
  assert.equal(withChain.get("open-1")?.state, "closed");
});

test("the chain leaves a hedge open when the position is still there", () => {
  const records = [hedge()];
  const withChain = applyChainPositions(
    hedgeStatuses(records, [], TODAY),
    records,
    new Set(["USD/NGN"]),
  );
  assert.equal(withChain.get("open-1")?.state, "open");
});

test("a failed chain read changes nothing rather than closing everything", () => {
  // null means "we could not look", which must not read as "no positions".
  const records = [hedge()];
  const withChain = applyChainPositions(hedgeStatuses(records, [], TODAY), records, null);
  assert.equal(withChain.get("open-1")?.state, "open");
});

test("the chain can never reopen a hedge the records closed", () => {
  // Otherwise a client could resurrect coverage by claiming a position.
  const records = [hedge()];
  const closed = hedgeStatuses(records, [close("2026-11-10T09:00:00.000Z")], TODAY);
  const withChain = applyChainPositions(closed, records, new Set(["USD/NGN"]));
  assert.equal(withChain.get("open-1")?.state, "closed");
});
