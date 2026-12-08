# Parallel

**Hedge the street dollar rate, on Solana.** Perpetual futures on 13 emerging-market
currencies, priced from the rate people actually pay, not the one the bank quotes.

**[Live app](https://parallel-dap3.vercel.app)** · **[For judges](JUDGING.md)** · **[What we built this hackathon](#built-during-the-hackathon)**

> **Devnet only.** Test USDC, no real money, no mainnet date. Built for the Solana
> Foundation Perps & Prediction Markets hackathon.

### Try it in 60 seconds

1. Open [parallel-dap3.vercel.app](https://parallel-dap3.vercel.app) and sign in with Google or email. A wallet is made for you and funded with 5,000 test USDC. No seed phrase, no extension.
2. Go to **Edge → Protect**: pick naira, enter ₦2,000,000 and the date you need it. Parallel sizes one position that gains roughly what your naira loses if it falls.
3. Tap **Turn on protection**. That is a real Solana devnet transaction. Close it any time from **Portfolio**.

Prefer trading? **Trade** → USD/NGN → Long or Short, up to 5x.

---

## The problem

Most of the world's currencies trade at two prices: the official rate and the street
rate. In Nigeria on 18 November 2026 the dollar was ₦1,363 officially and ₦1,460 on the
street, a gap of ₦97 (7.12%), up from ₦40 on average in October
([BusinessDay](https://businessday.ng/business-economy/article/naira-weakens-as-seasonal-dollar-demand-tests-cbn-firepower),
[Naija247](https://naija247news.com/nigerias-naira-weakens-to-n1363-as-seasonal-dollar-demand-tests-cbn-firepower)).
People paying school fees, importers buying stock and families paying for travel or
treatment abroad all pay the street rate.

Nobody can hedge it. One African market in 54 has a deep onshore derivatives market,
only 17% of African PE fund managers hedge currency risk at all, and 94% of those who
don't blame the cost ([Kilwa, *The Missing Market*](https://www.kilwa.io/insights/the-missing-market)).
And no venue prices the street rate in the first place.

**Parallel measures the street rate, publishes every reading, and makes it tradable.**

## Who it is for

- **A parent in Lagos** who owes a school abroad $3,000 in March and holds naira today.
- **An importer** who sells in naira and restocks in dollars every quarter.
- **Anyone in a two-rate economy**: Argentina, Egypt, Ghana, Pakistan, Turkey and the rest of the 13 markets below.

They don't want leverage. They want what their money is worth today to still be there on
the day they need it. That is the **Edge → Protect** flow: one position, sized for them, at 1x.

## Why Solana

- **The price lives on chain.** The keeper writes the street index to Solana whenever it
  moves 0.1% or ten minutes pass, and cranks settlement between pushes. Its wallet sent
  **12,871 transactions in the 24 hours to 8 Dec 2026, with zero failures**, at 0.000075 SOL
  each. A price you can check on chain is only affordable where transactions cost this little.
- **A user's trade costs about 0.000005 SOL in network fees.** That is what makes hedging
  ₦50,000 worth doing, not just ₦50 million.
- **The engine is Solana-native.** Trades execute on [Percolator](https://github.com/aeyakovenko/percolator-prog),
  an open-source perps engine for Solana. Each market has its own isolated vault.
- **No crypto knowledge needed.** Email or Google sign-in creates an embedded Solana wallet (Privy).

## Built during the hackathon

Parallel existed before 1 December. The judged work is everything after baseline commit
**`8225a10`** (30 Nov 2026): more than 60 commits since that baseline. Check the current
scope yourself with `git diff --stat 8225a10..HEAD`. Full write-up with commit hashes and on-chain
evidence: **[DECEMBER.md](DECEMBER.md)**.

| What | Why it matters |
| --- | --- |
| **Protect a payment** as its own flow | The product for people who want to hedge, not trade |
| **Prediction questions on the street rate**, with a public [proof page](https://parallel-dap3.vercel.app/proof/ngn-1450-2026-12-04) | Terms are fixed in git before a question opens; anyone can recompute the outcome from the published readings and on-chain pushes |
| **Fixed a settlement bug** that silently blocked new NGN trades for a week; rebuilt all 13 markets | Each new market was checked to accept a second position before going live |
| **Trading safety**: stale prices block new positions, closes are always allowed | Nobody opens against a price we can't confirm, and nobody gets trapped |
| **Honest numbers**: removed invented volume and funding figures; the fee on screen is tested against the signed instruction | A number can't appear on screen without being true on chain |
| **Source independence**: a market pauses if its median rests on fewer than two separate operators | Two feeds from the same exchange no longer count as agreement |
| **Phone trading path**, a live [status page](https://parallel-dap3.vercel.app/status) and keeper health monitoring | Judges and users can see whether it is working right now |

## Proof it works

| | |
| --- | --- |
| Full user journey, scripted | `npm run journey -- https://parallel-dap3.vercel.app` creates a fresh wallet, opens, hedges and closes on USD/NGN, and prints every signature. Last run 8 Dec 2026: 22 checks passed, 0 failed |
| Open position (4 Dec run) | [4eVFv4Pb…71Bnxq](https://explorer.solana.com/tx/4eVFv4PbPqH3wrPxLqJijDedWhE6TqtWW2QdsTkviBHs1beinhPPF8u1SYKdTYMnq2efKvHpSZSZ7NqQxi71Bnxq?cluster=devnet) |
| Hedge recorded | [4NTrRpUK…EchAz](https://explorer.solana.com/tx/4NTrRpUKizJCnducsw1xsE1dp2CsvfPhnSKmkwnkyEhQRsveHuZFJ3GH6t6UVQm4VA7cwRMByxuBDED5vgiEchAz?cluster=devnet) |
| Close position | [5SLiyggz…L5Fvw](https://explorer.solana.com/tx/5SLiyggzgahSBtpCbqxf3ZHUuTGiyNk9x9UkvrJH6VBCYU2XfWHga4PLRv8TkuXSdpttewvnbSCGMwcMbrfL5Fvw?cluster=devnet) |
| USD/NGN market account | [H85FXzri…WnQ831](https://explorer.solana.com/address/H85FXzricA8TEzWXDnRcXCmovfzFskd3jA4LeCnWQ831?cluster=devnet) |
| Oracle authority (every price push) | [8iApLfrs…i8jHu](https://explorer.solana.com/address/8iApLfrsJBNDkZYFNxZqvr1QVAmm6NFmAdqLaiXi8jHu?cluster=devnet) |
| Settled question | [Will USD/NGN be above ₦1,450 at 16:00 UTC on 4 Dec?](https://parallel-dap3.vercel.app/proof/ngn-1450-2026-12-04) **NO**, median of 12 readings ₦1,449.08 |
| Every source reading, published | [/open-index](https://parallel-dap3.vercel.app/open-index) |
| Tests | 134 service + 175 web, all passing at the latest local check; CI runs lint, typecheck and both suites |

## Markets

**13 deployed on devnet:** NGN, ZAR, ARS, BRL, MXN, COP, TRY, INR, PHP, KES, GHS, EGP, PKR.
All 13 are priced live from exchange order books and P2P desks. **USD/NGN is the demo
market** and the one kept actively settled; the other twelve are deployed and priced,
and need `npm run crank:recover` (about a minute) before their first trade. Why that is,
in [DECEMBER.md → Known limitations](DECEMBER.md#known-limitations).

## How a price becomes a trade

1. **Measure.** Every two minutes the keeper reads each market's sources, drops anything
   more than 3% from the median, and recomputes. Fewer than two independent operators and
   the market pauses rather than quoting a number we don't believe. (`src/lib/index-math.ts`)
2. **Publish.** Every reading is stored, including failed ones and dropped outliers, so
   anyone can recompute our number from `/open-index`.
3. **Push.** The median goes on chain when it moves more than 0.1% or ten minutes pass. (`src/services/keeper.ts`)
4. **Trade.** The app prepares a Percolator transaction at the engine's own price,
   co-signed by that market's liquidity authority. The isolated vault is the counterparty. (`web/src/app/api/trade/prepare`)
5. **Record.** A history row is written only when a signed server quote and a confirmed
   transaction agree on size, price, side and accounts.

```
 exchanges + P2P desks ──▶ index keeper ──push──▶ Percolator on Solana (13 markets, 13 vaults)
                               │                              ▲
                               ▼                              │ trade, co-signed
                           Supabase ◀──── web app (Next.js) ──┴──▶ liquidity signer
```

More in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## What is not here, on purpose

| | |
| --- | --- |
| No order book | Percolator trades against a vault; a book would be invented liquidity |
| No limit or stop orders | The devnet program can't rest an order; the tabs are visible, disabled, and say why |
| No funding payments | The devnet build doesn't accrue funding on this price path (verified on chain), so the screen shows zero with an explanation |
| Questions don't pay out as yes/no | Picking a side opens a normal perp position; the outcome and its evidence are real, binary payout is not built |
| No withdrawal to wallet yet | Collateral stays in the on-chain portfolio |
| No mainnet | Needs an audit, legal clarity per country, and key custody first |

## Run it yourself

No keys, database or deployment needed. With no configuration the services write to
local JSON under `data/` and talk to public devnet.

```bash
npm install && npm install --prefix web
npm run index               # measure all 13 street rates once (read-only)
npm run dev --prefix web    # the app on http://localhost:3000

npm run lint && npm run typecheck && npm test && npm test --prefix web
```

Running the keeper (`npm run keeper -- --loop`) needs the oracle keypair, which is not
in the repo. See [docs/OPERATIONS.md](docs/OPERATIONS.md).

## Documentation

| | |
| --- | --- |
| [JUDGING.md](JUDGING.md) | The judging criteria, mapped to evidence |
| [DECEMBER.md](DECEMBER.md) | Hackathon baseline, everything built since, on-chain evidence, known limitations |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | How the pieces fit |
| [docs/API.md](docs/API.md) | Every HTTP endpoint |
| [docs/OPERATIONS.md](docs/OPERATIONS.md) | Running it in production |
| [PHASE-1-REPORT.md](PHASE-1-REPORT.md) | The pre-hackathon feasibility spikes and their signatures |
| [CHANGELOG.md](CHANGELOG.md) | What changed, and what was wrong |

## Credit and licence

Percolator is open source (Apache-2.0) and vendored unmodified under
`src/vendor/percolator-v16/`; see [its provenance](src/vendor/percolator-v16/PROVENANCE.md).
We deploy markets on it; we did not write it. Price sources are credited by name on `/open-index`.

Built in Lagos by [Adesanya David](https://github.com/Dapperdavidd).
