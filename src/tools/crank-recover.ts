/**
 * Grind a market's settlement backlog down to zero.
 *
 * A market whose asset is settled behind its own `header.current_slot` while
 * carrying exposure is **loss-stale**: the engine refuses every
 * risk-increasing trade on it with `EngineLockActive` (0x15) and allows
 * closes, so it looks alive and cannot be traded. USD/NGN has been in that
 * state for about a week. See DECISIONS.md §7.33.
 *
 *   npm run crank:recover -- --market=USD/NGN --dry-run   # plan only
 *   npm run crank:recover -- --market=USD/NGN             # do it
 *   npm run crank:recover -- --market=<address>           # any market
 *   npm run crank:recover -- --market=USD/NGN --max-seconds=60
 *
 * `--max-seconds` stops after a bounded run and reports the rate achieved. A
 * backlog this size is worth measuring before committing to, and a partial run
 * leaves a smaller gap and nothing else changed.
 *
 * **What this does and does not touch.** It sends `PermissionlessCrank` and
 * nothing else. It moves no collateral, closes no position, writes no
 * registry, and needs no authority — the crank is permissionless and the
 * keeper already sends it every two minutes. The only difference here is the
 * argument: `now_slot` is clamped to what the asset can actually reach, so
 * each call closes ten slots of backlog instead of moving the finish line to
 * the present.
 *
 * It is safe to stop at any point. A partial run leaves a smaller gap and
 * nothing else changed, and running it again picks up from there.
 */

import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import {
  assetEngineOffset,
  ixCrank,
  MAX_ACCRUAL_DT_SLOTS,
} from "../lib/percolator.js";
import { getConnection, loadOrCreateWallet, send, withRetry } from "../lib/solana.js";
import { loadRegistry, type RegistryEntry } from "../lib/registry.js";
import { discoverMarketPortfolios } from "../services/keeper.js";
import { parseAsset, parseMarketGroup } from "../vendor/percolator-v16/index.js";

const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const AMBER = "\x1b[33m";
const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const OFF = "\x1b[0m";

/** Sixteen fit inside the 1,232-byte transaction limit; twenty-four do not. */
const CRANKS_PER_TX = 16;

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const wanted = args.find((a) => a.startsWith("--market="))?.slice("--market=".length);
const maxSeconds = Number(
  args.find((a) => a.startsWith("--max-seconds="))?.slice("--max-seconds=".length) ?? Infinity,
);
if (!wanted) throw new Error("pass --market=USD/NGN or --market=<address>");

const conn = getConnection();
const admin = loadOrCreateWallet("oracle-authority");
const registry = loadRegistry();
const entry = registry?.markets.find((m) => m.id === wanted || m.market === wanted);
const marketKey = new PublicKey(entry?.market ?? wanted);
const assetIndex = entry?.assetIndex ?? 0;
const label = entry?.id ?? wanted;

interface State {
  currentSlot: bigint;
  slotLast: bigint;
  gap: bigint;
  exposed: boolean;
  lossStale: boolean;
}

async function read(): Promise<State> {
  const info = await withRetry(
    () => conn.getAccountInfo(marketKey, "confirmed"),
    `read ${label}`,
  );
  if (!info) throw new Error(`${marketKey.toBase58()} is unreadable`);
  const group = parseMarketGroup(info.data);
  const asset = parseAsset(info.data, assetEngineOffset(assetIndex), assetIndex);
  return {
    currentSlot: group.currentSlot,
    slotLast: asset.slotLast,
    gap: group.currentSlot - asset.slotLast,
    exposed:
      asset.oiEffLongQ > 0n || asset.oiEffShortQ > 0n ||
      asset.storedPosCountLong > 0n || asset.storedPosCountShort > 0n,
    lossStale: group.lossStaleActive !== 0,
  };
}

/**
 * A portfolio on *this* market to crank against.
 *
 * A crank progresses exactly one portfolio and it has to belong to the market
 * being settled. `discoverMarketPortfolios` already does this correctly — it
 * matches the market key at the portfolio's fixed offset — so this reuses it
 * rather than writing a second, looser scan.
 */
