/**
 * Does the funding cap cause the second-position lock?
 *
 * Two throwaway markets, identical but for `max_abs_funding_e9_per_slot`, and
 * the same sequence against each: two portfolios, a trade, then a *second*
 * trade on the same pair. The second is the one production refuses with
 * `custom program error: 0x15` (`EngineLockActive`).
 *
 *   npm run probe:funding
 *
 * Nothing here touches `market-registry.json`, the store, or any deployed
 * market. The markets it creates are orphans by design: they exist to answer
 * one question and are never referenced again.
 *
 * The question matters because the cap is IMMUTABLE after InitMarket, so the
 * answer decides whether the thirteen live markets have to be replaced.
 * Upstream set theirs to 0 on 2026-10-20 with a comment saying a non-zero rate
 * made "nearly every fill" fail; ours is 56. This checks that story against
 * our own build rather than taking it on trust.
 */

import {
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
  mintTo,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  buildMarketParams,
  ixDeposit,
  ixInitMarket,
  ixInitPortfolio,
  ixTradeNoCpi,
  marketAccountLenFor,
  MAX_ABS_FUNDING_E9_PER_SLOT,
  PORTFOLIO_ACCOUNT_LEN,
  vaultAuthority,
} from "../lib/percolator.js";
import {
  getConnection,
  loadOrCreateWallet,
  PERCOLATOR_PROGRAM_ID,
  send,
} from "../lib/solana.js";
import { loadRegistry } from "../lib/registry.js";

const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const OFF = "\x1b[0m";

/** USD per contract, e6. Roughly a kNGN at the current street rate. */
const INITIAL_PRICE_E6 = 694_000n;
/** Collateral per portfolio, atoms (6 dp). */
const DEPOSIT = 2_000_000_000n;
/** Position size per trade, in the engine's position scale. */
const SIZE_Q = 100_000_000n;

interface Outcome {
  cap: bigint;
  market: string;
  firstTrade: string | null;
  secondTrade: string | null;
}

const errorOf = (e: unknown): string => {
  const message = e instanceof Error ? e.message : String(e);
  const custom = /custom program error: (0x[0-9a-f]+)/i.exec(message);
  if (custom) return `${custom[1]} (${parseInt(custom[1]!, 16)})`;
  return message.split("\n")[0]!.slice(0, 80);
};

async function probe(cap: bigint): Promise<Outcome> {
  const conn = getConnection();
  const admin = loadOrCreateWallet("oracle-authority");
  const registry = loadRegistry();
  if (!registry?.collateralMint) throw new Error("no collateral mint in the registry");
  const mint = new PublicKey(registry.collateralMint);

  console.log(`\n${BOLD}funding cap ${cap} e9/slot${OFF}`);

  // ---- the market -----------------------------------------------------
  const marketKp = Keypair.generate();
  const space = marketAccountLenFor(1);
  const rent = await conn.getMinimumBalanceForRentExemption(space);
  const params = buildMarketParams({
    initialPriceE6: INITIAL_PRICE_E6,
    maxLeverage: 5,
    maintenanceMarginBps: 1_000n,
    maxAbsFundingE9PerSlot: cap,
  });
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
      ixInitMarket(admin.publicKey, marketKp.publicKey, mint, params),
    ],
    { label: `market (cap ${cap})` },
  );
  console.log(`  market  ${DIM}${marketKp.publicKey.toBase58()}${OFF}`);

  // ---- two portfolios, both owned by admin so one signer covers both ---
  const adminAta = getAssociatedTokenAddressSync(mint, admin.publicKey);
  await mintTo(conn, admin, mint, adminAta, admin, DEPOSIT * 4n);

  const made: PublicKey[] = [];
  for (const name of ["A", "B"]) {
    const kp = Keypair.generate();
    const pfRent = await conn.getMinimumBalanceForRentExemption(PORTFOLIO_ACCOUNT_LEN);
    // `send` prepends the compute-unit limit and heap frame itself; adding
    // them here too is a duplicate instruction and the runtime refuses it.
    const ixs: TransactionInstruction[] = [
      SystemProgram.createAccount({
        fromPubkey: admin.publicKey,
        newAccountPubkey: kp.publicKey,
        lamports: pfRent,
        space: PORTFOLIO_ACCOUNT_LEN,
        programId: PERCOLATOR_PROGRAM_ID,
      }),
      ixInitPortfolio(admin.publicKey, marketKp.publicKey, kp.publicKey),
      ixDeposit(admin.publicKey, marketKp.publicKey, kp.publicKey, adminAta, vaultAta, DEPOSIT),
    ];
    await send(conn, [admin, kp], ixs, { label: `portfolio ${name} (cap ${cap})` });
    made.push(kp.publicKey);
    console.log(`  portfolio ${name} ${DIM}${kp.publicKey.toBase58()}${OFF}`);
  }
  const [pfA, pfB] = made as [PublicKey, PublicKey];

  // ---- the two trades --------------------------------------------------
  const trade = async (label: string): Promise<string | null> => {
    try {
      await send(
        conn,
        [admin],
        [
          ixTradeNoCpi(admin.publicKey, admin.publicKey, marketKp.publicKey, pfA, pfB, {
            assetIndex: 0,
            sizeQ: SIZE_Q,
            execPrice: INITIAL_PRICE_E6,
            feeBps: 0n,
          }),
        ],
        { label: `${label} (cap ${cap})` },
      );
      console.log(`  ${GREEN}ok${OFF}    ${label}`);
      return null;
    } catch (error) {
      const detail = errorOf(error);
      console.log(`  ${RED}FAIL${OFF}  ${label} ${DIM}${detail}${OFF}`);
      return detail;
    }
  };

  const first = await trade("first position");
  const second = await trade("second position");

  return {
    cap,
    market: marketKp.publicKey.toBase58(),
    firstTrade: first,
    secondTrade: second,
  };
}

const outcomes: Outcome[] = [];
// Funding off first: if the hypothesis is right this is the one that works,
// and a failure here would mean the cause is something else entirely.
outcomes.push(await probe(0n));
outcomes.push(await probe(MAX_ABS_FUNDING_E9_PER_SLOT));

console.log(`\n${BOLD}Result${OFF}`);
for (const o of outcomes) {
  const second = o.secondTrade === null ? `${GREEN}opened${OFF}` : `${RED}refused: ${o.secondTrade}${OFF}`;
  const firstWord = o.firstTrade === null ? `${GREEN}opened${OFF}` : `${RED}refused: ${o.firstTrade}${OFF}`;
  console.log(`  cap ${String(o.cap).padStart(3)}  first ${firstWord}   second ${second}`);
}

const off = outcomes.find((o) => o.cap === 0n)!;
const on = outcomes.find((o) => o.cap !== 0n)!;
if (off.secondTrade === null && on.secondTrade !== null) {
  console.log(
    `\n${GREEN}The funding cap is the cause.${OFF} A market at 0 takes a second position; ` +
      `the same market at ${on.cap} refuses it.\n`,
  );
} else if (off.secondTrade !== null && on.secondTrade !== null) {
  console.log(
    `\n${RED}Not the funding cap.${OFF} Both refused the second position — the cause is ` +
      `elsewhere and the migration would not fix it.\n`,
  );
} else {
  console.log(`\n${DIM}Inconclusive: both took the second position. See above.${OFF}\n`);
}
