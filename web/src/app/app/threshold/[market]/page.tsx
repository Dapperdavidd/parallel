import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import {
  latestTick,
  publishedResolution,
  thresholdMarket,
  thresholdRules,
} from "@/lib/server/data";
import { distanceFrom, sideFor } from "@/lib/threshold-view";

export const dynamic = "force-dynamic";
export const revalidate = 0;

/**
 * Taking a view on a threshold question.
 *
 * The instrument is a **real leveraged position on the index**, taken
 * on the perps engine with the liquidity vault as counterparty. It is not a
 * binary market: nothing here pays a fixed amount if the threshold is crossed,
 * and the position can be liquidated before the question is even decided.
 *
 * That distinction is the whole reason this page exists rather than a "Yes /
 * No" buy button. A binary payout is what a reader assumes when they see a
 * threshold question, and assuming it here would cost them money. So the page
 * states the question, shows how far the rate is from the threshold, and then
 * hands over to the ordinary ticket with a side already chosen — where the
 * leverage, the liquidation price and the maximum loss are all visible.
 *
 * It does not place the trade. Arriving from a question is not consent to a
 * particular position.
 */

interface Props {
  params: Promise<{ market: string }>;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { market } = await params;
  const def = await thresholdMarket(market);
  if (!def) return { title: "Threshold market — Parallel" };
  return {
    title: `${def.question} — Parallel`,
    description:
      "Take a view on this question with a leveraged position on Parallel's own " +
      "index. Not a binary payout.",
  };
}

const when = (iso: string): string =>
  `${new Date(iso).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
    hour12: false,
  })} UTC`;

/** Local currency per USD, to the precision the question is asked in. */
const rate = (n: number): string => n.toFixed(2);

