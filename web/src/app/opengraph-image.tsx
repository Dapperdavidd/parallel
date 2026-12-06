import { ImageResponse } from "next/og";

/**
 * The card a shared link renders as.
 *
 * There was none, so every post of this URL — on X, in Discord, in a
 * submission form — showed a bare domain. Drawn here rather than shipped as a
 * PNG so it cannot drift from the copy on the page, and so the figures in it
 * stay honest: it says devnet, because it is devnet.
 */

export const alt = "Parallel — perpetual futures on the street rate, on Solana devnet";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default function OpengraphImage() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          background: "#0B0B0C",
          color: "#F5F5F7",
          padding: 72,
          fontFamily: "sans-serif",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 18 }}>
          {/* The mark, as two offset bars — the same idea as icon.svg, drawn
              with boxes because this renderer takes no external SVG. */}
          <div style={{ display: "flex", gap: 7 }}>
            <div style={{ width: 13, height: 44, background: "#F5F5F7", borderRadius: 2 }} />
            <div style={{ width: 13, height: 44, background: "#6E56CF", borderRadius: 2 }} />
          </div>
          <div style={{ display: "flex", fontSize: 40, letterSpacing: -0.5 }}>Parallel</div>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 22 }}>
          <div style={{ display: "flex", fontSize: 40, color: "#8D8D94", letterSpacing: 2 }}>
            TWO PRICES. TRADE THE REAL ONE.
          </div>
          {/* One div per line: this renderer requires an explicit display on
              any element with more than one child, and a <br /> counts. */}
          <div style={{ display: "flex", flexDirection: "column", letterSpacing: -2 }}>
            {/* Broken by hand at 68px so no line wraps into an orphan. */}
            <div style={{ display: "flex", fontSize: 68, lineHeight: 1.12 }}>
              Perpetual futures on the
            </div>
            <div style={{ display: "flex", fontSize: 68, lineHeight: 1.12 }}>
              currencies the world
            </div>
            <div style={{ display: "flex", fontSize: 68, lineHeight: 1.12 }}>
              forgot to list.
            </div>
          </div>
        </div>

        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-end",
            fontSize: 28,
            color: "#8D8D94",
          }}
        >
          <div style={{ display: "flex" }}>
            13 markets · priced from the street, not the central bank
          </div>
          <div style={{ display: "flex", color: "#E0A33A" }}>Solana devnet</div>
        </div>
      </div>
    ),
    size,
  );
}
