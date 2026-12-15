import type { EnvironmentConnectionPhase } from "@t4tools/client-runtime/connection";
import {
  AuthProvidersManageScope,
  defaultInstanceIdForDriver,
  type DetectedLocalAgent,
  LOCAL_AGENT_CATALOG,
  type LocalAgentCatalogEntry,
  ProviderDriverKind,
  resolveProviderInstanceEnabled,
  type EnvironmentId,
  type ProjectId,
  type ProjectSettingsOverrides,
  type ProviderInstanceConfig,
  ProviderInstanceId,
  sessionGrantsScope,
  type ServerSettings,
  type SessionGrantInput,
} from "@t4tools/contracts";

export interface ProviderEnvironmentOptionLike {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pinned?: boolean;
}

export function isProviderSettingsEnvironmentAvailable(input: {
  readonly connectionPhase: EnvironmentConnectionPhase;
  readonly hasServerConfig: boolean;
}): boolean {
  return input.connectionPhase === "connected" && input.hasServerConfig;
}

export function compareProviderEnvironmentBaseOrder(
  left: ProviderEnvironmentOptionLike,
  right: ProviderEnvironmentOptionLike,
  primaryEnvironmentId: EnvironmentId | null,
): number {
  const leftIsPrimary = left.environmentId === primaryEnvironmentId;
  const rightIsPrimary = right.environmentId === primaryEnvironmentId;
  if (leftIsPrimary !== rightIsPrimary) {
    return leftIsPrimary ? -1 : 1;
  }
  return (
    left.label.localeCompare(right.label) ||
    String(left.environmentId).localeCompare(String(right.environmentId))
  );
}

export function buildProviderEnvironmentOptions<T extends ProviderEnvironmentOptionLike>(
  environments: ReadonlyArray<T>,
  primaryEnvironmentId: EnvironmentId | null,
  environmentIds?: readonly EnvironmentId[],
): ReadonlyArray<T> {
  const allowed = environmentIds ? new Set(environmentIds) : null;
  return environments
    .filter((environment) => !allowed || allowed.has(environment.environmentId))
    .toSorted((left, right) => {
      const leftPinned = left.pinned === true;
      const rightPinned = right.pinned === true;
      if (leftPinned !== rightPinned) {
        return leftPinned ? -1 : 1;
      }
      return compareProviderEnvironmentBaseOrder(left, right, primaryEnvironmentId);
    });
}

export function resolveSelectedProviderEnvironmentId(
  environments: ReadonlyArray<ProviderEnvironmentOptionLike>,
  selectedEnvironmentId: EnvironmentId | null,
  primaryEnvironmentId: EnvironmentId | null,
): EnvironmentId | null {
  if (
    selectedEnvironmentId !== null &&
    environments.some((environment) => environment.environmentId === selectedEnvironmentId)
  ) {
    return selectedEnvironmentId;
  }
  if (
    primaryEnvironmentId !== null &&
    environments.some((environment) => environment.environmentId === primaryEnvironmentId)
  ) {
    return primaryEnvironmentId;
  }
  return (
    environments.toSorted((left, right) =>
      compareProviderEnvironmentBaseOrder(left, right, primaryEnvironmentId),
    )[0]?.environmentId ?? null
  );
}

export type ProviderEnvironmentAccess =
  | { readonly kind: "editable" }
  | { readonly kind: "loading"; readonly reason: "config" | "permissions" }
  | { readonly kind: "read-only" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "error" };

export type ProviderOperateAccess = "granted" | "denied" | "pending";

export function resolveRemoteOperateAccess(input: {
  readonly session: SessionGrantInput | null;
  readonly isPending: boolean;
  readonly hasError: boolean;
}): ProviderOperateAccess {
  if (input.hasError) return "denied";
  if (input.session === null) return input.isPending ? "pending" : "denied";
  return sessionGrantsScope(input.session, AuthProvidersManageScope) ? "granted" : "denied";
}

/** Send providerInstances even when empty; omission preserves the stored map for older clients. */

/** Older servers save an instance without the fields their schema lacks (e.g. `usageAccess`). */
export function providerInstanceFieldsDropped(
  sent: ProviderInstanceConfig,
  saved: ProviderInstanceConfig | undefined,
): boolean {
  if (saved === undefined) return false;
  return Object.entries(sent).some(
    ([key, value]) =>
      key !== "config" &&
      value !== undefined &&
      saved[key as keyof ProviderInstanceConfig] === undefined,
  );
}

