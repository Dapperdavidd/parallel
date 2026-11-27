/**
 * Can this machine reach the prices Parallel needs?
 *
 * Four of the thirteen markets — EGP, GHS, KES, PKR — are paused, and the
 * reason is not in our code. Each has exactly two configured sources, Binance
 * P2P and OKX P2P, and OKX does not answer from the network this keeper
 * currently runs on. One live source is below the floor of two, so those
 * markets pause themselves, which is the index rule working correctly on bad
 * inputs.
 *
 * That makes "where the keeper runs" and "why four markets are dead" the same
 * question, and this answers it in one command — **before** paying for a host
 * rather than after:
 *
 *   npm run egress:check
 *
 * It reports, per market, how many sources answered and whether that clears
 * the floor, then says plainly which markets this host could serve. Run it on
 * a candidate host; if the four come back green there, moving the keeper
 * fixes them.
 *
 * It separates a **blocked** source from a **broken** one, because the
 * remedies are different and the symptom is identical. A source whose TCP
 * connection never completes is almost certainly an egress or geo block and
 * will come back on another host. A source that answers with the wrong shape
 * has changed its API and needs a code change, wherever you run it.
 */

import { connect } from "node:net";
import { LAUNCH_MARKETS } from "../lib/markets.js";
import { MIN_SOURCES } from "../lib/index-math.js";
import { readSource, sourcesFor, type SourceDef } from "../lib/sources.js";

const GREEN = "\x1b[32m";
const AMBER = "\x1b[33m";
const RED = "\x1b[31m";
const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const OFF = "\x1b[0m";

/** Long enough for a slow venue, short enough that a block is obvious. */
const TCP_TIMEOUT_MS = 6_000;

type Verdict = "ok" | "blocked" | "broken";

/**
 * Is the host reachable at all, independently of what it answers?
 *
 * A plain TCP connect to 443. If this fails the source is unreachable from
 * here for a reason outside the application — an egress firewall, a geo
 * block, or DNS poisoning — and no code change will fix it.
 */
function reachable(host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port: 443 });
    const done = (result: boolean): void => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(TCP_TIMEOUT_MS);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

interface Checked {
  source: SourceDef;
  verdict: Verdict;
  detail: string;
}

async function check(source: SourceDef): Promise<Checked> {
  const host = new URL(source.url).hostname;
  const reading = await readSource(source);
  if (reading.ok && typeof reading.rate === "number") {
    return { source, verdict: "ok", detail: String(reading.rate) };
  }
  // It did not answer. Was it ever going to?
  const open = await reachable(host);
  return {
    source,
    verdict: open ? "broken" : "blocked",
    detail: open
      ? `${host} answers but the read failed: ${reading.error ?? "unknown"}`
      : `${host} is unreachable from this network`,
  };
}

const markets = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
const chosen = markets.length > 0 ? LAUNCH_MARKETS.filter((m) => markets.includes(m.id)) : [...LAUNCH_MARKETS];

console.log(
  `\n${BOLD}Can this machine price Parallel's markets?${OFF}\n` +
    `${DIM}A market needs ${MIN_SOURCES} live sources. Fewer and it pauses itself.${OFF}\n`,
);

const servable: string[] = [];
const starved: string[] = [];
const blockedHosts = new Set<string>();
const brokenSources = new Set<string>();

for (const market of chosen) {
  const sources = sourcesFor(market.id);
  const results = await Promise.all(sources.map((source) => check(source)));
  const live = results.filter((r) => r.verdict === "ok").length;
  const clears = live >= MIN_SOURCES;
  (clears ? servable : starved).push(market.id);

  const colour = clears ? GREEN : RED;
  console.log(
    `${colour}${clears ? "✓" : "✗"}${OFF} ${market.id.padEnd(9)} ` +
      `${colour}${live}/${sources.length} live${OFF}` +
      `${clears ? "" : `  ${DIM}needs ${MIN_SOURCES}${OFF}`}`,
  );

  for (const { source, verdict, detail } of results) {
    const mark = verdict === "ok" ? `${GREEN}ok${OFF}     ` : verdict === "blocked" ? `${AMBER}blocked${OFF}` : `${RED}broken${OFF} `;
    console.log(`${DIM}    ${source.id.padEnd(14)}${OFF} ${mark} ${DIM}${detail}${OFF}`);
    if (verdict === "blocked") blockedHosts.add(new URL(source.url).hostname);
    if (verdict === "broken") brokenSources.add(source.id);
  }
}

console.log(
  `\n${BOLD}${servable.length} of ${chosen.length} markets could be priced from this machine.${OFF}`,
);

if (starved.length > 0) {
  console.log(`${RED}Would pause:${OFF} ${starved.join(", ")}`);
}

if (blockedHosts.size > 0) {
  console.log(
    `\n${AMBER}Unreachable from here:${OFF} ${[...blockedHosts].join(", ")}\n` +
      `${DIM}  Nothing in this repository can fix that. Either the host needs different\n` +
      `  egress, or those markets need a source that answers here.${OFF}`,
  );
}

if (brokenSources.size > 0) {
  console.log(
    `\n${RED}Answering, but not usefully:${OFF} ${[...brokenSources].join(", ")}\n` +
      `${DIM}  These reach the venue and fail to parse, so the API has changed.\n` +
      `  That is a code change, and it will fail on any host.${OFF}`,
  );
}

console.log("");
// Exit non-zero when a market this host is meant to serve would pause, so
// this can gate a deployment rather than only inform one.
process.exit(starved.length > 0 && process.argv.includes("--strict") ? 1 : 0);
