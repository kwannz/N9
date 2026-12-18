// 职责：守住托管提供者限制的两个边界：maxRuntimeMode 不毁掉无法 pin 的 baseUrl；
// allow-list 排除的驱动在有效设置里确实不可运行。
// 边界：纯设置计算，不启动 provider、不读写文件。
// 不变量：锁定字段在无 pin 值时保留已存值；allowedDrivers 之外的实例解析为 disabled。

import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type ManagedProviderLimits,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  type ProviderInstanceConfig,
  type RuntimeMode,
  type ServerSettings,
} from "@n9tools/contracts";

import * as Effect from "effect/Effect";

import { makeManagedProviders } from "./managedProviders.ts";

const N9 = ProviderDriverKind.make("n9");
const CODEX = ProviderDriverKind.make("codex");
const N9_INSTANCE = ProviderInstanceId.make("n9");
const CODEX_INSTANCE = ProviderInstanceId.make("codex");

const n9Config = {
  enabled: true,
  baseUrl: "https://api.example.com/v1",
  protocol: "openai-chat",
  apiKey: "secret-key",
  customModels: ["deepseek-flash"],
};

const settingsWith = (
  instances: Readonly<Record<string, ProviderInstanceConfig>>,
): ServerSettings => ({
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: instances as ServerSettings["providerInstances"],
});

const providersFrom = (input: {
  allowedDrivers?: ReadonlyArray<ProviderDriverKind>;
  maxRuntimeMode?: RuntimeMode;
}) => {
  const made = makeManagedProviders(
    (input.allowedDrivers === undefined
      ? {}
      : { allowedDrivers: input.allowedDrivers }) as ManagedProviderLimits,
    input.maxRuntimeMode,
    "darwin",
  );
  assert.equal(made._tag, "Valid");
  if (made._tag !== "Valid") throw new Error(made.reason);
  return made.providers;
};

describe("maxRuntimeMode and unpinnable fields", () => {
  it.effect("keeps an N9 instance's saved baseUrl instead of deleting it", () =>
    Effect.sync(() => {
      const settings = settingsWith({
        [N9_INSTANCE]: { driver: N9, enabled: true, config: n9Config },
      });
      const providers = providersFrom({ maxRuntimeMode: "auto-accept-edits" });
      const effective = providers.applyLimits(settings);
      const instance = effective.providerInstances[N9_INSTANCE]!;
      assert.equal((instance.config as { baseUrl?: string }).baseUrl, "https://api.example.com/v1");
      assert.isTrue(resolveProviderInstanceEnabled(instance));
      // It is still the administrator's field: clients see it locked and cannot move it.
      assert.include(providers.lockedInstanceFields["n9"] ?? [], "config.baseUrl");

      const changed = {
        ...effective,
        providerInstances: {
          ...effective.providerInstances,
          [N9_INSTANCE]: {
            ...instance,
            config: { ...(instance.config as object), baseUrl: "https://elsewhere.example.com" },
          },
        },
      };
      assert.equal(providers.vetWrite(settings, changed)._tag, "Locked");

      const echoed = providers.vetWrite(settings, effective);
      assert.equal(echoed._tag, "Allowed");
      if (echoed._tag === "Allowed") {
        assert.equal(
          (echoed.settings.providerInstances[N9_INSTANCE]!.config as { baseUrl?: string }).baseUrl,
          "https://api.example.com/v1",
        );
      }
    }),
  );
});

describe("allowedDrivers", () => {
  it.effect("marks instances of excluded drivers disabled in the effective settings", () =>
    Effect.sync(() => {
      const settings = settingsWith({
        [N9_INSTANCE]: { driver: N9, enabled: true, config: n9Config },
        [CODEX_INSTANCE]: { driver: CODEX, enabled: true, config: {} },
      });
      const providers = providersFrom({ allowedDrivers: [CODEX] });
      const effective = providers.applyLimits(settings);
      assert.isFalse(providers.isDriverAllowed(N9));
      assert.isFalse(resolveProviderInstanceEnabled(effective.providerInstances[N9_INSTANCE]!));
      assert.isTrue(resolveProviderInstanceEnabled(effective.providerInstances[CODEX_INSTANCE]!));
    }),
  );

  it.effect("clears requirements and builder selections on excluded drivers", () =>
    Effect.sync(() => {
      const selection = { instanceId: N9_INSTANCE, model: "deepseek-flash" };
      const settings: ServerSettings = {
        ...settingsWith({
          [N9_INSTANCE]: { driver: N9, enabled: true, config: n9Config },
          [CODEX_INSTANCE]: { driver: CODEX, enabled: true, config: {} },
        }),
        requirementsModelSelection: selection,
        builderModelSelection: selection,
        interrogateModelSelection: selection,
      };
      const providers = providersFrom({ allowedDrivers: [CODEX] });
      const effective = providers.applyLimits(settings);
      assert.isNull(effective.requirementsModelSelection);
      assert.isNull(effective.builderModelSelection);
      assert.isNull(effective.interrogateModelSelection);
    }),
  );

  it.effect("clears disallowed project-level role selections and keeps allowed ones", () =>
    Effect.sync(() => {
      const projectId = ProjectId.make("project:selection");
      const excluded = { instanceId: N9_INSTANCE, model: "deepseek-flash" };
      const allowed = { instanceId: CODEX_INSTANCE, model: "gpt-5" };
      const settings: ServerSettings = {
        ...settingsWith({
          [N9_INSTANCE]: { driver: N9, enabled: true, config: n9Config },
          [CODEX_INSTANCE]: { driver: CODEX, enabled: true, config: {} },
        }),
        projectSettingsOverrides: {
          [projectId]: {
            processModeDefault: false,
            requirementsModelSelection: excluded,
            builderModelSelection: allowed,
            interrogateModelSelection: excluded,
          },
        },
      };
      const providers = providersFrom({ allowedDrivers: [CODEX] });
      const effective = providers.applyLimits(settings);
      const overrides = effective.projectSettingsOverrides[projectId];
      assert.isFalse(overrides?.processModeDefault);
      assert.isNull(overrides?.requirementsModelSelection);
      assert.deepEqual(overrides?.builderModelSelection, allowed);
      assert.isNull(overrides?.interrogateModelSelection);
    }),
  );
});
