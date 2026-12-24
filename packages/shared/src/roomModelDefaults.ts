import {
  resolveProjectProviderInstanceEnabled,
  type ModelSelection,
  type ProjectId,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@n9tools/contracts";

import {
  advertisedProviderModel,
  advertisedProviderModelError,
  antigravitySuffixedProviderModel,
  hasRuntimeModelCatalog,
  modelSupportsTextGeneration,
  normalizeProviderModelOptions,
  providerModelCatalogSwitchedByOptions,
  providerModelConstraints,
  withWorkspaceProviderModels,
} from "./model.ts";
import { resolveProjectSettings, type LegacyProjectSettingsFields } from "./projectSettings.ts";
import { exhaustedUsageWindow } from "./usageLimits.ts";

export const ROOM_DEFAULT_MODEL_MISSING_MESSAGE =
  "Choose a default model in Settings before creating a room in this folder.";

export type RoomModelIssueCode =
  | "default_model_missing"
  | "provider_disabled"
  | "provider_unavailable"
  | "model_unavailable"
  | "invalid_model_options";

export interface RoomModelIssue {
  readonly code: RoomModelIssueCode;
  readonly message: string;
  readonly selection: ModelSelection | null;
}

export interface RoomModelValidation {
  readonly ok: boolean;
  readonly normalizedSelection: ModelSelection | null;
  readonly issue: RoomModelIssue | null;
}

export interface RoomModelResolution {
  readonly selection: ModelSelection | null;
  readonly normalizedSelection: ModelSelection | null;
  readonly issue: RoomModelIssue | null;
  readonly usedFallback: boolean;
}

export interface RoomModelProject extends LegacyProjectSettingsFields {
  readonly id: ProjectId;
  readonly workspaceRoot?: string | undefined;
}

const providerFor = (
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
): ServerProvider | undefined =>
  providers.find((candidate) => candidate.instanceId === selection.instanceId);

const issueFor = (
  code: RoomModelIssueCode,
  message: string,
  selection: ModelSelection | null,
): RoomModelIssue => ({ code, message, selection });

function isProviderInstanceEnabledForValidation(
  settings: ServerSettings,
  projectId: ProjectId | null,
  instanceId: ProviderInstanceId,
  allowProjectEnabled: boolean,
): boolean {
  if (resolveProjectProviderInstanceEnabled(settings, projectId, instanceId)) return true;
  if (!allowProjectEnabled || projectId !== null) return false;
  return Object.values(settings.projectSettingsOverrides).some(
    (overrides) => overrides?.providerInstances?.[instanceId]?.enabled === true,
  );
}

function validateAgainst(
  selection: ModelSelection | null,
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider>,
  projectId: ProjectId | null,
  allowProjectEnabled: boolean,
): RoomModelValidation {
  if (selection === null) {
    return {
      ok: false,
      normalizedSelection: null,
      issue: issueFor("default_model_missing", ROOM_DEFAULT_MODEL_MISSING_MESSAGE, null),
    };
  }
  if (
    !isProviderInstanceEnabledForValidation(
      settings,
      projectId,
      selection.instanceId,
      allowProjectEnabled,
    )
  ) {
    return {
      ok: false,
      normalizedSelection: null,
      issue: issueFor(
        "provider_disabled",
        `Model '${selection.model}' cannot be used with provider instance '${selection.instanceId}': instance is disabled for this project.`,
        selection,
      ),
    };
  }
  const provider = providerFor(selection, providers);
  if (provider === undefined) {
    return {
      ok: false,
      normalizedSelection: null,
      issue: issueFor(
        "provider_unavailable",
        `Model '${selection.model}' cannot be used with provider instance '${selection.instanceId}': provider instance was not found.`,
        selection,
      ),
    };
  }
  const constraints = providerModelConstraints(provider, true);
  if (constraints.length > 0) {
    return {
      ok: false,
      normalizedSelection: null,
      issue: issueFor(
        "provider_unavailable",
        `Model '${selection.model}' on provider instance '${selection.instanceId}' is unavailable: ${constraints.join(" ")}`,
        selection,
      ),
    };
  }
  const antigravityTarget = antigravitySuffixedProviderModel(provider, selection.model);
  const requestedModel = antigravityTarget?.model ?? selection.model;
  const providerEmptyCatalog = provider.models.length === 0;
  const catalogModel = providerModelCatalogSwitchedByOptions(
    provider,
    requestedModel,
    selection.options,
  );
  const advertised = advertisedProviderModel(provider, requestedModel);
  if (
    advertised === undefined &&
    catalogModel === undefined &&
    (!providerEmptyCatalog || !hasRuntimeModelCatalog(provider.driver))
  ) {
    const detail = advertisedProviderModelError(provider, requestedModel);
    return {
      ok: false,
      normalizedSelection: null,
      issue: issueFor(
        "model_unavailable",
        providerEmptyCatalog
          ? `Model '${selection.model}' cannot be verified for provider instance '${provider.instanceId}': the provider has not advertised a model catalog yet.`
          : `Model '${selection.model}' is not available for provider instance '${provider.instanceId}'.${detail === null ? "" : ` ${detail}`}`,
        selection,
      ),
    };
  }
  const model =
    advertised ??
    catalogModel ??
    (antigravityTarget === undefined
      ? undefined
      : provider.models.find((candidate) => candidate.slug === requestedModel));
  if (model?.isLegacy === true) {
    return {
      ok: false,
      normalizedSelection: null,
      issue: issueFor(
        "model_unavailable",
        `Model '${selection.model}' is a legacy model and cannot be used for a new room in provider instance '${provider.instanceId}'.`,
        selection,
      ),
    };
  }
  const catalogTarget = advertised === undefined && catalogModel !== undefined;
  const targetSupportsText = catalogTarget
    ? modelSupportsTextGeneration({ slug: requestedModel })
    : modelSupportsTextGeneration({
        slug: model?.slug ?? requestedModel,
        name: model?.name,
        supportsTextGeneration: model?.supportsTextGeneration,
      });
  if (
    !(providerEmptyCatalog && model === undefined) &&
    (model?.supportsTextGeneration === false || !targetSupportsText)
  ) {
    return {
      ok: false,
      normalizedSelection: null,
      issue: issueFor(
        "model_unavailable",
        `Model '${selection.model}' cannot generate text for rooms in provider instance '${provider.instanceId}'.`,
        selection,
      ),
    };
  }
  const normalized = normalizeProviderModelOptions(
    provider,
    requestedModel,
    selection.options,
    advertised ?? catalogModel,
  );
  if (normalized.problems.length > 0) {
    return {
      ok: false,
      normalizedSelection: null,
      issue: issueFor(
        "invalid_model_options",
        `Model '${selection.model}' on provider instance '${provider.instanceId}' rejected options: ${normalized.problems.join(" ")}`,
        selection,
      ),
    };
  }
  let options = normalized.options;
  if (antigravityTarget !== undefined) {
    const selections = new Map((options ?? []).map((option) => [option.id, option]));
    selections.set(antigravityTarget.thinking.id, antigravityTarget.thinking);
    for (const option of options ?? []) selections.set(option.id, option);
    options = selections.size === 0 ? undefined : [...selections.values()];
  }
  return {
    ok: true,
    normalizedSelection: {
      instanceId: selection.instanceId,
      model: advertised?.slug ?? requestedModel,
      ...(options === undefined ? {} : { options }),
    },
    issue: null,
  };
}

export interface RoomModelValidationContext {
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId: ProjectId | null;
  readonly project?: RoomModelProject | null;
  readonly workspaceRoot?: string | undefined;
  readonly allowProjectEnabled?: boolean | undefined;
}

export function createRoomModelValidator(
  input: RoomModelValidationContext,
): (selection: ModelSelection | null) => RoomModelValidation {
  const resolved = resolveProjectSettings(
    input.settings,
    input.projectId,
    input.project ?? undefined,
  ).settings;
  const providers = withWorkspaceProviderModels(
    input.providers,
    input.workspaceRoot ?? input.project?.workspaceRoot,
  );
  return (selection) =>
    validateAgainst(
      selection,
      resolved,
      providers,
      input.projectId,
      input.allowProjectEnabled === true,
    );
}

export function validateRoomModelSelection(
  input: RoomModelValidationContext & { readonly selection: ModelSelection | null },
): RoomModelValidation {
  return createRoomModelValidator(input)(input.selection);
}

export function resolveRoomDefaultModelSelectionResult(input: {
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId: ProjectId | null;
  readonly project?: RoomModelProject | null;
  readonly workspaceRoot?: string | undefined;
  readonly now: number;
}): RoomModelResolution {
  const resolved = resolveProjectSettings(
    input.settings,
    input.projectId,
    input.project ?? undefined,
  ).settings;
  const providers = withWorkspaceProviderModels(
    input.providers,
    input.workspaceRoot ?? input.project?.workspaceRoot,
  );
  const configured = resolved.defaultModelSelection;
  if (configured === null) {
    return {
      selection: null,
      normalizedSelection: null,
      issue: issueFor("default_model_missing", ROOM_DEFAULT_MODEL_MISSING_MESSAGE, null),
      usedFallback: false,
    };
  }
  const validate = (candidate: ModelSelection): RoomModelValidation =>
    validateAgainst(candidate, resolved, providers, input.projectId, false);
  const configuredCheck = validate(configured);
  const fallback = resolved.fallbackModelSelection;
  const fallbackCanRun =
    fallback !== null &&
    fallback !== configured &&
    exhaustedUsageWindow(providerFor(fallback, providers), input.now, fallback.model) === undefined;
  if (configuredCheck.ok) {
    const configuredExhausted =
      exhaustedUsageWindow(providerFor(configured, providers), input.now, configured.model) !==
      undefined;
    if (configuredExhausted && fallbackCanRun) {
      const fallbackCheck = validate(fallback);
      if (fallbackCheck.ok) {
        return {
          selection: fallback,
          normalizedSelection: fallbackCheck.normalizedSelection,
          issue: null,
          usedFallback: true,
        };
      }
    }
    return {
      selection: configured,
      normalizedSelection: configuredCheck.normalizedSelection,
      issue: null,
      usedFallback: false,
    };
  }
  if (fallbackCanRun) {
    const fallbackCheck = validate(fallback);
    if (fallbackCheck.ok) {
      return {
        selection: fallback,
        normalizedSelection: fallbackCheck.normalizedSelection,
        issue: null,
        usedFallback: true,
      };
    }
  }
  return {
    selection: null,
    normalizedSelection: null,
    issue: configuredCheck.issue,
    usedFallback: false,
  };
}
