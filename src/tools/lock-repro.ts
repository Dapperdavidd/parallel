/**
 * Reproduce the second-position lock on an isolated market, then clear it.
 *
 *   npm run lock:repro
 *   npm run lock:repro -- --seed=20000   # stop after opening a gap this big
 *
 * `--seed` builds the market, gives it a position, opens a settlement gap of
 * roughly that many slots, prints the address and stops — so the real recovery
 * tool can be exercised against a backlog without waiting a week for one.
 *
 * Nothing here touches the registry, the store, or any deployed market. It
 * creates its own market and portfolios, and leaves them behind as orphans.
 *
 * The sequence tests one claim at a time:
 *
 *   1. a fresh market takes repeated positions          (gap is zero)
 *   2. ONE crank with `nowSlot = wall clock` opens a gap (the keeper's call)
 *   3. the next risk-increasing trade is refused 0x15    (the fault)
 *   4. a close still succeeds                            (risk-reducing)
 *   5. cranking with a CLAMPED nowSlot closes the gap    (the fix)
 *   6. opening works again                               (proof)
 *
 * Step 2 is the whole story. `header.current_slot` is a stored field that the
 * crank sets to whatever `now_slot` the caller passes, while the asset's
 * `slot_last` only accrues forward by `max_accrual_dt_slots` per call. So a
 * crank at the wall clock on a market whose asset is behind does not catch the
 * asset up — it moves the finish line to the present and leaves the asset
 * where it was. Every later pass does it again. That is why the twelve markets
 * nobody has traded have a gap of exactly zero and USD/NGN is two million
 * behind: the keeper skips cranking markets with no open interest, so the only
 * market it has ever cranked is the only one that is broken.
 */

import { Keypair, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
  mintTo,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  assetEngineOffset,
  buildMarketParams,
  ixCrank,
  ixDeposit,
  ixInitMarket,
  ixInitPortfolio,
  ixTradeNoCpi,
  marketAccountLenFor,
  MAX_ACCRUAL_DT_SLOTS,
  PORTFOLIO_ACCOUNT_LEN,
  vaultAuthority,
} from "../lib/percolator.js";
import {
  getConnection,
  loadOrCreateWallet,
  PERCOLATOR_PROGRAM_ID,
  send,
  withRetry,
} from "../lib/solana.js";
import { loadRegistry } from "../lib/registry.js";
import { parseAsset, parseMarketGroup } from "../vendor/percolator-v16/index.js";

const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const OFF = "\x1b[0m";

const PRICE_E6 = 694_000n;
const DEPOSIT = 2_000_000_000n;
const SIZE_Q = 100_000_000n;
/**
 * Cranks per transaction.
 *
 * Each is ~90 bytes of instruction data and three accounts; the ceiling is the
 * 1,232-byte transaction limit. This is what sizes the recovery, so it is a
 * constant rather than a magic number: the gap on USD/NGN divided by
 * (this x MAX_ACCRUAL_DT_SLOTS) is the number of transactions a recovery costs.
 */
const CRANKS_PER_TX = 8;

/** `--seed=<slots>`: open a gap this big and stop, for testing the recovery. */
const seed = process.argv
  .slice(2)
  .find((a) => a.startsWith("--seed="))
  ?.slice("--seed=".length);

const conn = getConnection();
const admin = loadOrCreateWallet("oracle-authority");
const registry = loadRegistry();
if (!registry?.collateralMint) throw new Error("no collateral mint in the registry");
const mint = new PublicKey(registry.collateralMint);

let passed = 0;
let failed = 0;
const check = (what: string, ok: boolean, detail = ""): void => {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`  ${ok ? `${GREEN}ok${OFF}  ` : `${RED}FAIL${OFF}`} ${what}${detail ? ` ${DIM}${detail}${OFF}` : ""}`);
};

const errorOf = (e: unknown): string => {
  const message = e instanceof Error ? e.message : String(e);
  const custom = /custom program error: (0x[0-9a-f]+)/i.exec(message);
  return custom ? `${custom[1]} (${parseInt(custom[1]!, 16)})` : message.split("\n")[0]!.slice(0, 70);
};

