import { tryChain } from "@/lib/server/chain-read";
import { vaultSnapshot } from "@/lib/server/vaults";
import { CEILINGS, route } from "@/lib/server/request";
import { ok, reject } from "@/lib/server/respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

/**
 * The trade terminal's liquidity panel.
 *
 * There is deliberately no synthetic order book on Parallel: trades match an
 * isolated Percolator vault. This exposes the same chain snapshot as /vaults
 * so the terminal can show the capital and caps that actually stand behind a
 * market.
 */
export const GET = route("vaults", { ceiling: CEILINGS.read, sameOrigin: false }, async () => {
  // The /vaults page already degrades rather than reporting a made-up balance;
  // this route used to throw the dropped read straight out as a 500. The
  // terminal's liquidity panel treats any non-ok answer the same way, so the
  // only thing the 500 changed was who it blamed.
  const snapshot = await tryChain(() => vaultSnapshot());
  if (!snapshot) {
    reject("unavailable", "Devnet did not answer, so the vault figures are not readable");
  }
  return ok(snapshot!, {
    // A vault's capital changes with every trade, but not every second.
    "Cache-Control": "public, max-age=5, stale-while-revalidate=25",
  });
});
