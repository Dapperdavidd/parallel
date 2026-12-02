# Operations

What has to be true for Parallel to be trustworthy while it is running, and
what to do when it is not.

Everything here describes a **devnet** service holding test tokens. The
procedures are written as though the money were real, because the point of a
devnet beta is to find out whether we can run it before it is.

## What we promise ourselves

Objectives, not marketing. Each one is measurable from the endpoints below.

| | Objective | Why that number |
| --- | --- | --- |
| Index freshness | A live market's newest tick is under **6 minutes** old, 99% of the time | The keeper's cadence is 2 minutes; 6 allows two consecutive bad passes before anyone is misled |
| Live markets | At least **9 of 13** priced during market hours | Four markets depend on P2P venues that block our egress. Promising 13 would be a promise about somebody else's firewall |
| Push latency | On-chain mark within **0.1%** or **10 minutes** of the index | This is the push rule itself, so a breach means the keeper is not pushing |
| Trade preparation | `/api/trade/prepare` answers under **4s**, 99% of the time | It is two RPC round trips and a signature |
| Readiness | `/api/ready` returns 200 **99.5%** of the month | Below this, trading is not available, which is the only failure a trader experiences directly |

A breach of index freshness or readiness is an incident. A breach of the live-market
count is an incident only if the cause is ours.

## What to watch

| Signal | Where | Alert when |
| --- | --- | --- |
| Readiness | `GET /api/ready` | Non-200 twice in a row, 60s apart |
| Liveness | `GET /api/health` | No response in 30s |
| Index staleness | `/api/markets` → `ageSeconds` | Any `status: "ok"` market over 360 |
| Live count | `/api/ready` → `marketsLive` | Under 8 for 15 minutes |
| Engine drift | `/api/markets` → `basisBps` | Over ±1000 on any market |
| Faucet reserve | The mint authority's SOL balance | Under 1 SOL (≈8 new wallets) |
| Keeper process | Supervisor log | Any restart, or no pass logged in 6 minutes |
| Error rate | `level:"error"` lines | More than 5 a minute |

The log is one JSON object per line on stdout, so any drain will take it
without a parser. Keys worth indexing: `event`, `route`, `requestId`,
`status`, `ms`. Secret-shaped keys are redacted before they are written —
`secret`, `private`, `key`, `token`, `authorization`, `cookie`, `password`,
`mnemonic`, `seed`.

`requestId` is the thread between a user's complaint and the trace: it is in
the `X-Request-Id` header, in the body of any 500, and on every log line for
that request.

### Metrics worth deriving

There is no metrics backend wired up. Everything below is already in the log
lines, which is deliberate — a counter nobody reads is worse than a log line
somebody greps.

- request rate, error rate and p99 `ms`, by `route`
- `event: "rate_limited"` by route — a spike is either abuse or a client bug
- `event: "engine_price_drift"` — the keeper is behind or a source has moved
- `event: "signer_refused"` — **investigate every one**. The signer refusing is
  either a bug in the web app or an attempt to misuse it
- `event: "faucet_funded"` — the devnet spend rate
- `event: "boot_refused"` — a deployment went out missing its configuration

## Running it

### The keeper

```bash
scripts/keeper-supervise.sh          # restarts unless it exits 130
npm run keeper -- --loop --every=120 # or directly
```

It needs the oracle authority keypair and, if you want history, the Supabase
service role key. It does **not** need the web app, and the web app does not
need it to serve — a stale index shows as stale rather than as an outage.

**What is actually running today:** the keeper and signer are on a free
**Render** web service at `parallel-staging.onrender.com`, started through
`npm run cloud`, with the web app on **Vercel**. The laptop supervisor is a
local fallback and nothing more. `fly.toml` is committed and unused — Fly is
the prepared alternative, not the live host, and the runbook below says so.

The service is kept warm by UptimeRobot monitor `804856180`, which makes a
keyword request to `https://parallel-staging.onrender.com/health` every five
minutes and opens an incident when `"ok":true` is absent. The owner's existing
email contact receives the alert.

