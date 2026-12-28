import { pipe } from "effect/Function";
import {
  defaultInstanceIdForDriver,
  resolveProjectProviderInstanceEnabled,
  type ModelSelection,
  type ProjectId,
  type ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderModel,
  type ServerSettings,
  type ServerProviderState,
} from "@n9tools/contracts";
import {
  normalizeProviderAccentColor,
  resolveProviderInstanceDisplayName,
  shouldShowInstanceBadge,
} from "@n9tools/client-runtime/state/provider-instance-display";
import {
  pickDefaultProviderInstanceModel,
  providerInstanceModels,
  type ProviderModelPreferences,
} from "@n9tools/shared/modelOptions";
import { providerModelMatchesModelName } from "@n9tools/shared/model";
import {
  isProviderInstanceHealthy,
  resolveSelectableProviderInstanceEntry,
  sortProviderInstanceEntries,
} from "@n9tools/shared/providerSelection";

export function formatModelSelectionLabel(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
  settings?: Pick<ServerSettings, "providerInstances">,
): string {
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  if (provider === undefined) return `${selection.model} · ${selection.instanceId}`;
  const model = providerInstanceModels(provider, settings).find((candidate) =>
    providerModelMatchesModelName(candidate, selection.model),
  );
  return `${resolveProviderInstanceDisplayName(provider)} · ${model?.name ?? selection.model} (${selection.instanceId})`;
}

export { normalizeProviderAccentColor, shouldShowInstanceBadge };
export { resolveSelectableProviderInstanceEntry };

/** Placeholder for untargetable drafts. Never persist or dispatch it; disable send until replaced. */
export const NO_PROVIDER_MODEL_SELECTION: ModelSelection = {
  instanceId: ProviderInstanceId.make("n9code_no_provider"),
  model: "",
};

export interface ProviderInstanceEntry {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly displayName: string;
  readonly accentColor?: string | undefined;
  readonly acpRegistryAgentId?: string | undefined;
  readonly acpRegistryIconUrl?: string | undefined;
  readonly continuationGroupKey?: string | undefined;
  readonly enabled: boolean;
  readonly installed: boolean;
  readonly status: ServerProviderState;
  readonly isDefault: boolean;
  readonly isAvailable: boolean;
  readonly snapshot: ServerProvider;
  readonly models: ReadonlyArray<ServerProviderModel>;
}

/** Status dots share one corner per user, so a badge on one row can't move only that row's dot. */
export function hasInstanceBadge(entries: ReadonlyArray<ProviderInstanceEntry>): boolean {
  return entries.some((entry) => shouldShowInstanceBadge(entry, entries));
}

/** Also true after a check that only failed or ran late: an earlier check's models stay offered. */
export function isProviderInstancePickerReady(entry: ProviderInstanceEntry): boolean {
  if (isProviderInstanceHealthy(entry)) return true;
  const { subProviders, auth, modelsRetained } = entry.snapshot;
  if (!entry.enabled || !entry.isAvailable || subProviders !== undefined) return false;
  if (modelsRetained === true) return true;
  // The sign-in was confirmed, so the warning is about something else, such as a late catalog.
  return (
    entry.status === "warning" &&
    entry.installed &&
    auth.status === "authenticated" &&
    entry.models.length > 0
  );
}

export function isProviderInstancePickerVisible(entry: ProviderInstanceEntry): boolean {
  return entry.enabled;
}

