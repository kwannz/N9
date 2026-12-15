// 职责：用示例与 fast-check 属性测试固化提供方实例卡片的纯逻辑（环境变量、原子实例补丁与模型展示顺序）。
// 边界：只测 ProviderInstanceCard 导出的纯函数，不挂载 React、不触网、不读写真实实例数据。
// 不变量：原子更新保留其余顶层字段与 config 兄弟键；环境变量过滤空名且空结果省略 environment 键；
// 模型展示保持服务端顺序与 isDefault，本地自定义元数据只合并到服务端自定义模型上。
import {
  ProviderDriverKind,
  SecretProviderId,
  type ModelCapabilities,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  type ServerProviderModel,
} from "@t4tools/contracts";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  buildProviderRelaySyncInstanceUpdate,
  deriveProviderModelsForDisplay,
  nextProviderEnvironmentWithFieldSecret,
  nextProviderEnvironmentWithFieldValue,
} from "./ProviderInstanceCard";
import {
  toCustomModelSettingWithWindow,
  type CustomModelWithWindow,
} from "./customModelEditor.logic";

describe("provider environment helpers", () => {
  const cursorApiKeyField = {
    name: "CURSOR_API_KEY",
    label: "Cursor API key",
    sensitive: true,
  };

  it("writes dedicated provider secrets as sensitive environment variables", () => {
    expect(
      nextProviderEnvironmentWithFieldValue(
        [{ name: "EXTRA_FLAG", value: "1", sensitive: false }],
        cursorApiKeyField,
        "  cursor-key  ",
      ),
    ).toEqual([
      { name: "EXTRA_FLAG", value: "1", sensitive: false },
      { name: "CURSOR_API_KEY", value: "cursor-key", sensitive: true },
    ]);
  });

  it("replaces redacted provider secrets without preserving redaction markers", () => {
    expect(
      nextProviderEnvironmentWithFieldValue(
        [
          {
            name: "CURSOR_API_KEY",
            value: "",
            sensitive: true,
            valueRedacted: true,
          },
        ],
        cursorApiKeyField,
        "new-key",
      ),
    ).toEqual([{ name: "CURSOR_API_KEY", value: "new-key", sensitive: true }]);
  });

  it("points a stored provider secret at a secret provider and drops the stored value", () => {
    const secret = {
      provider: SecretProviderId.make("personal"),
      reference: "op://Private/Cursor/credential",
    };
    const stored = [{ name: "CURSOR_API_KEY", value: "", sensitive: true, valueRedacted: true }];
    const referenced = nextProviderEnvironmentWithFieldSecret(stored, cursorApiKeyField, secret);

    expect(referenced).toEqual([{ name: "CURSOR_API_KEY", value: secret, sensitive: true }]);
    expect(
      nextProviderEnvironmentWithFieldSecret(referenced, cursorApiKeyField, undefined),
    ).toEqual([]);
  });
});

const optionalOf = <T>(arbitrary: fc.Arbitrary<T>): fc.Arbitrary<T | undefined> =>
  fc.oneof(arbitrary, fc.constant(undefined));

const arbitraryCapabilities: fc.Arbitrary<ModelCapabilities> = fc.record({
  optionDescriptors: fc.array(
    fc.record({
      id: fc.constantFrom("thinking", "fastMode"),
      label: fc.constantFrom("Thinking", "Fast Mode"),
      type: fc.constant("boolean" as const),
    }),
    { maxLength: 2 },
  ),
});

const arbitraryModel: fc.Arbitrary<CustomModelWithWindow> = fc
  .record({
    slug: fc.stringMatching(/^[a-z][a-z0-9-]{0,11}$/),
    name: fc.stringMatching(/^[A-Za-z][A-Za-z0-9 ]{0,15}$/),
    capabilities: fc.oneof(fc.constant<ModelCapabilities | null>(null), arbitraryCapabilities),
    contextWindow: fc.constantFrom<number | undefined>(undefined, 32_000, 128_000, 1_000_000),
  })
  .map(({ slug, name, capabilities, contextWindow }): CustomModelWithWindow => ({
    slug,
    name,
    capabilities,
    ...(contextWindow === undefined ? {} : { contextWindow }),
  }));

const arbitraryModels: fc.Arbitrary<ReadonlyArray<CustomModelWithWindow>> = fc.array(
  arbitraryModel,
  { maxLength: 6 },
);