**What that keyword means changed on 2026-12-02, and it is the point of the
monitor.** `/health` used to answer `{"ok":true}` whenever the HTTP server was
listening. The keeper is a *separate child* of the same supervisor, so a keeper
that had stopped measuring — or was measuring and failing every on-chain push —
left the monitor green and the inbox quiet while every price on the exchange
froze. `"ok":true` now requires all three of:

- the index was written within **6 minutes** (three keeper measurement
  intervals, the same threshold the trading gate uses — see
  `src/lib/keeper-health.ts` and `web/src/lib/server/freshness.ts`);
- a tick reached the chain within **25 minutes** (past two scheduled pushes,
  since the keeper pushes on a 0.1% move or every ten minutes);
- at least one market is tradable.

Otherwise it answers **503** with a `problems` array naming what is wrong, and
a `keeper` object carrying `lastTickAt`, `lastPushAt`, `lastPushTx`,
`marketsTradable` and `marketsPaused`. An unreachable store is a fault, not an
absence. The read is cached for 15 seconds — far below the thresholds it
reports on, so the cache cannot hide a fault.

`/api/ready` on the web side carries the same information for the app's own
dependencies, including a separate `keeper` check. Neither endpoint can be
green while prices are frozen, which was the whole failure.

This removes ordinary idle cold starts, not Render's free-tier limitations:
Render may restart or suspend the service, and high service-initiated traffic
can exhaust the free allowance. Treat the monitor as devnet availability, never
as a production SLA.

Fly is the prepared upgrade from the free Render service, and would replace it
rather than sit beside it. Northflank came before both and blocked at card
verification before a service could be created at all. Fly also needs a card — it is pay-as-you-go, about
$2.19/month for the smallest always-on machine and single-digit dollars at the
1 GB `fly.toml` asks for; check fly.io/pricing, because RAM prices rose on
2026-10-01. The reason to prefer it is `fly ssh console`: the four paused
markets are an egress question, and Fly is the one host that lets you answer it
on the real machine before committing to a month of it.

### The signer

```bash
PARALLEL_SIGNER_SECRET=… npm run signer -- --port=8787
```

Run it on the machine holding the keys, bound to loopback unless you have a
reason. Point the web app at it with `PARALLEL_SIGNER_URL` and the web app
stops holding keys at all. See ARCHITECTURE.md for what it will and will not
sign.

The selected managed-key backend is Turnkey because it supports Ed25519 and
imports existing Solana private keys without changing their public addresses.
With `TURNKEY_API_PUBLIC_KEY`, `TURNKEY_API_PRIVATE_KEY`, and
`TURNKEY_ORGANIZATION_ID` set, the signer asks Turnkey to sign the already
policy-checked message and never reads the liquidity keys from disk. A partial
Turnkey configuration is refused at boot. The Turnkey organization must also
have a policy limiting the imported authorities to the service credential;
the application's signer policy remains the second, independent boundary.
Turnkey's free tier currently stops after 25 signatures and then requires a
card and paid plan. Do not treat it as the live backend until that cost has
been explicitly approved; local-key mode remains the deployment fallback.

### The web app

```bash
npm run build --prefix web
npm run start --prefix web
```

In production it refuses to start without `SUPABASE_URL`,
`SUPABASE_SERVICE_ROLE_KEY`, `PARALLEL_APP_SECRET`, an RPC, a Privy app id, and
a way to sign. That refusal is the feature: the alternative is a server that
boots happily and fails every write.

## Deployment notes

1. **Apply the schema first.** `psql "$SUPABASE_DB_URL" -f src/lib/store/schema.sql`,
   or paste it into the SQL editor. It is idempotent.
2. **Set the environment.** `.env.example` lists everything and marks what
   production requires. `PARALLEL_APP_SECRET` wants
   `openssl rand -base64 48`.
3. **Deploy the keeper before the app.** An app with no ticks shows every market
   paused, which is correct and alarming.
