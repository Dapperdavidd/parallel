import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { SiteTop } from "@/components/SiteTop";
import { Footer } from "@/components/Footer";
import { explorerTx, shortSignature } from "@/lib/explorer";
import {
  publishedResolution,
  thresholdMarket,
  thresholdRules,
  type PublishedEvidence,
  type PublishedResolution,
  type ThresholdMarketDef,
} from "@/lib/server/data";

export const dynamic = "force-dynamic";
export const revalidate = 0;

/**
 * The resolution proof page (audit item 25, and the public half of 24).
 *
 * Written for somebody who does not believe us.
 *
 * That choice decides the whole layout. A page built to look good at a glance
 * would lead with the outcome and hide the method; this one leads with the
 * outcome and then hands over every measurement, every individual source
 * reading behind each one, the arithmetic that turned them into an answer, and
 * a transaction link for each measurement that reached the chain. A reader can
 * re-read the venues, redo the median, and check the signatures without
 * accepting a single claim on this page.
 *
 * Three things it is careful not to do:
 *
 *   1. **Not resolved is not "no".** A market past its moment with nothing
 *      published says resolution is due. Rendering an absent outcome as a
 *      negative one would be the most consequential lie available here.
 *   2. **Failed sources are shown.** A reading that errored appears with its
 *      error rather than being dropped, because which venues were unavailable
 *      is exactly what a sceptic wants to know.
 *   3. **The trusted part is named.** The trail is checkable; the decision to
 *      publish or void is ours. That sentence is on the page, not in a footnote.
 */

const UNITS = "NGN/USD";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ market: string }>;
}): Promise<Metadata> {
  const { market: id } = await params;
  const market = await thresholdMarket(id);
  if (!market) return { title: "Resolution — Parallel" };
  const resolution = await publishedResolution(id);
  const verdict = resolution ? resolution.outcome.toUpperCase() : "awaiting resolution";
  return {
    title: `${market.question} — ${verdict} — Parallel`,
    description:
      `How this market resolved: every measurement, every source reading behind it, ` +
      `and the on-chain transactions. Published so it can be checked.`,
  };
}

const when = (iso: string): string =>
  new Date(iso).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
    hour12: false,
  }) + " UTC";

const clock = (iso: string): string => iso.slice(11, 19);

const sourceLabel = (id: string): string =>
  ({
    quidax: "Quidax",
    luno: "Luno",
    okx_p2p: "OKX P2P",
    binance_p2p: "Binance P2P",
    binance_spot: "Binance spot",
    valr: "VALR",
    criptoya: "CriptoYa",
  })[id] ?? id;

/** Every source named anywhere in the evidence, in a stable column order. */
function sourceColumns(evidence: PublishedEvidence[]): string[] {
  const seen = new Set<string>();
  for (const tick of evidence) for (const r of tick.readings) seen.add(r.id);
  return [...seen].sort();
}

function Verdict({ resolution }: { resolution: PublishedResolution }) {
  const colour =
    resolution.outcome === "void"
      ? "var(--amb)"
      : resolution.outcome === "yes"
        ? "var(--up)"
        : "var(--dn)";
  return (
    <div
      className="doc-note"
      style={{ marginBottom: 28, borderLeft: `3px solid ${colour}`, paddingLeft: 18 }}
    >
      <div
        className="mono"
        style={{ fontSize: 40, lineHeight: 1.1, color: colour, letterSpacing: "-.02em" }}
      >
        {resolution.outcome.toUpperCase()}
      </div>
      <p style={{ margin: "10px 0 0", maxWidth: "68ch" }}>{resolution.reason}</p>
      <p style={{ margin: "8px 0 0", fontSize: 14, color: "var(--ink3)" }}>
        Published {when(resolution.publishedAt)}.
      </p>
    </div>
  );
}

