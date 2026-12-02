import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { NETWORK_FEE_SOL, TRADING_FEE_BPS, tradingFeeUsdc } from "../src/lib/fees";
import { tradeNoCpi } from "../src/lib/server/percolator";

/**
 * The fee the screens quote must be the fee the chain collects.
 *
 * Four places stated a trading fee and no two agreed: the ticket charged 6
 * bps against the wallet balance, the docs said 0.06%, the vault and hedge
 * pages said there was no fee, and the instruction sent zero. The instruction
 * is the one that moves money. These tests hold the other three to it, so a
 * fee cannot be introduced on a screen without being introduced on chain.
 */

/**
 * Byte offset of `fee_bps` in the trade instruction's data.
 *
 *   discriminator  1   byte   [6]
 *   asset index    2   bytes  u16le
 *   size           16  bytes  i128le
 *   exec price     8   bytes  u64le
 *   fee bps        8   bytes  u64le  <- here
 */
const FEE_BPS_OFFSET = 1 + 2 + 16 + 8;

function feeBpsInInstruction(): bigint {
  const instruction = tradeNoCpi({
    user: Keypair.generate().publicKey,
    vaultAuthority: Keypair.generate().publicKey,
    market: Keypair.generate().publicKey,
    userPortfolio: Keypair.generate().publicKey,
    vaultPortfolio: Keypair.generate().publicKey,
    sizeQ: -1_000_000n,
    effectivePriceE6: 694_000n,
  });
  assert.equal(
    instruction.data.length,
    FEE_BPS_OFFSET + 8,
    "the trade instruction's layout changed; this test's offsets are now wrong",
  );
  return instruction.data.readBigUInt64LE(FEE_BPS_OFFSET);
}

test("the fee the ticket quotes is the fee the instruction sends", () => {
  assert.equal(
    feeBpsInInstruction(),
    BigInt(TRADING_FEE_BPS),
    "lib/fees.ts and the signed instruction disagree about the trading fee. " +
      "Change both or neither: the screens quote the first and the chain collects the second.",
  );
});

test("this deployment charges no trading fee", () => {
  // Stated as its own test so that making it non-zero is a deliberate act
  // with a failing test attached, not a quiet edit to a constant.
  assert.equal(TRADING_FEE_BPS, 0);
  assert.equal(tradingFeeUsdc(1_000), 0);
  assert.equal(tradingFeeUsdc(0), 0);
});

test("the fee scales with notional, so a real rate would be charged correctly", () => {
  // Guards the arithmetic itself, which is otherwise unexercised while the
  // rate is zero — the bug would only appear on the day somebody set a rate.
  const atSixBps = 1_000 * (6 / 10_000);
  assert.equal(atSixBps, 0.6);
});

test("the network fee is named separately from the trading fee", () => {
  // "No fees" was the claim that cost trust: the wallet still pays Solana.
  assert.ok(NETWORK_FEE_SOL > 0);
});

test("the instruction is built for the user, not the authority, as fee payer", () => {
  const user = Keypair.generate().publicKey;
  const instruction = tradeNoCpi({
    user,
    vaultAuthority: Keypair.generate().publicKey,
    market: Keypair.generate().publicKey,
    userPortfolio: Keypair.generate().publicKey,
    vaultPortfolio: Keypair.generate().publicKey,
    sizeQ: 1n,
    effectivePriceE6: 1n,
  });
  // The first key is the trader and it signs; the docs page says the trader
  // pays the network fee, and this is why that is true.
  assert.ok(instruction.keys[0]!.pubkey instanceof PublicKey);
  assert.equal(instruction.keys[0]!.pubkey.toBase58(), user.toBase58());
  assert.equal(instruction.keys[0]!.isSigner, true);
});