// ----------------------------------------------------------------- market --
console.log(`\n${BOLD}Reproducing the second-position lock in isolation${OFF}\n`);

const marketKp = Keypair.generate();
const space = marketAccountLenFor(1);
const rent = await conn.getMinimumBalanceForRentExemption(space);
const vaultAuth = vaultAuthority(marketKp.publicKey);
const vaultAta = getAssociatedTokenAddressSync(mint, vaultAuth, true);
await send(
  conn,
  [admin, marketKp],
  [
    SystemProgram.createAccount({
      fromPubkey: admin.publicKey,
      newAccountPubkey: marketKp.publicKey,
      lamports: rent,
      space,
      programId: PERCOLATOR_PROGRAM_ID,
    }),
    createAssociatedTokenAccountIdempotentInstruction(
      admin.publicKey, vaultAta, vaultAuth, mint, TOKEN_PROGRAM_ID,
    ),
    ixInitMarket(
      admin.publicKey,
      marketKp.publicKey,
      mint,
      buildMarketParams({ initialPriceE6: PRICE_E6, maxLeverage: 5, maintenanceMarginBps: 1_000n }),
    ),
  ],
  { label: "isolated market" },
);
const market = marketKp.publicKey;
console.log(`  market ${DIM}${market.toBase58()}${OFF}`);

const adminAta = getAssociatedTokenAddressSync(mint, admin.publicKey);
await mintTo(conn, admin, mint, adminAta, admin, DEPOSIT * 4n);

const pfs: PublicKey[] = [];
for (const name of ["A", "B"]) {
  const kp = Keypair.generate();
  const pfRent = await conn.getMinimumBalanceForRentExemption(PORTFOLIO_ACCOUNT_LEN);
  const ixs: TransactionInstruction[] = [
    SystemProgram.createAccount({
      fromPubkey: admin.publicKey,
      newAccountPubkey: kp.publicKey,
      lamports: pfRent,
      space: PORTFOLIO_ACCOUNT_LEN,
      programId: PERCOLATOR_PROGRAM_ID,
    }),
    ixInitPortfolio(admin.publicKey, market, kp.publicKey),
    ixDeposit(admin.publicKey, market, kp.publicKey, adminAta, vaultAta, DEPOSIT),
  ];
  await send(conn, [admin, kp], ixs, { label: `portfolio ${name}` });
  console.log(`  portfolio ${name} ${DIM}${kp.publicKey.toBase58()}${OFF}`);
  pfs.push(kp.publicKey);
}
const [pfA, pfB] = pfs as [PublicKey, PublicKey];

