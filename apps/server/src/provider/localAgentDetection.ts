import {
  LOCAL_AGENT_CATALOG,
  ProviderDriverKind,
  type DetectLocalAgentsResult,
  type ManagedPolicySummary,
} from "@t4tools/contracts";
import { mergeProviderInstanceEnvironment } from "@t4tools/provider-core/server/instanceEnvironment";
import { resolveCommandPath } from "@t4tools/shared/shell";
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
  const env = yield* mergeProviderInstanceEnvironment(undefined, baseEnv);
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
