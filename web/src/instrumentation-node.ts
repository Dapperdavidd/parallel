import { assertServerEnv, mode, missingProductionEnv } from "@/lib/server/env";
import { failure, info, warn } from "@/lib/server/log";

export function registerNode(): void {
  try {
    assertServerEnv();
    info({ event: "boot", mode: mode(), node: process.version });
  } catch (error) {
    failure({ event: "boot_refused", error });
    // Rethrowing is the point: a deployment missing its secrets must not
    // begin serving.
    throw error;
  }

  if (mode() !== "production") {
    const missing = missingProductionEnv();
    if (missing.length > 0) {
      warn({
        event: "development_defaults",
        detail: "running on local files and repository keypairs",
        wouldBeMissingInProduction: missing.map(({ key }) => key),
      });
    }
  }
}
