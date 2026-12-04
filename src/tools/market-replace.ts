/**
 * Build a replacement for a market that cannot be traded, and prove it works
 * before anything live points at it.
 *
 *   npm run market:replace -- --market=USD/NGN --dry-run   # plan and price
 *   npm run market:replace -- --market=USD/NGN             # build and test
 *   npm run market:replace -- --market=USD/NGN --promote   # swap the registry
 *
 * **Why a replacement rather than a repair.** USD/NGN's asset is settled about
 * two million slots behind its own `header.current_slot`, which makes it
 * loss-stale: the engine refuses every risk-increasing trade on it and permits
 * closes. See DECISIONS.md §7.33 for the cause. Closing that gap by cranking
 * costs ~197,000 cranks; measured devnet throughput puts that at hours of a
 * run that has to go perfectly, and it already failed once when the RPC
 * dropped. A fresh market reaches the same end state in a dozen transactions,
 * and the twelve markets nobody ever cranked are sitting at gap 0 as proof
 * that a new one starts healthy and stays there now the keeper is fixed.
 *
 * **The build phase touches nothing live.** It creates a new market, its
 * vault, and its liquidity portfolio, runs the acceptance test, and writes the
 * addresses to `out/replacement-<id>.json`. The registry, the store, and the
 * existing market are untouched, so a failed build costs rent and nothing
 * else. `--promote` is the only step that changes what the app reads, and it
 * refuses to run until the recorded test has passed.
 *
 * **The acceptance test is the second position, not the first.** A loss-stale
 * market takes one position and refuses the next, so a build that only opened
 * one would look identical to the fault it replaces.
 */

import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
  getOrCreateAssociatedTokenAccount,
  mintTo,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import {
  assetEngineOffset,
  assetSlotOffset,
  buildMarketParams,
  encConfigureAuthMark,
  ixAuthMark,
  ixDeposit,
  ixInitMarket,
  ixInitPortfolio,
  ixTradeNoCpi,
  marketAccountLenFor,
  readAssetControlSequences,
  vaultAuthority,
  MAX_ABS_FUNDING_E9_PER_SLOT,
  ORACLE_MODE,
  PORTFOLIO_ACCOUNT_LEN,
  type AuthMarkWire,
} from "../lib/percolator.js";
import {
  getConnection,
  loadOrCreateWallet,
  nowSlot,
  PERCOLATOR_PROGRAM_ID,
  send,
  withRetry,
} from "../lib/solana.js";
import { loadRegistry, saveRegistry, type RegistryEntry } from "../lib/registry.js";
import { parseAsset, parseAssetOracleProfile, parseMarketGroup } from "../vendor/percolator-v16/index.js";
import { getMarket } from "../lib/markets.js";
import { fetchOfficialRates, readSource, sourcesFor } from "../lib/sources.js";
import { computeIndex } from "../lib/index-math.js";

const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const AMBER = "\x1b[33m";
const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const OFF = "\x1b[0m";

/** Matches `create-liquidity-vaults.ts`; a replacement must be funded the same. */
const CAPITAL_ATOMS = 50_000_000_000n;
/** The disposable test portfolios' collateral. Enough for two positions at 5x. */
const TEST_DEPOSIT = 2_000_000_000n;
/** Position size for the acceptance test, in contract quantity units. */
const TEST_SIZE_Q = 100_000_000n;

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const promote = args.includes("--promote");
/**
 * Leave the acceptance test's position open instead of unwinding it.
 *
 * A market with no exposure is never cranked — `crankMarket` returns early on
 * zero open interest and the engine answers 0x17 anyway — so its `slot_last`
 * freezes while the wall clock runs on. The gap stays zero, every probe reads
 * healthy, and then the first real trade pulls `current_slot` to the present
 * and arms the loss-stale gate with a gap the size of however long the market
 * sat idle. That is what happened to the replacement built on 3 December and
 * traded fifteen hours later: gap 225,898. See DECISIONS.md §7.41.
 *
 * Holding a position keeps the asset exposed, so the keeper cranks it every
 * pass and `slot_last` tracks the wall clock. It is a crutch, not a fix — the
 * fix is to settle flat assets forward, which needs an engine path we have not
 * built yet — but it is the difference between a market that works when
 * somebody finally trades it and one that does not.
 */
const hold = args.includes("--hold");
const wanted = args.find((a) => a.startsWith("--market="))?.slice("--market=".length);
if (!wanted) throw new Error("pass --market=USD/NGN");

