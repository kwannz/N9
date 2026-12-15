import {
  defaultInstanceIdForDriver,
  type DetectedLocalAgent,
  LOCAL_AGENT_CATALOG,
  type LocalAgentCatalogEntry,
  isManagedSettingPath,
  type ManagedPolicySummary,
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  resolveProviderInstanceEnabled,
  type ServerProvider,
} from "@t4tools/contracts";

/** Upserting `instance` at `instanceId` flips the agent; "add" creates a new instance. */
export interface LocalAgentAction {
  readonly kind: "enable" | "add" | "disable";
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
}

export interface LocalAgentRow {
  readonly entry: LocalAgentCatalogEntry;
  readonly path: string;
  /** Whether an instance running this agent is on; `action` flips it. */
  readonly on: boolean;
  readonly action: LocalAgentAction;
}

const ACP_REGISTRY_DRIVER = ProviderDriverKind.make("acpRegistry");

function commandBaseName(commandPath: string): string {
  return (commandPath.split(/[\\/]/u).pop() ?? "").replace(/\.(?:exe|cmd)$/iu, "");
}

/** Older settings can also keep `enabled: false` inside `config`, which still turns the agent off. */
export function turnedOnInstance(instance: ProviderInstanceConfig): ProviderInstanceConfig {
  const { config } = instance;
  const configOff =
    typeof config === "object" &&
    config !== null &&
    "enabled" in config &&
    config.enabled === false;
  return {
    ...instance,
    enabled: true,
    ...(configOff ? { config: { ...config, enabled: true } } : {}),
  };
}

export function turnedOffInstance(instance: ProviderInstanceConfig): ProviderInstanceConfig {
  return { ...instance, enabled: false };
}

/** The instance with the opposite on state; flipping twice restores the original on state. */
export function flippedInstance(instance: ProviderInstanceConfig): ProviderInstanceConfig {
  return resolveProviderInstanceEnabled(instance)
    ? turnedOffInstance(instance)
    : turnedOnInstance(instance);
}

export interface ProviderInstanceToggle {
  readonly instanceId: ProviderInstanceId;
  readonly label: string;
  readonly on: boolean;
  /** The policy owns this instance's settings, so the switch cannot change it. */
  readonly locked: boolean;
  /** Upsert this at `instanceId` to flip the switch. */
  readonly flipped: ProviderInstanceConfig;
}

/**
 * The provider instances a client lists with an on/off switch, matching the web settings list:
 * every configured instance, plus the Codex and Claude defaults and any instance that is on.
 */
export function deriveProviderInstanceToggles(
  providers: ReadonlyArray<ServerProvider>,
  instances: Readonly<Record<string, ProviderInstanceConfig>> | undefined,
  policy?: ManagedPolicySummary,
): ReadonlyArray<ProviderInstanceToggle> {
  return providers.flatMap((provider) => {
    const configured = instances?.[provider.instanceId];
    const current = configured ?? { driver: provider.driver };
    const on = resolveProviderInstanceEnabled(current);
    const listed =
      configured !== undefined ||
      on ||
      provider.driver === "codex" ||
      provider.driver === "claudeAgent";
    if (!listed) return [];
    return [
      {
        instanceId: provider.instanceId,
        label:
          configured?.displayName ??
          provider.displayName ??
          PROVIDER_DISPLAY_NAMES[provider.driver] ??
          provider.driver,
        on,
        locked: isManagedSettingPath(policy, `providerInstances.${provider.instanceId}.enabled`),
        flipped: flippedInstance(current),
      },
    ];
  });
}

function freeInstanceId(base: string, taken: ReadonlySet<string>): ProviderInstanceId {
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return ProviderInstanceId.make(id);
}

/**
 * One row per detected agent CLI, with the action that flips it: turn on (or add) an agent that
 * is off, turn off one that is on. ACP agents count as added when an instance runs them from a
 * local command or the ACP Registry. Adding is left out when the policy locks the launch command,
 * since the server would refuse the write. Never changes anything by itself.
 */
export function deriveLocalAgentRows(
  detected: ReadonlyArray<DetectedLocalAgent>,
  instances: Readonly<Record<string, ProviderInstanceConfig>> | undefined,
  policy?: ManagedPolicySummary,
): ReadonlyArray<LocalAgentRow> {
  const paths = new Map(detected.map((agent) => [agent.command, agent.path] as const));
  const configured = Object.entries(instances ?? {});
  const acpLocked = (
    policy?.limits?.providers?.lockedInstanceFields?.[ACP_REGISTRY_DRIVER] ?? []
  ).some(
    (field) =>
      field === "config" || field === "config.commandPath" || field === "config.commandArgs",
  );
  const rows: LocalAgentRow[] = [];
  const flip = (
    entry: LocalAgentCatalogEntry,
    path: string,
    instanceId: ProviderInstanceId,
    instance: ProviderInstanceConfig,
  ): LocalAgentRow => {
    const on = resolveProviderInstanceEnabled(instance);
    return {
      entry,
      path,
      on,
      action: { kind: on ? "disable" : "enable", instanceId, instance: flippedInstance(instance) },
    };
  };
  for (const entry of LOCAL_AGENT_CATALOG) {
    const path = paths.get(entry.command);
    if (path === undefined) continue;
    const driver = ProviderDriverKind.make(entry.driver);
    if ("acpArgs" in entry) {
      const runs = configured.filter(([, instance]) => {
        if (instance.driver !== driver) return false;
        const config = instance.config as Record<string, unknown> | undefined;
        return config?.source === "local"
          ? typeof config.commandPath === "string" &&
              commandBaseName(config.commandPath) === entry.command
          : config?.agentId === entry.acpAgentId;
      });
      const existing =
        runs.find(([, instance]) => resolveProviderInstanceEnabled(instance)) ?? runs[0];
      if (existing !== undefined) {
        rows.push(flip(entry, path, ProviderInstanceId.make(existing[0]), existing[1]));
        continue;
      }
      if (acpLocked) continue;
      rows.push({
        entry,
        path,
        on: false,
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
    // An instance of another driver can own the default id; then only other instances count.
    const defaultSlot =
      explicitDefault === undefined || explicitDefault.driver === driver
        ? ([defaultId, explicitDefault ?? { driver }] as const)
        : undefined;
    const enabledOther = configured.find(
      ([id, instance]) =>
        id !== defaultId && instance.driver === driver && resolveProviderInstanceEnabled(instance),
    );
    const target =
      defaultSlot !== undefined && resolveProviderInstanceEnabled(defaultSlot[1])
        ? defaultSlot
        : enabledOther !== undefined
          ? ([ProviderInstanceId.make(enabledOther[0]), enabledOther[1]] as const)
          : defaultSlot;
    if (target === undefined) continue;
    rows.push(flip(entry, path, target[0], target[1]));
  }
  return rows;
}