/** The arithmetic, spelled out so it can be redone by hand. */
function Arithmetic({
  market,
  resolution,
}: {
  market: ThresholdMarketDef;
  resolution: PublishedResolution;
}) {
  return (
    <div style={{ overflowX: "auto", margin: "16px 0 8px" }}>
      <table className="postable" style={{ minWidth: 420 }}>
        <tbody>
          <tr>
            <th scope="row" style={{ borderBottom: "1px solid #18181B" }}>
              Measurements in the window
            </th>
            <td>{resolution.usableTicks} usable</td>
          </tr>
          {resolution.rejectedTicks > 0 && (
            <tr>
              <th scope="row" style={{ borderBottom: "1px solid #18181B" }}>
                Rejected as paused or unpriced
              </th>
              <td>{resolution.rejectedTicks}</td>
            </tr>
          )}
          <tr>
            <th scope="row" style={{ borderBottom: "1px solid #18181B" }}>
              Of those, on chain
            </th>
            <td>{resolution.onChainPushes}</td>
          </tr>
          <tr>
            <th scope="row" style={{ borderBottom: "1px solid #18181B" }}>
              Median of their medians
            </th>
            <td>
              {resolution.observedLocalPerUsd === null
                ? "—"
                : `${resolution.observedLocalPerUsd.toFixed(4)} ${UNITS}`}
            </td>
          </tr>
          <tr>
            <th scope="row" style={{ borderBottom: "1px solid #18181B" }}>
              Threshold
            </th>
            <td>
              {market.direction === "above" ? "above " : "below "}
              {market.thresholdLocalPerUsd.toFixed(2)} {UNITS}
            </td>
          </tr>
          <tr>
            <th scope="row" style={{ borderBottom: "none" }}>
              Outcome
            </th>
            <td style={{ borderBottom: "none", color: "var(--ink)" }}>
              {resolution.outcome.toUpperCase()}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

export default async function ProofPage({
  params,
}: {
  params: Promise<{ market: string }>;
}) {
  const { market: id } = await params;
  const market = await thresholdMarket(id);
  if (!market) notFound();

  const [resolution, rules] = await Promise.all([publishedResolution(id), thresholdRules()]);
  const now = Date.now();
  const due = now >= new Date(market.resolvesAt).getTime();
  const columns = resolution ? sourceColumns(resolution.evidence) : [];

  // How long positions close before the deciding window opens. Computed, not
  // asserted: an earlier draft said "an hour" and the real gap is half that,
  // which is exactly the kind of confident wrong number this page cannot carry.
  const windowOpensAt = new Date(market.resolvesAt).getTime() - rules.windowMinutes * 60_000;
  const closeLeadMinutes = Math.round(
    (windowOpensAt - new Date(market.closesAt).getTime()) / 60_000,
  );

  // Only claim readings were dropped if any were. A footnote that appears
  // whatever the data says is one people learn to skip.
  const anyDropped =
    resolution?.evidence.some((tick) =>
      tick.readings.some((r) => r.rate !== null && !tick.sourcesUsed.includes(r.id)),
    ) ?? false;
  const final =
    resolution !== null &&
    now - new Date(resolution.publishedAt).getTime() >= market.disputeWindowMs;

  return (
    <main id="main">
      <SiteTop />

      <div className="doc" style={{ gridTemplateColumns: "1fr" }}>
        <article className="doc-body" style={{ maxWidth: 1080 }}>
          <p className="eyebrow">RESOLUTION PROOF</p>
          <h1 className="doc-title" style={{ fontSize: "clamp(26px,3.2vw,40px)" }}>
            {market.question}
          </h1>
          <p className="doc-lead">
            The outcome below comes from Parallel&rsquo;s own {market.indexMarket} index. Every
            measurement it rests on is published here with each venue&rsquo;s individual reading
            and, where the measurement reached Solana, the transaction that carries it. You do
            not have to take any of it on trust.
          </p>

          {resolution && <Verdict resolution={resolution} />}

          {!resolution && (
            <div
              className="doc-note"
              style={{ marginBottom: 28, borderLeft: "3px solid var(--amb)", paddingLeft: 18 }}
            >
              <b style={{ color: "var(--amb)" }}>
                {due ? "Resolution is due" : "Not yet resolved"}
              </b>
              <p style={{ margin: "8px 0 0", maxWidth: "68ch" }}>
                {due
                  ? `This market's moment has passed and no outcome has been published yet. ` +
                    `An unpublished outcome is not a "no" — nothing has been decided.`
                  : `This market resolves on the ${market.indexMarket} index at ` +
                    `${when(market.resolvesAt)}. The rules it will be judged by are below, ` +
                    `published in advance.`}
              </p>
              {!due && (
                <p style={{ margin: "10px 0 0", maxWidth: "68ch" }}>
                  <Link href={`/app/threshold/${market.id}`} className="doc-link">
                    Take a view on this question
                  </Link>{" "}
                  — as a leveraged position on the index, not a binary payout.
                </p>
              )}
            </div>
          )}

          {/* ------------------------------------------------- the contract -- */}
          <h2 className="doc-h">What was fixed in advance</h2>
          <p>
            A prediction market is only honest if the question, the threshold and the deciding
            moment were settled before anyone knew the answer. These were.
          </p>
          <div style={{ overflowX: "auto", margin: "16px 0" }}>
            <table className="postable" style={{ minWidth: 520 }}>
              <tbody>
                <tr>
                  <th scope="row">Market</th>
                  <td>{market.id}</td>
                </tr>
                <tr>
                  <th scope="row">Threshold</th>
                  <td>
                    {market.direction} {market.thresholdLocalPerUsd.toFixed(2)} {UNITS}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Positions open</th>
                  <td>{when(market.opensAt)}</td>
                </tr>
                <tr>
                  <th scope="row">Positions close</th>
                  <td>{when(market.closesAt)}</td>
                </tr>
                <tr>
                  <th scope="row">Judged at</th>
                  <td>{when(market.resolvesAt)}</td>
                </tr>
                <tr>
                  <th scope="row" style={{ borderBottom: "none" }}>
                    Observation window
                  </th>
                  <td style={{ borderBottom: "none" }}>
                    the {rules.windowMinutes} minutes ending {when(market.resolvesAt)}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <p style={{ fontSize: 15, color: "var(--ink3)" }}>
            {closeLeadMinutes > 0
              ? `Positions close ${closeLeadMinutes} minutes before the deciding window opens, so nobody can stake while watching the measurements that settle it. `
              : `Positions close as the deciding window opens. `}
            These values live in{" "}
            <code className="mono">threshold-markets.json</code> in the source repository, not
            in a database row — so the commit that created this market is the timestamp, and any
            later change to it would be a visible diff.
          </p>

          {/* ------------------------------------------------ the arithmetic -- */}
          {resolution && (
            <>
              <h2 className="doc-h">The arithmetic</h2>
              <p>
                The outcome is the median of every usable measurement in the window — not a
                single reading at a single instant. One venue printing a bad number for one
                measurement cannot move a median, and holding a false price across the whole
                window on most venues at once is a far more expensive thing to attempt.
              </p>
              <Arithmetic market={market} resolution={resolution} />
            </>
          )}

          {/* --------------------------------------------------- the evidence -- */}
          {resolution && resolution.evidence.length > 0 && (
            <>
              <h2 className="doc-h">Every measurement</h2>
              <p>
                {resolution.evidence.length} measurements between{" "}
                {clock(resolution.windowFrom)} and {clock(resolution.windowTo)} UTC. Each row is
                one index tick: the venues it read, what each one said, the median it produced,
                and the Solana transaction if that tick was pushed on chain. A blank cell is a
                venue that returned nothing for that tick.
              </p>
              <div style={{ overflowX: "auto", margin: "16px 0" }}>
                <table className="postable" style={{ minWidth: 760 }}>
                  <thead>
                    <tr>
                      <th scope="col">Time (UTC)</th>
                      {columns.map((c) => (
                        <th scope="col" key={c}>
                          {sourceLabel(c)}
                        </th>
                      ))}
                      <th scope="col">Median</th>
                      <th scope="col">On chain</th>
                    </tr>
                  </thead>
                  <tbody>
                    {resolution.evidence.map((tick) => {
                      const by = new Map(tick.readings.map((r) => [r.id, r]));
                      const used = new Set(tick.sourcesUsed);
                      return (
                        <tr key={tick.ts}>
                          <td>{clock(tick.ts)}</td>
                          {columns.map((c) => {
                            const r = by.get(c);
                            if (!r) return <td key={c} style={{ color: "var(--ink3)" }}>—</td>;
                            if (r.rate === null) {
                              return (
                                <td key={c} style={{ color: "var(--amb)" }} title={r.error}>
                                  failed
                                </td>
                              );
                            }
                            return (
                              <td
                                key={c}
                                style={{ color: used.has(c) ? "var(--ink)" : "var(--ink3)" }}
                                title={used.has(c) ? "counted" : "dropped as an outlier"}
                              >
                                {r.rate.toFixed(2)}
                                {!used.has(c) && "*"}
                              </td>
                            );
                          })}
                          <td style={{ color: "var(--ink)" }}>{tick.median.toFixed(2)}</td>
                          <td>
                            {tick.pushedTx ? (
                              <a
                                href={explorerTx(tick.pushedTx)}
                                target="_blank"
                                rel="noreferrer noopener"
                                // A bare table link renders 17px tall, under
                                // the 24px minimum, and these are the links
                                // the page most wants a sceptic to tap.
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  minHeight: 24,
                                }}
                              >
                                {shortSignature(tick.pushedTx)}
                              </a>
                            ) : (
                              <span style={{ color: "var(--ink3)" }}>—</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {anyDropped && (
                <p style={{ fontSize: 14, color: "var(--ink3)" }}>
                  * marked readings were more than 3% from the median and did not count toward
                  it.
                </p>
              )}

              <h3 className="doc-h3">Check it yourself</h3>
              <ol className="doc-list">
                <li>
                  Take the Median column, sort it, and read the middle value. That is the
                  observed rate above.
                </li>
                <li>
                  Open any transaction link. It is an AuthMark price push to the{" "}
                  {market.indexMarket} market on Solana devnet, carrying that tick&rsquo;s price.
                </li>
                <li>
                  Read the venues yourself — they are public order books and P2P pages, listed
                  on the <Link href="/open-index" className="doc-link">open index</Link> page
                  with the method.
                </li>
              </ol>
            </>
          )}

          {/* ----------------------------------------------------- the rules -- */}
          <h2 className="doc-h">When this market pays nothing</h2>
          <p>
            Three conditions void it and return stakes. Each is a case where answering would
            mean inventing a number.
          </p>
          <ul className="doc-list">
            <li>
              <b>
                Fewer than {rules.minUsableTicks} usable measurements
              </b>{" "}
              in the window. The index measures every two minutes, so a healthy{" "}
              {rules.windowMinutes} minutes has about {Math.floor(rules.windowMinutes / 2)}.
              Below {rules.minUsableTicks} a median stops being a median.
            </li>
            <li>
              <b>No measurement reached the chain.</b> A price that exists only in our database
              is a number we are asserting; one with a transaction is a number you can check
              without us. If none in the window was pushed, the outcome is computable but not
              provable, and this market does not settle on that.
            </li>
            <li>
              <b>The index was paused throughout</b> — fewer than two live venues, or a street
              rate more than 15% from the official rate.
            </li>
          </ul>

          <h2 className="doc-h">What you are trusting</h2>
          <ul className="doc-list">
            <li>
              Every venue quotes against <b>USDT</b>, treated here as a US dollar proxy. A USDT
              depeg would move this index and therefore this outcome.
            </li>
            <li>
              Settlement is held open for {Math.round(market.disputeWindowMs / 60_000)} minutes
              after publication, so the trail can be read before anything is final.
              {resolution && (
                <> This market&rsquo;s settlement is {final ? "final" : "still open"}.</>
              )}
            </li>
            <li>
              <b>Resolution is run by Parallel.</b> The trail above is independently checkable;
              the decision to publish it, or to void, is ours. This is a devnet demonstration
              and not a trustless oracle, and no part of this page claims otherwise.
            </li>
          </ul>

          <p style={{ marginTop: 32 }}>
            <Link href="/proof" className="doc-link">
              All resolutions →
            </Link>
          </p>
        </article>
      </div>

      <Footer />
    </main>
  );
}
