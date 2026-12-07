/**
 * The three numbers the loss-stale risk gate actually compares.
 *
 * Read-only. Prints, per market, the header's stored `current_slot`, the
 * asset's `slot_last`, the gap between them, whether the asset carries open
 * interest, and the header's `loss_stale_active` flag.
 *
 *   npm run lock:state                       # every registry market
 *   npm run lock:state -- <marketAccount>…   # any market, including probes
 *
 * Codex's §7.32 reading is that a risk-increasing trade is refused with
 * `EngineLockActive` whenever an Active asset has exposure and
 * `slot_last < current_slot`. If that is right, the gate is not about how far
 * behind the asset is — any gap at all is enough once there is open interest —
 * and `current_slot` is a *stored* field, not the wall clock. That second part
 * is what the throwaway markets in §7.31 missed: nothing ever advanced their
 * `current_slot`, so they could never have reproduced the fault.
 */

import { Connection, PublicKey } from "@solana/web3.js";
import { assetEngineOffset } from "../lib/percolator.js";
import { loadRegistry } from "../lib/registry.js";
import { parseAsset, parseMarketGroup } from "../vendor/percolator-v16/index.js";

const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const OFF = "\x1b[0m";

const conn = new Connection(
  process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com",
  "confirmed",
);

const given = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const registry = loadRegistry();
const targets: { label: string; address: string }[] =
  given.length > 0
    ? given.map((address) => ({ label: `${address.slice(0, 8)}…`, address }))
    : (registry?.markets ?? []).map((m) => ({ label: m.id, address: m.market }));

if (targets.length === 0) throw new Error("no markets to inspect");

const wallClock = BigInt(await conn.getSlot("confirmed"));
console.log(`\n${BOLD}Loss-stale state${OFF}  ${DIM}wall-clock slot ${wallClock}${OFF}\n`);
console.log(
  `${DIM}${"market".padEnd(14)}${"current_slot".padStart(14)}${"slot_last".padStart(14)}` +
    `${"gap".padStart(12)}${"  OI".padEnd(6)}${"loss_stale".padStart(11)}${OFF}`,
);

const refusing: string[] = [];
for (const { label, address } of targets) {
  const info = await conn.getAccountInfo(new PublicKey(address), "confirmed");
  if (!info) {
    console.log(`${label.padEnd(14)} ${RED}unreadable${OFF}`);
    continue;
  }
  const group = parseMarketGroup(info.data);
  const asset = parseAsset(info.data, assetEngineOffset(0), 0);
  const gap = group.currentSlot - asset.slotLast;
  // Exposure is what makes an Active asset contribute to the loss-stale
  // summary at all: open interest on either side, or a stored position.
  const exposed =
    asset.oiEffLongQ > 0n ||
    asset.oiEffShortQ > 0n ||
    asset.storedPosCountLong > 0n ||
    asset.storedPosCountShort > 0n;
  const stale = group.lossStaleActive !== 0;
  // The header flag is not the verdict. It reads 1 on a flat market that is
  // millions of slots behind and trading perfectly, which is twelve of the
  // thirteen below. Only exposure plus a positive gap refuses a trade.
  if (exposed && gap > 0n) refusing.push(label);

  const tone = exposed && gap > 0n ? RED : gap > 0n ? "" : GREEN;
  console.log(
    `${label.padEnd(14)}${String(group.currentSlot).padStart(14)}` +
      `${String(asset.slotLast).padStart(14)}${tone}${String(gap).padStart(12)}${OFF}` +
      `${(exposed ? "  yes" : "  no").padEnd(6)}${(stale ? `${RED}1${OFF}` : `${GREEN}0${OFF}`).padStart(11 + (stale ? 9 : 9))}`,
  );
}

console.log(
  `\n${DIM}A risk-increasing trade is refused (0x15) where the asset is exposed and the\n` +
    `gap is positive. A close reduces risk and is allowed either way.${OFF}`,
);
if (refusing.length > 0) {
  console.log(
    `${RED}Refusing new positions: ${refusing.join(", ")}.${OFF}` +
      ` ${DIM}Run crank:recover to close the gap.${OFF}\n`,
  );
} else {
  console.log(
    `${GREEN}No market is refusing new positions.${OFF}` +
      ` ${DIM}A loss_stale of 1 on a flat market does not block a trade.${OFF}\n`,
  );
}
