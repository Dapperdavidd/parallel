/**
 * What a trade actually costs. One place, because there were three.
 *
 * The audit of 2026-12-02 found four statements about the trading fee and no
 * two of them agreed:
 *
 *   - the order ticket estimated 0.60 tUSDC on a 1,000 tUSDC position (6 bps),
 *     and checked the wallet balance against it;
 *   - `/docs/trading` said "a trading fee of 0.06% of position size";
 *   - the vault and hedge pages said trades have no fees;
 *   - and the instruction the server actually signs sends a fee of **zero** —
 *     see the final `u64le(0n)` argument in `tradeNoCpi`
 *     (`lib/server/percolator.ts`), which is the `fee_bps` field.
 *
 * The instruction is the only one of the four that moves money, so it wins:
 * **this deployment charges no trading fee.** Everything else now reads from
 * here.
 *
 * The honest version of "zero" still is not "free", which is why the network
 * fee is named separately below. A trade is a Solana transaction and the
 * trader pays for it in SOL; a first trade also rents a portfolio account.
 * Calling the whole thing free and then watching a wallet's SOL drop is how
 * trust goes.
 */

/**
 * The protocol trading fee, in basis points of position size.
 *
 * Zero, and not a placeholder for a number somebody intends to add: if this
 * becomes non-zero, the same change has to go into the `fee_bps` argument of
 * the trade instruction, or the ticket will start charging for something the
 * chain does not collect. `test/fees.test.ts` holds the two together.
 */
export const TRADING_FEE_BPS = 0;

/** What a trade costs in protocol fees, given its notional. */
export function tradingFeeUsdc(notionalUsdc: number): number {
  return notionalUsdc * (TRADING_FEE_BPS / 10_000);
}

/**
 * The base Solana fee for one signature, in SOL.
 *
 * A trade is one transaction with two signatures (the trader and the market's
 * liquidity authority), but the trader is the fee payer for a single
 * lamports-per-signature charge at devnet's default rate. Priority fees are
 * not added by this app.
 */
export const NETWORK_FEE_SOL = 0.000005;

/**
 * Rent for a Percolator portfolio account, in SOL, paid once on a first trade.
 *
 * Measured during spike 7 (`src/spikes/spike7-fund.ts` funds 0.12 SOL per
 * wallet against this). It is refundable when the account is closed, so it is
 * a deposit rather than a cost — described as such wherever it is shown.
 */
export const PORTFOLIO_RENT_SOL = 0.066;
