/**
 * The whole trading path, end to end, with a wallet that has never existed.
 *
 * Audit item 20 asks for the complete signed-in journey verified with a
 * disposable devnet wallet. Everything in that journey except two steps runs
 * through the HTTP API and the chain, and this drives those: fund, open a
 * portfolio, quote, prepare, sign, confirm, file, read back, close, hedge,
 * read the hedge back, close the hedge.
 *
 * **What this does not cover, and nobody should claim it does:** Privy's email
 * one-time-code login, and the embedded wallet's key export. Both need a
 * mailbox and a person. This uses a raw keypair in their place, so it proves
 * the server and the chain agree; it does not prove the sign-in works.
 *
 *   npm run journey                     # against http://localhost:3000
 *   npm run journey -- https://…        # against a deployment
 *   npm run journey -- --keep           # leave the position open
 *
 * Every transaction signature is printed. The wallet is written to
 * `out/journey-<pubkey>.json` (gitignored) so a failed run can be inspected or
 * retried rather than stranding devnet funds.
 *
 * It is deliberately a script and not a unit test: it spends real devnet SOL,
 * takes a minute, and needs a running server. `scripts/smoke-api.mjs` is the
 * fast suite that asserts refusals; this asserts that the happy path actually
 * completes.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createPrivateKey, sign as edSign } from "node:crypto";
import { join } from "node:path";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  VersionedTransaction,
} from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  assetEngineOffset,
  ixDeposit,
  ixInitPortfolio,
  PORTFOLIO_ACCOUNT_LEN,
  vaultAuthority,
} from "../lib/percolator.js";
import { parseAsset, parseMarketGroup } from "../vendor/percolator-v16/index.js";

const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const OFF = "\x1b[0m";

const args = process.argv.slice(2);
const base = args.find((a) => a.startsWith("http")) ?? "http://localhost:3000";
const keepOpen = args.includes("--keep");
/**
 * Reuse an existing keypair instead of making one.
 *
 *   npm run journey -- --wallet=wallets/trader.json
 *
 * A fresh wallet is the better test and the default. This exists because the
 * faucet needs `faucet_claims` in the database, so on a deployment where the
 * schema has not been applied a brand-new wallet cannot be funded at all —
 * and the rest of the path is still worth proving. It also lets a failed run
 * be resumed against the wallet it stranded funds in.
 */
const walletArg = args.find((a) => a.startsWith("--wallet="))?.slice("--wallet=".length);
const rpc = process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com";

/** Margin for each test position, in tUSDC. Above the route's floor of 10. */
const MARGIN_USDC = 50;

/**
 * How much goes into the position account.
 *
 * Two positions at `MARGIN_USDC` each, plus headroom. The first version
 * deposited a flat 1,000 tUSDC and failed with `custom program error: 0xb`
 * against a wallet holding less — a correct refusal reported as an
 * unintelligible number, which is exactly the kind of thing this script is
 * meant to catch rather than produce.
 */
const PORTFOLIO_DEPOSIT_USDC = MARGIN_USDC * 2 + 100;
const PORTFOLIO_DEPOSIT = BigInt(PORTFOLIO_DEPOSIT_USDC) * 1_000_000n;

let passed = 0;
let failed = 0;
const signatures: { what: string; signature: string }[] = [];

function step(what: string, ok: boolean, detail = ""): void {
  if (ok) {
    passed += 1;
    console.log(`  ${GREEN}ok${OFF}   ${what}${detail ? ` ${DIM}${detail}${OFF}` : ""}`);
  } else {
    failed += 1;
    console.log(`  ${RED}FAIL${OFF} ${what}${detail ? ` ${DIM}${detail}${OFF}` : ""}`);
  }
}

const post = async (path: string, body: unknown): Promise<Response> =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify(body),
  });

const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;

