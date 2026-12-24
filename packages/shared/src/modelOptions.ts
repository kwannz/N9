// 职责：从 ServerProvider[]、settings.providerInstances 与 providerModelPreferences 派生统一的模型选项和默认模型解析。
// 边界：纯函数，不读写设置或发 RPC。
import {
  defaultInstanceIdForDriver,
  PROVIDER_DISPLAY_NAMES,
  resolveProjectProviderInstanceEnabled,
  type ModelCapabilities,
  type ModelSelection,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type ServerProvider,
  type ServerSettings,
} from "@n9tools/contracts";
import {
  createModelSelection,
  modelSupportsTextGeneration,
  providerModelMatchesModelName,
  readCustomModelEntries,
} from "./model.ts";

export interface ProviderModelChoice {
  readonly key: string;
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly displayName: string;
  readonly model: string;
  readonly slug: string;
  readonly name: string;
  readonly label: string;
  readonly aliases?: ReadonlyArray<string> | undefined;
  readonly capabilities?: ModelCapabilities | null | undefined;
  readonly options?: ReadonlyArray<ProviderOptionDescriptor> | undefined;
  readonly isCustom?: boolean | undefined;
  readonly isDefault?: boolean | undefined;
  readonly supportsTextGeneration?: boolean | undefined;
  readonly enabled: boolean;
  readonly isAvailable: boolean;
}

export interface ProviderModelEntryModel {
  readonly slug: string;
  readonly name: string;
  readonly aliases?: ReadonlyArray<string> | undefined;
  readonly capabilities?: ModelCapabilities | null | undefined;
  readonly isCustom?: boolean | undefined;
  readonly isDefault?: boolean | undefined;
  readonly isLegacy?: boolean | undefined;
  readonly supportsTextGeneration?: boolean | undefined;
}

export interface ProviderModelEntry {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly isAvailable: boolean;
  readonly models: ReadonlyArray<ProviderModelEntryModel>;
}

export interface ProviderModelPreferences {
  readonly hiddenModels?: ReadonlyArray<string> | undefined;
  readonly modelOrder?: ReadonlyArray<string> | undefined;
}

export interface ProviderModelChoiceSettings {
  readonly providerInstances?: ServerSettings["providerInstances"] | undefined;
  readonly projectSettingsOverrides?: ServerSettings["projectSettingsOverrides"] | undefined;
  readonly providerModelPreferences?:
    | Readonly<Record<string, ProviderModelPreferences>>
    | null
    | undefined;
  readonly defaultModelSelection?: ModelSelection | null | undefined;
}

export interface ProviderModelChoiceOptions {
  readonly projectId?: ProjectId | null | undefined;
  readonly includeProjectEnabledInstances?: boolean | undefined;
  readonly includeHidden?: boolean | undefined;
}

export interface BuildProviderModelChoicesInput {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings?: ProviderModelChoiceSettings | undefined;
  readonly options?: ProviderModelChoiceOptions | undefined;
}

const humanizeSlug = (slug: string): string =>
  slug
    .replace(/([a-z])([A-Z])/gu, "$1 $2")
    .replace(/[_-]+/gu, " ")
    .trim()
    .replace(/\b\w/gu, (char) => char.toUpperCase());

export function resolveProviderInstanceDisplayName(
  snapshot: Pick<ServerProvider, "instanceId" | "driver" | "displayName">,
): string {
  const trimmedSnapshotName = snapshot.displayName?.trim();
  const kindLabel = PROVIDER_DISPLAY_NAMES[snapshot.driver] ?? humanizeSlug(snapshot.driver);
  if (trimmedSnapshotName && trimmedSnapshotName !== kindLabel) return trimmedSnapshotName;
  if (snapshot.instanceId !== defaultInstanceIdForDriver(snapshot.driver)) {
    const humanized = humanizeSlug(snapshot.instanceId);
    if (humanized.length > 0) return humanized;
  }
  return trimmedSnapshotName || kindLabel;
}

function formatProviderModelChoiceLabel(
  displayName: string,
  modelName: string,
  instanceId: ProviderInstanceId,
): string {
  return `${displayName} · ${modelName} (${instanceId})`;
}

function rankByValue(values: ReadonlyArray<string>): ReadonlyMap<string, number> {
  const out = new Map<string, number>();
  values.forEach((value, index) => {
    if (!out.has(value)) out.set(value, index);
  });
  return out;
}

