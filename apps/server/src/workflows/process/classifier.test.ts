// 职责：守住角色表到 T4 Harness 端点的解析：只认启用的实例、模型要在实例目录里、优先线程实例。
// 边界：纯解析测试，不发网络请求；分类调用本身由 autoRoute 的注入假分类器覆盖。
// 不变量：解析不到就不路由，绝不把任务发给未登记的端点或模型。

import type { ServerSettings } from "@t4tools/contracts";
import { ProviderDriverKind, ProviderInstanceId } from "@t4tools/contracts";
import { T4_HARNESS_DRIVER_KIND } from "@t4tools/provider-t4/settings";
import { describe, expect, it } from "vite-plus/test";

import { classifierTargetFor, makeProcessClassifier } from "./classifier.ts";

const model = "deepseek-flash";
const harnessConfig = {
  enabled: true,
  baseUrl: "https://api.deepseek.com",
  protocol: "openai-chat",
  apiKey: "secret-key",
  customModels: [model],
} as const;

const settings = (input: {
  readonly roleModels?: string;
  readonly t4HarnessEnabled?: boolean;
  readonly driver?: ProviderDriverKind;
  readonly config?: unknown;
}): Pick<ServerSettings, "roleModels" | "t4HarnessEnabled" | "providerInstances"> => ({
  roleModels: input.roleModels ?? `judgment and prose: ${model}`,
  t4HarnessEnabled: input.t4HarnessEnabled ?? true,
  providerInstances: {
    [ProviderInstanceId.make("harness")]: {
      driver: input.driver ?? T4_HARNESS_DRIVER_KIND,
      enabled: true,
      config: input.config ?? harnessConfig,
    },
  },
});

describe("process classifier target", () => {
  it("resolves the judgment model on an enabled T4 Harness instance", () => {
    const resolved = classifierTargetFor(settings({}), model);
    expect(resolved?.instanceId).toBe("harness");
    expect(resolved?.target).toMatchObject({
      baseUrl: "https://api.deepseek.com",
      protocol: "openai-chat",
      model,
      apiKey: "secret-key",
    });
    expect(makeProcessClassifier(settings({}))?.model).toBe(model);
  });

  it("prefers the thread's own instance when both serve the model", () => {
    const base = settings({});
    const both = {
      ...base,
      providerInstances: {
        other: {
          driver: T4_HARNESS_DRIVER_KIND,
          enabled: true,
          config: harnessConfig,
        },
        ...base.providerInstances,
      },
    };
    expect(classifierTargetFor(both, model, ProviderInstanceId.make("other"))?.instanceId).toBe(
      "other",
    );
  });

  it("refuses when the Labs toggle is off, the model is absent, or the role is empty", () => {
    expect(classifierTargetFor(settings({ t4HarnessEnabled: false }), model)).toBeUndefined();
    expect(classifierTargetFor(settings({}), "another-model")).toBeUndefined();
    expect(
      classifierTargetFor(settings({ driver: ProviderDriverKind.make("codex") }), model),
    ).toBeUndefined();
    expect(makeProcessClassifier(settings({ roleModels: "" }))).toBeUndefined();
  });
});
