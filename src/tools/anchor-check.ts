/**
 * Can a flat market's settlement clock be closed without a trade?
 *
 * The engine settles an asset only while it carries exposure, so a market
 * nobody holds accrues latent staleness and its first trade opens a gap the
 * size of it. `ConfigureAuthMark` contains the one path that would fix that
 * at the root: `reset_empty_asset_oracle_anchor_view` sets the asset's
 * `slot_last` and the market's `current_slot` to the same slot in one
 * instruction (`reference/percolator-prog/src/v16_program.rs`, ~7078).
 *
 * Its gate is `require_asset_active_for_oracle_reconfiguration_view` (~6985).
 * For a *permissionless* asset it asks only that the asset be active and hold
 * no position or loss state. For **asset 0** — which is every market we run —
 * it additionally requires the whole market to be quiet: no positive PnL
 * anywhere, no stale certificates, no bad-debt or negative-PnL accounts, and
 * `loss_stale_active` clear. That extra clause is the whole story, and it is
 * why DECISIONS §7.41's plan did not survive contact.
 *
 * This reads the chain and says, per market, whether the gate would pass and
 * which clause fails if not. It sends nothing. With `--simulate` it also asks
 * the cluster to simulate the instruction, which turns the verdict from a
 * reading of the source into an answer from the program itself.
 *
 *   npm run anchor:check
 *   npm run anchor:check -- --simulate
 */

import { PublicKey, Transaction } from "@solana/web3.js";
import {
  getAccountData,
  getConnection,
  loadOrCreateWallet,
  nowSlot,
} from "../lib/solana.js";
import { assetEngineOffset, encConfigureAuthMark, ixAuthMark } from "../lib/percolator.js";
import { parseAsset, parseMarketGroup } from "../vendor/percolator-v16/index.js";
import { loadRegistry } from "../lib/registry.js";

const DIM = "\x1b[2m", OFF = "\x1b[0m", GREEN = "\x1b[32m", YELLOW = "\x1b[33m";

/** Every clause of the asset-0 gate, named the way the program names it. */
export function blockers(
  group: ReturnType<typeof parseMarketGroup>,
  asset: ReturnType<typeof parseAsset>,
): string[] {
  const out: string[] = [];
  if (asset.lifecycle !== 2) out.push(`lifecycle ${asset.lifecycle} (needs 2)`);
  if (asset.oiEffLongQ !== 0n || asset.oiEffShortQ !== 0n) out.push("asset holds open interest");
  if (asset.storedPosCountLong + asset.storedPosCountShort !== 0n) {
    out.push("asset holds stored positions");
  }
  if (group.mode !== 0) out.push(`market mode ${group.mode}`);
  if (group.bankruptcyHlockActive !== 0) out.push("bankruptcy lock active");
  if (group.thresholdStressActive !== 0) out.push("threshold stress active");
  // The asset-0 clause.
  if (group.pnlPosTot !== 0n) out.push(`pnl_pos_tot ${group.pnlPosTot}`);
  if (group.staleCertificateCount !== 0n) {
    out.push(`stale_certificate_count ${group.staleCertificateCount}`);
  }
  if (group.bStaleAccountCount !== 0n) out.push(`b_stale_account_count ${group.bStaleAccountCount}`);
  if (group.negativePnlAccountCount !== 0n) {
    out.push(`negative_pnl_account_count ${group.negativePnlAccountCount}`);
  }
  if (group.lossStaleActive !== 0) out.push("loss_stale_active");
  return out;
}

async function main(): Promise<void> {
  const simulate = process.argv.includes("--simulate");
  const registry = loadRegistry();
  if (!registry) throw new Error("no market registry — run market:create first");

  const conn = getConnection();
  const admin = simulate ? loadOrCreateWallet("oracle-authority") : null;
  const slot = await nowSlot(conn);
  console.log(`chain slot ${slot}\n`);

  let reachable = 0;
  for (const entry of registry.markets) {
    const market = new PublicKey(entry.market);
    const data = await getAccountData(conn, market);
    const group = parseMarketGroup(data);
    const asset = parseAsset(data, assetEngineOffset(entry.assetIndex), entry.assetIndex);
    const why = blockers(group, asset);
    const gap = group.currentSlot - asset.slotLast;

    const head = `${entry.id.padEnd(9)} gap ${String(gap).padStart(8)} slots`;
    if (why.length === 0) {
      reachable++;
      console.log(`${GREEN}${head}  reconfiguration reachable${OFF}`);
    } else {
      console.log(`${head}  ${YELLOW}blocked${OFF} ${DIM}${why.join(", ")}${OFF}`);
    }

    if (simulate && admin) {
      // Ask the program rather than the source. Nothing is signed into the
      // ledger: `simulateTransaction` runs against a cloned bank state.
      const tx = new Transaction().add(
        ixAuthMark(
          admin.publicKey,
          market,
          encConfigureAuthMark(
            {
              assetIndex: entry.assetIndex,
              marketId: asset.marketId,
              nowSlot: slot,
              initialMarkE6: asset.effectivePrice,
              observationSequence: 0n,
              authorityEpoch: 0n,
            },
            entry.authMarkWire,
          ),
        ),
      );
      tx.feePayer = admin.publicKey;
      tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
      const sim = await conn.simulateTransaction(tx, [admin]);
      const err = sim.value.err;
      console.log(
        `${DIM}          simulated: ${err === null ? "would succeed" : JSON.stringify(err)}${OFF}`,
      );
    }
  }

  console.log(
    `\n${reachable} of ${registry.markets.length} markets could be re-anchored without a trade.`,
  );
  if (reachable === 0) {
    console.log(
      `${DIM}Every one is held by the asset-0 clause of the gate. Clearing stored PnL on\n` +
        `every portfolio in a market is the prerequisite; see DECISIONS.md §7.53.${OFF}`,
    );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
