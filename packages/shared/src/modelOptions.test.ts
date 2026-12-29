import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  ProjectId,
  type ServerProvider,
} from "@n9tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { pickDefaultProviderInstanceModel, providerModelChoices } from "./modelOptions.ts";
import { validateRoomModelSelection } from "./roomModelDefaults.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const effortOption = {
  id: "effort",
  type: "select" as const,
  label: "Effort",
  options: [
    { id: "low", label: "Low" },
    { id: "high", label: "High" },
  ],
  currentValue: "low",
};
const provider = {
  instanceId: claude,
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude",
  enabled: true,
  installed: true,
  status: "ready",
  availability: "available",
  auth: { status: "authenticated" },
  models: [
    {
      slug: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      isCustom: false,
      capabilities: null,
    },
    {
      slug: "deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash",
      aliases: ["deepseek-flash"],
      isCustom: true,
      isDefault: true,
      capabilities: { optionDescriptors: [effortOption] },
    },
    {
      slug: "gpt-image-1",
      name: "GPT Image 1",
      isCustom: true,
      capabilities: null,
    },
  ],
} as unknown as ServerProvider;

const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    ...DEFAULT_SERVER_SETTINGS.providerInstances,
    [claude]: {
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      config: {},
    },
  },
  providerModelPreferences: {
    ...DEFAULT_SERVER_SETTINGS.providerModelPreferences,
    [claude]: { hiddenModels: ["claude-opus-5-5"], modelOrder: [] },
  },
};

describe("providerModelChoices", () => {
  it("filters hidden, legacy and image models and preserves identity fields", () => {
    const choices = providerModelChoices({
      providers: [provider],
      settings,
    });
    expect(choices.map((choice) => choice.key)).toEqual([`${claude}:deepseek-v4.1-flash`]);
    expect(choices[0]?.label).toBe("Claude · DeepSeek V4.1 Flash (claudeAgent)");
    expect(choices[0]?.aliases).toEqual(["deepseek-flash"]);
    expect(choices[0]?.options).toEqual([effortOption]);
    expect(choices[0]?.capabilities).toEqual({ optionDescriptors: [effortOption] });
  });

  it("merges settings custom models without duplicating n9-harness prefixes", () => {
    const n9 = ProviderInstanceId.make("n9");
    const n9Provider = {
      ...provider,
      instanceId: n9,
      models: [
        {
          slug: "n9-harness/deepseek-flash",
          name: "DeepSeek Flash",
          aliases: ["deepseek-flash"],
          isCustom: true,
          isDefault: true,
          capabilities: null,
        },
        {
          slug: "old-custom",
          name: "Old Custom",
          isCustom: true,
          capabilities: null,
        },
      ],
    } as unknown as ServerProvider;
    const choices = providerModelChoices({
      providers: [n9Provider],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          ...DEFAULT_SERVER_SETTINGS.providerInstances,
          [n9]: {
            driver: ProviderDriverKind.make("n9"),
            enabled: true,
            config: { customModels: ["deepseek-flash"] },
          },
        },
      },
    });
    expect(choices.map((choice) => choice.key)).toEqual([
      "n9:n9-harness/deepseek-flash",
      "n9:old-custom",
    ]);
    expect(choices.find((choice) => choice.key === "n9:n9-harness/deepseek-flash")?.name).toBe(
      "DeepSeek Flash",
    );
  });

  it("uses explicit object custom model names without dropping snapshot custom models", () => {
    const n9 = ProviderInstanceId.make("n9");
    const n9Provider = {
      ...provider,
      instanceId: n9,
      models: [
        {
          slug: "n9-harness/deepseek-flash",
          name: "DeepSeek Flash",
          aliases: ["deepseek-flash"],
          isCustom: true,
          capabilities: null,
        },
        {
          slug: "old-custom",
          name: "Old Custom",
          isCustom: true,
          capabilities: null,
        },
      ],
    } as unknown as ServerProvider;
    const choices = providerModelChoices({
      providers: [n9Provider],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          ...DEFAULT_SERVER_SETTINGS.providerInstances,
          [n9]: {
            driver: ProviderDriverKind.make("n9"),
            enabled: true,
            config: {
              customModels: [
                { slug: "deepseek-flash", name: "Team Flash" },
                { slug: "team-model", name: "Team Model" },
              ],
            },
          },
        },
      },
    });
    expect(choices.map((choice) => choice.key)).toEqual([
      "n9:n9-harness/deepseek-flash",
      "n9:old-custom",
      "n9:team-model",
    ]);
    expect(choices.find((choice) => choice.key === "n9:n9-harness/deepseek-flash")?.name).toBe(
      "Team Flash",
    );
    expect(choices.find((choice) => choice.key === "n9:team-model")?.name).toBe("Team Model");
  });

  it("keeps hidden custom models visible while still hiding hidden built-ins", () => {
    const hiddenCustomSettings = {
      ...settings,
      providerModelPreferences: {
        ...settings.providerModelPreferences,
        [claude]: {
          hiddenModels: ["claude-opus-5-5", "deepseek-v4.1-flash"],
          modelOrder: [],
        },
      },
    };
    expect(
      providerModelChoices({ providers: [provider], settings: hiddenCustomSettings }).map(
        (choice) => choice.key,
      ),
    ).toEqual([`${claude}:deepseek-v4.1-flash`]);
    expect(
      pickDefaultProviderInstanceModel(provider.models, {
        hiddenModels: ["claude-opus-5-5", "deepseek-v4.1-flash"],
        modelOrder: [],
      }),
    ).toBe("deepseek-v4.1-flash");
  });

  it("keeps project-enabled custom instances visible when no project is selected", () => {
    const disabledGlobally = {
      ...settings,
      providerInstances: {
        ...settings.providerInstances,
        [claude]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: false,
          config: {},
        },
      },
      projectSettingsOverrides: {
        [ProjectId.make("proj-enabled")]: {
          providerInstances: { [claude]: { enabled: true } },
        },
      },
    };
    const choices = providerModelChoices({
      providers: [provider],
      settings: disabledGlobally,
    });
    expect(choices.map((choice) => choice.key)).toEqual([`${claude}:deepseek-v4.1-flash`]);
  });
});