export function deriveProviderInstanceEntries(
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<ProviderInstanceEntry> {
  return providers.map((snapshot) => {
    const instanceId = snapshot.instanceId;
    const driverKind = snapshot.driver;
    const defaultId = defaultInstanceIdForDriver(driverKind);
    const isDefault = instanceId === defaultId;
    return {
      instanceId,
      driverKind,
      displayName: resolveProviderInstanceDisplayName(snapshot),
      accentColor: normalizeProviderAccentColor(snapshot.accentColor),
      ...(driverKind === "acpRegistry" && snapshot.iconUrl
        ? { acpRegistryIconUrl: snapshot.iconUrl }
        : {}),
      continuationGroupKey: snapshot.continuation?.groupKey,
      enabled: snapshot.enabled,
      installed: snapshot.installed,
      status: snapshot.status,
      isDefault,
      isAvailable: snapshot.availability !== "unavailable",
      snapshot,
      models: snapshot.models,
    } satisfies ProviderInstanceEntry;
  });
}

/** Instance ids repeat across environments; lookups must stay scoped. */
export function deriveProviderEntriesByEnvironment(
  providersByEnvironment: Iterable<
    readonly [
      string,
      ReadonlyArray<ServerProvider>,
      Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">?,
    ]
  >,
): ReadonlyMap<string, ReadonlyMap<string, ProviderInstanceEntry>> {
  const byEnvironment = new Map<string, ReadonlyMap<string, ProviderInstanceEntry>>();
  for (const [environmentId, providers, settings] of providersByEnvironment) {
    const derived = deriveProviderInstanceEntries(providers);
    const entries = settings ? brandProviderInstanceEntries(derived, settings) : derived;
    byEnvironment.set(
      environmentId,
      new Map(entries.map((entry) => [entry.instanceId as string, entry] as const)),
    );
  }
  return byEnvironment;
}

// The snapshot includes instances enabled by any project; machine settings alone do not.
export function brandProviderInstanceEntries(
  entries: ReadonlyArray<ProviderInstanceEntry>,
  settings: Pick<ServerSettings, "providerInstances">,
): ReadonlyArray<ProviderInstanceEntry> {
  return entries.map((entry) => applyProviderInstanceBranding(entry, settings));
}

/** projectId applies project overrides; explicit null uses machine settings. */
export function applyProviderInstanceSettings(
  entries: ReadonlyArray<ProviderInstanceEntry>,
  settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">,
  projectId: ProjectId | null,
): ReadonlyArray<ProviderInstanceEntry> {
  return entries.map((entry) => {
    const enabled = resolveProjectProviderInstanceEnabled(settings, projectId, entry.instanceId);
    return applyProviderInstanceBranding(
      enabled === entry.enabled ? entry : { ...entry, enabled },
      settings,
    );
  });
}

function applyProviderInstanceBranding(
  entry: ProviderInstanceEntry,
  settings: Pick<ServerSettings, "providerInstances">,
): ProviderInstanceEntry {
  const explicitInstance = Object.hasOwn(settings.providerInstances, entry.instanceId)
    ? settings.providerInstances[entry.instanceId]
    : undefined;
  if (entry.driverKind !== "acpRegistry" || explicitInstance === undefined) return entry;
  const config =
    explicitInstance.config !== null && typeof explicitInstance.config === "object"
      ? (explicitInstance.config as Readonly<Record<string, unknown>>)
      : null;
  if (config?.source === "local") {
    return { ...entry, acpRegistryAgentId: undefined, acpRegistryIconUrl: undefined };
  }
  const agentId = config?.agentId;
  const iconUrl = config?.registryIconUrl;
  return {
    ...entry,
    ...(typeof agentId === "string" && agentId.trim()
      ? { acpRegistryAgentId: agentId.trim() }
      : {}),
    ...(typeof iconUrl === "string" && iconUrl.trim()
      ? { acpRegistryIconUrl: iconUrl.trim() }
      : {}),
  };
}

/** Picker order: each driver's default instance first, then its custom instances. */
export function providerInstanceEntriesFor(
  providers: ReadonlyArray<ServerProvider>,
  settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">,
  projectId: ProjectId | null,
): ReadonlyArray<ProviderInstanceEntry> {
  return pipe(
    deriveProviderInstanceEntries(providers),
    (entries) => applyProviderInstanceSettings(entries, settings, projectId),
    sortProviderInstanceEntries,
  );
}

function getProviderInstanceEntry(
  providers: ReadonlyArray<ServerProvider>,
  instanceId: ProviderInstanceId,
): ProviderInstanceEntry | undefined {
  return deriveProviderInstanceEntries(providers).find((entry) => entry.instanceId === instanceId);
}

type ProviderModelChoiceSettingsInput = Pick<
  ServerSettings,
  "providerInstances" | "projectSettingsOverrides" | "providerModelPreferences"
>;

type ProviderInstanceModelOptions =
  | {
      readonly settings?: ProviderModelChoiceSettingsInput | undefined;
      readonly hiddenModels?: ReadonlyArray<string> | undefined;
      readonly modelOrder?: ReadonlyArray<string> | undefined;
    }
  | ProviderModelChoiceSettingsInput
  | ProviderModelPreferences;

export function getDefaultProviderInstanceModel(
  providers: ReadonlyArray<ServerProvider>,
  instanceId: ProviderInstanceId,
  input: ProviderInstanceModelOptions = {},
): string | undefined {
  const entry = getProviderInstanceEntry(providers, instanceId);
  if (!entry) return undefined;
  const settings: ProviderModelChoiceSettingsInput | undefined =
    "settings" in input
      ? input.settings
      : "providerInstances" in input ||
          "providerModelPreferences" in input ||
          "projectSettingsOverrides" in input
        ? (input as ProviderModelChoiceSettingsInput)
        : undefined;
  const hiddenModels =
    "hiddenModels" in input && input.hiddenModels !== undefined
      ? input.hiddenModels
      : settings?.providerModelPreferences?.[instanceId]?.hiddenModels;
  const modelOrder =
    "modelOrder" in input && input.modelOrder !== undefined
      ? input.modelOrder
      : settings?.providerModelPreferences?.[instanceId]?.modelOrder;
  const models = providerInstanceModels(entry.snapshot, settings);
  return pickDefaultProviderInstanceModel(models, {
    hiddenModels: hiddenModels ?? [],
    modelOrder: modelOrder ?? [],
  });
}

export function resolveSelectableProviderInstance(
  providers: ReadonlyArray<ServerProvider>,
  instanceId: ProviderInstanceId | undefined,
): ProviderInstanceId | undefined {
  const entries = deriveProviderInstanceEntries(providers);
  return resolveSelectableProviderInstanceEntry(entries, instanceId)?.instanceId;
}

export function resolveDefaultProviderModelSelection(
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection | null | undefined,
  settings?: Pick<
    ServerSettings,
    "providerInstances" | "projectSettingsOverrides" | "providerModelPreferences"
  >,
): ModelSelection | null {
  const instanceId = resolveSelectableProviderInstance(providers, selection?.instanceId);
  if (instanceId === undefined) return null;
  if (selection?.instanceId === instanceId) return selection;
  const model = getDefaultProviderInstanceModel(providers, instanceId, { settings });
  return model ? { instanceId, model } : null;
}
export function resolveProjectDefaultProviderModelSelection(
  providers: ReadonlyArray<ServerProvider>,
  settings: ServerSettings,
  projectId: ProjectId | null,
): ModelSelection | null {
  const entries = providerInstanceEntriesFor(providers, settings, projectId);
  // Matches resolveComposerProviderSelection: the first driver group wins before any other.
  const entry =
    resolveSelectableProviderInstanceEntry(
      entries.filter((candidate) => candidate.driverKind === entries[0]?.driverKind),
      undefined,
    ) ?? resolveSelectableProviderInstanceEntry(entries, undefined);
  const model = entry
    ? getDefaultProviderInstanceModel(providers, entry.instanceId, { settings })
    : undefined;
  return entry && model ? { instanceId: entry.instanceId, model } : null;
}