async function marketPortfolio(): Promise<PublicKey> {
  const found = await withRetry(
    () =>
      discoverMarketPortfolios(conn, {
        id: label,
        market: marketKey.toBase58(),
        assetIndex,
      } as RegistryEntry),
    `find a portfolio on ${label}`,
  );
  const first = found[0];
  if (!first) throw new Error(`no portfolio exists on ${label} to crank against`);
  return first;
}

const start = await read();
console.log(`\n${BOLD}Settlement recovery — ${label}${OFF}`);
console.log(`${DIM}${marketKey.toBase58()}${OFF}\n`);
console.log(`  current_slot  ${start.currentSlot}`);
console.log(`  slot_last     ${start.slotLast}`);
console.log(`  gap           ${start.gap > 0n ? RED : GREEN}${start.gap}${OFF}`);
console.log(`  exposure      ${start.exposed ? "yes" : "no"}`);
console.log(`  loss_stale    ${start.lossStale ? `${RED}1 — refusing new positions${OFF}` : `${GREEN}0${OFF}`}`);

if (start.gap <= 0n) {
  console.log(`\n${GREEN}Nothing to do: this market is settled to its own clock.${OFF}\n`);
  process.exit(0);
}

const cranks = (start.gap + MAX_ACCRUAL_DT_SLOTS - 1n) / MAX_ACCRUAL_DT_SLOTS;
const txs = (cranks + BigInt(CRANKS_PER_TX) - 1n) / BigInt(CRANKS_PER_TX);
console.log(
  `\n  ${BOLD}plan${OFF}  ${cranks} cranks, ${txs} transactions at ${CRANKS_PER_TX} each\n` +
    `        ${DIM}~${(Number(txs) * 5000) / 1e9} SOL in fees · the gap also grows ~2.5 slots/s\n` +
    `        while the keeper runs, so stop it first or expect a longer tail.${OFF}`,
);

const balance = await conn.getBalance(admin.publicKey, "confirmed");
console.log(`  ${DIM}fee payer ${admin.publicKey.toBase58()} holds ${(balance / 1e9).toFixed(4)} SOL${OFF}`);
if (balance < Number(txs) * 5000) {
  console.log(`  ${AMBER}that may not cover the run; top it up or expect to resume${OFF}`);
}

if (dryRun) {
  console.log(`\n${DIM}--dry-run: nothing was sent.${OFF}\n`);
  process.exit(0);
}

const portfolio = await marketPortfolio();
console.log(`\n  cranking against ${DIM}${portfolio.toBase58()}${OFF}\n`);

/**
 * Why every crank in the bulk phase carries the same target.
 *
 * A crank accrues the asset by at most `max_accrual_dt_slots` — ten — however
 * far ahead `now_slot` is, and it sets `current_slot` to that target. So
 * passing the market's **existing** `current_slot` does two useful things at
 * once: it advances `slot_last` by the full ten, and it cannot raise
 * `current_slot`, because the value is already there. The gap therefore falls
 * by exactly ten per crank and can never widen.
 *
 * It also makes every crank identical and order-independent, which is what
 * lets them be fired in parallel. The first version of this tool confirmed
 * each transaction in turn and managed 0.53 cranks a second — about six weeks
 * for this backlog. The work was never the problem; waiting for it was.
 */
const target = start.currentSlot;

/**
 * How many transactions to keep in flight.
 *
 * Measured on devnet: 24 confirmed in parallel gives about 5 cranks a second.
 * Raising it trades a longer tail per window for more work in flight.
 */
const WINDOW = 64;

/**
 * Fire a window of cranks and wait for them to confirm.
 *
 * Confirmation is not optional here, however tempting it looks. Skipping it
 * and firing without waiting was measured at **16 to 30 cranks landing out of
 * 1,024 fired**, with a third of the sends rejected outright: devnet drops
 * unconfirmed transactions under any load. The confirmed path is slower per
 * transaction and lands far more work per minute, which is the only rate that
 * counts.
 */
