/**
 * Measure how independent the price sources actually are.
 *
 *   npm run sources:independence                     # every market
 *   npm run sources:independence -- --market=USD/NGN
 *   npm run sources:independence -- --ticks=500
 *
 * Audit item 23 asks for source independence to be *strengthened*, and the
 * first thing that needs is for it to be measured rather than asserted. The
 * index pauses a market unless two different operators agree, which is a
 * structural check on the configuration. This is the empirical one: given
 * everything we have actually stored, do these venues behave like separate
 * observations of a market, or like one observation arriving twice?
 *
 * What it reports, per market:
 *
 *  - **answer rate** per source, with the errors it failed with. A source
 *    that answers a third of the time is not a second opinion.
 *  - **bias**: each source's median signed deviation from the cross-source
 *    median, in basis points. A persistent offset is fine and expected —
 *    different venues, different fees — but it should be *stated*, because a
 *    median of three sources where one sits 170bp high is not centred where a
 *    reader assumes.
 *  - **agreement**: for each pair, the median absolute difference between
 *    them when both answered.
 *  - **identical readings**: the share of co-observations where two sources
 *    reported *exactly* the same number. Two venues quoting a volatile street
 *    rate to sixteen significant figures do not land on the same value by
 *    chance; it means one is republishing the other, or both are pulling from
 *    the same upstream. This is the check that catches an independence
 *    failure the operator field cannot see, because the two venues really are
 *    different companies.
 *  - **granularity**: how many distinct decimal places a source has ever
 *    used. A feed that only ever reports whole numbers is advertising a price,
 *    not quoting a book.
 *
 * It reads stored ticks and sends nothing. Safe to run against production.
 */

import { openStore, type StoredTick } from "../lib/store/index.js";
import { LAUNCH_MARKETS } from "../lib/markets.js";
import { SOURCES } from "../lib/sources.js";

const GREEN = "\x1b[32m";
const AMBER = "\x1b[33m";
const RED = "\x1b[31m";
const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const OFF = "\x1b[0m";

const args = process.argv.slice(2);
const only = args.find((a) => a.startsWith("--market="))?.slice("--market=".length);
const limit = Number(args.find((a) => a.startsWith("--ticks="))?.slice("--ticks=".length) ?? 400);

/** Operator per source id, from the configuration rather than guessed. */
const OPERATOR = new Map(SOURCES.map((s) => [s.id, s.operator]));
const KIND = new Map(SOURCES.map((s) => [s.id, s.kind]));

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};

/** Decimal places actually used, which is a claim about precision. */
const decimals = (n: number): number => {
  const s = String(n);
  const dot = s.indexOf(".");
  if (dot === -1) return 0;
  return s.length - dot - 1;
};

interface Reading {
  id: string;
  rate: number | null;
  error?: string;
}

/** Pull the per-source readings out of a stored tick, whatever its shape. */
function readingsOf(tick: StoredTick): Reading[] {
  const raw = (tick as unknown as { breakdown?: unknown }).breakdown;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((r) => {
    const row = r as { id?: unknown; rate?: unknown; ok?: unknown; error?: unknown };
    if (typeof row.id !== "string") return [];
    const rate = typeof row.rate === "number" && Number.isFinite(row.rate) ? row.rate : null;
    return [{ id: row.id, rate, ...(typeof row.error === "string" ? { error: row.error } : {}) }];
  });
}

const store = await openStore();
const markets = (only ? [only] : LAUNCH_MARKETS.map((m) => m.id)).filter(Boolean);

console.log(`\n${BOLD}Source independence, measured${OFF}`);
console.log(`${DIM}from up to ${limit} stored measurements per market${OFF}`);

