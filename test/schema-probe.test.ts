import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

/**
 * Readiness must know about every table the app actually uses.
 *
 * This has now failed twice the same way. `faucet_claims` was missing from the
 * live database while `/api/ready` reported a healthy deployment, because the
 * probe only touched `index_ticks`. The probe was added to fix that. Then
 * `threshold_resolutions` was added to `schema.sql` for the threshold markets
 * and never added to `REQUIRED_TABLES`, so readiness reported "every table
 * present" until publishing a resolution died with "Could not find the table
 * 'public.threshold_resolutions'".
 *
 * A missing table is silent until somebody walks the one path that needs it,
 * which is the worst possible time to find out. So the list is checked against
 * the queries themselves rather than maintained by hand.
 *
 * Three sources of truth, all read as text because `src/` and `web/` are
 * separate deployables (the convention in `test/threshold-contract.test.ts`):
 * `schema.sql` says what a table *is*, both halves say what is *queried*, and
 * `REQUIRED_TABLES` says what readiness *checks*.
 */

const SCHEMA = "src/lib/store/schema.sql";
const DATA = "web/src/lib/server/data.ts";

/** Every table the schema declares. */
function declaredTables(): Set<string> {
  const sql = readFileSync(SCHEMA, "utf8");
  const found = new Set<string>();
  for (const m of sql.matchAll(/create table if not exists\s+([a-z_]+)/g)) found.add(m[1]!);
  return found;
}

/**
 * Declared tables that some code path queries, in either half.
 *
 * Scoping to declared names is what makes this safe: `.from("…")` also belongs
 * to `Buffer.from` and friends, and intersecting with the schema throws those
 * away without a brittle denylist.
 */
function queriedTables(): Set<string> {
  const declared = declaredTables();
  const hits = execFileSync(
    "grep",
    ["-rhoE", String.raw`\.from\(\s*"[a-z_]+"`, "src", "web/src"],
    { encoding: "utf8" },
  );
  const found = new Set<string>();
  for (const m of hits.matchAll(/"([a-z_]+)"/g)) {
    if (declared.has(m[1]!)) found.add(m[1]!);
  }
  return found;
}

/** Tables the readiness probe checks for. */
function registeredTables(): Set<string> {
  const web = readFileSync(DATA, "utf8");
  const body = web.match(/REQUIRED_TABLES = \[([\s\S]*?)\] as const;/);
  assert.ok(body, "REQUIRED_TABLES is no longer a literal this test can read");
  const found = new Set<string>();
  for (const m of body[1]!.matchAll(/"([a-z_]+)"/g)) found.add(m[1]!);
  return found;
}

test("the parsers find something, so the checks below mean something", () => {
  // Without this, a regex that stops matching makes every assertion vacuous.
  assert.ok(declaredTables().size >= 8, "schema.sql parse found too few tables");
  const queried = queriedTables();
  assert.ok(queried.size >= 6, `only ${queried.size} queried tables found`);
  for (const t of ["index_ticks", "threshold_resolutions", "faucet_claims"]) {
    assert.ok(queried.has(t), `${t} should be detected as queried`);
  }
});

test("every table the app queries is on the readiness list", () => {
  const registered = registeredTables();
  const missing = [...queriedTables()].filter((t) => !registered.has(t)).sort();
  assert.deepEqual(
    missing,
    [],
    `${DATA} does not check ${missing.join(", ")}. Readiness would report ` +
      "“every table present” while the path needing it fails at the " +
      "moment somebody uses it. Add it to REQUIRED_TABLES.",
  );
});

test("the readiness list has nothing the app never queries", () => {
  // A table on the list but never used would make readiness warn about
  // something harmless, which trains people to ignore the warning. `users`
  // and `sources` are declared in schema.sql and deliberately left off.
  const queried = queriedTables();
  const stale = [...registeredTables()].filter((t) => !queried.has(t)).sort();
  assert.deepEqual(stale, [], `REQUIRED_TABLES lists ${stale.join(", ")}, which nothing queries`);
});

test("the readiness list only names real tables", () => {
  const declared = declaredTables();
  const unknown = [...registeredTables()].filter((t) => !declared.has(t)).sort();
  assert.deepEqual(unknown, [], `REQUIRED_TABLES names ${unknown.join(", ")}, not in ${SCHEMA}`);
});
