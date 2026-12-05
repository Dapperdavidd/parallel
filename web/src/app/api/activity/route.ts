import { activityReport } from "@/lib/server/data";
import { CEILINGS, route } from "@/lib/server/request";
import { ok } from "@/lib/server/respond";

/**
 * What this deployment has actually done — audit item 34.
 *
 * Counts over the tables this app writes: measurements taken, how many of them
 * reached Solana, positions and Protect records filed after a confirmed
 * signature, questions settled, wallets funded.
 *
 * It is not a growth dashboard. On devnet there is nobody to grow, and a page
 * of invented engagement would be worse than no page. What a reader can do
 * with these numbers is check them: every push is a transaction, every
 * resolution has a published trail, and `/proof` links to both.
 *
 * Each figure is independently null when its count fails, because a zero is a
 * claim that nothing happened and that is a different statement from not
 * knowing.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

export const GET = route(
  "activity",
  { ceiling: CEILINGS.read, sameOrigin: false },
  async (): Promise<Response> => {
    const report = await activityReport();
    return ok(
      { ...report, at: new Date().toISOString() },
      // These move slowly and the page polls; a minute of shared cache keeps
      // six counts off the database on every view.
      { "Cache-Control": "public, max-age=60, stale-while-revalidate=240" },
    );
  },
);
