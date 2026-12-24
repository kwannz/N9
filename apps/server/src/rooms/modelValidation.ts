// 职责：为 Bot、模板与房间成员操作提供统一的服务端模型校验、规范化与默认模型解析。
// 边界：读取当前环境设置与 provider 快照；校验上下文缺失时由调用方 fail-closed 拒绝请求。
import {
  type ModelSelection,
  type ProjectId,
  type ServerProvider,
  type ServerSettings,
} from "@n9tools/contracts";
import { resolveProjectSettings } from "@n9tools/shared/projectSettings";
import {
  providerModelChoices as buildProviderModelChoices,
  resolveDefaultProviderModelSelection as pickDefaultSelection,
} from "@n9tools/shared/modelOptions";
import {
  ROOM_DEFAULT_MODEL_MISSING_MESSAGE,
  validateRoomModelSelection,
  type RoomModelValidation,
} from "@n9tools/shared/roomModelDefaults";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsModule from "../serverSettings.ts";

export interface ModelValidationContextValue {
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
}

export interface ModelValidationDependencies {
  readonly settings: ServerSettingsModule.ServerSettingsService["Service"];
  readonly providerRegistry: ProviderRegistry.ProviderRegistry["Service"];
}

export interface ValidateModelOptions {
  readonly projectId?: ProjectId | null | undefined;
  readonly allowProjectEnabled?: boolean | undefined;
  readonly workspaceRoot?: string | undefined;
}

export const loadModelValidationContext = Effect.fn("modelValidation.loadModelValidationContext")(
  function* (deps: ModelValidationDependencies) {
    const settings = yield* deps.settings.getSettings.pipe(Effect.option);
    if (Option.isNone(settings)) return null;
    const providers = yield* deps.providerRegistry.getProviders.pipe(
      Effect.orElseSucceed(() => [] as ReadonlyArray<ServerProvider>),
    );
    return {
      settings: settings.value,
      providers,
    } satisfies ModelValidationContextValue;
  },
);

export function validateModelSelection(
  context: ModelValidationContextValue | null,
  selection: ModelSelection | null,
  options: ValidateModelOptions = {},
): RoomModelValidation {
  if (context === null) {
    const message =
      selection === null
        ? ROOM_DEFAULT_MODEL_MISSING_MESSAGE
        : `Model '${selection.model}' with provider instance '${selection.instanceId}' cannot be validated because the provider catalog and settings are unavailable.`;
    return {
      ok: false,
      normalizedSelection: null,
      issue: {
        code: selection === null ? "default_model_missing" : "provider_unavailable",
        message,
        selection,
      },
    };
  }
  return validateRoomModelSelection({
    selection,
    settings: context.settings,
    providers: context.providers,
    projectId: options.projectId ?? null,
    workspaceRoot: options.workspaceRoot,
    allowProjectEnabled: options.allowProjectEnabled === true,
  });
}

export function resolveEnvironmentDefaultModel(
  context: ModelValidationContextValue | null,
  options: ValidateModelOptions = {},
): { readonly selection: ModelSelection | null; readonly issue: string | null } {
  if (context === null) {
    return {
      selection: null,
      issue: "No provider catalog is available to resolve a default model.",
    };
  }
  const choices = buildProviderModelChoices({
    providers: context.providers,
    settings: {
      providerInstances: context.settings.providerInstances,
      projectSettingsOverrides: context.settings.projectSettingsOverrides,
      providerModelPreferences: context.settings.providerModelPreferences,
    },
    options: {
      projectId: options.projectId ?? null,
      includeProjectEnabledInstances: true,
    },
  });
  if (choices.length === 0) {
    return {
      selection: null,
      issue: "No available text model is configured in Settings.",
    };
  }
  const configured = resolveProjectSettings(context.settings, null).settings.defaultModelSelection;
  const picked = pickDefaultSelection({
    providers: context.providers,
    settings: {
      providerInstances: context.settings.providerInstances,
      projectSettingsOverrides: context.settings.projectSettingsOverrides,
      providerModelPreferences: context.settings.providerModelPreferences,
      defaultModelSelection: configured,
    },
    options: {
      projectId: options.projectId ?? null,
      includeProjectEnabledInstances: true,
    },
  });
  if (picked === null) {
    return { selection: null, issue: ROOM_DEFAULT_MODEL_MISSING_MESSAGE };
  }
  const check = validateModelSelection(
    {
      settings: context.settings,
      providers: context.providers,
    },
    picked,
    { projectId: options.projectId ?? null, allowProjectEnabled: options.allowProjectEnabled },
  );
  return {
    selection: check?.ok === true ? check.normalizedSelection : null,
    issue:
      check?.ok === true ? null : (check?.issue?.message ?? ROOM_DEFAULT_MODEL_MISSING_MESSAGE),
  };
}