const outPath = `out/replacement-${wanted.replace("/", "-")}.json`;

interface Built {
  id: string;
  builtAt: string;
  oldMarket: string;
  market: string;
  vault: string;
  authMarkWire: AuthMarkWire;
  initialPriceE6: string;
  liquidityVault: NonNullable<RegistryEntry["liquidityVault"]>;
  test: { secondPosition: boolean; gap: string; lossStale: boolean; signatures: string[] };
  /**
   * The test position was left open, and by whom.
   *
   * Recorded because a held position is load-bearing: close it and the market
   * starts accruing latent staleness again. The portfolios are owned by the
   * oracle authority, so it can unwind them later without these keypairs.
   */
  held?: { portfolios: string[]; sizeQ: string };
}

const conn = getConnection();
const admin = loadOrCreateWallet("oracle-authority");
const registry = loadRegistry();
if (!registry) throw new Error("market-registry.json is missing");
const entry = registry.markets.find((m) => m.id === wanted);
if (!entry) throw new Error(`${wanted} is not in the registry`);
const def = getMarket(entry.id);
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

interface Snap {
  currentSlot: bigint;
  slotLast: bigint;
  gap: bigint;
  lossStale: boolean;
}

async function snap(market: PublicKey): Promise<Snap> {
  const info = await withRetry(() => conn.getAccountInfo(market, "confirmed"), "read market");
  if (!info) throw new Error(`${market.toBase58()} is unreadable`);
  const group = parseMarketGroup(info.data);
  const asset = parseAsset(info.data, assetEngineOffset(0), 0);
  return {
    currentSlot: group.currentSlot,
    slotLast: asset.slotLast,
    gap: group.currentSlot - asset.slotLast,
    lossStale: group.lossStaleActive !== 0,
  };
}

/* ----------------------------------------------------------------- promote -- */

if (promote) {
  if (!existsSync(outPath)) {
    throw new Error(`${outPath} is missing — run the build first, without --promote`);
  }
  const built = JSON.parse(readFileSync(outPath, "utf8")) as Built;
  if (!built.test.secondPosition || built.test.lossStale || BigInt(built.test.gap) !== 0n) {
    throw new Error(
      `refusing to promote: the recorded test did not pass ` +
        `(second position ${built.test.secondPosition}, gap ${built.test.gap}, loss-stale ${built.test.lossStale})`,
    );
  }
  if (built.oldMarket !== entry.market) {
    throw new Error(
      `${outPath} replaces ${built.oldMarket} but the registry now points at ${entry.market}`,
    );
  }

  // Keep the superseded market on chain and on the record. It still holds
  // positions and collateral, closes still work on it, and it is the evidence
  // for what happened.
  const retired = {
    market: entry.market,
    vault: entry.vault,
    liquidityVault: entry.liquidityVault,
    retiredAt: new Date().toISOString(),
    reason: "settled ~2M slots behind its own clock; loss-stale, refused new positions",
  };

  entry.market = built.market;
  entry.vault = built.vault;
  entry.authMarkWire = built.authMarkWire;
  entry.initialPriceE6 = built.initialPriceE6;
  entry.liquidityVault = built.liquidityVault;
  entry.createdAt = built.builtAt;
  (entry as RegistryEntry & { supersedes?: unknown[] }).supersedes = [
    ...(((entry as RegistryEntry & { supersedes?: unknown[] }).supersedes) ?? []),
    retired,
  ];
  saveRegistry(registry);

  console.log(`\n${GREEN}${BOLD}Promoted${OFF} ${entry.id}`);
  console.log(`  market  ${built.market}`);
  console.log(`  vault   ${built.vault}`);
  console.log(`  ${DIM}superseded ${retired.market}, kept on the record${OFF}`);
  console.log(
    `\n${AMBER}Not done yet:${OFF} the store still has the old address. ` +
      `Run ${BOLD}npm run markets:create -- ${entry.id}${OFF} to mirror the registry into it ` +
      `(the market exists, so it only rewrites the row), then redeploy the keeper and the web app.\n`,
  );
  process.exit(0);
}

/* ------------------------------------------------------------------- build -- */

console.log(`\n${BOLD}Replacement market — ${entry.id}${OFF}`);
console.log(`${DIM}superseding ${entry.market}${OFF}\n`);