describe("pickDefaultProviderInstanceModel", () => {
  it("prefers a custom declared default over hidden built-ins", () => {
    expect(
      pickDefaultProviderInstanceModel(provider.models, {
        hiddenModels: ["claude-opus-5-5"],
        modelOrder: [],
      }),
    ).toBe("deepseek-v4.1-flash");
  });

  it("does not fall back to a hidden built-in when every model is hidden", () => {
    const builtInsOnly = {
      ...provider,
      models: provider.models.filter((model) => model.isCustom !== true),
    } as unknown as ServerProvider;
    expect(
      pickDefaultProviderInstanceModel(builtInsOnly.models, {
        hiddenModels: ["claude-opus-5-5"],
        modelOrder: [],
      }),
    ).toBeUndefined();
  });
});

describe("validateRoomModelSelection", () => {
  it("normalizes aliases and keeps options", () => {
    const check = validateRoomModelSelection({
      selection: {
        instanceId: claude,
        model: "deepseek-flash",
        options: [{ id: "effort", value: "high" }],
      },
      settings,
      providers: [provider],
      projectId: null,
      allowProjectEnabled: true,
    });
    expect(check.ok).toBe(true);
    expect(check.normalizedSelection).toEqual({
      instanceId: claude,
      model: "deepseek-v4.1-flash",
      options: [{ id: "effort", value: "high" }],
    });
  });

  it("fails closed for missing and unknown models with instance and model in the message", () => {
    const disabled = {
      ...settings,
      providerInstances: {
        ...settings.providerInstances,
        [claude]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: false,
          config: {},
        },
      },
    };
    const disabledCheck = validateRoomModelSelection({
      selection: { instanceId: claude, model: "deepseek-flash" },
      settings: disabled,
      providers: [provider],
      projectId: null,
      allowProjectEnabled: true,
    });
    expect(disabledCheck.ok).toBe(false);
    expect(disabledCheck.issue?.message).toContain(String(claude));
    expect(disabledCheck.issue?.message).toContain("deepseek-flash");

    const unknownCheck = validateRoomModelSelection({
      selection: { instanceId: claude, model: "missing-model" },
      settings,
      providers: [provider],
      projectId: ProjectId.make("proj-test"),
    });
    expect(unknownCheck.ok).toBe(false);
    expect(unknownCheck.issue?.message).toContain(String(claude));
    expect(unknownCheck.issue?.message).toContain("missing-model");

    const emptyProvider = { ...provider, models: [] } as unknown as ServerProvider;
    const emptyCheck = validateRoomModelSelection({
      selection: { instanceId: claude, model: "deepseek-flash" },
      settings,
      providers: [emptyProvider],
      projectId: null,
      allowProjectEnabled: true,
    });
    expect(emptyCheck.ok).toBe(false);
  });

  it("returns stable issue codes for each rejection branch", () => {
    const base = {
      settings,
      providers: [provider],
      projectId: null,
      allowProjectEnabled: true,
    };
    const check = (selection: Parameters<typeof validateRoomModelSelection>[0]["selection"]) =>
      validateRoomModelSelection({ ...base, selection });
    expect(check(null).issue?.code).toBe("default_model_missing");
    const disabled = {
      ...settings,
      providerInstances: {
        ...settings.providerInstances,
        [claude]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: false,
          config: {},
        },
      },
    };
    expect(
      validateRoomModelSelection({
        ...base,
        settings: disabled,
        selection: { instanceId: claude, model: "deepseek-flash" },
      }).issue?.code,
    ).toBe("provider_disabled");
    const missingInstance = ProviderInstanceId.make("missing-instance");
    expect(
      validateRoomModelSelection({
        ...base,
        settings: {
          ...settings,
          providerInstances: {
            ...settings.providerInstances,
            [missingInstance]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: {},
            },
          },
        },
        selection: { instanceId: missingInstance, model: "any-model" },
      }).issue?.code,
    ).toBe("provider_unavailable");
    expect(
      validateRoomModelSelection({
        ...base,
        selection: { instanceId: claude, model: "missing-model" },
      }).issue?.code,
    ).toBe("model_unavailable");
    expect(
      validateRoomModelSelection({
        ...base,
        selection: { instanceId: claude, model: "gpt-image-1" },
      }).issue?.code,
    ).toBe("model_unavailable");
    expect(
      validateRoomModelSelection({
        ...base,
        selection: {
          instanceId: claude,
          model: "deepseek-flash",
          options: [{ id: "effort", value: "turbo" }],
        },
      }).issue?.code,
    ).toBe("invalid_model_options");
  });

  it("uses explicit model capability instead of slug tokens for catalog switches", () => {
    const acp = ProviderInstanceId.make("acpRegistry");
    const acpSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        ...DEFAULT_SERVER_SETTINGS.providerInstances,
        [acp]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          config: {},
        },
      },
    };
    const catalogProvider = {
      ...provider,
      instanceId: acp,
      driver: ProviderDriverKind.make("acpRegistry"),
      models: [
        {
          slug: "catalog-target",
          name: "Catalog Target",
          isCustom: false,
          isLegacy: true,
          capabilities: {
            optionDescriptors: [
              {
                id: "catalog",
                label: "Catalog",
                type: "select",
                options: [
                  { id: "first", label: "First" },
                  { id: "second", label: "Second" },
                ],
                currentValue: "first",
              },
            ],
          },
        },
      ],
    } as unknown as ServerProvider;
    expect(
      validateRoomModelSelection({
        selection: {
          instanceId: acp,
          model: "unlisted-target",
          options: [{ id: "catalog", value: "second" }],
        },
        settings: acpSettings,
        providers: [catalogProvider],
        projectId: null,
        allowProjectEnabled: true,
      }).ok,
    ).toBe(false);
    const nonTextCatalogProvider = {
      ...catalogProvider,
      models: catalogProvider.models.map((model) => ({
        ...model,
        isLegacy: false,
        supportsTextGeneration: false,
      })),
    } as unknown as ServerProvider;
    expect(
      validateRoomModelSelection({
        selection: {
          instanceId: acp,
          model: "unlisted-target",
          options: [{ id: "catalog", value: "second" }],
        },
        settings: acpSettings,
        providers: [nonTextCatalogProvider],
        projectId: null,
        allowProjectEnabled: true,
      }).ok,
    ).toBe(false);
  });

  it("rejects an image-only unlisted target model behind an ACP option switch", () => {
    const acp = ProviderInstanceId.make("acpRegistry");
    const acpSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        ...DEFAULT_SERVER_SETTINGS.providerInstances,
        [acp]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          config: {},
        },
      },
    };
    const catalogProvider = {
      ...provider,
      instanceId: acp,
      driver: ProviderDriverKind.make("acpRegistry"),
      models: [
        {
          slug: "catalog-target",
          name: "Catalog Target",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "catalog",
                label: "Catalog",
                type: "select",
                options: [
                  { id: "first", label: "First" },
                  { id: "second", label: "Second" },
                ],
                currentValue: "first",
              },
            ],
          },
        },
      ],
    } as unknown as ServerProvider;
    const check = validateRoomModelSelection({
      selection: {
        instanceId: acp,
        model: "gpt-image-1",
        options: [{ id: "catalog", value: "second" }],
      },
      settings: acpSettings,
      providers: [catalogProvider],
      projectId: null,
      allowProjectEnabled: true,
    });
    expect(check.ok).toBe(false);
    expect(check.issue?.code).toBe("model_unavailable");
  });

  it("honors explicit text capability boundaries and rejects empty static catalogs", () => {
    const withCapability = (supportsTextGeneration: boolean | undefined, slug: string) =>
      ({
        ...provider,
        models: [
          {
            slug,
            name: slug,
            isCustom: false,
            ...(supportsTextGeneration === undefined ? {} : { supportsTextGeneration }),
            capabilities: null,
          },
        ],
      }) as unknown as ServerProvider;
    const validate = (model: string, supportsTextGeneration?: boolean) =>
      validateRoomModelSelection({
        selection: { instanceId: claude, model },
        settings,
        providers: [withCapability(supportsTextGeneration, model)],
        projectId: null,
        allowProjectEnabled: true,
      });
    expect(validate("gemini-audio-video").ok).toBe(true);
    expect(validate("gpt-image-1", true).ok).toBe(true);
    expect(validate("deepseek-chat", false).ok).toBe(false);
    const emptyStatic = validateRoomModelSelection({
      selection: { instanceId: claude, model: "deepseek-chat" },
      settings,
      providers: [{ ...provider, models: [] } as unknown as ServerProvider],
      projectId: null,
      allowProjectEnabled: true,
    });
    expect(emptyStatic.ok).toBe(false);
    expect(emptyStatic.issue?.code).toBe("model_unavailable");
  });

  it("accepts an empty runtime catalog snapshot for a runtime-catalog driver", () => {
    const codex = ProviderInstanceId.make("codex");
    const codexProvider = {
      ...provider,
      instanceId: codex,
      driver: ProviderDriverKind.make("codex"),
      models: [],
    } as unknown as ServerProvider;
    const codexSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        ...DEFAULT_SERVER_SETTINGS.providerInstances,
        [codex]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          config: {},
        },
      },
    };
    const check = validateRoomModelSelection({
      selection: { instanceId: codex, model: "temporary-model" },
      settings: codexSettings,
      providers: [codexProvider],
      projectId: null,
      allowProjectEnabled: true,
    });
    expect(check.ok).toBe(true);
    expect(check.normalizedSelection).toEqual({
      instanceId: codex,
      model: "temporary-model",
    });
  });
});
