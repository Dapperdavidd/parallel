/**
 * Run the always-on pieces that share Parallel's key-bearing environment.
 *
 * The cloud host exposes the signer's /health endpoint on PORT while the keeper runs
 * beside it. If either process dies, this supervisor exits so the platform
 * restarts the whole unit instead of leaving a half-healthy deployment.
 */

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  dueThresholdMarkets,
  RESOLVE_GRACE_MS,
  RESOLVE_LOOKBACK_MS,
} from "./threshold-sweep.mjs";

const tsx = "./node_modules/.bin/tsx";
const port = process.env.PORT ?? process.env.PARALLEL_SIGNER_PORT ?? "8787";
const shared = {
  ...process.env,
  PARALLEL_SIGNER_HOST: process.env.PARALLEL_SIGNER_HOST ?? "0.0.0.0",
  PARALLEL_SIGNER_PORT: port,
};

const children = [
  spawn(process.execPath, [tsx, "src/services/signer.ts", `--port=${port}`], {
    env: shared,
    stdio: "inherit",
  }),
  spawn(process.execPath, [tsx, "src/services/keeper.ts", "--loop"], {
    env: shared,
    stdio: "inherit",
  }),
];

/**
 * Keep the unit awake.
 *
 * The host suspends a free instance after about fifteen minutes with no
 * inbound HTTP, and suspending it stops the keeper with it — the index simply
 * stops measuring. On 2026-12-07 that cost 757 minutes: every market's last
 * reading was 01:35 UTC and the next was 14:12, the moment something finally
 * requested /health. Over the two days either side of that hole the cadence
 * was a 2.3-minute median, so this is the only gap of its kind and it was
 * worth twelve hours of the index.
 *
 * A request from here to our own public URL arrives at the platform's edge as
 * ordinary inbound traffic, which is what the idle timer watches. Ten minutes
 * leaves room for one to fail.
 *
 * It is a mitigation, not a guarantee: it keeps a living process from idling
 * out and **cannot wake a unit the platform has already suspended**. The
 * durable fixes are an instance that does not sleep, or an external monitor
 * that pings this URL. Both are the operator's call, not something a process
 * can do for itself.
 */
const publicUrl = process.env.PARALLEL_PUBLIC_URL ?? process.env.RENDER_EXTERNAL_URL;
const KEEP_AWAKE_MS = 10 * 60 * 1000;
let keepAwake;
if (publicUrl) {
  const target = new URL("/health", publicUrl).toString();
  console.log(`keep-awake: pinging ${target} every ${KEEP_AWAKE_MS / 60000} minutes`);
  keepAwake = setInterval(() => {
    // Never throw out of here: the ping failing is not a reason to take the
    // services down, and /health answers 503 whenever anything is unhealthy.
    fetch(target, { method: "GET", signal: AbortSignal.timeout(20_000) }).catch((error) => {
      console.error(`keep-awake ping failed: ${error?.message ?? error}`);
    });
  }, KEEP_AWAKE_MS);
  keepAwake.unref?.();
} else {
  console.log("keep-awake: no public url configured, skipping (local run)");
}

/**
 * Publish a matured threshold question without waiting for a person.
 *
 * A question states the minute it resolves at, on its own public proof page.
 * Until now the only thing that turned that minute into a published outcome
 * was somebody running `threshold:resolve` by hand — so a question could
 * mature, be judged by its own stated rules, and still show nothing. The
 * promise is on the page; keeping it should not depend on who is awake.
 *
 * Three properties make this safe to run unattended:
 *
 *   - Publishing is append-only. The store and a database trigger both refuse
 *     to replace a published outcome with a different one, and republishing
 *     the same outcome is a no-op, so a repeated sweep cannot rewrite history.
 *   - The resolver decides from stored measurements alone. There is no key, no
 *     transaction, and nothing to spend.
 *   - It is spawned as a one-shot, deliberately *not* one of `children`. A
 *     resolver exiting is its normal end; the supervisor must not read that as
 *     a dead service and take the keeper down with it.
 *
 * Which questions are due is decided by `scripts/threshold-sweep.mjs`, where it
 * can be tested without starting any of this. `settled` stops the sweep
 * repeating a question it has already handled in this process; a redeploy
 * forgets it, and the republish is a no-op.
 */
const RESOLVE_SWEEP_MS = 15 * 60 * 1000;
const settled = new Set();

function dueNow() {
  try {
    const parsed = JSON.parse(readFileSync("threshold-markets.json", "utf8"));
    return dueThresholdMarkets(parsed.markets, Date.now(), settled);
  } catch (error) {
    console.error(`threshold sweep: cannot read the contract: ${error?.message ?? error}`);
    return [];
  }
}

function sweepResolutions() {
  for (const id of dueNow()) {
    console.log(`threshold sweep: resolving ${id}`);
    const child = spawn(
      process.execPath,
      [tsx, "src/tools/resolve-threshold.ts", `--market=${id}`],
      { env: shared, stdio: "inherit" },
    );
    child.on("error", (error) => {
      console.error(`threshold sweep: ${id} failed to start: ${error?.message ?? error}`);
    });
    child.on("exit", (code) => {
      // Exit 0 covers both a fresh publish and a no-op republish of the same
      // outcome. Anything else is left for the next sweep to retry.
      if (code === 0) settled.add(id);
      else console.error(`threshold sweep: ${id} exited ${code}, will retry`);
    });
  }
}

const resolveSweep = setInterval(sweepResolutions, RESOLVE_SWEEP_MS);
resolveSweep.unref?.();
sweepResolutions();

let stopping = false;

function stop(signal = "SIGTERM") {
  if (stopping) return;
  stopping = true;
  if (keepAwake) clearInterval(keepAwake);
  clearInterval(resolveSweep);
  for (const child of children) {
    if (!child.killed) child.kill(signal);
  }
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => stop(signal));
}

for (const child of children) {
  child.on("error", (error) => {
    console.error(`cloud service failed to start: ${error.message}`);
    stop();
    process.exitCode = 1;
  });
  child.on("exit", (code, signal) => {
    if (stopping) return;
    console.error(`cloud service exited unexpectedly (${signal ?? code ?? "unknown"})`);
    stop();
    process.exitCode = code && code !== 0 ? code : 1;
  });
}

await Promise.all(children.map((child) => new Promise((resolve) => child.once("exit", resolve))));
process.exit(process.exitCode ?? 0);