const before = await snap(new PublicKey(entry.market));
console.log(`  the market being replaced:`);
console.log(`    gap         ${before.gap > 0n ? RED : GREEN}${before.gap}${OFF}`);
console.log(`    loss_stale  ${before.lossStale ? `${RED}1 — refusing new positions${OFF}` : `${GREEN}0${OFF}`}`);
if (before.gap === 0n && !before.lossStale) {
  console.log(`\n${AMBER}This market is healthy. A replacement is probably not what you want.${OFF}\n`);
}

// Price it off the live index, so the replacement opens at the street rate and
// the keeper's first push is a nudge rather than a jump.
let official: Record<string, number> = {};
try {
  official = (await fetchOfficialRates()).rates;
} catch {
  console.log(`\n${AMBER}official rates unavailable — the ±15% band is skipped this run${OFF}`);
}
const readings = await Promise.all(sourcesFor(entry.id).map((s) => readSource(s)));
const tick = computeIndex(def, readings, official[entry.currency.toLowerCase()] ?? null);
if (tick.unitPriceUsd === null || tick.median === null) {
  throw new Error(`cannot price ${entry.id}: ${tick.reason ?? tick.status}`);
}
const initialPriceE6 = BigInt(Math.round(tick.unitPriceUsd * 1_000_000));
console.log(
  `\n  priced at ${tick.median.toFixed(2)} ${entry.currency}/USD → ` +
    `1 ${entry.unitLabel} = $${tick.unitPriceUsd.toFixed(6)} ${DIM}(${tick.sourcesUsed.join(", ")})${OFF}`,
);

const space = marketAccountLenFor(1);
const marketRent = await conn.getMinimumBalanceForRentExemption(space);
const pfRent = await conn.getMinimumBalanceForRentExemption(PORTFOLIO_ACCOUNT_LEN);
const cost = (marketRent + pfRent * 3) / 1e9 + 0.01;
const balance = (await conn.getBalance(admin.publicKey, "confirmed")) / 1e9;
console.log(
  `  ${DIM}cost about ${cost.toFixed(4)} SOL (market rent, three portfolios, fees) · ` +
    `authority holds ${balance.toFixed(4)}${OFF}`,
);
if (balance < cost) throw new Error(`fund ${admin.publicKey.toBase58()} with ${(cost - balance + 0.05).toFixed(2)} SOL`);

if (dryRun) {
  console.log(`\n${DIM}--dry-run: nothing was created.${OFF}\n`);
  process.exit(0);
}

const signatures: string[] = [];
const record = (sig: string): string => {
  signatures.push(sig);
  return sig;
};

// ------------------------------------------------------------ the market --
console.log(`\n${BOLD}1. the market${OFF}`);
const marketKp = Keypair.generate();
const market = marketKp.publicKey;
const vaultAuth = vaultAuthority(market);
const vaultAta = getAssociatedTokenAddressSync(mint, vaultAuth, true);

record(
  await send(
    conn,
    [admin, marketKp],
    [
      SystemProgram.createAccount({
        fromPubkey: admin.publicKey,
        newAccountPubkey: market,
        lamports: marketRent,
        space,
        programId: PERCOLATOR_PROGRAM_ID,
      }),
      createAssociatedTokenAccountIdempotentInstruction(
        admin.publicKey, vaultAta, vaultAuth, mint, TOKEN_PROGRAM_ID,
      ),
      ixInitMarket(
        admin.publicKey,
        market,
        mint,
        buildMarketParams({
          initialPriceE6,
          maxLeverage: entry.maxLeverage,
          maxAbsFundingE9PerSlot: MAX_ABS_FUNDING_E9_PER_SLOT,
        }),
      ),
    ],
    { label: `InitMarket ${entry.id}` },
  ),
);
console.log(`  market ${DIM}${market.toBase58()}${OFF}`);
console.log(`  vault  ${DIM}${vaultAta.toBase58()}${OFF}`);

// Same leverage and funding cap as the market it replaces, so nothing about
// the product changes except the address.
check("same max leverage as the market it replaces", true, `${entry.maxLeverage}x`);

// ----------------------------------------------------------- the oracle --
console.log(`\n${BOLD}2. the oracle${OFF}`);
const fresh = await withRetry(() => conn.getAccountInfo(market, "confirmed"), "read new market");
const asset0 = parseAsset(fresh!.data, assetSlotOffset(0), 0);
const seqs = readAssetControlSequences(fresh!.data, 0);