/**
 * Sign a challenge the way the embedded wallet would.
 *
 * Node verifies and signs ed25519 natively, so no signature library is needed
 * — the same reasoning as `web/src/lib/server/wallet-proof.ts`, which checks
 * these signatures. A Solana secret key is seed ‖ public key; the seed is what
 * goes into the fixed 16-byte PKCS8 prefix for this curve.
 */
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

const signMessage = (wallet: Keypair, message: string): string => {
  const key = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(wallet.secretKey.slice(0, 32))]),
    format: "der",
    type: "pkcs8",
  });
  return edSign(null, Buffer.from(message, "utf8"), key).toString("base64");
};

async function proveWallet(
  wallet: Keypair,
  purpose: "faucet" | "hedge-history",
): Promise<{ proof: string; signature: string }> {
  const challenged = await post("/api/auth/challenge", {
    wallet: wallet.publicKey.toBase58(),
    purpose,
  });
  const challenge = await json<{ message?: string; token?: string; error?: string }>(challenged);
  if (!challenged.ok || !challenge.message || !challenge.token) {
    throw new Error(`challenge for ${purpose}: ${challenge.error ?? challenged.status}`);
  }
  return { proof: challenge.token, signature: signMessage(wallet, challenge.message) };
}

/** Sign and send a transaction the server prepared, then wait for it. */
async function signAndSend(
  connection: Connection,
  wallet: Keypair,
  base64: string,
  what: string,
): Promise<string> {
  const bytes = Buffer.from(base64, "base64");
  // The prepare routes build legacy transactions; keep the branch anyway so a
  // future versioned one does not fail silently.
  let signature: string;
  if (bytes[0]! & 0x80) {
    const tx = VersionedTransaction.deserialize(bytes);
    tx.sign([wallet]);
    signature = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  } else {
    const tx = Transaction.from(bytes);
    tx.partialSign(wallet);
    signature = await connection.sendRawTransaction(
      tx.serialize({ requireAllSignatures: false, verifySignatures: false }),
      { skipPreflight: false },
    );
  }
  const latest = await connection.getLatestBlockhash("confirmed");
  await connection.confirmTransaction(
    { signature, blockhash: latest.blockhash, lastValidBlockHeight: latest.lastValidBlockHeight },
    "confirmed",
  );
  signatures.push({ what, signature });
  return signature;
}

interface Market {
  id: string;
  code: string;
  median: number | null;
  unitPriceUsd: number | null;
  acceptingPositions: boolean;
  fresh: boolean;
  marketAccount: string;
  collateralVault: string;
  unitLabel: string;
  maxLeverage: number;
}

