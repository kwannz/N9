import {
  LOCAL_AGENT_CATALOG,
  ProviderDriverKind,
  type DetectLocalAgentsResult,
  type ManagedPolicySummary,
} from "@n9tools/contracts";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@n9tools/provider-core/server/instanceEnvironment";
import { resolveCommandPath } from "@n9tools/shared/shell";
import * as Effect from "effect/Effect";

import * as ManagedProviders from "../policy/managedProviders.ts";

/**
 * Looks up each catalog command on the PATH providers launch with. Passive: it never runs a
 * binary, so it is safe to call whenever the providers page opens.
 */
export const detectLocalAgents = Effect.fn("LocalAgentDetection.detect")(function* (
  policy: ManagedPolicySummary | undefined,
  baseEnv?: NodeJS.ProcessEnv,
) {
  // Drivers append the vendor install folders too, so a CLI they can launch is also found here.
  const env = yield* withVendorCliInstallPath(
    yield* mergeProviderInstanceEnvironment(undefined, baseEnv),
  );
  const allowed = LOCAL_AGENT_CATALOG.filter(
    (entry) =>
      ManagedProviders.disallowedDriverReason(policy, ProviderDriverKind.make(entry.driver)) ===
      undefined,
  );
  const resolved = yield* Effect.forEach(
    allowed,
    (entry) =>
      resolveCommandPath(entry.command, { env }).pipe(
        Effect.map((path) => (path === null ? null : { command: entry.command, path })),
      ),
    { concurrency: "unbounded" },
  );
  return {
    agents: resolved.filter((agent) => agent !== null),
  } satisfies DetectLocalAgentsResult;
});