const arbitraryEnvironmentVariable: fc.Arbitrary<ProviderInstanceEnvironmentVariable> = fc
  .record({
    name: fc.oneof(fc.constantFrom("", "   ", "\t"), fc.stringMatching(/^[A-Z][A-Z0-9_]{0,15}$/)),
    value: fc.oneof(fc.string({ maxLength: 16 }), fc.constantFrom("", "   ")),
    sensitive: fc.boolean(),
    valueRedacted: fc.constantFrom<boolean | undefined>(undefined, true, false),
  })
  .map(({ name, value, sensitive, valueRedacted }): ProviderInstanceEnvironmentVariable => ({
    name,
    value,
    sensitive,
    ...(valueRedacted === undefined ? {} : { valueRedacted }),
  }));

const arbitraryEnvironment: fc.Arbitrary<ReadonlyArray<ProviderInstanceEnvironmentVariable>> =
  fc.array(arbitraryEnvironmentVariable, { maxLength: 5 });

const CONFIG_SIBLING_KEYS = [
  "baseUrl",
  "apiKey",
  "protocol",
  "binaryPath",
  "autoCompactWindow",
  "launchArgs",
  "customModels",
] as const;

const arbitraryConfigRecord: fc.Arbitrary<Record<string, unknown>> = fc
  .array(
    fc.tuple(
      fc.constantFrom(...CONFIG_SIBLING_KEYS),
      fc.oneof(
        fc.string({ maxLength: 20 }),
        fc.boolean(),
        fc.constant(null),
        fc.array(fc.string({ maxLength: 8 }), { maxLength: 2 }),
      ),
    ),
    { maxLength: 7 },
  )
  .map((entries) => Object.fromEntries(entries) as Record<string, unknown>);

const DRIVERS = [
  ProviderDriverKind.make("claudeAgent"),
  ProviderDriverKind.make("codex"),
  ProviderDriverKind.make("t4"),
] as const;

const arbitraryInstance: fc.Arbitrary<ProviderInstanceConfig> = fc
  .record({
    driver: fc.constantFrom(...DRIVERS),
    displayName: optionalOf(fc.stringMatching(/^[A-Za-z][A-Za-z0-9 ]{0,15}$/)),
    accentColor: optionalOf(fc.constantFrom("#ff0000", "#00ff00")),
    enabled: fc.boolean(),
    usageAccess: optionalOf(fc.constantFrom("allowed" as const, "denied" as const)),
    environment: optionalOf(arbitraryEnvironment),
    config: optionalOf(arbitraryConfigRecord),
  })
  .map((item): ProviderInstanceConfig => ({
    driver: item.driver,
    ...(item.displayName === undefined ? {} : { displayName: item.displayName }),
    ...(item.accentColor === undefined ? {} : { accentColor: item.accentColor }),
    enabled: item.enabled,
    ...(item.usageAccess === undefined ? {} : { usageAccess: item.usageAccess }),
    ...(item.environment === undefined ? {} : { environment: [...item.environment] }),
    ...(item.config === undefined ? {} : { config: item.config }),
  }));

const arbitraryEnvironmentPatch = fc.oneof(
  fc.constant<ReadonlyArray<ProviderInstanceEnvironmentVariable> | null | undefined>(undefined),
  fc.constant<ReadonlyArray<ProviderInstanceEnvironmentVariable> | null | undefined>(null),
  arbitraryEnvironment,
);