export function buildProviderInstanceOverridePatch(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
  projectIds: readonly ProjectId[],
  instanceId: ProviderInstanceId,
  value: boolean | undefined,
): Record<ProjectId, ProjectSettingsOverrides | null> {
  const patch: Record<ProjectId, ProjectSettingsOverrides | null> = {};
  for (const projectId of projectIds) {
    const current = settings.projectSettingsOverrides[projectId];
    const instances = { ...current?.providerInstances };
    const instance = { ...instances[instanceId] };
    if (value === undefined) delete instance.enabled;
    else instance.enabled = value;
    if (Object.keys(instance).length > 0) instances[instanceId] = instance;
    else delete instances[instanceId];

    const { providerInstances: _omit, ...rest } = current ?? {};
    const nextEntry: ProjectSettingsOverrides = { ...rest, providerInstances: instances };
    patch[projectId] =
      Object.keys(rest).length === 0 && Object.keys(instances).length === 0 ? null : nextEntry;
  }
  return patch;
}

export function classifyProviderEnvironmentAccess(input: {
  readonly connectionPhase: EnvironmentConnectionPhase;
  readonly hasServerConfig: boolean;
  readonly operateAccess: ProviderOperateAccess;
}): ProviderEnvironmentAccess {
  if (input.connectionPhase === "error") {
    return { kind: "error" };
  }
  if (input.connectionPhase !== "connected") {
    return { kind: "unavailable" };
  }
  if (!input.hasServerConfig) {
    return { kind: "loading", reason: "config" };
  }
  if (input.operateAccess === "pending") {
    return { kind: "loading", reason: "permissions" };
  }
  if (input.operateAccess === "denied") {
    return { kind: "read-only" };
  }
  return { kind: "editable" };
}

export type LocalAgentAction =
  | { readonly kind: "enable"; readonly instanceId: ProviderInstanceId }
  | {
      readonly kind: "add";
      readonly instanceId: ProviderInstanceId;
      readonly instance: ProviderInstanceConfig;
    };

export interface LocalAgentRow {
  readonly entry: LocalAgentCatalogEntry;
  readonly path: string;
  readonly action: LocalAgentAction;
}

function commandBaseName(commandPath: string): string {
  return (commandPath.split(/[\\/]/u).pop() ?? "").replace(/\.(?:exe|cmd)$/iu, "");
}

function freeInstanceId(base: string, taken: ReadonlySet<string>): ProviderInstanceId {
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return ProviderInstanceId.make(id);
}

/**
 * Detected agent CLIs the user can still turn on: a native driver with no enabled instance, or
 * an ACP command no local ACP instance runs yet. Never enables anything by itself.
 */
export function deriveLocalAgentRows(
  detected: ReadonlyArray<DetectedLocalAgent>,
  instances: Readonly<Record<string, ProviderInstanceConfig>> | undefined,
): ReadonlyArray<LocalAgentRow> {
  const paths = new Map(detected.map((agent) => [agent.command, agent.path] as const));
  const configured = Object.entries(instances ?? {});
  const rows: LocalAgentRow[] = [];
  for (const entry of LOCAL_AGENT_CATALOG) {
    const path = paths.get(entry.command);
    if (path === undefined) continue;
    const driver = ProviderDriverKind.make(entry.driver);
    if ("acpArgs" in entry) {
      const added = configured.some(([, instance]) => {
        const config = instance.config as Record<string, unknown> | undefined;
        return (
          instance.driver === driver &&
          config?.source === "local" &&
          typeof config.commandPath === "string" &&
          commandBaseName(config.commandPath) === entry.command
        );
      });
      if (added) continue;
      rows.push({
        entry,
        path,
        action: {
          kind: "add",
          instanceId: freeInstanceId(entry.command, new Set(configured.map(([id]) => id))),
          instance: {
            driver,
            enabled: true,
            displayName: entry.label,
            config: {
              source: "local",
              commandPath: entry.command,
              commandArgs: [...entry.acpArgs],
            },
          },
        },
      });
      continue;
    }
    const defaultId = defaultInstanceIdForDriver(driver);
    const explicitDefault = instances?.[defaultId];
    const defaultEnabled =
      (explicitDefault === undefined || explicitDefault.driver === driver) &&
      resolveProviderInstanceEnabled(explicitDefault ?? { driver });
    const anyEnabled =
      defaultEnabled ||
      configured.some(
        ([, instance]) => instance.driver === driver && resolveProviderInstanceEnabled(instance),
      );
    if (anyEnabled || (explicitDefault !== undefined && explicitDefault.driver !== driver))
      continue;
    rows.push({ entry, path, action: { kind: "enable", instanceId: defaultId } });
  }
  return rows;
}
