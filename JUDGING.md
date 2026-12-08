# For judges

The hackathon asks one question: **could this be a real product that people will actually
use?** It scores four things: a real user and problem, a working end-to-end demo, a reason
it belongs on Solana, and quality of execution, plus a clear account of what's new. This
page maps each one to evidence you can check. Everything is on **Solana devnet**.

**One line:** Parallel lets people in two-rate economies hedge the street dollar rate, the
one they actually pay, with a position on Solana priced by an index anyone can recompute.

**Fastest check (60 seconds):** sign in at [parallel-dap3.vercel.app](https://parallel-dap3.vercel.app)
with Google or email → you get a funded wallet with 5,000 test USDC → **Edge → Protect** → ₦2,000,000,
a date → **Turn on protection**.

## The criteria, mapped to evidence

| Criterion | Claim | Evidence |
| --- | --- | --- |
| **Real user and problem** | The naira's street rate ran ₦97 (7.12%) above official on 18 Nov 2026, and anyone paying in dollars pays the street rate. No venue lets them hedge it | [BusinessDay, 18 Nov 2026](https://businessday.ng/business-economy/article/naira-weakens-as-seasonal-dollar-demand-tests-cbn-firepower); [Kilwa](https://www.kilwa.io/insights/the-missing-market): 1 of 54 African markets has deep onshore derivatives, 17% of PE managers hedge, 94% of the rest blame cost |
| | The user isn't a trader. It's someone with a dollar bill due later | **Edge → Protect** flow: [/app/edge](https://parallel-dap3.vercel.app/app/edge), code in `web/src/app/app/edge/page.tsx` and `web/src/app/app/hedge/page.tsx` |
| | Not just Nigeria | 13 currencies priced live: [/status](https://parallel-dap3.vercel.app/status), `market-registry.json` |
| **Working end-to-end demo** | A new wallet can sign up, get funded, open, hedge and close on chain | `npm run journey -- https://parallel-dap3.vercel.app`: 22/22 checks on 8 Dec 2026. 4 Dec signatures: [open](https://explorer.solana.com/tx/4eVFv4PbPqH3wrPxLqJijDedWhE6TqtWW2QdsTkviBHs1beinhPPF8u1SYKdTYMnq2efKvHpSZSZ7NqQxi71Bnxq?cluster=devnet), [hedge](https://explorer.solana.com/tx/4NTrRpUKizJCnducsw1xsE1dp2CsvfPhnSKmkwnkyEhQRsveHuZFJ3GH6t6UVQm4VA7cwRMByxuBDED5vgiEchAz?cluster=devnet), [close](https://explorer.solana.com/tx/5SLiyggzgahSBtpCbqxf3ZHUuTGiyNk9x9UkvrJH6VBCYU2XfWHga4PLRv8TkuXSdpttewvnbSCGMwcMbrfL5Fvw?cluster=devnet) |
| | The price is live and on chain | Oracle wallet [8iApLfrs…i8jHu](https://explorer.solana.com/address/8iApLfrsJBNDkZYFNxZqvr1QVAmm6NFmAdqLaiXi8jHu?cluster=devnet): 12,871 transactions in 24h to 8 Dec, 0 failed |
| | A prediction question resolved from that price, with a public trail | [Proof page](https://parallel-dap3.vercel.app/proof/ngn-1450-2026-12-04): "Above ₦1,450 at 16:00 UTC, 4 Dec?" **NO**, median of 12 readings ₦1,449.08, 3 pushed on chain. Terms fixed in `threshold-markets.json` before it opened |
| **Why Solana** | An on-chain index is only practical at Solana's cost | 0.000075 SOL per keeper transaction; ~0.000005 SOL network fee per user trade (shown on the trade ticket) |
| | Solana-native engine | [Percolator](https://github.com/aeyakovenko/percolator-prog), isolated vault per market; vendored at the deployed version in `src/vendor/percolator-v16/` |
| | No crypto onboarding wall | Google/email sign-in creates an embedded Solana wallet (Privy); key export verified by hand on 5 Dec |
| **Execution quality** | Tested, typed, CI-gated | 134 service + 175 web tests passing at the latest local check; CI runs lint, typecheck, tests, build, API smoke, UI checks, audit (`.github/workflows/ci.yml`) |
| | It refuses rather than lies | Stale price → new positions blocked, closes still allowed (`web/src/lib/server/freshness.ts`). Fewer than two independent operators → market pauses (`src/lib/index-math.ts`). The on-screen fee is tested against the signed instruction (`web/test/fees.test.ts`) |
| | Server-checked trades | Signed quotes, wallet-ownership proofs, rate limits, a separate signer that only co-signs Percolator trades on registry markets (`web/src/lib/server/`) |
| | Health you can see | [/status](https://parallel-dap3.vercel.app/status) reads the same endpoints as the app; keeper `/health` reports freshness and settlement per market |
| **What's new** | Judged work starts after `8225a10` (30 Nov 2026) | More than 60 commits since the baseline; run `git diff --stat 8225a10..HEAD` for the current scope. Item-by-item with commit hashes in [DECEMBER.md](DECEMBER.md) |

## What we are not claiming

- **Devnet only**, test USDC, no real users. `/status` says so in plain words.
- **Percolator isn't ours.** We deploy and operate markets on it.
- **USD/NGN is the demo market.** All 13 are priced; NGN is the one kept actively settled. The others need a one-minute `crank:recover` before their first trade.
- **Prediction questions don't pay out yes/no.** Picking a side opens a perp position; the outcome and its evidence are real.
- **Resolution is run by us.** The trail is independently checkable; the decision to publish isn't trustless.
- **No withdrawal to wallet yet**, no funding payments on this devnet build.

The full list, with measurements, is in [DECEMBER.md → Known limitations](DECEMBER.md#known-limitations).

## What happens next

1. Real users on devnet: school-fee payers and small importers in Lagos first.
2. Binary payout for the rate questions, so "protect" can be a simple yes/no cover.
3. A withdrawal path, then an audit and a legal read per country before any mainnet market.
