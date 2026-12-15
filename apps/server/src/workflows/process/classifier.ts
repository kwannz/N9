// 职责：把角色表/需求模型解析成分类端点，并提供 T4 Harness 与通用 Provider 两种分类适配器。
// 边界：只复用既有角色表解析、provider-t4 端点客户端与调用方注入的文本生成，不新建模型客户端。
// 不变量：模型必须落在启用实例里；解析不到就不路由；分类错误原样交给路由层回退。

import {
  isUnconfiguredDefaultInstanceEnabled,
  ProviderInstanceId,
  providerInstanceConfigEnabledFlag,
  type ServerSettings,
} from "@t4tools/contracts";
import { requestT4HarnessModelText } from "@t4tools/provider-t4/server";
import { T4_HARNESS_DRIVER_KIND } from "@t4tools/provider-t4/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/http";

import { resolveT4HarnessProbeTarget } from "../../provider/t4HarnessConformance.ts";
import { ROUTE_SYSTEM, ROUTE_SYSTEM_FORCED, classifierModel, routePrompt } from "./router.ts";
import type { ProcessStartModelSelection } from "./startContext.ts";

/** 分类调用失败；路由层按“provider 不可用”回退到普通回合。 */
export class ProcessClassifierError extends Schema.TaggedError<ProcessClassifierError>()(
  "ProcessClassifierError",
  { message: Schema.String },
) {}

export interface ProcessClassifierOptions {
  readonly disallowDirect?: boolean;
}

/** 一次分类调用；失败（网络、认证、端点错误）由调用方决定回退。 */
export interface ProcessClassifier {
  readonly model: string;
  readonly classify: (
    task: string,
    options?: ProcessClassifierOptions,
  ) => Effect.Effect<unknown, ProcessClassifierError>;
}

export interface ClassifierTarget {
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly target: {
    readonly baseUrl: string;
    readonly protocol: string;
    readonly model: string;
    readonly apiKey: string | undefined;
  };
}

export type ProcessClassifierTargetSource = "requirements" | "roleModels" | "thread";

export interface ProcessClassifierTarget {
  readonly instanceId: string;
  readonly model: string;
  readonly source: ProcessClassifierTargetSource;
}

const DEFAULT_UNCONFIGURED_INSTANCE_IDS = ["codex", "claudeAgent"] as const;

const fallbackInstanceCandidates = (
  settings: ProcessClassifierTargetSettings,
): ReadonlyArray<string> => {
  const configured = Object.keys(settings.providerInstances);
  const defaults = DEFAULT_UNCONFIGURED_INSTANCE_IDS.filter(
    (instanceId) =>
      !Object.hasOwn(settings.providerInstances, instanceId) &&
      isUnconfiguredDefaultInstanceEnabled(ProviderInstanceId.make(instanceId)),
  );
  return [...configured, ...defaults];
};

export type ProcessClassifierTargetSettings = Pick<
  ServerSettings,
  "roleModels" | "providerInstances"
> & {
  readonly requirementsModelSelection?: ProcessStartModelSelection | null;
};

export interface FallbackProcessClassifierInput {
  readonly model: string;
  readonly invokeText: (args: {
    readonly system: string;
    readonly prompt: string;
    readonly maxTokens: number;
  }) => Effect.Effect<string, ProcessClassifierError>;
  readonly disallowDirect?: boolean;
}

/**
 * 判断模型能落在哪个 T4 Harness 实例上。优先线程自己的实例（换工作模型不改变路由，
 * 但同一模型出现在多台实例时仍用它熟悉的端点），其余按设置顺序。
 */
export const classifierTargetFor = (
  settings: Pick<ServerSettings, "t4HarnessEnabled" | "providerInstances">,
  model: string,
  preferredInstanceId?: ProviderInstanceId,
): ClassifierTarget | undefined => {
  const instanceIds = Object.keys(settings.providerInstances);
  const ordered =
    preferredInstanceId !== undefined && instanceIds.includes(preferredInstanceId)
      ? [preferredInstanceId, ...instanceIds.filter((id) => id !== preferredInstanceId)]
      : instanceIds;
  for (const instanceId of ordered) {
    const instance = settings.providerInstances[instanceId as ProviderInstanceId];
    if (instance?.driver !== T4_HARNESS_DRIVER_KIND) continue;
    const resolved = resolveT4HarnessProbeTarget({
      settings,
      instanceId: instanceId as ProviderInstanceId,
      model,
    });
    if (!resolved.ok) continue;
    return {
      instanceId: instanceId as ProviderInstanceId,
      model,
      target: resolved.target,
    };
  }
  return undefined;
};

/**
 * 用设置里的角色表与线程实例构造分类器；没有角色、没有可用 T4 Harness 端点时为 undefined。
 * `classify` 只发一次分类请求，重试由路由层决定。
 */
