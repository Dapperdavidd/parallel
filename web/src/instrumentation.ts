/**
 * What runs once, before the first request.
 *
 * Next calls `register` on server start. It is the only place a missing
 * production secret can be turned into a failed deploy rather than a failed
 * trade: the alternative is a server that boots happily and then refuses every
 * write, which is how a database permission problem went unnoticed for two
 * days (DECISIONS.md §7.18).
 *
 * It must live in `src/`, beside `app/`. Next looks for it next to the app
 * directory, so a copy at the project root is simply never called — which is
 * silent, and exactly the kind of check that looks present and is not.
 */

export async function register(): Promise<void> {
  // Next bundles this hook for both runtimes. Keep Node-only imports separate.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { registerNode } = await import("./instrumentation-node");
    await registerNode();
  }
}
