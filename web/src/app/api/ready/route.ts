import { Connection } from "@solana/web3.js";
import { latestTicks, listMarkets, schemaReport } from "@/lib/server/data";
import { mode, rpcUrl } from "@/lib/server/env";
import { keeperFreshness, openable } from "@/lib/server/freshness";
import { CEILINGS, route } from "@/lib/server/request";
import { ok } from "@/lib/server/respond";

/**
 * Readiness: can this process actually serve a trader?
 *
 * Four dependencies, checked independently so the answer says *which* one is
 * down rather than just "not ready": the market registry, the index store, the
 * keeper, and devnet. Each failure is reported rather than thrown, because a
 * readiness probe that 500s tells an operator less than one that explains
 * itself.
 *
 * The keeper is a separate check from the store for a reason. The store
 * answering is not the same as the index being written: every tick in it can
 * say `status: "ok"` while the process that produces them has been dead for
 * days. This probe used to count exactly those rows as healthy and report a
 * deployment ready to trade on a week-old price. It now counts only markets
 * that are actually tradable, and fails outright when the newest tick in the
 * whole store has aged out.
 *
 * The HTTP status is the machine-readable part — 200 when a trade could be
 * placed, 503 when it could not — so this can sit behind an uptime check
 * without a body parser.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * How long a dependency may take before readiness calls it down.
 *
 * Four seconds was too tight. The first Supabase call in a cold process spends
 * about three on connection setup, so a perfectly healthy deployment reported
 * "the index store did not answer" on its first probe — and a readiness check
 * that cries wolf is worse than none, because the response is to stop reading
 * it. Eight is comfortably past a cold start and still well inside the
 * sixty-second interval an uptime check would use.
 */
const CHECK_TIMEOUT_MS = 8_000;

interface Check {
  name: string;
  ok: boolean;
  detail: string;
  /**
   * Whether `ready` depends on this one.
   *
   * Added because not every fault is the same fault. A missing `faucet_claims`
   * table stops a new user getting test funds — which it did, silently, while
   * this probe reported the deployment healthy — but it does not stop a funded
   * wallet trading. Answering 503 would say trading is unavailable, which
   * would be untrue, and a status page that cries wolf gets ignored.
   *
   * So the three dependencies a trade needs gate `ready`; everything else is
   * reported, and sets `degraded`.
   */
  required: boolean;
}