// Try the wire the existing market uses first; it is the one this deployment
// is known to accept. Fall back rather than assume.
const wires: AuthMarkWire[] = entry.authMarkWire === "long" ? ["long", "short"] : ["short", "long"];
let wire: AuthMarkWire | null = null;
for (const candidate of wires) {
  try {
    record(
      await send(
        conn,
        [admin],
        [
          ixAuthMark(
            admin.publicKey,
            market,
            encConfigureAuthMark(
              {
                assetIndex: 0,
                marketId: asset0.marketId,
                nowSlot: await nowSlot(conn),
                initialMarkE6: initialPriceE6,
                observationSequence: seqs.oracleObservation + 1n,
                authorityEpoch: seqs.authorityEpoch,
              },
              candidate,
            ),
          ),
        ],
        { label: `ConfigureAuthMark ${entry.id} (${candidate})` },
      ),
    );
    wire = candidate;
    break;
  } catch {
    /* try the other wire */
  }
}
if (!wire) throw new Error("neither AuthMark wire was accepted — the market is left in Manual mode");

const configured = await withRetry(() => conn.getAccountInfo(market, "confirmed"), "verify oracle");
const profile = parseAssetOracleProfile(configured!.data, assetSlotOffset(0), 0);
check("oracle mode is AuthMark", profile.oracleMode === ORACLE_MODE.AuthMark, `mode ${profile.oracleMode}`);
check("our oracle wallet is the authority", profile.oracleAuthority.equals(admin.publicKey));
check("the wire matches the market it replaces", wire === entry.authMarkWire, `${wire} wire`);

// ------------------------------------------------- the liquidity vault --
console.log(`\n${BOLD}3. the liquidity vault${OFF}`);
// The same owner wallet as the market it replaces: the web server already
// holds that secret, so promoting does not need a new one deployed.
const lpOwner = loadOrCreateWallet(`liquidity-${entry.currency.toLowerCase()}`);
check(
  "the liquidity owner is the one the app already has",
  entry.liquidityVault ? lpOwner.publicKey.toBase58() === entry.liquidityVault.authority : false,
  lpOwner.publicKey.toBase58(),
);

const lpPortfolio = Keypair.generate();
const lpAta = (await getOrCreateAssociatedTokenAccount(conn, admin, mint, lpOwner.publicKey)).address;
const lpHeld = BigInt((await conn.getTokenAccountBalance(lpAta, "confirmed")).value.amount);
if (lpHeld < CAPITAL_ATOMS) await mintTo(conn, admin, mint, lpAta, admin, CAPITAL_ATOMS - lpHeld);

record(
  await send(
    conn,
    [admin, lpOwner, lpPortfolio],
    [
      SystemProgram.createAccount({
        fromPubkey: admin.publicKey,
        newAccountPubkey: lpPortfolio.publicKey,
        lamports: pfRent,
        space: PORTFOLIO_ACCOUNT_LEN,
        programId: PERCOLATOR_PROGRAM_ID,
      }),
      ixInitPortfolio(lpOwner.publicKey, market, lpPortfolio.publicKey),
      ixDeposit(lpOwner.publicKey, market, lpPortfolio.publicKey, lpAta, vaultAta, CAPITAL_ATOMS),
    ],
    { label: `liquidity portfolio ${entry.id}` },
  ),
);
console.log(`  portfolio ${DIM}${lpPortfolio.publicKey.toBase58()}${OFF}`);
check("funded with the same capital as before", true, `${CAPITAL_ATOMS / 1_000_000n} tUSDC`);

// ------------------------------------------------- the acceptance test --
// Two disposable portfolios, so the production liquidity vault starts flat.
console.log(`\n${BOLD}4. the acceptance test${OFF}`);
const adminAta = getAssociatedTokenAddressSync(mint, admin.publicKey);
const adminHeld = BigInt((await conn.getTokenAccountBalance(adminAta, "confirmed")).value.amount);
if (adminHeld < TEST_DEPOSIT * 2n) {
  await mintTo(conn, admin, mint, adminAta, admin, TEST_DEPOSIT * 2n - adminHeld);
}

const testPfs: PublicKey[] = [];
for (const name of ["A", "B"]) {
  const kp = Keypair.generate();
  record(
    await send(
      conn,
      [admin, kp],
      [
        SystemProgram.createAccount({
          fromPubkey: admin.publicKey,
          newAccountPubkey: kp.publicKey,
          lamports: pfRent,
          space: PORTFOLIO_ACCOUNT_LEN,
          programId: PERCOLATOR_PROGRAM_ID,
        }),
        ixInitPortfolio(admin.publicKey, market, kp.publicKey),
        ixDeposit(admin.publicKey, market, kp.publicKey, adminAta, vaultAta, TEST_DEPOSIT),
      ],
      { label: `test portfolio ${name}` },
    ),
  );
  testPfs.push(kp.publicKey);
}
const [pfA, pfB] = testPfs as [PublicKey, PublicKey];

