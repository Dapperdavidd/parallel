"use client";

import { AppLink } from "./AppLink";
import { fmt, premium, type Market } from "@/lib/mock";
import { useMarkets, type MarketView } from "@/lib/live";

function CurrencyBadge({ m, small = false }: { m: Market; small?: boolean }) {
  return (
    <span
      className={small ? "cur sm" : "cur"}
      style={{ fontSize: m.sym.length > 2 ? (small ? 10 : 12) : small ? 13 : 15 }}
    >
      {m.sym}
    </span>
  );
}

export function StatusPill({
  m,
  paused,
  reason,
  loading,
}: {
  m: Market;
  paused?: boolean;
  /** Plain words from the index, when there are any. */
  reason?: string | null;
  /** The market board has not answered yet. */
  loading?: boolean;
}) {
  /*
   * Before the board answers, say nothing.
   *
   * The price cell already does this — it shows dots rather than the sample
   * figure, because a stale number read as a live one. The status cell was
   * left showing the listing *tier*, so a paused market announced itself as
   * "Live" for as long as the first read took, which is exactly as long as a
   * first glance lasts. Dots here too, for the same reason and in the same
   * shape.
   */
  if (loading) {
    return (
      <span className="status" title="Checking whether this market is accepting positions">
        <span className="dot" style={{ background: "var(--ink3)" }} />
        ·&nbsp;&nbsp;·&nbsp;&nbsp;·
      </span>
    );
  }
  // A paused market is not a tier — it is a market whose sources went away,
  // and it must not read as "Live" while that is true.
  if (paused) {
    return (
      <span className="status" title={reason ?? "Not enough live sources — no new positions"}>
        <span className="dot" style={{ background: "var(--dn)" }} />
        Paused
      </span>
    );
  }
  const isLive = m.st === "Live";
  return (
    <span className="status">
      <span className="dot" style={{ background: isLive ? "var(--up)" : "var(--amb)" }} />
      {m.st}
    </span>
  );
}

/**
 * The market rows used on the landing page and the in-app Markets board.
 * `codes` decides which markets show, so the landing can display a slice.
 */
export function MarketRows({ codes }: { codes: string[] }) {
  /**
   * Live prices where the index has them, and nothing where it does not.
   *
   * This table used to render the sample price from `lib/mock.ts` for the
   * moment before the first `/api/markets` read landed, then swap it. So
   * USD/INR appeared live at its 2026-11-20 sample price and turned paused a
   * beat later — the one market in the list that was actually paused looked
   * open for as long as anybody's first glance lasts.
   */
  const live = useMarkets();
  const byCode = (c: string): MarketView => live.find((m) => m.c === c) ?? live[0]!;

  return (
    <>
      <div className="mrow head">
        <span>MARKET</span>
        <span className="hide-sm">MAX LEVERAGE</span>
        <span>STREET PRICE</span>
        <span>VS OFFICIAL</span>
        <span className="hide-sm">STATUS</span>
        <span className="hide-sm" style={{ textAlign: "right" }}>REGION</span>
      </div>
      {codes.map((c) => {
        const m = byCode(c);
        const p = premium(m);
        return (
          <AppLink className="mrow" key={c} href={`/app/trade?m=${m.c}`}>
            <span style={{ display: "flex", alignItems: "center", gap: 14 }}>
              <CurrencyBadge m={m} />
              <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                <b style={{ fontWeight: 500 }}>USD/{m.c}</b>
                <span style={{ fontSize: 13, color: "var(--ink3)" }}>{m.name}</span>
              </span>
            </span>
            <span className="mono hide-sm">{m.lev}x</span>
            <span
              className="mono"
              style={m.live ? undefined : { color: "var(--ink3)" }}
              title={
                m.loading
                  ? "Reading the index…"
                  : m.priceIsLastObserved && m.priceAgeSeconds !== null
                    ? "This market is not publishing a price now. This is the last one we measured."
                    : m.priceIsSample
                      ? "The index has no price for this market."
                      : undefined
              }
            >
              {m.loading ? "·  ·  ·" : m.priceIsSample ? "—" : fmt(m.px, m.dp)}
            </span>
            <span
              className="mono"
              style={
                m.live ? { color: p >= 0 ? "var(--amb)" : "var(--ink2)" } : { color: "var(--ink3)" }
              }
            >
              {m.loading || m.priceIsSample ? (
                "—"
              ) : (
                <>
                  {p >= 0 ? "+" : ""}
                  {p.toFixed(1)}%
                </>
              )}
            </span>
            <span className="hide-sm">
              <StatusPill m={m} paused={m.paused} loading={m.loading} />
            </span>
            <span className="hide-sm" style={{ textAlign: "right", color: "var(--ink2)", fontSize: 14 }}>
              {m.reg}
            </span>
          </AppLink>
        );
      })}
    </>
  );
}

export { CurrencyBadge };
