// 职责：把角色表里的 `judgment and prose` 模型解析成 T4 Harness 端点的一次分类调用。
// 边界：只复用既有角色表解析与 provider-t4 的端点客户端，不新建第二个模型客户端。
// 不变量：模型必须在启用且可用的 T4 Harness 实例里；解析不到就不路由。

import type { ProviderInstanceId, ServerSettings } from "@t4tools/contracts";
import { requestT4HarnessModelText } from "@t4tools/provider-t4/server";
import { T4_HARNESS_DRIVER_KIND } from "@t4tools/provider-t4/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/http";

import { resolveT4HarnessProbeTarget } from "../../provider/t4HarnessConformance.ts";
import { ROUTE_SYSTEM, classifierFor, routePrompt } from "./router.ts";

/** 分类调用失败；路由层按“provider 不可用”回退到普通回合。 */
export class ProcessClassifierError extends Schema.TaggedError<ProcessClassifierError>()(
  "ProcessClassifierError",
  { message: Schema.String },
) {}

/** 一次分类调用；失败（网络、认证、端点错误）由调用方决定回退。 */
export interface ProcessClassifier {
  readonly model: string;
  readonly classify: (task: string) => Effect.Effect<unknown, ProcessClassifierError>;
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
): ProcessClassifier | undefined => {
  const configured = classifierFor(settings.roleModels);
  if (configured === undefined) return undefined;
  const resolved = classifierTargetFor(settings, configured.model, preferredInstanceId);
  if (resolved === undefined) return undefined;
  return {
    model: configured.model,
    classify: (task) =>
      requestT4HarnessModelText({
        target: resolved.target,
        system: ROUTE_SYSTEM,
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