4. **Check `/api/ready`** before sending anyone to it. It will tell you which of
   the three dependencies is not there.
5. **Rotating `PARALLEL_APP_SECRET`** invalidates quotes and challenges in
   flight — at most 75 seconds of prepared trades. Safe to do at any time; it
   is not a key to anything persistent.
6. **A GitHub integration follows a repository by id, not by name.** After the
   repository swap, any deploy hook is still watching the old one.

### Fly keeper + signer

`fly.toml` is committed and carries the reasoning for every value that is not a
default. `flyctl` 0.5.19 was installed on 2026-11-30. The configuration still
passes `fly config validate`, and the empty `parallel-keeper` app exists. It has
no image, machine, probe, secret, or charge; validation is not deployment.

**Do not run `fly launch`.** It rewrites `fly.toml`, and the file it generates
sets `auto_stop_machines = "stop"` — which suspends a machine the proxy sees no
traffic for. The keeper serves no traffic. That default would freeze every mark
on the exchange while `/health` kept answering.

0. **Install and validate.** `brew install flyctl`, `fly auth login`, then
   `fly config validate` from the repository root. `fly apps create
   parallel-keeper` creates the app without touching `fly.toml`; the name is
   globally unique across Fly and may be taken.

1. **Probe the egress before paying for a month of it.** This is the whole
   reason for choosing Fly, and it needs no secrets — `egress:check` only reads
   public price endpoints.

   ```bash
   fly platform regions                  # confirm jnb still exists
   fly deploy --build-only --push        # prints the registry.fly.io image ref
   fly machine run -r jnb --rm <image> npm run egress:check
   ```

   Repeat with `-r ams` and `-r sin`. Set `primary_region` to whichever region
   prices all thirteen markets. If none of them clears the four, the sources
   need changing and no host will help — read the next section before reaching
   for another venue.

2. **Set the secrets.** `fly secrets set`, never `[env]`, which is for
   non-secret values and is committed:

   ```bash
   fly secrets set SOLANA_RPC_URL=… SUPABASE_URL=… \
     SUPABASE_SERVICE_ROLE_KEY=… PARALLEL_SIGNER_SECRET=… \
     PARALLEL_ORACLE_AUTHORITY_SECRET=…
   ```

   During the managed-key migration add the three `TURNKEY_*` credentials.
   Until every liquidity key is imported use `PARALLEL_LIQUIDITY_SECRETS`
   instead; never set both as a fallback strategy.

3. **Deploy one machine.** `fly deploy --ha=false`. The current CLI defaults
   `--ha` to true on a first deploy; plain `fly deploy` can therefore create a
   spare machine. Do not accept that default: the rate limiter counts in one
   process's memory, and two keepers would both push marks.

4. **Point the web app at the signer.** Set `PARALLEL_SIGNER_URL` to
   `https://<app>.fly.dev` on the Vercel deployment, with the same
   `PARALLEL_SIGNER_SECRET`. The signer is public because Vercel has to reach
   it across the internet; the HMAC and the signer policy are what make that
   safe, not obscurity. Moving the web app onto Fly too would let the signer
   stay private on the 6PN mesh — worth doing after the freeze, not before it.

5. **Verify, then stand down the laptop.** Confirm `/health` reports 13 markets
   and the intended `keyBackend`, wait for two keeper passes, confirm
   `/api/ready` and the source probes, and only then stop the laptop
   supervisor. `fly ssh console -C "npm run egress:check"` re-answers the
   source question from the live host at any time, which is the one check that
   could not be run from here.

### Verifying the trading path end to end

```bash
npm run journey                                 # a brand-new wallet
npm run journey -- --wallet=wallets/trader.json  # reuse one
npm run journey -- --keep                        # leave the position open
```

Drives the whole signed-in journey against a running server and devnet: prove
the wallet, fund it, open a position account, quote, prepare, sign, confirm,
file, read it back from history and from the chain, open a hedge, refuse a
hedge that overclaims its coverage, read the hedge back under proof, close, and
confirm the closed position stops counting as coverage. Every signature is
printed; the keypair is written to `out/` (gitignored).

