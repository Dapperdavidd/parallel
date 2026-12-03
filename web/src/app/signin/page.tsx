"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Brand } from "@/components/Brand";
import { useDemo } from "@/lib/store";
import { fmt } from "@/lib/mock";
import { FAUCET_USDC_TARGET } from "@/lib/faucet";

/**
 * One flow for sign-in and sign-up, as the design hand-off specifies: the user
 * does not choose. We look for a wallet linked to the login; if there is none,
 * we make one.
 *
 * Privy owns the verification modal and creates an embedded Solana wallet for
 * a new email. The surrounding screen stays the approved design.
 */
/**
 * There is one step.
 *
 * This page used to carry a simulated sign-up: a six-digit code screen, a
 * "looking for your wallet" pause, a wallet-created animation and a username
 * picker, plus a `Demo: new user / Returning user` toggle to switch between
 * two scripted outcomes. None of it was reachable — nothing set those states,
 * because the real form hands straight over to Privy, which runs its own
 * email flow and returns here signed in. So the page advertised a journey the
 * product does not have, and a toggle that chose between two fictions.
 *
 * The type is kept rather than removed so that adding a real second step is a
 * deliberate edit.
 */
type Step = "start";


export default function SignInPage() {
  const router = useRouter();
  const { signIn, signedIn, ready, authError } = useDemo();

  const [step] = useState<Step>("start");
  const [email, setEmail] = useState("");

  useEffect(() => {
    if (ready && signedIn) {
      const next = new URLSearchParams(window.location.search).get("next");
      router.replace(next && /^\/app\/(trade|markets|hedge|portfolio)$/.test(next) ? next : "/app/trade");
    }
  }, [ready, signedIn, router]);

  return (
    <main id="main" className="auth">
      <div className="auth-art">
        <div
          style={{
            position: "absolute",
            left: "15%",
            right: "15%",
            top: "25%",
            bottom: "25%",
            background:
              "radial-gradient(50% 50% at 50% 50%,rgba(61,92,245,.22),rgba(61,92,245,0) 70%)",
          }}
        />
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/media/parallel-logo-glass.png" alt="" />
        <Brand href="/" style={{ position: "absolute", left: 36, top: 32 }} />
        <div style={{ position: "absolute", left: 36, right: 36, bottom: 36 }}>
          <div style={{ fontSize: 40, fontWeight: 500, letterSpacing: "-.04em", lineHeight: 1.05 }}>
            Two prices.
            <br />
            Trade the real one.
          </div>
          <div style={{ fontSize: 15, color: "var(--ink2)", marginTop: 10 }}>
            Naira, peso, rupee and more. On Solana.
          </div>
        </div>
      </div>

      <div className="auth-side">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <span style={{ fontSize: 14, color: "var(--ink3)" }}>Devnet beta</span>
          <Link
            href="/"
            style={{
              display: "inline-flex",
              alignItems: "center",
              minHeight: 24,
              fontSize: 14,
              color: "var(--ink2)",
            }}
          >
            Back to site
          </Link>
        </div>

        <div className="auth-card">
          {step === "start" && (
            <>
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <h1>Sign in or sign up</h1>
                <p>
                  One email address does both. New here and we create your account and a Solana
                  wallet to go with it; been here before and we open the wallet already linked to
                  that address. Email is the only way in — there is no password, and no Google
                  button despite what an earlier version of the landing page said.
                </p>
              </div>
              <form
                style={{ display: "flex", flexDirection: "column", gap: 12 }}
                onSubmit={(e) => {
                  e.preventDefault();
                  signIn(email);
                }}
              >
                <label htmlFor="em">Email</label>
                <input
                  className="inp"
                  id="em"
                  type="email"
                  placeholder="you@example.com"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
                <button className="btn btn-pri" style={{ height: 52 }} type="submit">
                  Continue with email
                </button>
              </form>
              {authError && (
                <div className="auth-error" role="alert">
                  <b>That did not work</b>
                  <span>{authError}</span>
                  <button type="button" className="closebtn" onClick={() => signIn()}>
                    Try again
                  </button>
                </div>
              )}

              <div className="note">
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="#7B93FF"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6" />
                </svg>
                <span>
                  Your Solana wallet is linked to your email. No seed phrase or wallet
                  extension needed.
                </span>
              </div>

              {/* The four questions somebody sensible asks before letting an
                  app make them a wallet. Answering them here, rather than in
                  a documentation page they will not read first, is the
                  difference between a wallet they trust and one they tolerate. */}
              <details className="auth-custody">
                <summary>Who holds this wallet, and what if I want to leave?</summary>
                <dl>
                  <dt>Who holds the key</dt>
                  <dd>
                    Privy&apos;s key-management service does — not us. We cannot spend from your
                    wallet and we never see the key. Signing happens in your browser, against a
                    key you control.
                  </dd>

                  <dt>How you get back in</dt>
                  <dd>
                    Through this same email. Keep access to it. There is no seed phrase to lose,
                    which is the point — and it means the email <i>is</i> the recovery path.
                  </dd>

                  <dt>How you leave</dt>
                  <dd>
                    Export the private key from your portfolio screen at any time and import it
                    into Phantom, Backpack or anything else. If Parallel disappeared tomorrow the
                    wallet and any tokens held directly in it would still be yours. Exporting
                    the key does not return collateral held in a Parallel portfolio to that wallet.
                  </dd>

                  <dt>Who pays the network fees</dt>
                  <dd>
                    Your wallet does — Solana charges it a fraction of a cent per transaction —
                    but we put the SOL there. New wallets are topped up with enough devnet SOL to
                    cover a long session, so you never have to go and find a second token before
                    you can use the first. Parallel itself charges no trading fee at all.
                  </dd>

                  <dt>What it is worth</dt>
                  <dd>
                    Nothing. These are Solana <b>devnet</b> test tokens with no cash value, and
                    the {fmt(FAUCET_USDC_TARGET, 0)} tUSDC you start with is created by us, for
                    free, for testing. Read the <Link href="/docs/risks">risks</Link> and the{" "}
                    <Link href="/legal/privacy">privacy page</Link>.
                  </dd>
                </dl>
              </details>
            </>
          )}

        </div>

        <p style={{ margin: 0, fontSize: 12, color: "var(--ink3)", lineHeight: 1.6, textAlign: "center" }}>
          By continuing you agree to the <Link href="/legal/terms">Terms</Link> and{" "}
          <Link href="/docs/risks">Risk disclosure</Link>. Devnet beta: balances are test
          tokens with no cash value.
        </p>
      </div>
    </main>
  );
}