export const makeProcessClassifier = (
  settings: Pick<ServerSettings, "roleModels" | "t4HarnessEnabled" | "providerInstances">,
  preferredInstanceId?: ProviderInstanceId,
  disallowDirect = false,
): ProcessClassifier | undefined => {
  const configured = classifierModel(settings.roleModels);
  if (configured === undefined) return undefined;
  const resolved = classifierTargetFor(settings, configured, preferredInstanceId);
  if (resolved === undefined) return undefined;
  return {
    model: configured,
    classify: (task, options) =>
      requestT4HarnessModelText({
        target: resolved.target,
        system: (options?.disallowDirect ?? disallowDirect) ? ROUTE_SYSTEM_FORCED : ROUTE_SYSTEM,
        prompt: routePrompt(task),
        maxTokens: 16,
      }).pipe(
        Effect.map((reply) => reply.text),
        Effect.mapError(
          (cause) =>
            new ProcessClassifierError({
              message: cause instanceof Error ? cause.message : String(cause),
            }),
        ),
        Effect.provide(FetchHttpClient.layer),
      ),
  };
};

/** 通用跨 Provider 分类适配器：由调用方注入文本生成，不依赖 T4 Harness。 */
export const makeFallbackProcessClassifier = (
  input: FallbackProcessClassifierInput,
): ProcessClassifier => ({
  model: input.model,
  classify: (task, options) => {
    const disallowDirect = options?.disallowDirect ?? input.disallowDirect ?? false;
    return input.invokeText({
      system: disallowDirect ? ROUTE_SYSTEM_FORCED : ROUTE_SYSTEM,
      prompt: routePrompt(task),
      maxTokens: 16,
    });
  },
});

const instanceConfigOf = (settings: ProcessClassifierTargetSettings, instanceId: string) =>
  Object.hasOwn(settings.providerInstances, instanceId)
    ? settings.providerInstances[instanceId as ProviderInstanceId]
    : undefined;

const instanceConfigEnabled = (config: {
  readonly enabled?: boolean;
  readonly config?: unknown;
}): boolean =>
  config.enabled !== false && providerInstanceConfigEnabledFlag(config.config) !== false;

const enabledInstance = (
  settings: ProcessClassifierTargetSettings,
  instanceId: string,
): boolean => {
  const config = instanceConfigOf(settings, instanceId);
  if (config !== undefined) return instanceConfigEnabled(config);
  return isUnconfiguredDefaultInstanceEnabled(ProviderInstanceId.make(instanceId));
};

const usableThreadSelection = (
  settings: ProcessClassifierTargetSettings,
  selection: ProcessStartModelSelection | null | undefined,
): selection is ProcessStartModelSelection => {
  if (selection === null || selection === undefined) return false;
  if (selection.instanceId.trim() === "" || selection.model.trim() === "") return false;
  if (!Object.hasOwn(settings.providerInstances, selection.instanceId)) return true;
  const config = settings.providerInstances[selection.instanceId as ProviderInstanceId];
  return config !== undefined && instanceConfigEnabled(config);
};

/**
 * 解析路由分类使用的（实例，模型）：需求模型优先，其次角色表里的判断模型，最后退回线程
 * 当前模型；禁用/缺失的实例一律跳过并继续回退。
 */
export const resolveProcessClassifierTarget = (
  settings: ProcessClassifierTargetSettings,
  threadModelSelection?: ProcessStartModelSelection | null,
): ProcessClassifierTarget | undefined => {
  const requirements = settings.requirementsModelSelection;
  if (
    requirements !== null &&
    requirements !== undefined &&
    requirements.instanceId.trim() !== "" &&
    requirements.model.trim() !== "" &&
    enabledInstance(settings, requirements.instanceId)
  ) {
    return {
      instanceId: requirements.instanceId,
      model: requirements.model,
      source: "requirements",
    };
  }

  const judgment = classifierModel(settings.roleModels);
  if (judgment !== undefined && judgment.trim() !== "") {
    const preferred = threadModelSelection?.instanceId;
    if (preferred !== undefined && enabledInstance(settings, preferred)) {
      return { instanceId: preferred, model: judgment, source: "roleModels" };
    }
    const fallbackInstance = fallbackInstanceCandidates(settings).find((instanceId) =>
      enabledInstance(settings, instanceId),
    );
    if (fallbackInstance !== undefined) {
      return { instanceId: fallbackInstance, model: judgment, source: "roleModels" };
    }
  }

  if (usableThreadSelection(settings, threadModelSelection)) {
    return {
      instanceId: threadModelSelection.instanceId,
      model: threadModelSelection.model,
      source: "thread",
    };
  }
  return undefined;
};
