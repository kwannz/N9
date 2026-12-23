import { resolveProvidersForCwd } from "@n9tools/client-runtime/providerSkills";
import { resolveModelShortName } from "@n9tools/client-runtime/provider-clients";
import { resolveProviderInstanceDisplayName } from "@n9tools/client-runtime/state/provider-instance-display";
import {
  isManagedDriverAllowed,
  isProviderDriverKind,
  resolveProjectProviderInstanceEnabled,
  type ModelCapabilities,
  type ModelSelection,
  type ProjectId,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type RuntimeMode,
  type ServerConfig,
} from "@n9tools/contracts";
import { getProviderOptionDescriptors } from "@n9tools/shared/model";

export type ModelOption = {
  readonly key: string;
  readonly label: string;
  readonly shortName: string;
  readonly providerKey: string;
  readonly providerLabel: string;
  readonly driver: string;
  readonly isDefault: boolean;
  readonly isLegacy: boolean;
  readonly capabilities: ModelCapabilities | null;
  readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
  readonly selection: ModelSelection;
};

export type ProviderGroup = {
  readonly providerKey: string;
  readonly providerLabel: string;
  readonly driver: string;
  readonly models: ReadonlyArray<ModelOption>;
};

type Provider = ServerConfig["providers"][number];

/** A saved selection can name a model by an alias, such as Antigravity's default. */
function findSelectedModel(provider: Provider | undefined, model: string) {
  return (
    provider?.models.find((candidate) => candidate.slug === model) ??
    provider?.models.find((candidate) =>
      candidate.aliases?.some((alias) => alias.toLowerCase() === model.toLowerCase()),
    )
  );
}

/**
 * The row `selection` sits on. A saved alias sits on the catalog row of its own instance. The
 * row keeps its catalog slug, so compare with this and not with the row's selection.
 */
export function findModelOption(
  config: ServerConfig | null,
  options: ReadonlyArray<ModelOption>,
  selection: ModelSelection | null,
): ModelOption | null {
  if (!selection) return null;
  const provider = config?.providers.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  const slug = findSelectedModel(provider, selection.model)?.slug ?? selection.model;
  return (
    options.find(
      (option) =>
        option.selection.instanceId === selection.instanceId && option.selection.model === slug,
    ) ?? null
  );
}

/**
 * A new selection may only offer an N9 Harness endpoint while Labs enables it; a thread already on
 * one keeps it, so hiding the provider never rewrites a conversation.
 */
export function isProviderOffered(input: {
  readonly driver: string;
  readonly instanceId: string;
  readonly n9HarnessEnabled: boolean;
  readonly currentInstanceId?: string | undefined;
}): boolean {
  if (input.driver !== "n9" || input.n9HarnessEnabled) return true;
  return input.instanceId === input.currentInstanceId;
}

/**
 * The models a thread may switch to, as apps/mobile's buildModelOptions lists them: providers the
 * policy allows, enabled for the project, installed and signed in; hidden models left out unless
 * selected; each provider's saved order. The current selection is always listed.
 */
const configsForCwd = new WeakMap<ServerConfig, Map<string, ServerConfig>>();

/** Reuses the config for a cwd so buildModelOptions keeps its WeakMap cache. */
export function serverConfigForCwd<C extends ServerConfig | null | undefined>(
  config: C,
  cwd: string | null | undefined,
): C {
  if (!config) return config;
  let byCwd = configsForCwd.get(config);
  if (!byCwd) {
    byCwd = new Map();
    configsForCwd.set(config, byCwd);
  }
  const key = cwd ?? "";
  let resolved = byCwd.get(key);
  if (!resolved) {
    const providers = resolveProvidersForCwd(config.providers, cwd ?? null);
    resolved = providers === config.providers ? config : { ...config, providers };
    byCwd.set(key, resolved);
  }
  return resolved as C;
}

export function buildModelOptions(
  config: ServerConfig | null,
  current: ModelSelection | null,
  projectId: ProjectId | null,
): ReadonlyArray<ModelOption> {
  if (config === null) return computeModelOptions(config, current, projectId);
  let byArguments = modelOptionsCache.get(config);
  if (!byArguments) {
    byArguments = new Map();
    modelOptionsCache.set(config, byArguments);
  }
  const key = JSON.stringify([current?.instanceId ?? null, current?.model ?? null, projectId]);
  let options = byArguments.get(key);
  if (!options) {
    options = computeModelOptions(config, current, projectId);
    byArguments.set(key, options);
  }
  return options;
}

// A config is replaced, never changed, when the server pushes one. The composer, its menus and
// the picker each rebuild options on every render for every model offered, hundreds with some
// providers.
const modelOptionsCache = new WeakMap<ServerConfig, Map<string, ReadonlyArray<ModelOption>>>();

