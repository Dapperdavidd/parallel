import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/**
 * The status cell must not speak before the board answers.
 *
 * `MarketView.st` is the listing *tier* — "Live" or "Beta" — and it is known
 * without asking anything. Whether a market is accepting positions is not:
 * that arrives with the first `/api/markets` read. Rendering the tier while
 * waiting meant a paused market announced itself as "Live" for as long as the
 * first glance lasts, which is the same defect the price cell was fixed for.
 *
 * Rendered components are not tested in this suite, so this pins the source:
 * the branch exists, and both call sites pass the flag. Either half missing
 * brings the defect back silently.
 */

const PILL = "src/components/MarketsTable.tsx";
const BOARD = "src/app/app/markets/page.tsx";

test("the status pill has a loading branch before it has an answer", () => {
  const source = readFileSync(PILL, "utf8");
  assert.match(source, /loading\?: boolean/, "StatusPill takes no loading flag");
  assert.match(
    source,
    /if \(loading\) \{/,
    "StatusPill has no loading branch — it will render the tier while waiting",
  );
  // The branch must come before the tier is read, or it never runs.
  assert.ok(
    source.indexOf("if (loading) {") < source.indexOf('m.st === "Live"'),
    "the loading branch must be checked before the tier",
  );
});

test("both boards tell the pill whether they are still waiting", () => {
  for (const file of [PILL, BOARD]) {
    const source = readFileSync(file, "utf8");
    const uses = source.match(/<StatusPill[^>]*\/>/g) ?? [];
    assert.ok(uses.length > 0, `${file} renders no StatusPill`);
    for (const use of uses) {
      assert.match(
        use,
        /loading=\{m\.loading\}/,
        `${file} renders a StatusPill without passing loading: ${use}`,
      );
    }
  }
});