async function within<T>(work: Promise<T>, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, rejectWith) => {
        timer = setTimeout(
          () => rejectWith(new Error(`${label} did not answer in ${CHECK_TIMEOUT_MS}ms`)),
          CHECK_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const describe = (error: unknown): string =>
  error instanceof Error ? error.message : "failed";

export const GET = route("ready", { ceiling: CEILINGS.read, sameOrigin: false }, async () => {
  const checks: Check[] = [];

  let liveMarkets = 0;
  let openMarketIds: string[] = [];
  let totalMarkets = 0;
  try {
    const markets = await within(listMarkets(), "the market registry");
    totalMarkets = markets.length;
    checks.push({
      name: "registry",
      ok: markets.length > 0,
      detail: `${markets.length} markets configured`,
      required: true,
    });
  } catch (error) {
    checks.push({ name: "registry", ok: false, detail: describe(error), required: true });
  }

  let keeperDetail = "not reached";
  let keeperOk = false;
  let lastIndexWriteAt: string | null = null;
  let lastPushTx: string | null = null;
  try {
    const ticks = await within(latestTicks(), "the index store");
    const all = [...ticks.values()];
    // Tradable, not merely stored: source health and age, from the same
    // definition the quote and prepare routes enforce.
    openMarketIds = [...ticks.entries()]
      .filter(([, tick]) => openable(tick).ok)
      .map(([id]) => id);
    liveMarkets = openMarketIds.length;
    checks.push({
      name: "index",
      ok: liveMarkets > 0,
      detail: `${liveMarkets} of ${totalMarkets || ticks.size} markets priced and fresh`,
      required: true,
    });

    const keeper = keeperFreshness(all);
    keeperOk = keeper.fresh;
    lastIndexWriteAt = keeper.asOf;
    keeperDetail = keeper.fresh
      ? `last index write ${keeper.ageSeconds}s ago`
      : (keeper.staleBecause ?? "the keeper has stopped");

    // The newest tick that actually reached the chain, so an operator can see
    // a keeper that is measuring but failing to push.
    lastPushTx =
      all
        .filter((tick) => tick.pushedTx)
        .sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0))[0]?.pushedTx ?? null;
  } catch (error) {
    checks.push({ name: "index", ok: false, detail: describe(error), required: true });
    keeperDetail = describe(error);
  }
  checks.push({ name: "keeper", ok: keeperOk, detail: keeperDetail, required: true });

  // Index freshness does not prove that Percolator will accept an opening
  // trade. The keeper's public health probe reads the settlement gate on chain.
  let settlementBlockedMarkets: string[] = [];
  const signerUrl = process.env.PARALLEL_SIGNER_URL;
  if (signerUrl) {
    try {
      const response = await within(fetch(new URL("/health", signerUrl), { cache: "no-store" }), "keeper health");
      const health = (await response.json()) as {
        ok?: boolean;
        problems?: string[];
        warnings?: string[];
        keeper?: { marketsLossStale?: string[] };
      };
      settlementBlockedMarkets = health.keeper?.marketsLossStale ?? [];
      // This count claims markets where a new position can open. Fresh index
      // ticks alone do not cancel an on-chain settlement lock.
      liveMarkets = openMarketIds.filter((id) => !settlementBlockedMarkets.includes(id)).length;
      checks.push({
        name: "settlement",
        ok: response.ok && settlementBlockedMarkets.length === 0,
        detail: settlementBlockedMarkets.length
          ? `refusing new positions: ${settlementBlockedMarkets.join(", ")}`
          : response.ok ? "keeper reports no settlement blocks" : (health.problems ?? ["keeper health unavailable"]).join("; "),
        required: false,
      });
    } catch (error) {
      checks.push({ name: "settlement", ok: false, detail: describe(error), required: false });
    }
  }

  try {
    const slot = await within(new Connection(rpcUrl(), "confirmed").getSlot("confirmed"), "devnet");
    checks.push({ name: "devnet", ok: slot > 0, detail: `slot ${slot}`, required: true });
  } catch (error) {
    checks.push({ name: "devnet", ok: false, detail: describe(error), required: true });
  }

  /**
   * The tables this app writes to.
   *
   * `faucet_claims` was missing from the live database and nothing noticed:
   * readiness was green, and every faucet request answered 500, so no new
   * wallet could be funded. A skipped deployment step
   * (`src/lib/store/schema.sql`) is invisible until a user hits the one path
   * that needs it.
   */
  try {
    const schema = await within(schemaReport(), "the database schema");
    checks.push({
      name: "schema",
      ok: schema.missing.length === 0,
      detail: !schema.checked
        ? "no database configured; using local files"
        : schema.missing.length === 0
          ? "every table present"
          : `missing: ${schema.missing.join(", ")} — apply src/lib/store/schema.sql`,
      required: false,
    });
  } catch (error) {
    checks.push({ name: "schema", ok: false, detail: describe(error), required: false });
  }

  const ready = checks.every((check) => !check.required || check.ok);
  const degraded = checks.some((check) => !check.required && !check.ok);
  const body = {
    ready,
    /** True when something is wrong that does not stop a trade. */
    degraded,
    mode: mode(),
    /** Markets a position could be opened on right now — not merely stored. */
    marketsLive: liveMarkets,
    marketsTotal: totalMarkets,
    settlementBlockedMarkets,
    lastIndexWriteAt,
    lastPushTx,
    checks,
    at: new Date().toISOString(),
  };
  return ready
    ? ok(body)
    : new Response(JSON.stringify(body), {
        status: 503,
        headers: { "content-type": "application/json", "Cache-Control": "no-store" },
      });
});
