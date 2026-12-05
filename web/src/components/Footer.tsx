import Link from "next/link";
import { Mark } from "./Brand";

function TileIcon({ d, stroke }: { d: string; stroke: string }) {
  return (
    <svg
      width="26"
      height="26"
      viewBox="0 0 24 24"
      fill="none"
      stroke={stroke}
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  );
}

/**
 * Footer links into the app do not prefetch.
 *
 * Next prefetches a linked route's JavaScript when the link enters the
 * viewport. The footer is on every marketing and documentation page and links
 * to /app and /signin — so reading the FAQ pulled down the wallet SDK, the
 * Solana kit and the connectors, about half a megabyte, for a page made of
 * prose. On the connections this product is for, that is the whole page
 * budget spent on a navigation that may never happen.
 *
 * The cost of turning it off is a slightly slower first click, which is paid
 * only by people who actually click.
 */
export function Footer() {
  return (
    <footer
      className="wrap"
      style={{ paddingTop: 120, paddingBottom: 12, display: "flex", flexDirection: "column", gap: 48 }}
    >
      <div style={{ display: "flex", flexWrap: "wrap", gap: 48, justifyContent: "space-between" }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 14, maxWidth: 380 }}>
          <span className="brand" style={{ fontSize: 24 }}>
            <Mark size={32} />
            Parallel
          </span>
          <span style={{ fontSize: 17, fontWeight: 500 }}>
            Perpetuals on the currencies the world forgot to list.
          </span>
          <span style={{ fontSize: 15, color: "var(--ink3)" }}>
            Built in Lagos. Settled on Solana.
          </span>
        </div>

        {/* The column headings are h3, so they need an h2 above them or every
            page whose body stops at h1 reports a skipped level. The footer is
            also a navigation landmark, and naming it is worth doing anyway. */}
        <nav className="fcols" aria-labelledby="footer-nav-heading">
          <h2 id="footer-nav-heading" className="sr-only">
            Site
          </h2>
          <div>
            <h3>Get started</h3>
            <Link href="/app/trade" prefetch={false}>Trade</Link>
            <Link href="/app/hedge" prefetch={false}>Protect a payment</Link>
            <Link href="/app/markets" prefetch={false}>Markets</Link>
          </div>
          <div>
            <h3>Docs</h3>
            <Link href="/docs">Start here</Link>
            <Link href="/docs/prices">How prices work</Link>
            <Link href="/docs/trading">How trading works</Link>
            <Link href="/docs/hedging">How hedging works</Link>
            <Link href="/docs/faq">Questions</Link>
            <Link href="/docs/api">API documentation</Link>
          </div>
          <div>
            <h3>Parallel</h3>
            <Link href="/docs/about">About</Link>
            <Link href="/open-index">Open index</Link>
            <Link href="/proof">Resolutions</Link>
            <Link href="/vaults">Liquidity vaults</Link>
            <Link href="/docs/risks">Risk disclosure</Link>
            <Link href="/status">System status</Link>
            <Link href="/signin" prefetch={false}>Sign in / Sign up</Link>
          </div>
        </nav>
      </div>

      <div className="tiles">
        <Link href="/app/trade" prefetch={false} className="tile main">
          <TileIcon d="M3 17l6-6 4 4 7-7M14 8h7v7" stroke="currentColor" />
          <span>
            <b className="tile-t">Start trading</b>
            <span className="tile-sub">13 markets on devnet</span>
          </span>
        </Link>
        <Link href="/app/hedge" prefetch={false} className="tile">
          <TileIcon d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" stroke="#A1A1A6" />
          <span>
            <b className="tile-t">Protect a payment</b>
            <span className="tile-sub">A separate hedge flow</span>
          </span>
        </Link>
        <Link href="/open-index" className="tile">
          <TileIcon d="M12 3v18M5 8h14M5 16h14" stroke="#A1A1A6" />
          <span>
            <b className="tile-t">Open index</b>
            <span className="tile-sub">Every source, published</span>
          </span>
        </Link>
        <Link href="/docs/risks" className="tile">
          <TileIcon d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" stroke="#A1A1A6" />
          <span>
            <b className="tile-t">Devnet only</b>
            <span className="tile-sub">Test money, no risk</span>
          </span>
        </Link>
      </div>


      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 16,
          paddingTop: 24,
          borderTop: "1px solid var(--ln)",
          fontSize: 14,
          color: "var(--ink3)",
        }}
      >
        <span>© 2026 Parallel</span>
        {/* `fbar` gives these a 24px hit box. At 14px the line box is 18px,
            which is under WCAG 2.2 AA 2.5.8 — and these are the legal and risk
            links, the ones somebody taps deliberately on a phone. */}
        <span className="fbar" style={{ display: "flex", gap: 20, flexWrap: "wrap" }}>
          <Link href="/docs/risks">Risk</Link>
          <Link href="/legal/terms">Terms</Link>
          <Link href="/legal/privacy">Privacy</Link>
          <Link href="/status">Status</Link>
        </span>
      </div>
      <div className="wordmark" aria-hidden="true">
        <span className="wm">
          Parallel <span className="fx">FX</span>
        </span>
      </div>
    </footer>
  );
}
