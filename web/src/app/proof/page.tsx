import type { Metadata } from "next";
import Link from "next/link";
import { SiteTop } from "@/components/SiteTop";
import { Footer } from "@/components/Footer";
import { publishedResolution, thresholdMarkets } from "@/lib/server/data";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export const metadata: Metadata = {
  title: "Resolutions — Parallel",
  description:
    "Every threshold market Parallel has run, how it resolved, and the measurements " +
    "behind each outcome.",
};

/**
 * The index of threshold markets and their outcomes.
 *
 * Deliberately shows markets that have *not* resolved, including ones whose
 * moment has passed with nothing published. A page that listed only settled
 * markets would let an awkward one quietly not exist.
 */

const when = (iso: string): string =>
  new Date(iso).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
    hour12: false,
  }) + " UTC";

export default async function ResolutionsPage() {
  const markets = await thresholdMarkets();
  const rows = await Promise.all(
    markets.map(async (market) => ({
      market,
      resolution: await publishedResolution(market.id),
    })),
  );
  const now = Date.now();

  return (
    <main id="main">
      <SiteTop />

      <div className="doc" style={{ gridTemplateColumns: "1fr" }}>
        <article className="doc-body" style={{ maxWidth: 900 }}>
          <p className="eyebrow">RESOLUTIONS</p>
          <h1 className="doc-title">Threshold markets</h1>
          <p className="doc-lead">
            Each market asks one question about the street rate and settles on Parallel&rsquo;s
            own index. Every outcome is published with the measurements behind it, so it can be
            checked rather than believed.
          </p>

          {rows.length === 0 && (
            <p style={{ color: "var(--ink2)" }}>No threshold markets are defined yet.</p>
          )}

          <div style={{ display: "grid", gap: 12, marginTop: 28 }}>
            {rows.map(({ market, resolution }) => {
              const due = now >= new Date(market.resolvesAt).getTime();
              const label = resolution
                ? resolution.outcome.toUpperCase()
                : due
                  ? "RESOLUTION DUE"
                  : "OPEN";
              const colour = resolution
                ? resolution.outcome === "void"
                  ? "var(--amb)"
                  : resolution.outcome === "yes"
                    ? "var(--up)"
                    : "var(--dn)"
                : "var(--ink3)";
              return (
                <Link
                  key={market.id}
                  href={`/proof/${market.id}`}
                  style={{
                    display: "block",
                    padding: "18px 20px",
                    border: "1px solid var(--ln2)",
                    borderRadius: 12,
                    textDecoration: "none",
                  }}
                >
                  <span
                    className="mono"
                    style={{ fontSize: 12, letterSpacing: ".08em", color: colour }}
                  >
                    {label}
                  </span>
                  <span
                    style={{
                      display: "block",
                      margin: "6px 0 8px",
                      color: "var(--ink)",
                      fontSize: 17,
                      lineHeight: 1.4,
                    }}
                  >
                    {market.question}
                  </span>
                  <span style={{ fontSize: 13, color: "var(--ink3)" }}>
                    {market.indexMarket} · judged at {when(market.resolvesAt)}
                    {resolution?.observedLocalPerUsd !== null &&
                      resolution !== null && (
                        <> · observed {resolution.observedLocalPerUsd!.toFixed(2)}</>
                      )}
                  </span>
                </Link>
              );
            })}
          </div>

          <p style={{ marginTop: 24, fontSize: 15, color: "var(--ink3)" }}>
            A view on an open question is taken as a leveraged position on the index it settles
            on, not as a binary payout. Each market above links to its own page, which says so
            before it offers a side.
          </p>

          <p style={{ marginTop: 20, fontSize: 15, color: "var(--ink3)" }}>
            The question, threshold and deciding moment for each market are fixed in{" "}
            <code className="mono">threshold-markets.json</code> in the source repository before
            it opens. Resolution is run by Parallel; the trail is independently checkable, the
            decision to publish is not. Devnet demonstration.
          </p>
        </article>
      </div>

      <Footer />
    </main>
  );
}