**It does not cover Privy's email login or the embedded wallet's key export.**
Those need a mailbox and a person, and a raw keypair stands in for them — so a
green run says the server and the chain agree, not that signing in works.

`scripts/smoke-api.mjs` is the fast suite and asserts refusals; this asserts
that the happy path completes. Run the smoke pass on every change and this one
before a release.

**Currently blocked.** The faucet answers 500 because `faucet_claims` is
missing from the live database, so no wallet can be funded and nothing
downstream runs. `/api/ready` reports it under `schema`. Apply
`src/lib/store/schema.sql` (idempotent) and it should complete.

### The four paused markets are one blocked host

Measured on 2026-11-27 with `npm run egress:check`:

```
9 of 13 markets could be priced from this machine.
Would pause: USD/KES, USD/GHS, USD/EGP, USD/PKR
Unreachable from here: www.okx.com
```

Every one of the thirteen markets' sources answers **except `okx_p2p`**, and
OKX is the second source for exactly those four. Binance P2P answers for all
four; one live source is below the floor of two, so they pause themselves.
That is the index rule working correctly on bad inputs, not a defect.

`www.okx.com` fails at TCP connect, not at parse — along with
`api2.bybit.com`, `www.bitget.com` and `www.kucoin.com`. DNS resolves (they
are Cloudflare-fronted); the connection never completes. That is an egress or
geo block on this network and **nothing in this repository can change it**.

So run this on a candidate host *before* paying for it:

```bash
npm run egress:check            # every market
npm run egress:check -- USD/KES # one
npm run egress:check -- --strict  # non-zero exit if a market would pause
```

It separates **blocked** (TCP never completes — try another host) from
**broken** (the venue answers and the parse fails — the API changed, and it
will fail anywhere). If the four come back green on the cloud host, moving
the keeper fixes them and no new venue is needed.

On Fly that is one command against a real machine in a real region, which is
why it is step 1 of the runbook above rather than something to find out after
the first bill. Neither form needs a secret:

```bash
fly machine run -r jnb --rm <image> npm run egress:check  # before deploying
fly ssh console -C "npm run egress:check"                 # after
```

**Do not fix this with a rate aggregator.** CoinGecko, CoinMarketCap,
exchangerate.host and the like return the *official* rate converted from USD,
not a traded price. Measured the same day:

| | CoinGecko | official | street |
| --- | --- | --- | --- |
| KES | 130.08 | 130.10 | 131.30 |
| NGN | 1360.83 | 1365.96 | 1440.00 |

Adding one as a street source would put the official rate inside the street
median — it would have pulled the naira down about 5.5%, toward exactly the
number this product exists to say is not the real one. `test/sources.test.ts`
refuses those hosts, and refuses a market whose sources are all one operator.
Do not weaken the two-source rule.

### The deployed keeper requires a database

`openStore()` refuses the local file store when `NODE_ENV=production` or
`PARALLEL_ENV=production`, because the container image sets the former. Before
that guard existed, a deployment missing `SUPABASE_URL` would have started
cleanly, logged healthy passes, written the index into the container
filesystem, lost it on every restart, and left the web app showing no prices —
with nothing in either log to say why. The web half has refused this since
§7.18; this half had not.

`PARALLEL_ENV=development` runs a production build against local files on
purpose.

## Backup and recovery

**What cannot be recovered from the chain** is the only thing that needs
backing up: the index history in `index_ticks`, the rolled `candles`, and the
`hedges` intents. Positions, balances and liquidations live on devnet and are
authoritative there.