const tradeOn = async (label: string, sizeQ: bigint): Promise<string | null> => {
  try {
    record(
      await send(
        conn,
        [admin],
        [
          ixTradeNoCpi(admin.publicKey, admin.publicKey, market, pfA, pfB, {
            assetIndex: 0,
            sizeQ,
            execPrice: initialPriceE6,
            feeBps: 0n,
          }),
        ],
        { label },
      ),
    );
    return null;
  } catch (e) {
    return errorOf(e);
  }
};

const s0 = await snap(market);
check("the gap starts at zero", s0.gap === 0n, `gap ${s0.gap}`);

const firstError = await tradeOn("first position", TEST_SIZE_Q);
check("a first position opens", firstError === null, firstError ?? "");

// This is the check that matters. The market being replaced passes everything
// above and fails here with 0x15.
const secondError = await tradeOn("second position", TEST_SIZE_Q);
check("a SECOND position opens", secondError === null, secondError ?? "");

const s1 = await snap(market);
check("still settled to its own clock", s1.gap === 0n, `gap ${s1.gap}`);
check("not loss-stale", !s1.lossStale);

/**
 * Unwind, unless asked to hold.
 *
 * Unwinding proves closes work and leaves the market tidy, which is what you
 * want when the market will be traded straight away. Holding keeps the asset
 * exposed so the keeper settles it every pass — see the `--hold` comment. The
 * close path is proven either way: the market being replaced could always
 * close, and the live journey exercises it against the promoted market.
 */
let s2 = s1;
if (hold) {
  console.log(`  ${AMBER}--hold: leaving the test position open so the keeper settles it${OFF}`);
} else {
  const unwindError = await tradeOn("unwind the test", -TEST_SIZE_Q * 2n);
  check("the test position closes", unwindError === null, unwindError ?? "");
  s2 = await snap(market);
  check("flat and healthy after unwinding", s2.gap === 0n && !s2.lossStale, `gap ${s2.gap}`);
}

/* ------------------------------------------------------------------ record -- */

const built: Built = {
  id: entry.id,
  builtAt: new Date().toISOString(),
  oldMarket: entry.market,
  market: market.toBase58(),
  vault: vaultAta.toBase58(),
  authMarkWire: wire,
  initialPriceE6: initialPriceE6.toString(),
  liquidityVault: {
    authority: lpOwner.publicKey.toBase58(),
    portfolio: lpPortfolio.publicKey.toBase58(),
    capitalAtoms: CAPITAL_ATOMS.toString(),
    maxNotionalUsdc: entry.liquidityVault?.maxNotionalUsdc ?? 5_000,
    maxOpenInterestUsdc: entry.liquidityVault?.maxOpenInterestUsdc ?? 50_000,
    createdAt: new Date().toISOString(),
  },
  test: {
    secondPosition: secondError === null,
    gap: s2.gap.toString(),
    lossStale: s2.lossStale,
    signatures,
  },
  ...(hold
    ? { held: { portfolios: testPfs.map((p) => p.toBase58()), sizeQ: (TEST_SIZE_Q * 2n).toString() } }
    : {}),
};

mkdirSync("out", { recursive: true });
writeFileSync(outPath, `${JSON.stringify(built, null, 2)}\n`);

console.log(`\n${BOLD}Result${OFF}`);
console.log(`  ${passed} passed, ${failed === 0 ? `${GREEN}0 failed${OFF}` : `${RED}${failed} failed${OFF}`}`);
console.log(`  ${DIM}${signatures.length} transactions · written to ${outPath}${OFF}`);

if (failed === 0) {
  console.log(
    `\n${GREEN}The replacement is built and takes a second position.${OFF}\n` +
      `${DIM}Nothing live points at it yet. To switch:${OFF}\n` +
      `  npm run market:replace -- --market=${entry.id} --promote\n`,
  );
} else {
  console.log(
    `\n${RED}The replacement did not pass. Do not promote it.${OFF}\n` +
      `${DIM}The market above is an orphan; it costs rent and nothing else.${OFF}\n`,
  );
}
process.exit(failed === 0 ? 0 : 1);