async function main(): Promise<void> {
  console.log(`\n${BOLD}The signed-in journey, with a wallet made for this run${OFF}`);
  // Host only: an RPC URL routinely carries an API key, and this output gets
  // pasted into issues and chat windows.
  const rpcHost = (() => {
    try {
      return new URL(rpc).host;
    } catch {
      return "unparseable rpc url";
    }
  })();
  console.log(`${DIM}server ${base} · rpc ${rpcHost}${OFF}\n`);
  console.log(
    `${DIM}Not covered: Privy's email login and the embedded wallet's key export.\n` +
      `  Those need a mailbox and a person. A raw keypair stands in for them.${OFF}\n`,
  );

  let wallet: Keypair;
  let walletPath: string;
  if (walletArg) {
    wallet = Keypair.fromSecretKey(
      Uint8Array.from(JSON.parse(readFileSync(walletArg, "utf8")) as number[]),
    );
    walletPath = walletArg;
    console.log(`${BOLD}wallet${OFF} ${wallet.publicKey.toBase58()} ${DIM}(reused)${OFF}`);
    console.log(
      `${DIM}       not a fresh wallet, so "a new user can do this" is NOT what this run proves${OFF}\n`,
    );
  } else {
    wallet = Keypair.generate();
    mkdirSync("out", { recursive: true });
    walletPath = join("out", `journey-${wallet.publicKey.toBase58()}.json`);
    writeFileSync(walletPath, JSON.stringify([...wallet.secretKey]), "utf8");
    console.log(`${BOLD}wallet${OFF} ${wallet.publicKey.toBase58()}`);
    console.log(`${DIM}       saved to ${walletPath} (gitignored)${OFF}\n`);
  }
  const owner = wallet.publicKey;

  const connection = new Connection(rpc, "confirmed");

  // ---------------------------------------------------------------- funding --
  console.log(`${BOLD}Funding${OFF}`);
  const proof = await proveWallet(wallet, "faucet");
  const funded = await post("/api/faucet", {
    wallet: owner.toBase58(),
    proof: proof.proof,
    signature: proof.signature,
  });
  const fundedBody = await json<{ balance?: number; added?: number; error?: string }>(funded);
  step(
    "the faucet funds a wallet that proved itself",
    funded.ok && (fundedBody.balance ?? 0) > 0,
    fundedBody.error ?? `${fundedBody.balance} tUSDC`,
  );
  if (!funded.ok && walletArg) {
    // A reused wallet is often past its cooldown, or already holds enough.
    console.log(
      `${DIM}  the faucet refused, which a reused wallet can expect — carrying on with ` +
        `whatever it already holds${OFF}`,
    );
  } else if (!funded.ok) {
    // The one failure worth naming, because it looks like a code fault and is
    // not: a 500 here is almost always the `faucet_claims` table missing from
    // the database. Readiness now reports it under `schema`, and the remedy is
    // OPERATIONS.md step 1.
    console.log(
      `\n${DIM}  A 500 from the faucet usually means the schema was never applied.\n` +
        `  Check ${base}/api/ready for the "schema" entry, then apply\n` +
        `  src/lib/store/schema.sql to the database. It is idempotent.${OFF}`,
    );
    throw new Error(`funding failed: ${fundedBody.error ?? funded.status}`);
  }

  const sol = await connection.getBalance(owner, "confirmed");
  step("the wallet has SOL for fees", sol > 0, `${(sol / 1e9).toFixed(4)} SOL`);

  /**
   * Check the token balance before building a transaction against it.
   *
   * The deposit instruction refuses with `custom program error: 0xb` when the
   * balance is short, which tells a reader nothing. Asking first turns that
   * into the sentence that actually helps — and the cause is usually two steps
   * back, in a faucet that could not write its cooldown row.
   */
  const held = await json<{ walletAtoms?: string | number }>(
    await fetch(`${base}/api/portfolio?wallet=${owner.toBase58()}`),
  );
  const atoms = BigInt(held.walletAtoms ?? 0);
  step(
    "the wallet holds enough tUSDC to open a position",
    atoms >= PORTFOLIO_DEPOSIT,
    `${Number(atoms) / 1e6} tUSDC, needs ${PORTFOLIO_DEPOSIT_USDC}`,
  );
  if (atoms < PORTFOLIO_DEPOSIT) {
    console.log(
      `\n${DIM}  Nothing downstream can run without collateral. If the faucet failed above,\n` +
        `  that is the cause: check ${base}/api/ready for the "schema" entry — a missing\n` +
        `  faucet_claims table makes every faucet request a 500, so no wallet can be funded.\n` +
        `  Apply src/lib/store/schema.sql (idempotent) and run this again.${OFF}`,
    );
    throw new Error("no collateral: the faucet could not fund this wallet");
  }

  // ---------------------------------------------------------------- markets --
  console.log(`\n${BOLD}Market${OFF}`);
  const board = await json<{ markets: Market[]; collateralMint: string | null }>(
    await fetch(`${base}/api/markets`),
  );
  const market =
    board.markets.find((m) => m.id === "USD/NGN" && m.acceptingPositions && m.fresh) ??
    board.markets.find((m) => m.acceptingPositions && m.fresh);
  step("a market is open and fresh enough to trade", Boolean(market), market?.id ?? "none");
  if (!market || !board.collateralMint) {
    throw new Error("no tradable market, or no collateral mint — nothing to do");
  }
  const mint = new PublicKey(board.collateralMint);

  // -------------------------------------------------------------- portfolio --
  console.log(`\n${BOLD}Position account${OFF}`);
  const portfolio = Keypair.generate();
  const rent = await connection.getMinimumBalanceForRentExemption(PORTFOLIO_ACCOUNT_LEN);
  const marketKey = new PublicKey(market.marketAccount);

  // The program id comes from the registry rather than being guessed: the
  // account has to be created *owned by* Percolator or initPortfolio fails.
  // `/api/index-feed` is the route that publishes it — `/api/vaults` answers
  // with balances only.
  const registry = await json<{ percolatorProgram?: string }>(
    await fetch(`${base}/api/index-feed`),
  );
  const programId = registry.percolatorProgram
    ? new PublicKey(registry.percolatorProgram)
    : null;
  step("the registry names the Percolator program", Boolean(programId), registry.percolatorProgram ?? "missing");
  if (!programId) throw new Error("no program id from /api/vaults");

  const create = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
    ComputeBudgetProgram.requestHeapFrame({ bytes: 256 * 1024 }),
    SystemProgram.createAccount({
      fromPubkey: owner,
      newAccountPubkey: portfolio.publicKey,
      lamports: rent,
      space: PORTFOLIO_ACCOUNT_LEN,
      programId,
    }),
    ixInitPortfolio(owner, marketKey, portfolio.publicKey),
    ixDeposit(
      owner,
      marketKey,
      portfolio.publicKey,
      getAssociatedTokenAddressSync(mint, owner),
      getAssociatedTokenAddressSync(mint, vaultAuthority(marketKey), true),
      PORTFOLIO_DEPOSIT,
    ),
  );
  create.feePayer = owner;
  create.recentBlockhash = (await connection.getLatestBlockhash("confirmed")).blockhash;
  create.partialSign(portfolio);
  const createSig = await signAndSend(
    connection,
    wallet,
    create.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"),
    "open position account",
  );
  step("the position account is created and funded on chain", true, createSig.slice(0, 12));

  // ------------------------------------------------------------------ quote --
  console.log(`\n${BOLD}Quote${OFF}`);
  const quoted = await post("/api/trade/quote", {
    marketId: market.id,
    side: "long",
    marginUsdc: MARGIN_USDC,
    leverage: 1,
  });
  const quote = await json<{
    tradable?: boolean;
    entryPrice?: number;
    entryQuote?: number;
    priceAgeSeconds?: number;
    maxAgeSeconds?: number;
    blockedBecause?: string | null;
    error?: string;
  }>(quoted);
  step("the server quotes the trade", quoted.ok && quote.tradable === true, quote.blockedBecause ?? quote.error ?? "");
  step(
    "the quote carries its own age and limit",
    typeof quote.priceAgeSeconds === "number" && typeof quote.maxAgeSeconds === "number",
    `${quote.priceAgeSeconds}s of ${quote.maxAgeSeconds}s`,
  );

  // ---------------------------------------------------------------- prepare --
  console.log(`\n${BOLD}Open${OFF}`);
  const prepared = await post("/api/trade/prepare", {
    wallet: owner.toBase58(),
    portfolio: portfolio.publicKey.toBase58(),
    marketId: market.id,
    side: "long",
    marginUsdc: MARGIN_USDC,
    leverage: 1,
    expectedPriceE6: Math.round((quote.entryPrice ?? 0) * 1e6),
  });
  const prep = await json<{
    transaction?: string;
    quoteToken?: string;
    quote?: { entryPrice: number; sizeQ: string };
    error?: string;
  }>(prepared);
  step("the server prepares and signs the trade", prepared.ok && Boolean(prep.transaction), prep.error ?? "");
  if (!prep.transaction || !prep.quoteToken) throw new Error(`prepare failed: ${prep.error}`);

  const openSig = await signAndSend(connection, wallet, prep.transaction, "open position");
  step("devnet confirms the trade", true, openSig.slice(0, 12));

  const filed = await post("/api/trades", { signature: openSig, quoteToken: prep.quoteToken });
  const filedBody = await json<{ recorded?: boolean; trade?: unknown; detail?: string }>(filed);
  step(
    "the trade is filed from the server's own quote",
    filed.status === 200 && filedBody.recorded === true,
    filedBody.detail ?? String(filed.status),
  );

  // -------------------------------------------------------------- read back --
  console.log(`\n${BOLD}Read back${OFF}`);
  const history = await json<{ trades: { txSignature: string; leverage: number }[] }>(
    await fetch(`${base}/api/trades?wallet=${owner.toBase58()}`),
  );
  step(
    "the trade appears in this wallet's history",
    history.trades.some((t) => t.txSignature === openSig),
    `${history.trades.length} row(s)`,
  );

  const chain = await json<{ portfolios?: { address: string; positions: unknown[] }[] }>(
    await fetch(`${base}/api/portfolio?wallet=${owner.toBase58()}`),
  );
  const mine = chain.portfolios?.find((p) => p.address === portfolio.publicKey.toBase58());
  step("the chain shows the open position", Boolean(mine && mine.positions.length > 0));

  // Opening can briefly put an exposed market behind its settlement clock.
  // The keeper closes that gap, but an immediate second risk-increasing trade
  // would fail with 0x15 before it gets a pass. Wait for the chain's own state
  // rather than treating a transient catch-up as a failed hedge flow.
  const settlementDeadline = Date.now() + 5 * 60_000;
  while (true) {
    const account = await connection.getAccountInfo(marketKey, "confirmed");
    if (!account) throw new Error("market account became unreadable after opening");
    const group = parseMarketGroup(account.data);
    const asset = parseAsset(account.data, assetEngineOffset(0), 0);
    if (asset.slotLast >= group.currentSlot) break;
    if (Date.now() >= settlementDeadline) {
      throw new Error(`settlement still ${group.currentSlot - asset.slotLast} slots behind after five minutes`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
  step("the keeper settles the market after the open", true);

  // ------------------------------------------------------------------ hedge --
  console.log(`\n${BOLD}Hedge${OFF}`);
  const hedgeQuote = await post("/api/trade/prepare", {
    wallet: owner.toBase58(),
    portfolio: portfolio.publicKey.toBase58(),
    marketId: market.id,
    side: "long",
    marginUsdc: MARGIN_USDC,
    leverage: 1,
  });
  const hedgePrep = await json<{
    transaction?: string;
    quoteToken?: string;
    quote?: { notionalUsdc: number; effectivePriceE6: string };
    error?: string;
  }>(hedgeQuote);
  if (!hedgePrep.transaction || !hedgePrep.quoteToken || !hedgePrep.quote) {
    step("a hedge position is prepared", false, hedgePrep.error ?? "");
  } else {
    const hedgeSig = await signAndSend(connection, wallet, hedgePrep.transaction, "hedge position");
    step("a hedge position is opened on chain", true, hedgeSig.slice(0, 12));

    // The coverage the route will derive: notional × local-per-USD.
    // A label such as "kARS" means 1,000 ARS, not 1. The public market
    // response carries both the street rate and the USD price of one
    // contract, whose product is the contract's local-currency unit.
    const unit = Math.round((market.median ?? 0) * (market.unitPriceUsd ?? 0));
    if (unit <= 0) throw new Error(`Cannot derive ${market.id}'s contract unit`);
    const localPerUsd = unit / (Number(hedgePrep.quote.effectivePriceE6) / 1e6);
    const covered = hedgePrep.quote.notionalUsdc * localPerUsd;

    const dueDate = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
    const hedgeFiled = await post("/api/hedge", {
      signature: hedgeSig,
      quoteToken: hedgePrep.quoteToken,
      amountLocal: covered,
      dueDate,
    });
    const hedgeBody = await json<{ recorded?: boolean; error?: string }>(hedgeFiled);
    step(
      "the hedge is filed against the position it covers",
      hedgeFiled.status === 200 && hedgeBody.recorded === true,
      hedgeBody.error ?? String(hedgeFiled.status),
    );

    // A claim the trade does not support must be refused.
    const overclaim = await post("/api/hedge", {
      signature: hedgeSig,
      quoteToken: hedgePrep.quoteToken,
      amountLocal: covered * 10,
      dueDate,
    });
    step(
      "a hedge claiming ten times the coverage is refused",
      overclaim.status >= 400,
      String(overclaim.status),
    );

    const hedgeProof = await proveWallet(wallet, "hedge-history");
    const read = await post("/api/hedge/history", {
      wallet: owner.toBase58(),
      proof: hedgeProof.proof,
      signature: hedgeProof.signature,
      openMarkets: market.id,
    });
    const readBody = await json<{
      hedges?: { state: string; amountLocal: number }[];
      openCoverage?: { local: number };
    }>(read);
    step(
      "the wallet can read its own hedge, and it is open",
      read.ok && readBody.hedges?.some((h) => h.state === "open") === true,
      `${readBody.hedges?.length ?? 0} record(s), coverage ${Math.round(readBody.openCoverage?.local ?? 0)}`,
    );
  }

  // ------------------------------------------------------------------ close --
  if (keepOpen) {
    console.log(`\n${DIM}--keep: leaving the position open${OFF}`);
  } else {
    console.log(`\n${BOLD}Close${OFF}`);
    const closePrep = await post("/api/trade/close/prepare", {
      wallet: owner.toBase58(),
      portfolio: portfolio.publicKey.toBase58(),
      marketId: market.id,
    });
    const closeBody = await json<{ transaction?: string; quoteToken?: string; error?: string }>(
      closePrep,
    );
    step("the server prepares a close", closePrep.ok && Boolean(closeBody.transaction), closeBody.error ?? "");
    if (closeBody.transaction && closeBody.quoteToken) {
      const closeSig = await signAndSend(connection, wallet, closeBody.transaction, "close position");
      step("devnet confirms the close", true, closeSig.slice(0, 12));
      const closeFiled = await post("/api/trades", {
        signature: closeSig,
        quoteToken: closeBody.quoteToken,
      });
      const closeFiledBody = await json<{ error?: string; detail?: string }>(closeFiled);
      step(
        "the close is filed",
        closeFiled.status === 200,
        closeFiledBody.error ?? closeFiledBody.detail ?? String(closeFiled.status),
      );

      const hedgeProof = await proveWallet(wallet, "hedge-history");
      const after = await post("/api/hedge/history", {
        wallet: owner.toBase58(),
        proof: hedgeProof.proof,
        signature: hedgeProof.signature,
        openMarkets: "",
      });
      const afterBody = await json<{
        hedges?: { state: string }[];
        openCoverage?: { local: number };
      }>(after);
      step(
        "a closed position stops counting as hedge coverage",
        (afterBody.openCoverage?.local ?? -1) === 0,
        `coverage ${afterBody.openCoverage?.local}`,
      );
    }
  }

  // --------------------------------------------------------------- the trail --
  console.log(`\n${BOLD}Transactions${OFF}`);
  for (const { what, signature } of signatures) {
    console.log(`  ${DIM}${what.padEnd(22)}${OFF} ${signature}`);
  }

  console.log(
    `\n${passed} passed, ${failed} failed${OFF}\n` +
      `${DIM}wallet ${owner.toBase58()} — keypair in ${walletPath}${OFF}\n`,
  );
  process.exit(failed === 0 ? 0 : 1);
}

void main().catch((error: unknown) => {
  console.error(`\n${RED}the journey stopped: ${error instanceof Error ? error.message : String(error)}${OFF}\n`);
  for (const { what, signature } of signatures) {
    console.error(`  ${DIM}${what.padEnd(22)}${OFF} ${signature}`);
  }
  process.exit(1);
});
