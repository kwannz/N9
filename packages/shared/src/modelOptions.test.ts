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
    expect(choices.map((choice) => choice.key)).toEqual(["n9:n9-harness/deepseek-flash"]);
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
});
