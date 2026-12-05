"use client";

import { useEffect, useState } from "react";
import Link from "next/link";

/**
 * What this deployment has actually done — audit item 34.
 *
 * The honest traction surface for a devnet demonstration. Not users, sessions
 * or growth: measurements taken, prices written to a chain a stranger can
 * read, positions opened, questions settled. Read from `/api/activity`, which
 * counts the tables this app writes.
 *
 * A figure that could not be counted shows an em dash, never a zero. On a page
 * whose entire claim is that it cannot lie about being up, "0 positions" and
 * "we could not count positions" must not render the same.
 */

interface Activity {
  measurements: number | null;
  onChainPushes: number | null;
  trades: number | null;
  hedges: number | null;
  resolutions: number | null;
  walletsFunded: number | null;
  firstMeasurementAt: string | null;
  counted: boolean;
}

const num = (n: number | null): string => (n === null ? "—" : n.toLocaleString());

/** Whole days since a timestamp, or null when there isn't one. */
function daysSince(ts: string | null): number | null {
  if (!ts) return null;
  const then = new Date(ts).getTime();
  if (!Number.isFinite(then)) return null;
  return Math.max(0, Math.floor((Date.now() - then) / 86_400_000));
}

export function WhatHasRun() {
  const [a, setA] = useState<Activity | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    fetch("/api/activity")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((j) => live && setA(j as Activity))
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, []);

  if (failed) {
    return (
      <p style={{ color: "var(--ink3)", fontSize: 14, margin: 0 }}>
        The activity counts could not be read just now.
      </p>
    );
  }

  const days = daysSince(a?.firstMeasurementAt ?? null);
  const rows: { label: string; value: string; note: string }[] = [
    {
      label: "Index measurements",
      value: num(a?.measurements ?? null),
      note: "every two minutes, from independent venues",
    },
    {
      label: "Prices written to Solana",
      value: num(a?.onChainPushes ?? null),
      note: "each one a transaction anybody can look up",
    },
    {
      label: "Positions opened",
      value: num(a?.trades ?? null),
      note: "filed only after a confirmed signature",
    },
    {
      label: "Payments protected",
      value: num(a?.hedges ?? null),
      note: "the Protect flow, same signature rule",
    },
    {
      label: "Questions settled",
      value: num(a?.resolutions ?? null),
      note: "published with every measurement behind them",
    },
    {
      label: "Wallets funded",
      value: num(a?.walletsFunded ?? null),
      note: "devnet test collateral from the faucet",
    },
  ];

  return (
    <div>
      <p style={{ color: "var(--ink2)", fontSize: 15, lineHeight: 1.6, maxWidth: "62ch", margin: "0 0 16px" }}>
        Counted from this deployment&rsquo;s own records
        {days !== null && days > 0 ? `, over ${days} day${days === 1 ? "" : "s"}` : ""}. These are
        not user numbers — this is a devnet demonstration and there are none. They are evidence
        that the system ran, and each one is checkable:{" "}
        <Link href="/proof">every settled question</Link> publishes the measurements and the
        transactions it rests on.
      </p>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit,minmax(180px,1fr))",
          gap: 12,
        }}
      >
        {rows.map((r) => (
          <div
            key={r.label}
            style={{
              border: "1px solid var(--ln)",
              borderRadius: 14,
              padding: "14px 16px",
              background: "var(--s1)",
            }}
          >
            <b
              className="mono"
              style={{ display: "block", fontSize: 24, fontWeight: 500, letterSpacing: "-.02em" }}
            >
              {a === null ? "·  ·  ·" : r.value}
            </b>
            <span style={{ display: "block", fontSize: 14, marginTop: 2 }}>{r.label}</span>
            <span style={{ display: "block", fontSize: 13, color: "var(--ink3)", marginTop: 4 }}>
              {r.note}
            </span>
          </div>
        ))}
      </div>

      {a?.counted === false && (
        <p style={{ color: "var(--ink3)", fontSize: 13, margin: "12px 0 0" }}>
          No database is configured on this deployment, so nothing was counted.
        </p>
      )}
    </div>
  );
}