function computeModelOptions(
  config: ServerConfig | null,
  current: ModelSelection | null,
  projectId: ProjectId | null,
): ReadonlyArray<ModelOption> {
  const options = new Map<string, ModelOption>();
  const usable = (provider: Provider) =>
    (!isProviderDriverKind(provider.driver) ||
      isManagedDriverAllowed(config?.managedPolicy, provider.driver)) &&
    (config?.settings
      ? resolveProjectProviderInstanceEnabled(config.settings, projectId, provider.instanceId)
      : provider.enabled) &&
    provider.installed &&
    provider.auth.status !== "unauthenticated" &&
    !(provider.driver === "antigravity" && provider.availability === "unavailable");

  const n9HarnessEnabled = config?.settings?.n9HarnessEnabled === true;
  for (const provider of config?.providers ?? []) {
    if (!usable(provider)) continue;
    if (
      !isProviderOffered({
        driver: provider.driver,
        instanceId: provider.instanceId,
        n9HarnessEnabled,
        ...(current === null ? {} : { currentInstanceId: current.instanceId }),
      })
    ) {
      continue;
    }
    const providerLabel = resolveProviderInstanceDisplayName({
      instanceId: provider.instanceId,
      driver: provider.driver,
      displayName: provider.displayName,
    });
    const preferences = config?.settings?.providerModelPreferences?.[provider.instanceId];
    const hidden = new Set(preferences?.hiddenModels ?? []);
    const order = new Map((preferences?.modelOrder ?? []).map((slug, index) => [slug, index]));
    const selectedSlug =
      current?.instanceId === provider.instanceId
        ? findSelectedModel(provider, current.model)?.slug
        : undefined;
    const models = provider.models.filter(
      (model) => model.isCustom || !hidden.has(model.slug) || model.slug === selectedSlug,
    );
    if (order.size > 0) {
      models.sort((a, b) => (order.get(a.slug) ?? Infinity) - (order.get(b.slug) ?? Infinity));
    }
    for (const model of models) {
      const key = `${provider.instanceId}:${model.slug}`;
      options.set(key, {
        key,
        label: model.name,
        shortName:
          resolveModelShortName(
            model,
            isProviderDriverKind(provider.driver) ? provider.driver : null,
          ) ?? model.name,
        providerKey: provider.instanceId,
        providerLabel,
        driver: provider.driver,
        isDefault: model.isDefault === true,
        isLegacy: model.isLegacy === true,
        capabilities: model.capabilities,
        supportedRuntimeModes: provider.supportedRuntimeModes,
        selection: { instanceId: provider.instanceId, model: model.slug },
      });
    }
  }
  return [...options.values()];
}

export function groupByProvider(options: ReadonlyArray<ModelOption>): ReadonlyArray<ProviderGroup> {
  const groups = new Map<string, ProviderGroup & { models: ModelOption[] }>();
  for (const option of options) {
    const group = groups.get(option.providerKey);
    if (group) group.models.push(option);
    else
      groups.set(option.providerKey, {
        providerKey: option.providerKey,
        providerLabel: option.providerLabel,
        driver: option.driver,
        models: [option],
      });
  }
  return [...groups.values()];
}

/** The model's option descriptors (effort, fast mode, ultracode…) with the selection's values. */
export function optionDescriptors(option: ModelOption | null, selection: ModelSelection | null) {
  return option?.capabilities
    ? getProviderOptionDescriptors({ caps: option.capabilities, selections: selection?.options })
    : [];
}

/**
 * P77-2: with Labs → Workflows off, Ultracode has nothing to grant and its switch leaves the
 * picker. The saved selection keeps the option; only the control is hidden.
 */
export function visibleProviderOptionDescriptors(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  workflowsEnabled: boolean,
): ReadonlyArray<ProviderOptionDescriptor> {
  return workflowsEnabled
    ? descriptors
    : descriptors.filter((descriptor) => descriptor.id !== "ultracode");
}

/** `selection` with option `id` set to `value`, replacing any earlier value. */
export function withOption(
  selection: ModelSelection,
  id: string,
  value: ProviderOptionSelection["value"],
): ModelSelection {
  return {
    ...selection,
    options: [...(selection.options ?? []).filter((option) => option.id !== id), { id, value }],
  };
}

/**
 * apps/mobile's isModelSelectionUnavailable: the selection's provider is off for the project,
 * barred by policy, or an Antigravity model it can no longer run.
 */
export function isModelSelectionUnavailable(
  config: ServerConfig | null,
  selection: ModelSelection | null,
  projectId: ProjectId | null,
): boolean {
  if (!config || !selection) return false;
  const provider = config.providers.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  const projectOverride =
    projectId && config.settings
      ? config.settings.projectSettingsOverrides[projectId]?.providerInstances?.[
          selection.instanceId
        ]?.enabled
      : undefined;
  if (projectOverride === false) return true;
  if (
    provider !== undefined &&
    !(config.settings
      ? resolveProjectProviderInstanceEnabled(config.settings, projectId, provider.instanceId)
      : provider.enabled)
  ) {
    return true;
  }
  const driver =
    provider?.driver ?? config.settings?.providerInstances[selection.instanceId]?.driver;
  if (
    driver !== undefined &&
    isProviderDriverKind(driver) &&
    !isManagedDriverAllowed(config.managedPolicy, driver)
  ) {
    return true;
  }
  return (
    driver === "antigravity" &&
    (!provider ||
      !provider.installed ||
      provider.auth.status === "unauthenticated" ||
      provider.availability === "unavailable" ||
      !findSelectedModel(provider, selection.model))
  );
}