describe("buildProviderRelaySyncInstanceUpdate", () => {
  it("updates customModels and environment atomically while preserving sibling fields", () => {
    const instance: ProviderInstanceConfig = {
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "DeepSeek",
      accentColor: "#123456",
      enabled: true,
      usageAccess: "allowed",
      environment: [
        { name: "HTTP_PROXY", value: "http://proxy.local:8080", sensitive: false },
        { name: "ANTHROPIC_BASE_URL", value: "https://old.example.com", sensitive: false },
      ],
      config: {
        baseUrl: "https://old.example.com",
        apiKey: "sk-old",
        protocol: "anthropic",
        binaryPath: "pi",
        autoCompactWindow: "300000",
        launchArgs: "--chrome",
        customModels: ["old-model"],
      },
    };
    const models: ReadonlyArray<CustomModelWithWindow> = [
      {
        slug: "deepseek-flash",
        name: "DeepSeek Flash",
        capabilities: {
          optionDescriptors: [{ id: "thinking", label: "Thinking", type: "boolean" }],
        },
        contextWindow: 1_000_000,
      },
    ];
    const environment: ReadonlyArray<ProviderInstanceEnvironmentVariable> = [
      { name: "ANTHROPIC_BASE_URL", value: "https://api.deepseek.com/anthropic", sensitive: false },
      { name: "CLAUDE_CODE_AUTO_COMPACT_WINDOW", value: "786432", sensitive: false },
    ];

    const next = buildProviderRelaySyncInstanceUpdate(instance, {
      customModels: models,
      environment,
    });

    expect(next).toEqual({
      driver: instance.driver,
      displayName: "DeepSeek",
      accentColor: "#123456",
      enabled: true,
      usageAccess: "allowed",
      environment,
      config: {
        baseUrl: "https://old.example.com",
        apiKey: "sk-old",
        protocol: "anthropic",
        binaryPath: "pi",
        autoCompactWindow: "300000",
        launchArgs: "--chrome",
        customModels: [
          {
            slug: "deepseek-flash",
            name: "DeepSeek Flash",
            capabilities: {
              optionDescriptors: [{ id: "thinking", label: "Thinking", type: "boolean" }],
            },
            contextWindow: 1_000_000,
          },
        ],
      },
    });
  });

  it("keeps config absent when customModels is not patched", () => {
    const instance: ProviderInstanceConfig = {
      driver: ProviderDriverKind.make("t4"),
      enabled: false,
    };
    const next = buildProviderRelaySyncInstanceUpdate(instance, {
      environment: [{ name: "HTTP_PROXY", value: "http://proxy", sensitive: false }],
    });
    expect(Object.hasOwn(next, "config")).toBe(false);
    expect(next.environment).toEqual([
      { name: "HTTP_PROXY", value: "http://proxy", sensitive: false },
    ]);
  });

  it("reproduces stale split-write loss and avoids it with one atomic update", () => {
    const instance: ProviderInstanceConfig = {
      driver: ProviderDriverKind.make("t4"),
      config: { baseUrl: "https://old.example.com/v1", customModels: ["old-model"] },
      environment: [{ name: "HTTP_PROXY", value: "http://proxy", sensitive: false }],
    };
    const models: ReadonlyArray<CustomModelWithWindow> = [
      { slug: "new-model", name: "New Model", capabilities: null, contextWindow: 128_000 },
    ];
    const environment: ReadonlyArray<ProviderInstanceEnvironmentVariable> = [
      { name: "NEW_ENDPOINT", value: "1", sensitive: false },
    ];

    const atomic = buildProviderRelaySyncInstanceUpdate(instance, {
      customModels: models,
      environment,
    });
    const modelsThenEnvironment = buildProviderRelaySyncInstanceUpdate(
      buildProviderRelaySyncInstanceUpdate(instance, { customModels: models }),
      { environment },
    );
    const environmentThenModels = buildProviderRelaySyncInstanceUpdate(
      buildProviderRelaySyncInstanceUpdate(instance, { environment }),
      { customModels: models },
    );

    expect(atomic).toEqual(modelsThenEnvironment);
    expect(atomic).toEqual(environmentThenModels);
    expect(atomic.environment).toEqual(environment);
    expect((atomic.config as Record<string, unknown>).customModels).toEqual([
      { slug: "new-model", name: "New Model", contextWindow: 128_000 },
    ]);

    const staleEnvironmentWrite = buildProviderRelaySyncInstanceUpdate(instance, { environment });
    expect((staleEnvironmentWrite.config as Record<string, unknown>).customModels).toEqual([
      "old-model",
    ]);
  });

  it("∀ atomic model and environment patches preserve other fields and sibling config keys", () => {
    fc.assert(
      fc.property(
        arbitraryInstance,
        arbitraryModels,
        arbitraryEnvironment,
        (instance, models, environment) => {
          const next = buildProviderRelaySyncInstanceUpdate(instance, {
            customModels: models,
            environment,
          });
          const {
            config: originalConfig,
            environment: _originalEnvironment,
            ...originalRest
          } = instance;
          const { config: nextConfig, environment: nextEnvironment, ...nextRest } = next;

          expect(nextRest).toEqual(originalRest);
          expect(nextConfig).toEqual({
            ...(originalConfig !== null && typeof originalConfig === "object"
              ? (originalConfig as Record<string, unknown>)
              : {}),
            customModels: models.map(toCustomModelSettingWithWindow),
          });

          const cleaned = environment.filter((variable) => variable.name.trim().length > 0);
          if (cleaned.length > 0) {
            expect(nextEnvironment).toEqual(cleaned);
            expect(Object.hasOwn(next, "environment")).toBe(true);
          } else {
            expect(Object.hasOwn(next, "environment")).toBe(false);
          }
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ null or undefined environment patch preserves the original value; arrays filter blank names", () => {
    fc.assert(
      fc.property(arbitraryInstance, arbitraryEnvironmentPatch, (instance, environmentPatch) => {
        const next = buildProviderRelaySyncInstanceUpdate(
          instance,
          environmentPatch === undefined ? {} : { environment: environmentPatch },
        );

        if (environmentPatch === undefined || environmentPatch === null) {
          if (Object.hasOwn(instance, "environment") && instance.environment !== undefined) {
            expect(next.environment).toEqual(instance.environment);
            expect(Object.hasOwn(next, "environment")).toBe(true);
          } else {
            expect(Object.hasOwn(next, "environment")).toBe(false);
          }
        } else {
          const cleaned = environmentPatch.filter((variable) => variable.name.trim().length > 0);
          if (cleaned.length > 0) {
            expect(next.environment).toEqual(cleaned);
            expect(Object.hasOwn(next, "environment")).toBe(true);
          } else {
            expect(Object.hasOwn(next, "environment")).toBe(false);
          }
        }

        if (Object.hasOwn(instance, "config")) {
          expect(next.config).toBe(instance.config);
          expect(Object.hasOwn(next, "config")).toBe(true);
        } else {
          expect(Object.hasOwn(next, "config")).toBe(false);
        }
      }),
      { numRuns: 250 },
    );
  });

  it("∀ atomic update equals sequential composition on the latest state in either order", () => {
    fc.assert(
      fc.property(
        arbitraryInstance,
        arbitraryModels,
        arbitraryEnvironmentPatch,
        (instance, models, environmentPatch) => {
          const environmentOnlyPatch =
            environmentPatch === undefined ? {} : { environment: environmentPatch };
          const atomic = buildProviderRelaySyncInstanceUpdate(instance, {
            customModels: models,
            ...environmentOnlyPatch,
          });
          const modelsThenEnvironment = buildProviderRelaySyncInstanceUpdate(
            buildProviderRelaySyncInstanceUpdate(instance, { customModels: models }),
            environmentOnlyPatch,
          );
          const environmentThenModels = buildProviderRelaySyncInstanceUpdate(
            buildProviderRelaySyncInstanceUpdate(instance, environmentOnlyPatch),
            { customModels: models },
          );

          expect(atomic).toEqual(modelsThenEnvironment);
          expect(atomic).toEqual(environmentThenModels);
        },
      ),
      { numRuns: 250 },
    );
  });
});

describe("deriveProviderModelsForDisplay", () => {
  const liveModel = (
    slug: string,
    isCustom: boolean,
    extra: Partial<ServerProviderModel> = {},
  ): ServerProviderModel => ({ slug, name: slug, isCustom, capabilities: null, ...extra });
  const thinking: ModelCapabilities = {
    optionDescriptors: [{ id: "thinking", label: "Thinking", type: "boolean" }],
  };

  it("keeps a server-prioritized default custom model first and merges local name and window", () => {
    const models = deriveProviderModelsForDisplay({
      liveModels: [
        liveModel("deepseek-flash[1m]", true, { isDefault: true, capabilities: thinking }),
        liveModel("claude-opus-4-6", false),
        liveModel("claude-sonnet-4-5", false),
      ],
      customModels: [
        {
          slug: "deepseek-flash[1m]",
          name: "DeepSeek Flash 1M",
          capabilities: null,
          contextWindow: 1_000_000,
        },
        { slug: "deepseek-v4-pro", name: "deepseek-v4-pro", capabilities: null },
      ],
    });

    expect(models).toEqual([
      {
        slug: "deepseek-flash[1m]",
        name: "DeepSeek Flash 1M",
        isCustom: true,
        isDefault: true,
        capabilities: thinking,
        contextWindow: 1_000_000,
      },
      { slug: "deepseek-v4-pro", name: "deepseek-v4-pro", isCustom: true, capabilities: null },
      liveModel("claude-opus-4-6", false),
      liveModel("claude-sonnet-4-5", false),
    ]);
  });

  it("keeps server-only custom models, leaves built-ins untouched, and appends pending models", () => {
    const models = deriveProviderModelsForDisplay({
      liveModels: [liveModel("claude-opus-4-6", false), liveModel("from-settings", true)],
      customModels: [
        { slug: "claude-opus-4-6", name: "Renamed", capabilities: thinking },
        { slug: "pending", name: "Pending", capabilities: null, contextWindow: 32_000 },
      ],
    });

    expect(models).toEqual([
      liveModel("claude-opus-4-6", false),
      liveModel("from-settings", true),
      {
        slug: "pending",
        name: "Pending",
        isCustom: true,
        capabilities: null,
        contextWindow: 32_000,
      },
    ]);
    expect(
      deriveProviderModelsForDisplay({ liveModels: undefined, customModels: [] }),
    ).toStrictEqual([]);
  });

  const SLUG_POOL = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"] as const;
  const arbitraryLiveModels: fc.Arbitrary<ReadonlyArray<ServerProviderModel>> = fc
    .uniqueArray(fc.constantFrom(...SLUG_POOL), { maxLength: SLUG_POOL.length })
    .chain((slugs) =>
      fc.tuple(
        ...slugs.map((slug) =>
          fc
            .record({
              isCustom: fc.boolean(),
              isDefault: fc.constantFrom<boolean | undefined>(undefined, true, false),
              capabilities: fc.oneof(
                fc.constant<ModelCapabilities | null>(null),
                arbitraryCapabilities,
              ),
            })
            .map(({ isCustom, isDefault, capabilities }) =>
              liveModel(slug, isCustom, {
                capabilities,
                ...(isDefault === undefined ? {} : { isDefault }),
              }),
            ),
        ),
      ),
    );
  const arbitraryLocalModels: fc.Arbitrary<ReadonlyArray<CustomModelWithWindow>> = fc.uniqueArray(
    arbitraryModel.chain((model) =>
      fc.constantFrom(...SLUG_POOL).map((slug) => ({ ...model, slug })),
    ),
    { maxLength: SLUG_POOL.length, selector: (model) => model.slug },
  );

  it("∀ server lists keep server order and isDefault, merge local metadata, and place pending models", () => {
    fc.assert(
      fc.property(arbitraryLiveModels, arbitraryLocalModels, (liveModels, customModels) => {
        const models = deriveProviderModelsForDisplay({ liveModels, customModels });
        const liveSlugs = new Set(liveModels.map((model) => model.slug));
        const localBySlug = new Map(customModels.map((entry) => [entry.slug, entry] as const));
        const pending = customModels.filter((entry) => !liveSlugs.has(entry.slug));

        expect(models.length).toBe(liveModels.length + pending.length);
        expect(
          models.filter((model) => liveSlugs.has(model.slug)).map((model) => model.slug),
        ).toEqual(liveModels.map((model) => model.slug));
        for (const live of liveModels) {
          const shown = models.find((model) => model.slug === live.slug)!;
          const local = localBySlug.get(live.slug);
          expect(shown.isDefault).toBe(live.isDefault);
          expect(shown.isCustom).toBe(live.isCustom);
          if (local === undefined || !live.isCustom) {
            expect(shown).toBe(live);
          } else {
            expect(shown.name).toBe(local.name);
            expect(shown.capabilities).toEqual(local.capabilities ?? live.capabilities);
            expect(shown.contextWindow).toBe(local.contextWindow);
          }
        }

        const pendingSlugs = new Set(pending.map((entry) => entry.slug));
        const pendingIndexes = models.flatMap((model, index) =>
          pendingSlugs.has(model.slug) ? [index] : [],
        );
        expect(models.filter((model) => pendingSlugs.has(model.slug)).map((m) => m.slug)).toEqual(
          pending.map((entry) => entry.slug),
        );
        expect(
          models.filter((model) => pendingSlugs.has(model.slug)).every((model) => model.isCustom),
        ).toBe(true);
        const firstBuiltIn = models.findIndex((model) => !model.isCustom);
        if (liveModels[0]?.isCustom === true && firstBuiltIn >= 0) {
          expect(pendingIndexes.every((index) => index < firstBuiltIn)).toBe(true);
        } else {
          expect(pendingIndexes.every((index) => index >= liveModels.length)).toBe(true);
        }
      }),
      { numRuns: 250 },
    );
  });
});