| | |
| --- | --- |
| Supabase | Daily automatic backups on the project. Verify the retention setting is on; it is off by default on the free tier |
| Manual snapshot | `pg_dump "$SUPABASE_DB_URL" -t index_ticks -t candles -t trades -t hedges -t faucet_claims > parallel-$(date +%F).sql` |
| Keypairs | In `wallets/`, gitignored, **never committed**. There is no backup but the owner's own. Losing a liquidity authority means re-creating that market's vault; losing the oracle authority means re-creating the markets |
| The registry | `market-registry.json` is committed, which is its backup |

### Restoring

- **Index history lost.** `npm run backfill` rebuilds the official-rate series.
  The *street* history cannot be rebuilt — it was a measurement at a moment —
  so the charts simply start from the restore point. Say so rather than
  interpolating.
- **Trade rows lost.** Recoverable from the chain: see reconciliation below.
- **A market account lost or upgraded under us.** `npm run markets:create` and
  `npm run vaults:create` rebuild from the registry. Existing positions on the
  old market are not transferable.

## Reconciliation

A trade can be confirmed on devnet and still fail to reach the `trades` table —
the browser can be closed between the signature and the POST, and the client
already reports `recorded: false` for exactly that case.

The chain is the source of truth, so the gap is closeable:

```bash
npm run reconcile              # report what is missing
npm run reconcile -- --write   # and write it
```

It walks the Percolator signatures touching each registry market, rebuilds the
row from the confirmed instruction bytes, and writes anything absent. Writes
are idempotent on `tx_signature`, so running it twice changes nothing and
running it during normal operation is safe.

Worth running after any incident that interrupted the app, and on a schedule if
the rate of `recorded: false` is ever non-trivial.

## Incident procedure

Small team, so this is short enough to actually follow.

1. **Say what is broken, in the status page's own words.** `/status` reads the
   same endpoints as everything else; if it is green and a trader says
   otherwise, believe the trader and find the gap.
2. **Decide whether to pause.** A market with no healthy index pauses itself,
   which is the correct behaviour and needs no intervention. Pausing by hand is
   for the cases the rules do not cover — a source we no longer trust, an
   engine upgrade, a signer we cannot reach. Stop the keeper pushing before
   stopping anything else: a stale mark that nobody is trading against is
   harmless.
3. **Never close somebody's position for them.** Closes keep working on a
   paused market on purpose.
4. **Fix forward.** The two most likely causes are both named on this page: the
   keeper's host, and a price source that started refusing our egress.
5. **Write it down.** `DECISIONS.md` carries the full account, including what was
   tried and did not work. An incident nobody wrote up happens again.

### Severities

| | | Response |
| --- | --- | --- |
| **1** | Trading is wrong — a mispriced fill, a position on the wrong side, a bad liquidation | Stop the keeper pushing, stop accepting trades, then diagnose. Being down beats being wrong |
| **2** | Trading is unavailable — readiness failing, the signer unreachable, the database down | Fix, and say so on `/status` |
| **3** | A market is stale or paused, the faucet is dry, a source is blocked | Normal hours. The pause is the safety mechanism working |

A severity 1 is the only case where taking the app down is the *first* move
rather than the last.

## The honest list of what is not done

- Fly is configured but not deployed. `fly.toml` and the `Dockerfile` are
  committed and the schema is verified against Fly's reference, but `flyctl` is
  not installed here and no command in the runbook above has been run: no app,
  no secrets, no machine, no region probe, no two-pass verification. Fly needs
  a card. Northflank, the previous target, blocked at card verification before
  a service could be created at all.
- Rate limiting counts in one process's memory. Fine for one instance; the
  faucet's own cooldown is durable, so the path that moves value does not rely
  on it.
- No alerting is wired up. The signals are all exposed; nothing is paging
  anyone.
- Turnkey support is implemented, but its 25-signature free allowance is not a
  production plan. No account, import, credential, or policy exists; local-key
  mode is required until a paid KMS choice is explicitly approved.
- Four markets (EGP, GHS, KES, PKR) are paused by one unreachable host,
  `www.okx.com`. Step 1 of the Fly runbook re-probes the cloud egress before
  any money is committed; they remain paused whenever fewer than two sources
  survive, on any host.