for (const market of markets) {
  const ticks = await store.recentTicks(market, limit).catch(() => [] as StoredTick[]);
  const samples = ticks.map(readingsOf).filter((r) => r.length > 0);

  console.log(`\n${BOLD}${market}${OFF} ${DIM}${samples.length} measurements with a breakdown${OFF}`);
  if (samples.length === 0) {
    console.log(`  ${DIM}nothing stored yet${OFF}`);
    continue;
  }

  const ids = [...new Set(samples.flatMap((s) => s.map((r) => r.id)))].sort();

  // ---------------------------------------------------------- per source --
  console.log(`\n  ${DIM}source        operator   kind      answered   bias    decimals${OFF}`);
  for (const id of ids) {
    const seen = samples.filter((s) => s.some((r) => r.id === id));
    const answered = seen.filter((s) => s.find((r) => r.id === id)?.rate !== null);
    const rate = seen.length === 0 ? 0 : (answered.length / seen.length) * 100;

    // Bias against the median of the *other* sources, so a source cannot
    // flatter itself by being part of its own benchmark.
    const biases: number[] = [];
    const places = new Set<number>();
    for (const s of answered) {
      const mine = s.find((r) => r.id === id)?.rate;
      if (mine === null || mine === undefined) continue;
      places.add(decimals(mine));
      const others = s.filter((r) => r.id !== id && r.rate !== null).map((r) => r.rate!);
      if (others.length === 0) continue;
      const ref = median(others);
      if (ref > 0) biases.push(((mine - ref) / ref) * 10_000);
    }

    const bias = biases.length > 0 ? median(biases) : null;
    const biasText =
      bias === null
        ? "    —"
        : `${bias > 0 ? "+" : ""}${bias.toFixed(0)}bp`.padStart(7);
    const colour = rate >= 90 ? GREEN : rate >= 50 ? AMBER : RED;
    const onlyWhole = places.size > 0 && [...places].every((p) => p === 0);

    console.log(
      `  ${id.padEnd(13)} ${(OPERATOR.get(id) ?? "?").padEnd(10)} ${(KIND.get(id) ?? "?").padEnd(9)} ` +
        `${colour}${rate.toFixed(0).padStart(3)}%${OFF}    ${biasText}   ` +
        `${onlyWhole ? `${AMBER}whole numbers only${OFF}` : `${[...places].sort().join(",")}`}`,
    );

    if (rate < 100) {
      const errors = new Map<string, number>();
      for (const s of seen) {
        const err = s.find((r) => r.id === id)?.error;
        if (err) errors.set(err, (errors.get(err) ?? 0) + 1);
      }
      for (const [err, count] of [...errors].sort((a, b) => b[1] - a[1]).slice(0, 2)) {
        console.log(`  ${DIM}              ${count}x ${err.slice(0, 64)}${OFF}`);
      }
    }
  }

  // ------------------------------------------------------------- pairwise --
  const pairs: {
    a: string;
    b: string;
    n: number;
    diffBp: number;
    identical: number;
    sameOperator: boolean;
  }[] = [];

  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) {
      const a = ids[i]!;
      const b = ids[j]!;
      const diffs: number[] = [];
      let identical = 0;
      let n = 0;
      for (const s of samples) {
        const ra = s.find((r) => r.id === a)?.rate ?? null;
        const rb = s.find((r) => r.id === b)?.rate ?? null;
        if (ra === null || rb === null) continue;
        n += 1;
        if (ra === rb) identical += 1;
        const ref = (ra + rb) / 2;
        if (ref > 0) diffs.push((Math.abs(ra - rb) / ref) * 10_000);
      }
      if (n === 0) continue;
      pairs.push({
        a,
        b,
        n,
        diffBp: median(diffs),
        identical: (identical / n) * 100,
        sameOperator: OPERATOR.get(a) === OPERATOR.get(b),
      });
    }
  }

  if (pairs.length > 0) {
    console.log(`\n  ${DIM}pair                        both answered   median apart   identical${OFF}`);
    for (const p of pairs.sort((x, y) => y.identical - x.identical)) {
      const flag = p.sameOperator
        ? `${RED}same operator${OFF}`
        : p.identical >= 50
          ? `${RED}not independent${OFF}`
          : p.identical >= 10
            ? `${AMBER}suspicious${OFF}`
            : "";
      console.log(
        `  ${`${p.a} / ${p.b}`.padEnd(27)} ${String(p.n).padStart(8)}   ` +
          `${`${p.diffBp.toFixed(0)}bp`.padStart(12)}   ${`${p.identical.toFixed(0)}%`.padStart(8)}  ${flag}`,
      );
    }
  }

  const operators = new Set(ids.map((id) => OPERATOR.get(id) ?? id));
  const independentPairs = pairs.filter((p) => !p.sameOperator && p.identical < 50);
  console.log(
    `\n  ${operators.size} operator(s) configured · ` +
      `${independentPairs.length} of ${pairs.length} pair(s) behave independently`,
  );
}

console.log(
  `\n${DIM}What this cannot measure: depth, executability, or whether an advertised\n` +
    `P2P price would fill. Those need order books these venues do not publish.${OFF}\n`,
);
