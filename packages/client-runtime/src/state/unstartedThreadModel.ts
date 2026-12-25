import type { ModelSelection, ServerProvider } from "@n9tools/contracts";

import type { EnvironmentThreadShell } from "./models.ts";

/** Known not to be installed. A provider's first status, before its check finishes, is not that. */
export const isProviderKnownMissing = (
  provider: Pick<ServerProvider, "installed" | "status" | "auth">,
) => !provider.installed && !(provider.status === "warning" && provider.auth.status === "unknown");

/**
 * An unstarted thread's model is only a seed, such as the Codex default of the thread the server
 * makes at startup. A seed whose agent is disabled or known not to be installed (not one still
 * being checked) gives way to the client's default for a new thread.
 */
export function resolveUnstartedThreadModelSelection(
  thread: Pick<EnvironmentThreadShell, "modelSelection" | "latestRun" | "itemCount" | "runtime">,
  providers: ReadonlyArray<ServerProvider>,
  resolveDefault: () => ModelSelection | null,
): ModelSelection {
  const selection = thread.modelSelection;
  if (thread.latestRun !== null || thread.itemCount > 0 || thread.runtime) return selection;
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  const unusable =
    provider !== undefined &&
    (!provider.enabled || provider.status === "disabled" || isProviderKnownMissing(provider));
  return (unusable ? resolveDefault() : null) ?? selection;
}
