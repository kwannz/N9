// 职责：守住托管提供者 allow-list：排除的驱动在有效设置里确实不可运行。
// 边界：纯设置计算，不启动 provider、不读写文件。
// 不变量：allowedDrivers 之外的实例解析为 disabled。

import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type ManagedProviderLimits,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  type ProviderInstanceConfig,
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

const providersFrom = (input: { allowedDrivers?: ReadonlyArray<ProviderDriverKind> }) => {
  const made = makeManagedProviders(
    (input.allowedDrivers === undefined
      ? {}
      : { allowedDrivers: input.allowedDrivers }) as ManagedProviderLimits,
    undefined,
    "darwin",
  );
  assert.equal(made._tag, "Valid");
  if (made._tag !== "Valid") throw new Error(made.reason);
  return made.providers;
};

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
