import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { openStore } from "../src/lib/store/index.js";

/**
 * Which backend a deployment is allowed to end up on.
 *
 * The file store is for a machine with no credentials. In production it is
 * the wrong answer, and the dangerous part is that it is a *quiet* wrong
 * answer: the keeper logs healthy passes, writes the index into a container
 * filesystem, and loses it on the next restart, while the web app serves
 * nothing and neither log says why.
 *
 * The web half has refused this since §7.18. The container image sets
 * NODE_ENV=production, so this half has to refuse it too.
 */

const KEYS = ["NODE_ENV", "PARALLEL_ENV", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

test("a developer with no credentials gets the file store", () => {
  const store = openStore();
  assert.match(store.name, /file/i);
});

test("production without a database refuses to start, and says why", () => {
  process.env.NODE_ENV = "production";
  assert.throws(openStore, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /SUPABASE_URL/);
    // The message has to carry the remedy, or it just looks like a crash.
    assert.match(error.message, /PARALLEL_ENV=development/);
    return true;
  });
});

test("PARALLEL_ENV=development is the stated escape hatch", () => {
  // `npm start` sets NODE_ENV=production even for a local build, so there
  // has to be a way to say "this is still my laptop".
  process.env.NODE_ENV = "production";
  process.env.PARALLEL_ENV = "development";
  assert.match(openStore().name, /file/i);
});

test("PARALLEL_ENV=production is enough on its own", () => {
  // A platform that does not set NODE_ENV must still get the strict contract.
  process.env.PARALLEL_ENV = "production";
  assert.throws(openStore, /SUPABASE_URL/);
});

test("production with a database is allowed", () => {
  process.env.NODE_ENV = "production";
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key-for-this-test";
  const store = openStore();
  assert.match(store.name, /supabase/i);
});