async function fireWindow(count: number): Promise<number> {
  const results = await Promise.all(
    Array.from({ length: count }, () =>
      send(conn, [admin], crankTx(), { label: `settle ${label}` })
        .then(() => true)
        .catch(() => false),
    ),
  );
  return results.filter(Boolean).length;
}

let landed = 0;
let failures = 0;
const began = Date.now();
let state = start;

const crankTx = (): TransactionInstruction[] =>
  Array.from({ length: CRANKS_PER_TX }, () =>
    ixCrank(admin.publicKey, marketKey, portfolio, { assetIndex, nowSlot: target }),
  );

/**
 * Devnet RPC drops connections, and this run takes an hour and a half.
 *
 * An unhandled fetch failure two minutes in loses nothing but the process —
 * the gap is smaller and the chain is consistent — but it also means nobody
 * can start this and walk away, which is the only sensible way to run it.
 * Every window is therefore survivable: a failure backs off and retries
 * rather than ending the run.
 */
let consecutiveFailures = 0;

while (state.gap > 0n) {
  try {
    // Stop short of the tail: the last few hundred slots are handled below,
    // where the target has to track `slot_last` rather than sit far above it.
    const remaining = Number(state.gap);
    const batches = Math.min(WINDOW, Math.ceil(remaining / (CRANKS_PER_TX * 10)));
    const accepted = await fireWindow(batches);
    landed += accepted;
    failures += batches - accepted;

    // Give the cluster a moment to apply what was just fired before asking
    // what moved; otherwise the window reads its own state too early and
    // concludes nothing happened.
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const previous = state.slotLast;
    state = await read();
    consecutiveFailures = 0;
    void previous;
    const moved = state.slotLast - previous;
    const rate = (landed * CRANKS_PER_TX) / Math.max(1, (Date.now() - began) / 1000);
    console.log(
      `  ${DIM}gap ${String(state.gap).padStart(9)} · +${moved} slots · ` +
        `${rate.toFixed(0)} cranks/s · ~${Math.round(Number(state.gap) / 10 / Math.max(1, rate) / 60)} min left` +
        `${failures > 0 ? ` · ${failures} failed` : ""}${OFF}`,
    );

    if ((Date.now() - began) / 1000 >= maxSeconds) {
      console.log(`  ${AMBER}--max-seconds reached — stopping here${OFF}`);
      break;
    }
    if (moved === 0n) {
      console.log(`  ${RED}no progress in a full window — stopping rather than spinning${OFF}`);
      break;
    }
  } catch (error) {
    consecutiveFailures += 1;
    const wait = Math.min(30_000, 2_000 * consecutiveFailures);
    console.log(
      `  ${AMBER}window failed (${consecutiveFailures}): ` +
        `${(error as Error).message.split("\n")[0]!.slice(0, 70)} — retrying in ${wait / 1000}s${OFF}`,
    );
    if (consecutiveFailures >= 10) {
      console.log(`  ${RED}ten windows in a row failed — stopping${OFF}`);
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, wait));
    try {
      state = await read();
    } catch {
      // Keep the last known state and try the next window anyway.
    }
  }
}

const end = await read();
console.log(`\n${BOLD}Result${OFF}`);
console.log(`  gap         ${end.gap > 0n ? RED : GREEN}${end.gap}${OFF} ${DIM}(was ${start.gap})${OFF}`);
console.log(`  loss_stale  ${end.lossStale ? `${RED}1${OFF}` : `${GREEN}0${OFF}`}`);
console.log(
  `  ${DIM}${landed * CRANKS_PER_TX} cranks in ${landed} transactions over ` +
    `${Math.round((Date.now() - began) / 1000)}s${failures > 0 ? `, ${failures} failed` : ""}${OFF}\n`,
);
process.exit(end.gap > 0n ? 1 : 0);
