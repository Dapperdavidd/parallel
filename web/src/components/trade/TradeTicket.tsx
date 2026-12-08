"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fmt, sourceReadings } from "@/lib/mock";
import { NETWORK_FEE_SOL, TRADING_FEE_BPS, tradingFeeUsdc } from "@/lib/fees";
import type { MarketView } from "@/lib/live";
import { useDemo } from "@/lib/store";
import { useToast } from "@/components/Toast";
import { usePercolatorTrade, type TradeStage } from "@/lib/usePercolatorTrade";
import { SETTLING_WAIT_MS, waitForSettlement } from "@/lib/settling";
import { useChainPortfolio } from "@/lib/useChainPortfolio";
import { usePreferences, SLIPPAGE_CHOICES } from "@/lib/preferences";
import { explorerTx, shortSignature } from "@/lib/explorer";

/**
 * The order ticket.
 *
 * Three things were wrong with it, all of the same kind: it was pricing the
 * trade itself. The review screen used the index price from the market board,
 * computed a liquidation estimate in the browser, and said nothing about the
 * gap between the index and the price the engine would actually fill at — a
 * gap currently worth 5% on BRL. So the review could promise one number and
 * the fill deliver another.
 *
 * It now asks the server what the trade would cost (`/api/trade/quote`, which
 * signs nothing) and shows that: the fill price, how far it sits from the
 * index, where liquidation lands, and how much headroom this side of the
 * market has left. The same expected price is sent with the order, so the
 * server can refuse a fill that has drifted past the tolerance below rather
 * than filling it quietly.
 *
 * And it says where a trade has got to. One spinner for the whole flow meant
 * "Waiting for wallet…" stayed on screen while the transaction was already on
 * devnet, and a failure gave no clue which step had failed.
 */

const SIZE_PCTS = [25, 50, 75, 100];
const MAX_MARGIN = 5_000;
const FALLBACK_MAX_NOTIONAL = 5_000;
/** Re-ask for a price this often while the ticket is open. */
const QUOTE_REFRESH_MS = 12_000;

interface Quote {
  entryQuote: number;
  indexQuote: number | null;
  priceImpactBps: number;
  approximateLiquidationQuote: number;
  entryPrice: number;
  notionalUsdc: number;
  sideOpenInterestUsdc: number;
  maxOpenInterestUsdc: number | null;
  maxNotionalUsdc: number | null;
  tradable: boolean;
  blockedBecause: string | null;
  /** Set when settlement is the only thing in the way, and so will pass. */
  settling?: boolean;
  at: string;
}

const STAGE_WORDS: Record<TradeStage, string> = {
  portfolio: "Opening your position account…",
  settling: "Market is settling — holding your order…",
  preparing: "Pricing and preparing…",
  wallet: "Signing…",
  recording: "Confirmed. Filing it…",
  done: "Done",
};

