import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Connection, PublicKey } from "@solana/web3.js";
import { readAccount, readBlockhash, tryChain } from "../src/lib/server/chain-read";

/**
 * A dropped devnet read is devnet's problem, and must be reported as one.
 *
 * `getAccountInfo` and `getLatestBlockhash` throw `TypeError: fetch failed`
 * when the node is slow or unreachable. That throw used to escape the trade
 * routes, so the trader was told "Something failed on our side" with a
 * reference to quote — a 500, which claims this application is broken and
 * invites a bug report for somebody else's packet loss. Each of those routes
 * already had a truthful 503 path for an unreadable account.
 */

const key = {} as PublicKey;

test("a read that throws is a null, not an exception the route has to catch", async () => {
  const conn = {
    getAccountInfo: async () => {
      throw new TypeError("fetch failed");
    },
    getLatestBlockhash: async () => {
      throw new TypeError("fetch failed");
    },
  } as unknown as Connection;
  assert.equal(await readAccount(conn, key), null);
  assert.equal(await readBlockhash(conn), null);
});

test("a successful read is passed through untouched", async () => {
  const account = { data: Buffer.from([1, 2, 3]), lamports: 7 };
  const conn = {
    getAccountInfo: async () => account,
    getLatestBlockhash: async () => ({ blockhash: "HASH", lastValidBlockHeight: 9 }),
  } as unknown as Connection;
  assert.equal(await readAccount(conn, key), account);
  assert.equal(await readBlockhash(conn), "HASH");
});

test("an account that genuinely does not exist is still null", async () => {
  const conn = { getAccountInfo: async () => null } as unknown as Connection;
  assert.equal(await readAccount(conn, key), null);
});

/**
 * Pinned as source text: the point of the helpers is that the routes use them
 * everywhere they read, and a single raw read left behind is the one that will
 * throw on the night it matters.
 */
test("the trade routes read through the helpers, never raw", () => {
  for (const path of [
    "src/app/api/trade/quote/route.ts",
    "src/app/api/trade/prepare/route.ts",
    "src/app/api/trade/close/prepare/route.ts",
  ]) {
    const source = readFileSync(path, "utf8");
    assert.doesNotMatch(
      source,
      /conn\.getAccountInfo\(/,
      `${path} still reads an account without a path for a dropped request`,
    );
    assert.doesNotMatch(
      source,
      /conn\.getLatestBlockhash\(/,
      `${path} still takes a blockhash without a path for a dropped request`,
    );
  }
});

test("a missing blockhash refuses the trade rather than signing without one", () => {
  for (const path of [
    "src/app/api/trade/prepare/route.ts",
    "src/app/api/trade/close/prepare/route.ts",
  ]) {
    const source = readFileSync(path, "utf8");
    assert.match(
      source,
      /if \(!blockhash\)[\s\S]{0,120}reject\(\s*"unavailable"/,
      `${path} must refuse before it builds a transaction it cannot land`,
    );
  }
});

test("a batched read is all-or-nothing: one dropped leg is a null, not a partial answer", async () => {
  const both = await tryChain(() => Promise.all([Promise.resolve(1), Promise.resolve(2)]));
  assert.deepEqual(both, [1, 2]);
  const dropped = await tryChain(() =>
    Promise.all([Promise.resolve(1), Promise.reject(new TypeError("fetch failed"))]),
  );
  assert.equal(dropped, null, "half a read must not be served as a whole one");
});

/**
 * The routes that read a wallet's own state. A 500 here tells somebody their
 * money is in a broken system; the truth is usually that one RPC call was
 * dropped. `/api/portfolio` was measured doing exactly that, 53 s then a 500.
 */
test("the wallet-facing read routes answer unavailable, not internal error", () => {
  for (const path of [
    "src/app/api/portfolio/route.ts",
    "src/app/api/faucet/route.ts",
    "src/app/api/vaults/route.ts",
  ]) {
    const source = readFileSync(path, "utf8");
    assert.match(source, /tryChain\(/, `${path} still lets a dropped read escape as a 500`);
    assert.match(
      source,
      /reject\(\s*"unavailable"[\s\S]{0,120}Devnet did not answer/,
      `${path} must say devnet did not answer, not that we broke`,
    );
  }
});

test("the faucet refuses before it mints, never after", () => {
  const source = readFileSync("src/app/api/faucet/route.ts", "utf8");
  const guard = source.indexOf("Devnet did not answer");
  const mint = source.search(/(await\s+)?(mintTo|sendAndConfirmTransaction|sendRawTransaction)\(/);
  assert.ok(guard > 0, "no guard at all");
  assert.ok(mint === -1 || guard < mint, "the guard must come before anything is sent");
});
