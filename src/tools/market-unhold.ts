/**
 * Unwind the test position a replacement was built holding.
 *
 *   npm run market:unhold -- --market=USD/ZAR            # one market
 *   npm run market:unhold -- --all --except=USD/NGN      # all but one
 *   npm run market:unhold -- --all --except=USD/NGN --dry-run
 *
 * **Why this exists.** `market:replace --hold` leaves the acceptance test's
 * position open so the asset carries exposure, because the keeper only settles
 * an exposed asset and an unsettled one breaks on its first real trade. That
 * reasoning is sound for *one* market and wrong for thirteen.
 *
 * Measured on 4 December, with all thirteen holding a position: a keeper pass
 * advanced `current_slot` by 979 and `slot_last` by 20. The oracle push lifts
 * `current_slot` toward the wall clock once per pass per market, while the
 * catch-up cranks are shared across every exposed market and devnet
 * confirmations were taking 20 to 50 seconds. So each market received about two
 * effective cranks instead of the 64 budgeted, and every gap grew by ~980 a
 * pass until all thirteen refused opening trades.
 *
 * With a single exposed market the same keeper held that market at a gap of
 * zero for twenty minutes, tracking the wall clock within one pass. The
 * constraint is keeper throughput, not the idea of holding.
 *
 * So: hold the market being demonstrated, and let the rest go flat. A flat
 * market is not *healthy* — it accrues latent staleness and its first trade
 * arms the gate — but it is honestly broken rather than consuming the
 * settlement budget that keeps the live one working. See DECISIONS.md §7.43.
 *
 * It sends one trade per market, between the two portfolios the build
 * recorded, in the opposite direction and the same size. Closing is
 * risk-reducing, so the engine allows it even while the market is loss-stale —
 * which is the whole reason a stuck market can always be unwound.
 */

import { PublicKey } from "@solana/web3.js";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { assetEngineOffset, ixTradeNoCpi } from "../lib/percolator.js";
import { getConnection, loadOrCreateWallet, send } from "../lib/solana.js";
import { loadRegistry } from "../lib/registry.js";
import { parseAsset, parseMarketGroup } from "../vendor/percolator-v16/index.js";

const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const AMBER = "\x1b[33m";
const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const OFF = "\x1b[0m";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const all = args.includes("--all");
const one = args.find((a) => a.startsWith("--market="))?.slice("--market=".length);
const except = (args.find((a) => a.startsWith("--except="))?.slice("--except=".length) ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

if (!all && !one) throw new Error("pass --market=USD/ZAR or --all [--except=USD/NGN]");

interface Held {
  id: string;
  market: string;
  initialPriceE6: string;
  held?: { portfolios: string[]; sizeQ: string };
}

const conn = getConnection();
const admin = loadOrCreateWallet("oracle-authority");
const registry = loadRegistry();
if (!registry) throw new Error("market-registry.json is missing");

const wanted = all
  ? registry.markets.map((m) => m.id).filter((id) => !except.includes(id))
  : [one!];

console.log(`\n${BOLD}Unwinding held test positions${OFF}`);
if (except.length > 0) console.log(`${DIM}keeping a position on ${except.join(", ")}${OFF}`);
console.log();

let unwound = 0;
let skipped = 0;
let failed = 0;

for (const id of wanted) {
  const path = `out/replacement-${id.replace("/", "-")}.json`;
  if (!existsSync(path)) {
    console.log(`  ${DIM}${id.padEnd(9)} no build artifact — nothing recorded to unwind${OFF}`);
    skipped += 1;
    continue;
  }

  const built = JSON.parse(readFileSync(path, "utf8")) as Held;
  if (!built.held) {
    console.log(`  ${DIM}${id.padEnd(9)} was not built with --hold${OFF}`);
    skipped += 1;
    continue;
  }

  const entry = registry.markets.find((m) => m.id === id);
  if (!entry || entry.market !== built.market) {
    console.log(
      `  ${AMBER}${id.padEnd(9)} the registry no longer points at the market this artifact holds${OFF}`,
    );
    skipped += 1;
    continue;
  }

  const market = new PublicKey(built.market);
  const [a, b] = built.held.portfolios as [string, string];

  // Read the exposure before, so the report is a measurement rather than an
  // assumption that the trade did what it was asked to.
  const before = await conn.getAccountInfo(market, "confirmed");
  if (!before) {
    console.log(`  ${AMBER}${id.padEnd(9)} market unreadable${OFF}`);
    skipped += 1;
    continue;
  }
  const assetBefore = parseAsset(before.data, assetEngineOffset(entry.assetIndex), entry.assetIndex);
  const groupBefore = parseMarketGroup(before.data);
  const exposedBefore = assetBefore.oiEffLongQ > 0n || assetBefore.oiEffShortQ > 0n;

  if (!exposedBefore) {
    console.log(`  ${GREEN}${id.padEnd(9)} already flat${OFF}`);
    skipped += 1;
    continue;
  }

  if (dryRun) {
    console.log(
      `  ${DIM}${id.padEnd(9)} would close ${built.held.sizeQ} between ${a.slice(0, 8)} and ${b.slice(0, 8)}` +
        ` · gap ${groupBefore.currentSlot - assetBefore.slotLast}${OFF}`,
    );
    continue;
  }

  try {
    const sig = await send(
      conn,
      [admin],
      [
        ixTradeNoCpi(admin.publicKey, admin.publicKey, market, new PublicKey(a), new PublicKey(b), {
          assetIndex: entry.assetIndex,
          // The opposite of what the build opened.
          sizeQ: -BigInt(built.held.sizeQ),
          execPrice: BigInt(built.initialPriceE6),
          feeBps: 0n,
        }),
      ],
      { label: `unhold ${id}` },
    );

    const after = await conn.getAccountInfo(market, "confirmed");
    const assetAfter = parseAsset(after!.data, assetEngineOffset(entry.assetIndex), entry.assetIndex);
    const flat = assetAfter.oiEffLongQ === 0n && assetAfter.oiEffShortQ === 0n;
    console.log(
      `  ${flat ? GREEN : AMBER}${id.padEnd(9)} ${flat ? "flat" : "still exposed"}${OFF} ` +
        `${DIM}${String(sig).slice(0, 12)}${OFF}`,
    );

    if (flat) {
      // Record it, so the artifact stops claiming a position that is gone.
      delete built.held;
      writeFileSync(path, `${JSON.stringify(built, null, 2)}\n`);
      unwound += 1;
    } else {
      failed += 1;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(`  ${RED}${id.padEnd(9)} ${(message.split("\n")[0] ?? message).slice(0, 70)}${OFF}`);
    failed += 1;
  }
}

console.log(
  `\n  ${unwound} unwound · ${skipped} skipped · ${failed === 0 ? `${GREEN}0 failed${OFF}` : `${RED}${failed} failed${OFF}`}\n`,
);
if (!dryRun && unwound > 0) {
  console.log(
    `${DIM}The markets left flat will accrue latent staleness and their first trade\n` +
      `will open a gap the size of it. That is the known limitation in DECEMBER.md;\n` +
      `run ${BOLD}npm run crank:recover${OFF}${DIM} on a market before demonstrating it.${OFF}\n`,
  );
}
process.exit(failed === 0 ? 0 : 1);