function sortModels<T extends { readonly slug: string }>(
  models: ReadonlyArray<T>,
  modelOrder: ReadonlyArray<string>,
): T[] {
  const orderBySlug = rankByValue(modelOrder);
  const originalOrder = rankByValue(models.map((model) => model.slug));
  return [...models].sort((left, right) => {
    const leftOrder = orderBySlug.get(left.slug);
    const rightOrder = orderBySlug.get(right.slug);
    if (leftOrder !== rightOrder) {
      return leftOrder === undefined ? 1 : rightOrder === undefined ? -1 : leftOrder - rightOrder;
    }
    return (originalOrder.get(left.slug) ?? 0) - (originalOrder.get(right.slug) ?? 0);
  });
}

function sortProviderSnapshots(
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<ServerProvider> {
  const byKind = new Map<ProviderDriverKind, Array<ServerProvider>>();
  for (const provider of providers) {
    const bucket = byKind.get(provider.driver);
    if (bucket !== undefined) {
      bucket.push(provider);
    } else {
      byKind.set(provider.driver, [provider]);
    }
  }
  const ordered: Array<ServerProvider> = [];
  for (const bucket of byKind.values()) {
    const defaults = bucket.filter(
      (provider) => provider.instanceId === defaultInstanceIdForDriver(provider.driver),
    );
    const customs = bucket.filter(
      (provider) => provider.instanceId !== defaultInstanceIdForDriver(provider.driver),
    );
    ordered.push(...defaults, ...customs);
  }
  return ordered;
}

function mergedProviderModels(
  provider: ServerProvider,
  settings: ProviderModelChoiceSettings,
): ReadonlyArray<ProviderModelEntryModel> {
  const instance =
    settings.providerInstances !== undefined &&
    Object.hasOwn(settings.providerInstances, provider.instanceId)
      ? settings.providerInstances[provider.instanceId]
      : undefined;
  const config =
    instance?.config !== null && typeof instance?.config === "object"
      ? (instance.config as Readonly<Record<string, unknown>>)
      : undefined;
  const explicitCustomModels = Array.isArray(config?.["customModels"])
    ? readCustomModelEntries(config?.["customModels"])
    : undefined;
  const merged = new Map<string, ProviderModelEntryModel>();
  for (const model of provider.models) {
    if (
      explicitCustomModels !== undefined &&
      model.isCustom === true &&
      !explicitCustomModels.some(
        (custom) => custom.slug === model.slug || providerModelMatchesModelName(model, custom.slug),
      )
    ) {
      continue;
    }
    merged.set(model.slug, model);
  }
  for (const custom of explicitCustomModels ?? []) {
    const existing = [...merged.entries()].find(
      ([, model]) => model.isCustom === true && providerModelMatchesModelName(model, custom.slug),
    );
    if (existing !== undefined) {
      const [slug, model] = existing;
      merged.set(slug, {
        ...model,
        name: custom.name,
        capabilities: custom.capabilities ?? model.capabilities,
        supportsTextGeneration: custom.supportsTextGeneration ?? model.supportsTextGeneration,
      });
    } else {
      if (merged.has(custom.slug)) continue;
      merged.set(custom.slug, {
        slug: custom.slug,
        name: custom.name,
        isCustom: true,
        capabilities: custom.capabilities ?? null,
        ...(custom.supportsTextGeneration === undefined
          ? {}
          : { supportsTextGeneration: custom.supportsTextGeneration }),
      });
    }
  }
  return [...merged.values()];
}

export function pickDefaultProviderInstanceModel(
  models: ReadonlyArray<ProviderModelEntryModel>,
  preferences?: ProviderModelPreferences | undefined,
): string | undefined {
  const hiddenModels = new Set(preferences?.hiddenModels ?? []);
  const modelOrder = preferences?.modelOrder ?? [];
  const selectable = models.filter(
    (model) =>
      model.isLegacy !== true &&
      modelSupportsTextGeneration({
        slug: model.slug,
        name: model.name,
        supportsTextGeneration: model.supportsTextGeneration,
      }),
  );
  const orderedVisible = sortModels(
    selectable.filter((model) => !hiddenModels.has(model.slug)),
    modelOrder,
  );
  const defaultModel = orderedVisible.find((model) => model.isDefault === true);
  if (defaultModel !== undefined) return defaultModel.slug;
  const visible = orderedVisible.find((model) => model.isCustom !== true) ?? orderedVisible[0];
  if (visible !== undefined) return visible.slug;
  const orderedSelectable = sortModels(selectable, modelOrder);
  return orderedSelectable[0]?.slug;
}

export function providerInstanceModels(
  provider: ServerProvider,
  settings?: ProviderModelChoiceSettings | undefined,
): ReadonlyArray<ProviderModelEntryModel> {
  return mergedProviderModels(provider, settings ?? {});
}

function isProviderInstanceEnabledForChoices(
  settings: ProviderModelChoiceSettings,
  projectId: ProjectId | null,
  instanceId: ProviderInstanceId,
  includeProjectEnabledInstances: boolean,
): boolean {
  const normalized = {
    providerInstances: settings.providerInstances ?? {},
    projectSettingsOverrides: settings.projectSettingsOverrides ?? {},
  } as Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;
  if (resolveProjectProviderInstanceEnabled(normalized, projectId, instanceId)) return true;
  if (!includeProjectEnabledInstances || projectId !== null) return false;
  return Object.values(normalized.projectSettingsOverrides).some(
    (overrides) => overrides?.providerInstances?.[instanceId]?.enabled === true,
  );
}

export function providerModelChoicesFromEntries(
  entries: ReadonlyArray<ProviderModelEntry>,
  preferencesById?: Readonly<Record<string, ProviderModelPreferences | undefined>> | undefined,
  options: ProviderModelChoiceOptions = {},
): ReadonlyArray<ProviderModelChoice> {
  const includeHidden = options.includeHidden === true;
  const choices: Array<ProviderModelChoice> = [];
  for (const entry of entries) {
    if (!entry.enabled || !entry.isAvailable) continue;
    const preferences = preferencesById?.[entry.instanceId];
    const hiddenModels = new Set(preferences?.hiddenModels ?? []);
    const modelOrder = preferences?.modelOrder ?? [];
    const models = entry.models.filter(
      (model) =>
        model.isLegacy !== true &&
        modelSupportsTextGeneration({
          slug: model.slug,
          name: model.name,
          supportsTextGeneration: model.supportsTextGeneration,
        }) &&
        (includeHidden || !hiddenModels.has(model.slug)),
    );
    for (const model of sortModels(models, modelOrder)) {
      const slug = model.slug.trim();
      if (slug.length === 0) continue;
      choices.push({
        key: `${entry.instanceId}:${slug}`,
        instanceId: entry.instanceId,
        driverKind: entry.driverKind,
        displayName: entry.displayName,
        model: slug,
        slug,
        name: model.name,
        label: formatProviderModelChoiceLabel(entry.displayName, model.name, entry.instanceId),
        ...(model.aliases && model.aliases.length > 0 ? { aliases: [...model.aliases] } : {}),
        ...(model.capabilities === undefined ? {} : { capabilities: model.capabilities }),
        ...(model.capabilities?.optionDescriptors && model.capabilities.optionDescriptors.length > 0
          ? { options: model.capabilities.optionDescriptors }
          : {}),
        ...(model.isCustom === undefined ? {} : { isCustom: model.isCustom }),
        ...(model.isDefault === undefined ? {} : { isDefault: model.isDefault }),
        ...(model.supportsTextGeneration === undefined
          ? {}
          : { supportsTextGeneration: model.supportsTextGeneration }),
        enabled: entry.enabled,
        isAvailable: entry.isAvailable,
      });
    }
  }
  return choices;
}

export function providerModelChoices(
  input: BuildProviderModelChoicesInput,
): ReadonlyArray<ProviderModelChoice> {
  const settings = input.settings ?? {};
  const providerPreferences = settings.providerModelPreferences ?? {};
  const projectId = input.options?.projectId ?? null;
  // A project-scoped selector cannot know which project is active, so when no
  // project is named it must keep instances that any project enables.
  const includeProjectEnabled = input.options?.includeProjectEnabledInstances !== false;
  const includeHidden = input.options?.includeHidden === true;
  const providers = sortProviderSnapshots(input.providers);
  const choices: Array<ProviderModelChoice> = [];

  for (const provider of providers) {
    if (provider.availability === "unavailable") continue;
    if (provider.supportsTextGeneration === false) continue;
    const enabled =
      input.settings === undefined
        ? provider.enabled
        : isProviderInstanceEnabledForChoices(
            settings,
            projectId,
            provider.instanceId,
            includeProjectEnabled,
          );
    if (!enabled) continue;
    const preferences = providerPreferences[provider.instanceId];
    const hiddenModels = new Set(preferences?.hiddenModels ?? []);
    const modelOrder = preferences?.modelOrder ?? [];
    const models = mergedProviderModels(provider, settings).filter(
      (model) =>
        model.isLegacy !== true &&
        modelSupportsTextGeneration({
          slug: model.slug,
          name: model.name,
          supportsTextGeneration: model.supportsTextGeneration,
        }) &&
        (includeHidden || !hiddenModels.has(model.slug)),
    );
    for (const model of sortModels(models, modelOrder)) {
      const slug = model.slug.trim();
      if (slug.length === 0) continue;
      choices.push({
        key: `${provider.instanceId}:${slug}`,
        instanceId: provider.instanceId,
        driverKind: provider.driver,
        displayName: resolveProviderInstanceDisplayName(provider),
        model: slug,
        slug,
        name: model.name,
        label: formatProviderModelChoiceLabel(
          resolveProviderInstanceDisplayName(provider),
          model.name,
          provider.instanceId,
        ),
        ...(model.aliases && model.aliases.length > 0 ? { aliases: [...model.aliases] } : {}),
        ...(model.capabilities === undefined ? {} : { capabilities: model.capabilities }),
        ...(model.capabilities?.optionDescriptors && model.capabilities.optionDescriptors.length > 0
          ? { options: model.capabilities.optionDescriptors }
          : {}),
        ...(model.isCustom === undefined ? {} : { isCustom: model.isCustom }),
        ...(model.isDefault === undefined ? {} : { isDefault: model.isDefault }),
        ...(model.supportsTextGeneration === undefined
          ? {}
          : { supportsTextGeneration: model.supportsTextGeneration }),
        enabled: true,
        isAvailable: true,
      });
    }
  }
  return choices;
}

function providerModelChoiceMatchesModel(choice: ProviderModelChoice, model: string): boolean {
  const trimmed = model.trim();
  if (trimmed.length === 0) return false;
  if (choice.model === trimmed || choice.model.toLowerCase() === trimmed.toLowerCase()) {
    return true;
  }
  return providerModelMatchesModelName({ slug: choice.model, aliases: choice.aliases }, trimmed);
}

function findProviderModelChoiceForSelection(
  choices: ReadonlyArray<ProviderModelChoice>,
  selection: ModelSelection | null | undefined,
  options: { readonly requireInstance?: boolean | undefined } = {},
): ProviderModelChoice | undefined {
  if (selection === null || selection === undefined) return undefined;
  const sameInstance = choices.find(
    (choice) =>
      choice.instanceId === selection.instanceId &&
      providerModelChoiceMatchesModel(choice, selection.model),
  );
  if (sameInstance !== undefined || options.requireInstance === true) return sameInstance;
  return choices.find((choice) => providerModelChoiceMatchesModel(choice, selection.model));
}

function selectionForProviderModelChoice(
  choice: ProviderModelChoice,
  options?: ReadonlyArray<ProviderOptionSelection> | undefined,
): ModelSelection {
  return createModelSelection(choice.instanceId, choice.model, options);
}

export function resolveDefaultProviderModelSelection(
  input: BuildProviderModelChoicesInput & {
    readonly defaultSelection?: ModelSelection | null | undefined;
  },
): ModelSelection | null {
  const choices = providerModelChoices(input);
  if (choices.length === 0) return null;
  const configured = input.defaultSelection ?? input.settings?.defaultModelSelection ?? null;
  if (configured !== null) {
    const choice = findProviderModelChoiceForSelection(choices, configured, {
      requireInstance: true,
    });
    if (choice !== undefined) {
      return selectionForProviderModelChoice(choice, configured.options);
    }
  }
  const seen = new Set<ProviderInstanceId>();
  for (const choice of choices) {
    if (seen.has(choice.instanceId)) continue;
    seen.add(choice.instanceId);
    const group = choices.filter((candidate) => candidate.instanceId === choice.instanceId);
    const chosen =
      group.find((candidate) => candidate.isDefault === true) ??
      group.find((candidate) => candidate.isCustom !== true) ??
      group[0]!;
    return selectionForProviderModelChoice(chosen);
  }
  return null;
}
