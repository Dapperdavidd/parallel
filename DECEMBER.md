# The December build — baseline and evidence

Everything here is **Solana devnet**. No mainnet contract is deployed, no real
money is at risk, and nothing in this document should be read as a mainnet
claim. See [What is not new](#what-is-not-new) for what predates the window and
[Known limitations](#known-limitations) for what is still wrong.

## The baseline

| | |
|---|---|
| Pre-hackathon commit | **`8225a10`** — *Include market registry in web deployment traces*, 30 November 2026 20:37 |
| Window | 1 December 2026 onward |
| Commits in the window | Run `git rev-list --count 8225a10..HEAD` for the current count; the window starts at `61e4cfa` |
| Reference point for the external audit | `2b7e32b`, 1 December 17:54 |

Anything at or before `8225a10` predates the window. To see exactly what
changed since:

```
git log --oneline 8225a10..HEAD
git diff --stat 8225a10..HEAD
```

## Chain identifiers

| | |
|---|---|
| Network | devnet |
| Perps engine program | `ETx36xGKMcfnWEwap89NfMFkVYGgD7nbPZGa2FrJKhDM` |
| Test collateral mint | `6W4yrqeCDsN6Z1YwasT2X2RTgTVfZB7t77UYHRzbjd18` |
| Oracle authority | `8iApLfrsJBNDkZYFNxZqvr1QVAmm6NFmAdqLaiXi8jHu` |
| Keeper and signer | `parallel-staging.onrender.com` |
| Web app | `parallel-dap3.vercel.app` |

## What was built in the window

**Trading safety.** Stale prices now stop new positions. One definition of
freshness (`web/src/lib/server/freshness.ts`, six minutes — three keeper
intervals) is applied by the market board, the quote route and the prepare
route, and the API smoke pass asserts the three agree. Closing a position is
deliberately exempt: somebody holding a position on a market whose index has
gone quiet is the person most in need of getting out.
`d2c3d05` `dba9922` `6379908` `3e8c8e2` `8b904e3`

**Honest numbers.** Invented 24-hour volume, a sample funding rate and a sample
range were removed from the terminal. The trading fee is now defined in one
place, and `web/test/fees.test.ts` decodes the signed instruction and asserts
its `fee_bps` matches — a fee cannot appear on a screen without appearing on
chain. Index sources declare that they quote **USDT**, not fiat dollars, and a
test fails if one stops being a USDT pair.
`d2c3d05` `dba9922` `3e8c8e2` `8b904e3`

**Hedge records.** Reads require proof that the caller controls the wallet;
stated coverage is bound to the signed quote; a closed position stops counting
as protection.
`dba9922` `6379908` `0b9249b`

**Keeper monitoring.** `/health` reports last index write, last on-chain push,
market freshness and per-market settlement state, and fails on the conditions
that matter rather than on the HTTP server being up. One degraded market warns;
every market degraded is an outage.
`8b904e3` `3d17463` `ebe0a33`

**The settlement defect.** USD/NGN refused every opening trade for about a week
while every probe reported healthy. Diagnosed, reproduced in isolation on
throwaway markets, and fixed. A market carrying exposure whose asset is settled
behind the market's own clock refuses risk-increasing trades and allows closes,
so it looks alive and cannot be traded. Two causes: a keeper asking to settle
to the wall clock, and — found later — the fact that an asset with no exposure
is never settled at all, so an idle market accumulates a latent gap and its
first trade arms the gate.
`eca30e9` `53f4dc9` `b76ad91` `fc3d8ad` `4a31421` `975b08c` `d72e840`

**The threshold market.** A question about the street rate, its resolution
rules, append-only publication and a public proof page.
`461f484` `643e8bf` `c6d84d9` `9d570b7`

**Interface.** Usable phone trading path, reduced desktop density, separate
Trade and Protect entry points, sign-in scaffolding removed, chart candle gaps
filled from measured ticks.
`b876a50` `bc5047b` `8c234d4`

## On-chain artefacts created in the window

All thirteen markets were rebuilt on 3–4 December. Each replacement was
verified to accept a **second** position with its settlement gap at zero before
anything live pointed at it; the market it replaced is kept on chain and
recorded under `supersedes` in `market-registry.json`.

| Market | Address | Created | Supersedes |
|---|---|---|---|
| USD/NGN | `H85FXzricA8TEzWXDnRcXCmovfzFskd3jA4LeCnWQ831` | 3 Dec 15:13 | `BhL8A1bHXkWNtA1uisKBWnMBDsq94xL1q7uAwtpiFmPL` |
| USD/ZAR | `3vdJk4VgwyZrsmDSXqdvpv8f8GdNfDZRmNnXrAA8jtLB` | 4 Dec 06:58 | `8ivfWTKoumhVxQ8DAsKZy9ymjRPynA8T7eFvUUEGzRno` |
| USD/ARS | `9aiBWZAroupfvoQCGibxFg43wHVJtSW186DpeTP8Serv` | 4 Dec 07:00 | `4wsFShVuuBSrBsWehBfL5WPWSDBD2ft5GkADqXK2QezW` |
| USD/BRL | `6tigFE7WFzThm7nc8yBjhtJ5hugvgncBsP6wYv9obUAW` | 4 Dec 07:00 | `Buz6pjq7tK61aqHozT1SrMZJKtBCqhR5aZ8keBFL8dQX` |
| USD/MXN | `ay67Azi3kUJvja1TYvUMcpocBzCeahbDVgxRz25ecmi` | 4 Dec 07:01 | `3QccjeEzeGA2SDNgauTe4eMwXriVAMAPXv1tQKzTWxdG` |
| USD/COP | `vMaxUCQwLj2W6fQ7Tcc5PFtK9iDt4Hf1MtFHcdPX3eu` | 4 Dec 07:01 | `3FNfZxF5fDJVxbq14Z2222gwfPaTdQJrjWvJRSJLJmy9` |
| USD/TRY | `7VgK8F7a2hwdUMXMxgYfMjJwAKYXcSvJQstzP52EXn4M` | 4 Dec 07:01 | `DeBtSoxU4jqv3HpCxPitzHrhXxcxK3ts2uT1o8vix8zj` |
| USD/INR | `Ei3fHRBjb1W4B3XaFhEkgNkMVhVvFBnnXbvwTeQVSVb` | 4 Dec 07:02 | `4tCW4sQmpDG5MoU7XTVGWVsRVX2TNCMqfs23Z54S6gqG` |
| USD/PHP | `HW125GUStEcUSrWoYLmm4kuZmFRGaYghpgBQDF4qSuwY` | 4 Dec 07:02 | `5fyqA3rzAFuDhwPF8ERZVSYVGcbkdG79tPUmMvitQrEG` |
| USD/KES | `4ewdyQvjnc22qva9g8S3jNVPutUaSQKooWdjAomfoenw` | 4 Dec 07:02 | `9TN2x7JvCfLtwSxQGB5s5q9uZXgSHyxF3yNxGUbdvAsc` |
| USD/GHS | `7zgNvtT53GWmann4X8gJepUVttnHPd9xKRJxVn7VrXQP` | 4 Dec 07:03 | `6oZLz74hNXi5nJnrXGNUmuJ3wHT5ViCvHMAmoDXiSWAu` |
| USD/EGP | `8gquwAKu36czLfkxjNPEj1Lc6apS2LKtU5QnabjgvDBV` | 4 Dec 07:03 | `2m6LWpvJDw8JpoBQ1sexpabhM2RixPLNeiVKGVVQKnhz` |
| USD/PKR | `5i4ieqP6NTxmjcJhWd5ZnCT95zahuuXK93BHLNVoU1LB` | 4 Dec 07:03 | `ETSxcPVbmDPVUePjPAVvoQrVdfu3C7ReP2XWm7uXM31U` |

Each market also has its own isolated liquidity vault, funded with 50,000 test
USDC, with per-market notional and open-interest caps. Addresses are in
`market-registry.json`.

## The threshold markets

**Submission description:** these are public questions resolved against the
street-rate index. Choosing a side opens an ordinary leveraged perpetual
position. It does not buy a binary YES/NO payout, and a position does not
automatically close or pay out when the question resolves. The published
outcome and evidence trail are real; binary settlement is not implemented.

### Settled: `ngn-1450-2026-12-04`

| | |
|---|---|
| Identifier | `ngn-1450-2026-12-04` |
| Question | Will the USD/NGN street rate be above ₦1,450 at 16:00 UTC on 4 December 2026? |
| Settles on | Parallel's own USD/NGN index |
| Deciding moment | 2026-12-04 16:00 UTC |
| Deciding window | the 30 minutes before it |
| Minimum usable measurements | 5 |
| Minimum on-chain pushes in the window | 1 |
| Dispute window | 1 hour after publication |
| Outcome | **NO** — median of 12 measurements 1449.08 NGN/USD, at or below the threshold |
| Published | 2026-12-05 19:27 UTC, 3 of the 12 measurements on chain |

### Open: `ngn-1465-2026-12-09`

| | |
|---|---|
| Question | Will the USD/NGN street rate be above ₦1,465 at 16:00 UTC on 9 December 2026? |
| Opens | 2026-12-07 00:00 UTC |
| Positions close | 2026-12-09 15:00 UTC |
| Deciding moment | 2026-12-09 16:00 UTC |

A settled question proves the machinery and cannot be interacted with. This one
is open, and its terms were fixed by the commit that added it — before
`opensAt`, which is the whole point of keeping them in git rather than in a row
somebody could edit.

Its threshold is sized from measurement. Over the 48 hours before it was
written the index ranged 1,452.27 to 1,461.24 and drifted +0.15% a day, so
1,465 sits just above everything observed and about where three days of that
drift would land. Neither answer was obvious when it was written.

The question, the threshold, the deciding moment **and the conditions under
which it voids** are fixed in `threshold-markets.json`, in the repository,
before the market opens. They are terms, not constants, which is why they live
in a commit rather than in a database row somebody with write access could
change after seeing where the rate went.

Proof page: `/proof/ngn-1450-2026-12-04`. It publishes every measurement in the
window, each venue's individual reading, which readings were rejected and why,
the median, the arithmetic, and a link to each on-chain push — so the outcome
can be recomputed rather than believed.

## Demonstrations

Two complete runs through the deployed application on 4 December, each with a
wallet created for the run, against the replaced USD/NGN market:

**Run 1** — wallet `DNtGvT2SgatC9jpjcVGJeEFbZP8iGXUuDx6yvtB5gRjF`, 17 checks, position left open.

- open position account `yHyFNnew1CyipZCfGpJj8MovQWeX8KAA9MzeCBMgjSTCje2FhNNoG9nYHepPaZAaCu5eaePd2mL2LYiBKqCj2AU`
- open position `4QXA1UMjandB6Ve2cyMRxPi9KzuziSdqy4LfcZS4SGqsA93mxooX8gTJGs2keqCc8AAHXqLm9YUudTi7swxouoy3`
- hedge `3sbifq1os2sBsekBnm8NDMo4bWnYZDhfH7ze7e4TtkVsGAHxrcq778bBb9YteHNd2nRGniurMysJ6outPbJwpKMc`

**Run 2** — wallet `3T2QbS8hQpnhn8Rq29zdBs9izDTjGrH1fTLX4UB1Keeh`, 21 checks, opened **while run 1's position was still open** and closed cleanly.

- open position account `5GqYypr2gasJFN2JiL7ApxADqgp7AdhWYAtyAeEQerj1rzdQR4Bt65TKaX7wDaSQivgoXCQzciGGunBAo2MujVVm`
- open position `4eVFv4PbPqH3wrPxLqJijDedWhE6TqtWW2QdsTkviBHs1beinhPPF8u1SYKdTYMnq2efKvHpSZSZ7NqQxi71Bnxq`
- hedge `4NTrRpUKizJCnducsw1xsE1dp2CsvfPhnSKmkwnkyEhQRsveHuZFJ3GH6t6UVQm4VA7cwRMByxuBDED5vgiEchAz`
- close position `5SLiyggzgahSBtpCbqxf3ZHUuTGiyNk9x9UkvrJH6VBCYU2XfWHga4PLRv8TkuXSdpttewvnbSCGMwcMbrfL5Fvw`

A second concurrent position is the specific thing the previous markets refused,
so run 2 is the evidence the settlement defect is fixed under live conditions.

Reproduce with `npm run journey -- https://parallel-dap3.vercel.app`. It creates
its own wallet, prints every signature and writes the keypair to a gitignored
directory. It does **not** cover email sign-in or wallet key export — those need
a mailbox and a person, and a raw keypair stands in for them.

## Counts, not claims

| | |
|---|---|
| Service tests | 103 |
| Web tests | 138 |
| Interface, weight and accessibility checks | 72 |
| Replacement transactions | 7–8 per market, 13 markets |

```
npm test && npm --prefix web test && npm run ui:check
```

**Disclosure of what a price rests on.** The index refuses to publish a median
spanning fewer than two *operators* — USD/BRL had been clearing the two-source
minimum with two Binance feeds — and `npm run sources:independence` measures
answer rates, bias, pairwise distance and identical-reading rates from stored
history rather than asserting independence. Any market whose surviving median
is all P2P advertisement boards says so on the board and on the trade screen,
derived per measurement because USD/BRL can publish from two boards while its
configuration still looks mixed. A market the engine is not currently settling
says that too, read from on-chain open interest.
`0579319` `4ea1c97` `0c9bd9a`

**Evidence the system ran.** `/status` carries counts from this deployment's own
records — measurements taken, how many reached Solana, positions opened,
payments protected, questions settled, wallets funded. Every figure is nullable
and renders as a dash when it cannot be counted, because a zero is a claim that
nothing happened. Readiness now checks every table the app queries, with a test
that derives the list from the queries instead of trusting memory.
`640a2aa` `90539a3` `d76bbec`

## What is not new

The perps engine is **Percolator v16**, an existing open-source program; this
project deploys markets on it and does not claim to have written it. Its
provenance is recorded in `src/vendor/percolator-v16/PROVENANCE.md`. The index
keeper, the thirteen-currency market set and the trading interface all existed
before 1 December; what the window added to them is listed above.

## Known limitations

- **No wallet withdrawal path.** Deposits and trading work on devnet, but the
  app cannot return collateral from a portfolio to its wallet. Do not describe
  a closed trade as a completed withdrawal.
- **Check live settlement before demonstrating NGN.** Fresh index measurements
  alone do not prove the engine accepts new positions. The keeper's `/health`
  response reports markets behind their settlement clock. A live signed open
  and close is the final proof of the demo path.

- **Devnet only.** The web application enforces it. Mainnet is a separate
  release gate with funding, legal, key-custody and review conditions that are
  not met.
- **Only USD/NGN is actively settled; the other twelve are deployed but
  unproven.** The engine settles an asset only while it carries exposure, and
  the keeper's settlement budget is shared across every exposed market. With
  all thirteen carrying a position the budget was spread too thin and all
  thirteen drifted into refusing trades within three hours; with one, that
  market holds a settlement gap of zero and tracks the chain clock to within a
  single keeper pass. So a position is deliberately held on USD/NGN and the
  other twelve are left flat. A flat market accrues latent staleness and its
  first trade will open a gap the size of it, which `npm run crank:recover`
  clears in about a minute per market. USD/NGN is the market to demonstrate.
  The engine does have a path that would close a flat asset's clock and the
  market's together — the oracle reconfiguration inside `ConfigureAuthMark` —
  but it is **not reachable here**, and that was established on chain rather
  than assumed: simulated against USD/ZAR it returns `custom program error:
  0x15`. For asset 0, which is every market we run, the gate additionally
  requires market-wide quiescence, and all thirteen carry both a non-zero
  `pnl_pos_tot` and `loss_stale_active = 1`. Clearing stored PnL on every
  portfolio is the prerequisite, and that is a larger operation than the
  problem it solves.
- **Open interest on USD/NGN is partly ours, not customers'.** The held
  position belongs to the oracle authority's own portfolios. It is real
  on-chain exposure rather than a display figure, and it is a workaround for
  the settlement behaviour above, not a feature.
- **Email sign-in and wallet export are verified by hand, not by a test.** The
  owner completed the Privy one-time-code flow, the embedded wallet, a signed
  position and the key export on 5 December. The scripted journey still cannot
  cover it — it uses a raw keypair, because no script can receive a one-time
  code in an inbox — so this path has no regression coverage and a change to it
  would not fail the build.
- **Some prices are advertisements, not executable books.** Measured rather
  than assumed: `npm run sources:independence` reports answer rates, bias,
  pairwise distance and identical-reading rates from stored history. The index
  now refuses to publish a median spanning fewer than two *operators* —
  USD/BRL had been clearing the two-source minimum with two Binance feeds —
  and any market whose surviving median is all P2P boards says so on the board
  and on the trade screen. The operator rule could not see the other direction
  — two *different* companies reporting the same number, which is repetition
  rather than agreement — so readings identical to the last decimal place are
  now folded into a single opinion, and a market left with one opinion pauses.
  Equality is exact, so the rule has no tolerance to tune. It cannot tell
  copying from coincidence: measured over 9,107 published passes it would have
  paused 0.9% of them, concentrated in USD/EGP, USD/PKR and USD/GHS. Declining
  to quote is the safe direction of that error. One finding stands open:
  USD/TRY's P2P board runs a persistent +408bp premium to two order books that
  agree within a few basis points (median over 300 passes; the 3% outlier rule
  drops it above that, and below it the board is always the outer value, so it
  costs the median a few bp). Whether that premium is friction or signal is a
  judgement about which venue is the truth, not a defect to patch.
- **Source coverage is thin on some markets, and measurably so.** Uptime over
  the last thousand passes: USD/BRL 86.8%, USD/GHS 91.1%, USD/INR 94.0%,
  everything else 99.6-100%. Two of the three are fixed by a third operator:
  **Foxbit**, a Brazilian order book, for USD/BRL, and **Bybit P2P** for
  USD/GHS, which quoted 12.47 against Binance's 12.40 and OKX's 12.49 on the
  probe that added it. USD/INR has no usable third source and is left as it
  is: every other Indian venue tried — CoinDCX, Zebpay, Bitbns, Giottus —
  answers 403 to an automated request, and Bybit's INR board quotes about 89
  against WazirX's 103 and Binance P2P's 99.5, so adding it would pause the
  market under the outlier rule rather than protect it. A bad third source is
  worse than two good ones.
- **USD/INR's premium is a crypto-tax premium, not a currency gap.** It sits
  around 8-9% over the official rate because USDT trades at a premium inside
  India, where crypto carries a 30% tax and a 1% transaction levy — not
  because the rupee has a parallel street market. Every price here is a USDT
  pair used as a dollar proxy, and this is the market where that proxy
  diverges most.
- **Depth and executability are not measured at all.** Confirmed in the
  adapters rather than assumed: the Binance P2P endpoint returns one aggregate
  price and no quantities, and OKX returns an advertisement list carrying price
  only. The ad-search endpoints would yield an *advertised* quantity, which is
  not an executable one — nobody can verify it without trading against it — so
  publishing it as depth would undo the disclosure it sits next to.
- **Resolution is run by us.** The trail is independently checkable; the
  decision to publish it is not.