export default async function ThresholdPage({ params }: Props) {
  const { market: id } = await params;
  const def = await thresholdMarket(id);
  if (!def) notFound();

  const [rules, resolution, tick] = await Promise.all([
    thresholdRules(),
    publishedResolution(id),
    latestTick(def.indexMarket),
  ]);

  const now = Date.now();
  const opens = new Date(def.opensAt).getTime();
  const closes = new Date(def.closesAt).getTime();
  const resolves = new Date(def.resolvesAt).getTime();

  const phase =
    now < opens ? "upcoming" : now < closes ? "open" : now < resolves ? "closed" : "due";

  const observed = tick?.median ?? null;
  const fresh = tick ? now - new Date(tick.ts).getTime() <= 6 * 60_000 : false;
  /**
   * Where the rate sits relative to the threshold *now*.
   *
   * Deliberately not called a probability. It is one measurement against one
   * number, and presenting it as odds would invent a confidence the index does
   * not have.
   */
  const distance = distanceFrom(observed, def.thresholdLocalPerUsd);
  const currency = def.indexMarket.split("/")[1] ?? "";

  /**
   * The side of the perp that profits under each answer.
   *
   * From `threshold-view.ts` rather than written here, because an inversion
   * would send somebody into the opposite position to the view they came to
   * take and nothing on the screen would look wrong.
   * `web/test/threshold-view.test.ts` pins it.
   */
  const yesSide = sideFor(def.direction, "yes");
  const noSide = sideFor(def.direction, "no");

  /**
   * The threshold written the way the question writes it.
   *
   * Generic rather than hardcoded to the naira: a second market in another
   * currency would otherwise render a ₦ in front of a rand figure, which is
   * exactly the kind of invented detail this codebase keeps catching.
   */
  const level = `${rate(def.thresholdLocalPerUsd)} ${currency}/USD`;

  const sides = [
    {
      key: "yes",
      side: yesSide,
      heading: def.direction === "above" ? `Above ${level}` : `Below ${level}`,
      body:
        def.direction === "above"
          ? `Gains if ${currency} weakens past the threshold, loses if it does not. How much depends on how far the rate moves.`
          : `Gains if ${currency} holds stronger than the threshold, loses if it does not. How much depends on how far the rate moves.`,
      cta: `${yesSide === "long" ? "Long" : "Short"} ${def.indexMarket}`,
    },
    {
      key: "no",
      side: noSide,
      heading: def.direction === "above" ? `At or below ${level}` : `At or above ${level}`,
      body:
        def.direction === "above"
          ? `Gains if ${currency} holds, loses if it weakens past the threshold. How much depends on how far the rate moves.`
          : `Gains if ${currency} weakens, loses if it holds. How much depends on how far the rate moves.`,
      cta: `${noSide === "long" ? "Long" : "Short"} ${def.indexMarket}`,
    },
  ];

  return (
    <>
      <div style={{ display: "flex", alignItems: "baseline", gap: 12, flexWrap: "wrap" }}>
        <p className="eyebrow" style={{ margin: 0 }}>
          THRESHOLD MARKET
        </p>
        <span
          className="mono"
          style={{
            fontSize: 12,
            letterSpacing: ".08em",
            color: phase === "open" ? "var(--up)" : "var(--ink3)",
          }}
        >
          {phase === "upcoming" && `OPENS ${when(def.opensAt)}`}
          {phase === "open" && `OPEN · POSITIONS CLOSE ${when(def.closesAt)}`}
          {phase === "closed" && `CLOSED · JUDGED ${when(def.resolvesAt)}`}
          {phase === "due" && (resolution ? resolution.outcome.toUpperCase() : "RESOLUTION DUE")}
        </span>
      </div>

      <h1 style={{ fontSize: 26, lineHeight: 1.3, margin: "10px 0 0", maxWidth: "34ch" }}>
        {def.question}
      </h1>

      {resolution && (
        <div className="card" style={{ marginTop: 16, padding: "16px 20px", maxWidth: "70ch" }}>
          <b style={{ display: "block", fontSize: 15, marginBottom: 6 }}>
            Answered: {resolution.outcome.toUpperCase()}
          </b>
          <p style={{ margin: 0, fontSize: 14, color: "var(--ink2)" }}>
            {resolution.observedLocalPerUsd === null
              ? "Voided — the deciding window did not produce enough usable measurements."
              : `Observed ${rate(resolution.observedLocalPerUsd)} ${currency}/USD across the deciding window.`}{" "}
            <Link href={`/proof/${def.id}`}>See every measurement behind it</Link>
          </p>
        </div>
      )}

      {/* The measurement, said as a measurement. Once a question is judged
          this is history, not the answer, so it says so — the page used to
          lead with "Distance +6.80" above a published NO, which reads as a
          contradiction even though both are true of different moments. */}
      {resolution && (
        <p style={{ margin: "18px 0 0", fontSize: 13, color: "var(--ink3)" }}>
          Where the rate is now, after the fact. It has no bearing on the answer above, which
          was judged on the window ending {when(def.resolvesAt)}.
        </p>
      )}
      <div className="card" style={{ marginTop: resolution ? 8 : 22, padding: "18px 20px" }}>
        <div style={{ display: "flex", gap: 36, flexWrap: "wrap" }}>
          <span style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={{ fontSize: 13, color: "var(--ink3)" }}>
              {resolution ? "Index now (after the fact)" : "Index now"}
            </span>
            <b className="mono" style={{ fontSize: 22, fontWeight: 500 }}>
              {observed === null ? "—" : `${rate(observed)} ${currency}/USD`}
            </b>
            {tick && (
              <span style={{ fontSize: 12, color: fresh ? "var(--ink3)" : "var(--amb)" }}>
                measured {when(tick.ts)}
                {!fresh && " · stale"}
              </span>
            )}
          </span>
          <span style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={{ fontSize: 13, color: "var(--ink3)" }}>Threshold</span>
            <b className="mono" style={{ fontSize: 22, fontWeight: 500 }}>
              {rate(def.thresholdLocalPerUsd)} {currency}/USD
            </b>
            <span style={{ fontSize: 12, color: "var(--ink3)" }}>
              {def.direction === "above" ? "strictly above" : "strictly below"} to answer yes
            </span>
          </span>
          <span style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={{ fontSize: 13, color: "var(--ink3)" }}>Distance</span>
            <b
              className="mono"
              style={{
                fontSize: 22,
                fontWeight: 500,
                color: distance === null ? undefined : distance > 0 ? "var(--up)" : "var(--dn)",
              }}
            >
              {distance === null ? "—" : `${distance > 0 ? "+" : ""}${rate(distance)}`}
            </b>
            <span style={{ fontSize: 12, color: "var(--ink3)" }}>
              {resolution ? "not what the answer rests on" : "one measurement, not a probability"}
            </span>
          </span>
        </div>
      </div>

      {/* The disclosure that decides whether this page is honest. It is above
          the buttons on purpose. */}
      <div
        className="card"
        style={{
          marginTop: 16,
          padding: "16px 20px",
          borderColor: "var(--amb)",
          maxWidth: "70ch",
        }}
      >
        <b style={{ display: "block", fontSize: 15, marginBottom: 6 }}>
          This is a leveraged index position, not a binary payout.
        </b>
        <p style={{ margin: 0, fontSize: 14, color: "var(--ink2)", lineHeight: 1.55 }}>
          Taking a view here opens an ordinary position on the {def.indexMarket} index, with
          Parallel&rsquo;s liquidity vault as counterparty. Nothing pays a fixed amount if the
          threshold is crossed. Your result depends on <em>where the rate goes</em> and by how
          much, not on a yes or no — and because the position is leveraged, it can be liquidated
          before the question is ever judged. The position does not close itself at{" "}
          {when(def.resolvesAt)}; closing it is yours to do.
        </p>
      </div>


      {phase === "open" && (
        <>
          <h2 style={{ fontSize: 18, margin: "28px 0 12px" }}>Take a view</h2>
          <div style={{ display: "grid", gap: 12, gridTemplateColumns: "repeat(auto-fit,minmax(260px,1fr))", maxWidth: 760 }}>
            {sides.map((s) => (
              <div key={s.key} className="card" style={{ padding: "18px 20px" }}>
                <b style={{ display: "block", fontSize: 16, marginBottom: 6 }}>{s.heading}</b>
                <p style={{ margin: "0 0 14px", fontSize: 14, color: "var(--ink3)", lineHeight: 1.5 }}>
                  {s.body}
                </p>
                {/* The side is in the label, not only in a colour: the dot is
                    decoration and carries no meaning on its own. */}
                <Link
                  href={`/app/trade?m=${currency}&side=${s.side}`}
                  className="btn btn-ghost"
                  style={{ display: "inline-flex", alignItems: "center", minHeight: 44 }}
                >
                  <span
                    aria-hidden
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: 999,
                      background: s.side === "long" ? "var(--up)" : "var(--dn)",
                    }}
                  />
                  {s.cta}
                </Link>
              </div>
            ))}
          </div>
          <p style={{ margin: "12px 0 0", fontSize: 13, color: "var(--ink3)", maxWidth: "70ch" }}>
            Both take you to the terminal with that side selected and nothing entered. Size,
            leverage, liquidation price and maximum loss are set and shown there before you sign.
          </p>
        </>
      )}

      {phase === "closed" && (
        <p style={{ marginTop: 24, fontSize: 15, color: "var(--ink2)", maxWidth: "70ch" }}>
          This question is no longer open for new views. It is judged at {when(def.resolvesAt)}{" "}
          from the {rules.windowMinutes} minutes before that moment. Any position you hold on{" "}
          {def.indexMarket} is unaffected by that and remains yours to close.
        </p>
      )}

      {phase === "upcoming" && (
        <p style={{ marginTop: 24, fontSize: 15, color: "var(--ink2)", maxWidth: "70ch" }}>
          This question opens at {when(def.opensAt)}.
        </p>
      )}

      <h2 style={{ fontSize: 18, margin: "32px 0 12px" }}>How it is decided</h2>
      <div className="card" style={{ padding: 0, overflowX: "auto", maxWidth: 760 }}>
        <table className="postable" style={{ minWidth: 420 }}>
          <tbody>
            <tr>
              <td>Deciding moment</td>
              <td className="mono">{when(def.resolvesAt)}</td>
            </tr>
            <tr>
              <td>Measurements used</td>
              <td className="mono">the {rules.windowMinutes} minutes before it</td>
            </tr>
            <tr>
              <td>Voids below</td>
              <td className="mono">
                {rules.minUsableTicks} usable measurements or {rules.minOnChainPushes} on-chain push
              </td>
            </tr>
            <tr>
              <td>Dispute window</td>
              <td className="mono">
                {Math.round(def.disputeWindowMs / 60_000)} minutes after publication
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p style={{ margin: "12px 0 0", fontSize: 13, color: "var(--ink3)", maxWidth: "70ch" }}>
        These terms are fixed in <code className="mono">threshold-markets.json</code> in the
        source repository before the market opens, so they cannot be changed after the rate has
        moved. <Link href={`/proof/${def.id}`}>The proof page</Link> publishes every measurement,
        each venue&rsquo;s own reading, what was rejected, and the arithmetic.
      </p>
    </>
  );
}
