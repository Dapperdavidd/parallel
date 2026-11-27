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

The prepared cloud target is Northflank Sandbox. The root `Dockerfile` runs the keeper and signer
as one always-on service through `npm run cloud`; `/health` belongs to the
signer and is the deployment health check. If either child exits, the
supervisor stops the other and exits so Northflank restarts the complete unit.
Until that service has been created and its secrets injected, the laptop
supervisor remains the live process. Northflank currently requires a payment
card before creating even the free service, so live creation is blocked at the
billing form until the owner explicitly approves a billing method.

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

### Northflank keeper + signer

1. Create one combined service in a Sandbox project from
   `Dapperdavidd/parallel`; Northflank builds the root `Dockerfile`, which
   starts `npm run cloud`.
2. Set `SOLANA_RPC_URL`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`,
   `PARALLEL_SIGNER_SECRET`, and `PARALLEL_ORACLE_AUTHORITY_SECRET`.
3. During the managed-key migration, set the three `TURNKEY_*` credentials.
   Until all liquidity keys are imported, use `PARALLEL_LIQUIDITY_SECRETS`
   instead; never set both as a fallback strategy.
4. Generate a public Northflank domain for the signer and set that URL plus the
   same `PARALLEL_SIGNER_SECRET` on the web deployment.
5. Set the deployment health-check path to `/health`, keep one replica, and use
   the platform's restart-on-failure policy.
6. Confirm `/health` reports 13 markets and the intended `keyBackend`, then
   wait for two keeper passes and confirm `/api/ready` and all source probes.
   `npm run egress:check` on the host answers the source question in one go.
7. Only after the cloud keeper is proven healthy, stop the laptop supervisor.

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

- The Northflank project and repository link exist, but service creation is
  blocked at the card-verification form. No billing method was entered; the
  secrets, domain, deployment, and two-pass verification remain incomplete.
- Rate limiting counts in one process's memory. Fine for one instance; the
  faucet's own cooldown is durable, so the path that moves value does not rely
  on it.
- No alerting is wired up. The signals are all exposed; nothing is paging
  anyone.
- Turnkey support is implemented, but its 25-signature free allowance is not a
  production plan. No account, import, credential, or policy exists; local-key
  mode is required until a paid KMS choice is explicitly approved.
- Four markets (EGP, GHS, KES, PKR) are paused by one unreachable host,
  `www.okx.com`. Re-probe from the cloud egress with `npm run egress:check`;
  they remain paused whenever fewer than two sources survive.
