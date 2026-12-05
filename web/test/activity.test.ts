import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/**
 * The one rule the activity surface must not break.
 *
 * Every figure is `number | null`, and null renders as an em dash rather than
 * a zero. "0 positions opened" is a claim that nothing happened; "we could not
 * count positions" is us not knowing. On a page whose entire argument is that
 * it cannot lie about the system being up, those two must not look the same.
 *
 * Asserted against the files because the alternative is a Supabase client in a
 * unit test, which would test the mock.
 */

const COMPONENT = "src/components/WhatHasRun.tsx";
const DATA = "src/lib/server/data.ts";

test("an uncountable figure renders as a dash, never a zero", () => {
  const src = readFileSync(COMPONENT, "utf8");
  assert.match(
    src,
    /const num = \(n: number \| null\): string =>\s*\(n === null \? "—" : n\.toLocaleString\(\)\)/,
    "the null-to-dash formatter changed; a null figure must not become 0",
  );
  assert.doesNotMatch(
    src,
    /\?\?\s*0\b/,
    "a `?? 0` here would turn an unknown count into the claim that nothing happened",
  );
});

test("every reported figure is nullable in the report type", () => {
  const src = readFileSync(DATA, "utf8");
  const body = src.match(/export interface ActivityReport \{([\s\S]*?)\n\}/);
  assert.ok(body, "ActivityReport is no longer a readable interface");
  const fields = [...body[1]!.matchAll(/^\s{2}(\w+):\s*([^;]+);/gm)].map((m) => [m[1]!, m[2]!]);
  assert.ok(fields.length >= 7, `only found ${fields.length} fields`);
  for (const [name, type] of fields) {
    if (name === "counted") {
      assert.equal(type.trim(), "boolean", "counted says whether anything was counted at all");
      continue;
    }
    assert.match(
      type,
      /\| null$/,
      `${name} is ${type.trim()}. Every figure must be nullable: a failed count is not a zero.`,
    );
  }
});

test("the counts come from tables readiness checks", () => {
  // If activityReport counted a table REQUIRED_TABLES does not know about, the
  // surface could show a dash forever while readiness reported health — the
  // threshold_resolutions failure over again.
  const src = readFileSync(DATA, "utf8");
  const report = src.match(/export async function activityReport[\s\S]*?\n\}/);
  assert.ok(report, "activityReport is no longer readable");
  const counted = new Set(
    [...report[0].matchAll(/countOf\("([a-z_]+)"\)|\.from\("([a-z_]+)"\)/g)].map(
      (m) => m[1] ?? m[2]!,
    ),
  );
  const required = src.match(/REQUIRED_TABLES = \[([\s\S]*?)\] as const;/);
  assert.ok(required);
  const known = new Set([...required[1]!.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]!));
  for (const table of counted) {
    assert.ok(known.has(table), `${table} is counted but not in REQUIRED_TABLES`);
  }
});
