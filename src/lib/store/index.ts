/**
 * Pick a store from the environment.
 *
 * Supabase when `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are set,
 * otherwise JSON files under `data/`. Nothing above this line needs to know
 * which one it got, which is the point: the index service and keeper run
 * today, and gain a database by gaining two environment variables.
 */

import { FileStore } from "./file-store.js";
import { SupabaseStore } from "./supabase-store.js";
import type { Store } from "./types.js";

export * from "./types.js";
export { FileStore } from "./file-store.js";
export { SupabaseStore } from "./supabase-store.js";

/**
 * Is this a deployment, or somebody's machine?
 *
 * Same contract as the web app's `lib/server/env.ts`, deliberately, because
 * the two halves of this system must agree about what production means.
 */
const isProduction = (): boolean => {
  const declared = process.env.PARALLEL_ENV;
  if (declared === "development") return false;
  if (declared === "production") return true;
  return process.env.NODE_ENV === "production";
};

export function openStore(): Store {
  const supabase = SupabaseStore.fromEnv();
  if (supabase) return supabase;

  /**
   * In production the database is required, and its absence is fatal.
   *
   * The file store is the *other* backend — for a machine with no
   * credentials — not a safety net beneath this one. A deployed keeper that
   * quietly fell back to it would write the index into a container
   * filesystem, log healthy passes the whole time, lose the history on every
   * restart, and leave the web app showing no prices at all with nothing in
   * either log to explain it.
   *
   * That is not hypothetical: the same silent fallback in the web app hid a
   * permissions failure for two days (DECISIONS.md §7.18). The web half was
   * fixed then; this half was not, and the container image sets
   * `NODE_ENV=production`.
   *
   * `PARALLEL_ENV=development` is the way to run a production build on your
   * own machine on purpose.
   */
  if (isProduction()) {
    throw new Error(
      "SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required in production.\n" +
        "  Without them this service would write the index to local files and lose\n" +
        "  it on the next restart, while appearing to run normally.\n" +
        "  Running a production build on your own machine on purpose? Set\n" +
        "  PARALLEL_ENV=development to use the local file store instead.",
    );
  }

  return new FileStore(process.env.PARALLEL_DATA_DIR ?? "data");
}