export function TradeTicket({
  market,
  initialSide = "long",
}: {
  market: MarketView;
  /**
   * Which side the ticket opens on.
   *
   * Set by the threshold view, which sends somebody here with a direction
   * already in mind. It is the *initial* side and nothing more — the buttons
   * still work, because arriving from a question about the rate is not consent
   * to a particular trade.
   */
  initialSide?: "long" | "short";
}) {
  const { signedIn } = useDemo();
  const toast = useToast();
  const router = useRouter();
  const trading = usePercolatorTrade();
  const { walletBalance, snapshot, reload } = useChainPortfolio();
  const { preferences, set: setPreference } = usePreferences();

  const [side, setSide] = useState<"long" | "short">(initialSide);
  const [size, setSize] = useState(500);
  const [lev, setLev] = useState(2);
  const [reviewing, setReviewing] = useState(false);
  const [settings, setSettings] = useState(false);

  const [stage, setStage] = useState<TradeStage | null>(null);
  /** When the hold began, so the stage line can count the wait down. */
  const [settlingSince, setSettlingSince] = useState<number | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  /**
   * The outcome of the last trade: its signature, and whether history has it.
   *
   * It used to be the signature alone, and the banner said "Filled." whatever
   * happened afterwards — including the one case that matters, where the chain
   * accepted the trade and the store did not. A position you hold that your
   * history denies is the most alarming thing this screen can do silently.
   */
  const [filled, setFilled] = useState<{ signature: string; recorded: boolean } | null>(null);

  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [quoting, setQuoting] = useState(false);

  const busy = stage !== null && stage !== "done";

  useEffect(() => {
    setLev((value) => Math.min(value, market.lev));
    setReviewing(false);
    setFilled(null);
    setFailure(null);
  }, [market.c, market.lev]);

  const notional = size * lev;
  const maxNotional = market.maxNotionalUsdc ?? FALLBACK_MAX_NOTIONAL;
  const maxMarginForLeverage = Math.min(MAX_MARGIN, maxNotional / lev);
  const fee = tradingFeeUsdc(notional);
  const weakens = market.name.split(" ").slice(1).join(" ") || market.name;
  const leverageOptions = useMemo(
    () => [...new Set([1, 2, 3, market.lev].filter((value) => value <= market.lev))],
    [market.lev],
  );

  useEffect(() => {
    setSize((value) => Math.min(value, maxMarginForLeverage));
  }, [maxMarginForLeverage]);

  /**
   * Ask the server what this trade would cost.
   *
   * Debounced, because it fires on every keystroke in the margin box, and
   * cancelled on change so a slow answer cannot overwrite a newer one.
   */
  const inFlight = useRef<AbortController | null>(null);

  /** One request, usable by the polling effect and by `place` alike. */
  const askForQuote = useCallback(
    async (signal?: AbortSignal): Promise<Quote> => {
      const response = await fetch("/api/trade/quote", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          marketId: `USD/${market.c}`,
          side,
          marginUsdc: size,
          leverage: lev,
        }),
        signal,
      });
      const body = (await response.json()) as Quote & { error?: string };
      if (!response.ok) throw new Error(body.error ?? "We could not price that right now");
      return body;
    },
    [market.c, side, size, lev],
  );

  /**
   * Re-ask on a timer.
   *
   * `refresh` is a dependency of the effect below, which is the whole point.
   * It used to be its own effect that called `setSize((value) => value)` with
   * a comment claiming that re-ran the quote — it does not. React bails out of
   * a state update that is `Object.is`-equal to the current value, so nothing
   * re-rendered, the effect never re-ran, and the price on the review screen
   * was however old the last keystroke left it. A ticket can sit open for
   * minutes.
   */
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setRefresh((n) => n + 1), QUOTE_REFRESH_MS);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (size < 1 || !market.known) {
      setQuote(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      inFlight.current?.abort();
      const controller = new AbortController();
      inFlight.current = controller;
      setQuoting(true);
      askForQuote(controller.signal)
        .then((body) => {
          if (cancelled) return;
          setQuote(body);
          setQuoteError(null);
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted || cancelled) return;
          setQuote(null);
          setQuoteError(error instanceof Error ? error.message : "We could not price that");
        })
        .finally(() => {
          if (!cancelled) setQuoting(false);
        });
    }, 260);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [askForQuote, market.known, size, refresh]);

  /**
   * A clock, for showing how old the price on screen is.
   *
   * Null until after mount: `Date.now()` during server rendering is a
   * guaranteed hydration mismatch, and an age is meaningless on a server
   * anyway.
   */
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    setNow(Date.now());
    return () => clearInterval(timer);
  }, []);
  const quoteAgeSeconds =
    quote && now !== null
      ? Math.max(0, Math.round((now - new Date(quote.at).getTime()) / 1000))
      : null;

  const validate = useCallback((): boolean => {
    if (!signedIn) {
      router.push("/signin");
      return false;
    }
    if (size < 10) {
      toast("Minimum margin is 10 tUSDC");
      return false;
    }
    if (size > MAX_MARGIN) {
      toast(`Maximum margin is ${fmt(MAX_MARGIN, 0)} tUSDC`);
      return false;
    }
    if (notional > maxNotional) {
      toast(`Maximum position for this market is ${fmt(maxNotional)} tUSDC`);
      return false;
    }
    if (size + fee > walletBalance) {
      toast(`Not enough tUSDC — you have ${fmt(walletBalance)}`);
      return false;
    }
    // A settlement block is not a refusal, it is a wait: `place` holds the
    // order and re-asks while the keeper levels the asset with its clock. Any
    // other reason a quote is untradable needs somebody to fix something, and
    // waiting on those would only delay telling the trader so.
    if (quote && !quote.tradable && quote.settling !== true) {
      toast(quote.blockedBecause ?? "This market will not take a position right now");
      return false;
    }
    return true;
  }, [signedIn, router, size, notional, maxNotional, fee, walletBalance, quote, toast]);

  const place = useCallback(async (): Promise<void> => {
    if (!validate()) return;
    setFailure(null);
    setFilled(null);
    setStage("preparing");

    /**
     * Price it again, now.
     *
     * The review screen can be open for as long as somebody takes to read it,
     * and the quote behind it is whatever the last poll left. Sending that as
     * `expectedPriceE6` means the slippage check compares the engine's current
     * price against a stale claim about what the trader saw — which either
     * refuses a fair trade or waves through a move the trader never agreed to.
     * This is the one price the trade is actually judged against, so it is
     * fetched immediately before the signature is requested.
     */
    let priced: Quote;
    try {
      priced = await askForQuote();
      setQuote(priced);
      setQuoteError(null);
    } catch (error) {
      setFailure(
        error instanceof Error
          ? error.message
          : "We could not get a current price, so nothing was sent",
      );
      setStage(null);
      return;
    }
    /**
     * Hold the order while the market settles.
     *
     * The engine refuses a new position on an exposed asset whose settlement
     * clock has fallen behind — and on the one market carrying exposure that
     * happens for fifteen to twenty-five seconds after each keeper pass, while
     * the asset accrues back up to the clock the pass's own price push moved.
     * Refusing here would turn a trade the engine accepts moments later into a
     * failure the trader has to understand. So we wait, visibly, and re-price
     * on every attempt — the quote that is finally sent is a current one.
     */
    if (!priced.tradable && priced.settling === true) {
      setStage("settling");
      setSettlingSince(Date.now());
      priced = await waitForSettlement(priced, askForQuote);
      setSettlingSince(null);
      setQuote(priced);
      setStage("preparing");
    }
    if (!priced.tradable) {
      setFailure(priced.blockedBecause ?? "This market will not take a position right now");
      setStage(null);
      return;
    }

    try {
      const outcome = await trading.open({
        code: market.c,
        side,
        marginUsdc: size,
        leverage: lev,
        // The price this trade was just quoted at, so the server can refuse a
        // fill that has moved past the tolerance set below.
        expectedPriceE6: Math.round(priced.entryPrice * 1e6),
        maxSlippageBps: preferences.maxSlippageBps,
        onStage: setStage,
      });
      setFilled(outcome);
      setReviewing(false);
      await reload();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "The trade did not go through");
    } finally {
      setStage(null);
    }
  }, [validate, trading, market.c, side, size, lev, askForQuote, preferences.maxSlippageBps, reload]);

  const submit = useCallback((): void => {
    if (!validate()) return;
    // A confirmation nobody can switch off becomes a reflex. The default is
    // on; somebody who trades all day can turn it off in the ticket.
    if (preferences.confirmTrades) setReviewing(true);
    else void place();
  }, [validate, preferences.confirmTrades, place]);

  const setPercent = (pct: number): void => {
    // Kept as arithmetic rather than collapsed to `walletBalance`, so that a
    // non-zero TRADING_FEE_BPS starts being withheld from "100%" on its own.
    const feeRate = (TRADING_FEE_BPS / 10_000) * lev;
    const spendable = walletBalance / (1 + feeRate);
    const next = Math.min(maxMarginForLeverage, spendable * (pct / 100));
    setSize(Math.max(0, Math.floor(next * 100) / 100));
    setReviewing(false);
  };

  const changeSide = (next: "long" | "short"): void => {
    setSide(next);
    setReviewing(false);
  };

  const changeLeverage = (next: number): void => {
    setLev(next);
    setSize((value) => Math.min(value, Math.min(MAX_MARGIN, maxNotional / next)));
    setReviewing(false);
  };

  // What the ticket shows for the fill: the server's price when it has one,
  // the index as a clearly-labelled stand-in when it does not.
  const entry = quote?.entryQuote ?? market.px;
  const liquidation = quote?.approximateLiquidationQuote ?? null;
  const liquidationGap =
    liquidation !== null && entry > 0 ? Math.abs((liquidation - entry) / entry) * 100 : null;
  const impact = quote?.priceImpactBps ?? market.basisBps;
  const headroom =
    quote?.maxOpenInterestUsdc && quote.maxOpenInterestUsdc > 0
      ? Math.min(100, (quote.sideOpenInterestUsdc / quote.maxOpenInterestUsdc) * 100)
      : null;

  return (
    <aside className="ticket">
      <div className="order-types" role="tablist" aria-label="Order type">
        <button type="button" className="on" role="tab" aria-selected>
          Market
        </button>
        {/* Disabled, and the reason is on the face of it rather than in a
            tooltip nobody hovers. The engine genuinely cannot rest an order. */}
        <button
          type="button"
          disabled
          role="tab"
          aria-selected={false}
          title="Percolator settles against a vault, not an order book, so there is nothing for a limit order to rest on."
        >
          Limit
          <i className="why">not on devnet</i>
        </button>
        <button
          type="button"
          disabled
          role="tab"
          aria-selected={false}
          title="Trigger orders need a keeper to watch for the trigger and submit for you. Not deployed yet."
        >
          Trigger
          <i className="why">not on devnet</i>
        </button>
      </div>

      <div className="ticket-mode">
        <span>
          <i className="status-dot" /> Isolated margin
        </span>
        <button
          type="button"
          className="ticket-gear"
          aria-label="Order settings"
          aria-expanded={settings}
          onClick={() => setSettings((open) => !open)}
        >
          ⚙
        </button>
      </div>

      {settings && (
        <div className="ticket-settings">
          <label>
            <input
              type="checkbox"
              checked={preferences.confirmTrades}
              onChange={(event) => setPreference("confirmTrades", event.target.checked)}
            />
            <span>
              Review before sending
              <small>Off sends as soon as you press the button.</small>
            </span>
          </label>
          <div>
            <span className="ticket-settings-l">
              Max slippage
              <small>We refuse the fill if the price moves further than this.</small>
            </span>
            <div className="lev-presets">
              {SLIPPAGE_CHOICES.map((bps) => (
                <button
                  key={bps}
                  type="button"
                  className={preferences.maxSlippageBps === bps ? "on" : undefined}
                  onClick={() => setPreference("maxSlippageBps", bps)}
                >
                  {bps / 100}%
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      <div className="ls">
        <button
          type="button"
          className={`long${side === "long" ? " on" : ""}`}
          onClick={() => changeSide("long")}
          disabled={busy}
        >
          Long USD
        </button>
        <button
          type="button"
          className={`short${side === "short" ? " on" : ""}`}
          onClick={() => changeSide("short")}
          disabled={busy}
        >
          Short USD
        </button>
      </div>

      <p className="ticket-thesis">
        {side === "long"
          ? `Profit if the ${weakens} weakens against USD.`
          : `Profit if the ${weakens} strengthens against USD.`}
      </p>

      <div className="ticket-label">
        <label htmlFor="sz">Margin</label>
        <span>
          Available{" "}
          <b className="mono">{signedIn && snapshot ? fmt(walletBalance) : "—"} tUSDC</b>
        </span>
      </div>
      <div className="amount-input">
        <input
          className="inp mono"
          id="sz"
          type="number"
          min={10}
          max={maxMarginForLeverage}
          step={10}
          value={size}
          disabled={busy}
          onChange={(event) => {
            setSize(Math.min(maxMarginForLeverage, Math.max(0, Number(event.target.value) || 0)));
            setReviewing(false);
          }}
        />
        <span>tUSDC</span>
      </div>

      <div className="ticket-presets">
        {SIZE_PCTS.map((pct) => (
          <button key={pct} type="button" onClick={() => setPercent(pct)} disabled={!signedIn || busy}>
            {pct === 100 ? "Max" : `${pct}%`}
          </button>
        ))}
      </div>

      <div className="ticket-label">
        <label htmlFor="lv">Leverage</label>
        <span>
          Max <b>{market.lev}x</b> · cap <b>{fmt(maxNotional, 0)}</b>
        </span>
      </div>
      <div className="lev-presets">
        {leverageOptions.map((value) => (
          <button
            key={value}
            type="button"
            className={lev === value ? "on" : undefined}
            disabled={busy}
            onClick={() => changeLeverage(value)}
          >
            {value}x
          </button>
        ))}
      </div>
      <input
        id="lv"
        type="range"
        min={1}
        max={market.lev}
        step={1}
        value={lev}
        disabled={busy}
        onChange={(event) => changeLeverage(Number(event.target.value))}
      />

      <div className="ticket-summary">
        <div>
          <span>Position</span>
          <b>{fmt(notional)} tUSDC</b>
        </div>
        <div>
          <span>
            Fill price
            {quoting && <i className="why">pricing…</i>}
            {!quote && !quoting && <i className="why">index</i>}
          </span>
          <b>{fmt(entry, market.dp)}</b>
        </div>
        <div title="How far the engine's fill sits from the street index everything else here is quoted against.">
          <span>Vs index</span>
          <b style={impact === null ? undefined : { color: "var(--ink2)" }}>
            {impact === null ? "—" : `${impact >= 0 ? "+" : ""}${(impact / 100).toFixed(2)}%`}
          </b>
        </div>
        <div title="Approximate: the price at which this position's margin is gone. Before fees and funding, which bring it slightly nearer.">
          <span>Liquidation</span>
          <b>
            {liquidation === null ? "—" : fmt(liquidation, market.dp)}{" "}
            {liquidationGap !== null && <small>{liquidationGap.toFixed(1)}% away</small>}
          </b>
        </div>
        <div title="What Parallel charges to open this position. The deployed engine is configured with a fee of zero, which is what the signed instruction sends.">
          <span>Trading fee</span>
          <b>{TRADING_FEE_BPS === 0 ? "None" : `${fmt(fee)} tUSDC`}</b>
        </div>
        <div title="Solana's own charge for the transaction, paid in SOL by your wallet. Not a Parallel fee, and not avoidable.">
          <span>Network fee</span>
          <b>~{NETWORK_FEE_SOL} SOL</b>
        </div>
        {quoteAgeSeconds !== null && (
          <div title="How long ago the server priced this. It is re-asked every few seconds, and again immediately before you sign.">
            <span>Priced</span>
            <b>{quoteAgeSeconds < 2 ? "just now" : `${quoteAgeSeconds}s ago`}</b>
          </div>
        )}
      </div>

      {/* How full this side of the market is. Better to see it before
          committing to a size the vault will refuse. */}
      {headroom !== null && (
        <div className="ticket-headroom" title="How much of this side's open-interest cap is already used.">
          <div className="ticket-label">
            <span>{side === "long" ? "Long" : "Short"} side capacity</span>
            <span className="mono">{headroom.toFixed(0)}% used</span>
          </div>
          <span className="headroom-track">
            <span
              className="headroom-fill"
              style={{
                width: `${Math.max(1, headroom)}%`,
                background: headroom > 85 ? "var(--dn)" : headroom > 60 ? "var(--amb)" : "var(--up)",
              }}
            />
          </span>
        </div>
      )}

      {quote && !quote.tradable && quote.blockedBecause && (
        <p className="ticket-blocked" role="status">
          {quote.settling === true
            ? "This market is settling — the engine is a few seconds behind its own clock. " +
              "Send the order anyway and we will hold it until it clears. Closing is never held."
            : quote.blockedBecause}
        </p>
      )}
      {quoteError && !quote && (
        <p className="ticket-blocked" role="status">
          {quoteError}
        </p>
      )}

      <div className="execution-note">
        <b>Immediate vault match</b>
        <span>
          The transaction carries the engine&apos;s price and fails rather than resting if it
          cannot execute. Slippage beyond {preferences.maxSlippageBps / 100}% is refused.
        </span>
      </div>

      {/* Where the trade has got to, and what to do if it stopped. */}
      {stage !== null && (
        <p className="tx-stage" role="status" aria-live="polite">
          <i className="tx-spin" aria-hidden /> {STAGE_WORDS[stage]}
          {stage === "settling" && settlingSince !== null && now !== null && (
            <>
              {" "}
              <span className="mono">
                {Math.max(0, Math.ceil((SETTLING_WAIT_MS - (now - settlingSince)) / 1000))}s
              </span>
            </>
          )}
        </p>
      )}
      {filled && !busy && (
        <p className={filled.recorded ? "tx-done" : "tx-done is-syncing"} role="status">
          {filled.recorded ? (
            "Filled. "
          ) : (
            <>
              <b>Confirmed on chain.</b> Your position is open and the signature below proves
              it. We have not been able to file it in your history yet — that is our
              bookkeeping, not your trade.{" "}
            </>
          )}
          <a href={explorerTx(filled.signature)} target="_blank" rel="noreferrer">
            {shortSignature(filled.signature)} ↗
          </a>
        </p>
      )}
      {failure && !busy && (
        <div className="tx-failed" role="alert">
          <b>That did not go through</b>
          <span>{failure}</span>
          <button type="button" onClick={() => void place()}>
            Try again
          </button>
        </div>
      )}

      {reviewing && (
        <div className="order-review" role="status">
          <div>
            <span>Review order</span>
            <b style={{ color: side === "long" ? "var(--up)" : "var(--dn)" }}>
              {side === "long" ? "Long" : "Short"} USD/{market.c}
            </b>
          </div>
          <p>
            {fmt(size)} tUSDC margin · {lev}x · {fmt(notional)} tUSDC position
            <br />
            Fill near <b className="mono">{fmt(entry, market.dp)}</b>
            {liquidation !== null && (
              <>
                {" "}
                · liquidation <b className="mono">{fmt(liquidation, market.dp)}</b>
              </>
            )}
          </p>
          <div className="review-actions">
            <button type="button" onClick={() => setReviewing(false)} disabled={busy}>
              Back
            </button>
            <button type="button" className={side} onClick={() => void place()} disabled={busy}>
              {busy ? STAGE_WORDS[stage ?? "preparing"] : "Send it"}
            </button>
          </div>
        </div>
      )}

      {!reviewing && (
        <button
          type="button"
          className="btn order-submit"
          onClick={submit}
          disabled={busy || (quote ? !quote.tradable && quote.settling !== true : market.paused)}
          style={{
            background: side === "long" ? "var(--up)" : "var(--dn)",
            color: side === "long" ? "#06150E" : "#fff",
          }}
        >
          {!signedIn
            ? "Sign in / Sign up to trade"
            : busy
              ? STAGE_WORDS[stage ?? "preparing"]
              : market.paused && quote?.settling !== true
                ? "Market paused"
                : preferences.confirmTrades
                  ? `Review ${side}`
                  : `${side === "long" ? "Long" : "Short"} USD/${market.c}`}
        </button>
      )}

      <details className="source-details">
        <summary>
          Price sources · {market.sourceCount > 0 ? `${market.sourceCount} in the median` : "median"}
        </summary>
        <div>
          {sourceReadings(market).map((source) => (
            <div className="row" key={source.name}>
              <span>
                <i
                  className="dot"
                  style={{ background: source.inMedian ? "var(--up)" : "var(--ink3)" }}
                />
                {source.name}
              </span>
              <b>{fmt(source.rate, market.dp)}</b>
            </div>
          ))}
        </div>
      </details>
    </aside>
  );
}