// ------------------------------------------------------------------ state --
interface Snap {
  currentSlot: bigint;
  slotLast: bigint;
  gap: bigint;
  exposed: boolean;
  lossStale: boolean;
}
async function snap(): Promise<Snap> {
  // Devnet RPC drops connections often enough that an unretried read loses a
  // run that has already spent real transactions.
  const data = (await withRetry(() => conn.getAccountInfo(market, "confirmed"), "read market"))!.data;
  const group = parseMarketGroup(data);
  const asset = parseAsset(data, assetEngineOffset(0), 0);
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
const show = async (label: string): Promise<Snap> => {
  const s = await snap();
  console.log(
    `  ${DIM}${label.padEnd(26)} current_slot ${s.currentSlot}  slot_last ${s.slotLast}  ` +
      `gap ${s.gap}  OI ${s.exposed ? "yes" : "no"}  loss_stale ${s.lossStale ? 1 : 0}${OFF}`,
  );
  return s;
};

async function trade(label: string, sizeQ: bigint): Promise<string | null> {
  try {
    await send(
      conn, [admin],
      [ixTradeNoCpi(admin.publicKey, admin.publicKey, market, pfA, pfB, {
        assetIndex: 0, sizeQ, execPrice: PRICE_E6, feeBps: 0n,
      })],
      { label },
    );
    return null;
  } catch (e) {
    return errorOf(e);
  }
}

// --------------------------------------------------------------- the story --
console.log(`\n${BOLD}1. a fresh market, before anything cranks it${OFF}`);
let s = await show("after creation");
check("the gap starts at zero", s.gap === 0n, `gap ${s.gap}`);

console.log(`\n${BOLD}2. two positions, no crank in between${OFF}`);
check("first position opens", (await trade("first position", SIZE_Q)) === null);
s = await show("after the first");
check("the asset now carries exposure", s.exposed);
check("second position opens", (await trade("second position", SIZE_Q)) === null);
s = await show("after the second");
check("still not loss-stale", !s.lossStale, `gap ${s.gap}`);

console.log(`\n${BOLD}3. one crank at the wall clock — what the keeper does${OFF}`);
const wall = BigInt(await conn.getSlot("confirmed"));
await send(conn, [admin], [ixCrank(admin.publicKey, market, pfA, { assetIndex: 0, nowSlot: wall })], {
  label: "crank at wall clock",
});
s = await show("after one keeper crank");
check("the crank opened a gap", s.gap > 0n, `gap ${s.gap}`);
check("the market is now loss-stale", s.lossStale);

if (seed !== undefined) {
  // Push `current_slot` far past what the asset can reach, which is the same
  // thing the keeper's wall-clock crank does, only bigger and on purpose.
  const ahead = BigInt(seed);
  await send(
    conn, [admin],
    [ixCrank(admin.publicKey, market, pfA, {
      assetIndex: 0,
      nowSlot: BigInt(await conn.getSlot("confirmed")) + ahead,
    })],
    { label: `seed a ${seed}-slot gap` },
  );
  const seeded = await show("after seeding");
  console.log(
    `\n${BOLD}seeded${OFF} market ${market.toBase58()} gap ${seeded.gap}\n` +
      `${DIM}  npm run crank:recover -- --market=${market.toBase58()} --dry-run${OFF}\n`,
  );
  process.exit(0);
}

console.log(`\n${BOLD}4. the fault${OFF}`);
const refusal = await trade("third position", SIZE_Q);
check("a risk-increasing trade is refused", refusal !== null, refusal ?? "it opened");
check("refused with 0x15 EngineLockActive", refusal?.startsWith("0x15") ?? false, refusal ?? "");
const closed = await trade("close (risk-reducing)", -SIZE_Q);
check("a close still succeeds", closed === null, closed ?? "");

console.log(`\n${BOLD}5. the fix: crank with a clamped nowSlot${OFF}`);
let cranks = 0;
const before = await snap();
const started = before.slotLast;
while (cranks < 400) {
  const now = await snap();
  if (now.gap <= 0n) break;
  // Never ask for more than the asset can accrue in one call. The whole bug
  // is asking for the wall clock and moving the finish line instead.
  const target = now.slotLast + MAX_ACCRUAL_DT_SLOTS;
  const batch: TransactionInstruction[] = [];
  for (let i = 0; i < CRANKS_PER_TX; i += 1) {
    batch.push(
      ixCrank(admin.publicKey, market, pfA, {
        assetIndex: 0,
        nowSlot: target + BigInt(i) * MAX_ACCRUAL_DT_SLOTS,
      }),
    );
  }
  try {
    await send(conn, [admin], batch, {
      label: `clamped cranks ${cranks + 1}-${cranks + CRANKS_PER_TX}`,
    });
  } catch {
    break;
  }
  cranks += CRANKS_PER_TX;
}
const after = await show("after clamped cranks");
const advanced = after.slotLast - started;
check(
  "clamped cranking advances slot_last",
  advanced > 0n,
  `${advanced} slots over ${cranks} cranks (${cranks > 0 ? Number(advanced) / cranks : 0}/crank)`,
);
check("the gap is closed", after.gap <= 0n, `gap ${after.gap}`);
check("no longer loss-stale", !after.lossStale);

console.log(`\n${BOLD}6. opening works again${OFF}`);
const again = await trade("fourth position", SIZE_Q);
check("a risk-increasing trade opens", again === null, again ?? "");

console.log(
  `\n${passed} passed, ${failed} failed\n` +
    `${DIM}market ${market.toBase58()} — orphaned on purpose${OFF}\n`,
);
process.exit(failed === 0 ? 0 : 1);
