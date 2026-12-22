// 职责：用示例与 fast-check 属性测试固化创建向导（可见性、预设、配置与环境组装）的纯逻辑不变量。
// 边界：只测 AddProviderInstanceDialog.logic 与 providerRelay.logic 的纯函数，不挂载 React、不触网。
// 不变量：n9 首屏不因 Labs 开关隐藏；预设与模型归一化幂等；claudeAgent 预设不改写 autoCompactWindow；空中转输入不污染实例结构。
import {
  BERSERK_GATEWAY_ORIGIN,
  ProviderDriverKind,
  type CustomModelSetting,
  type DiscoveredRelayModel,
  type ManagedPolicySummary,
  type ModelCapabilities,
  type ProviderInstanceEnvironmentVariable,
} from "@n9tools/contracts";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  applyRelayPresetBaseUrl,
  applyRelayStationPreset,
  buildCreateProviderInstanceConfig,
  buildCreateProviderInstanceEnvironment,
  filterAddProviderDriverOptions,
  relayLabelFromBaseUrl,
  relayRuntimeForDriver,
  resetRelaySelectionForPresetSwitch,
  resolveAddProviderDriverSelection,
  shouldEnableN9HarnessOnCreate,
  suggestRelayLabelFromBaseUrl,
  suggestRelayPresetInstanceLabel,
} from "./AddProviderInstanceDialog.logic";
import {
  CLAUDE_MANAGED_RELAY_ENVIRONMENT_NAMES,
  RELAY_STATION_PRESETS,
  applyCliRelayEnvironment,
  mergeCustomRelayModels,
  readCliRelayEnvironment,
  relayPresetBaseUrl,
} from "./providerRelay.logic";

const codex = ProviderDriverKind.make("codex");
const claudeAgent = ProviderDriverKind.make("claudeAgent");
const n9 = ProviderDriverKind.make("n9");
const acpRegistry = ProviderDriverKind.make("acpRegistry");
const pi = ProviderDriverKind.make("pi");

const policyAllowing = (
  allowedDrivers: ReadonlyArray<ProviderDriverKind>,
): ManagedPolicySummary => ({
  organization: "Example Corp",
  lockedSettings: [],
  limits: {
    providers: {
      allowedDrivers: [...allowedDrivers] as [ProviderDriverKind, ...ProviderDriverKind[]],
    },
  },
});

const arbitraryBooleanOrUndefined = fc.oneof(
  fc.boolean(),
  fc.constant<boolean | undefined>(undefined),
);

describe("filterAddProviderDriverOptions", () => {
  it("keeps n9 on the first step without checking the Labs switch and hides only acpRegistry", () => {
    const options = [codex, claudeAgent, n9, acpRegistry, pi].map((driverKind) => ({
      driverKind,
      featured: driverKind !== pi,
    }));

    expect(
      filterAddProviderDriverOptions(options, undefined).map((option) => option.driverKind),
    ).toEqual([codex, claudeAgent, n9, pi]);
    expect(
      filterAddProviderDriverOptions(options, policyAllowing([codex, n9])).map(
        (option) => option.driverKind,
      ),
    ).toEqual([codex, n9]);
    expect(
      filterAddProviderDriverOptions(options, policyAllowing([n9])).some(
        (option) => option.driverKind === n9,
      ),
    ).toBe(true);
  });

  it("matches the policy allowlist while filtering acpRegistry for any option order", () => {
    const pool = [codex, claudeAgent, n9, acpRegistry, pi];
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.constantFrom(...pool), { minLength: 1, maxLength: pool.length }),
        fc.array(fc.constantFrom(...pool), { maxLength: pool.length }),
        (allowed, orderedPool) => {
          const options = orderedPool.map((driverKind) => ({
            driverKind,
            featured: driverKind !== pi,
          }));
          const filtered = filterAddProviderDriverOptions(options, policyAllowing(allowed));

          expect(filtered).toEqual(
            options.filter(
              (option) => option.driverKind !== acpRegistry && allowed.includes(option.driverKind),
            ),
          );
          if (allowed.includes(n9)) {
            expect(filtered.some((option) => option.driverKind === n9)).toBe(
              orderedPool.includes(n9),
            );
          }
        },
      ),
      { numRuns: 250 },
    );
  });
});

describe("resolveAddProviderDriverSelection", () => {
  const options = [
    { driverKind: codex, featured: true },
    { driverKind: claudeAgent, featured: true },
    { driverKind: n9, featured: false },
    { driverKind: acpRegistry, featured: false },
    { driverKind: pi, featured: false },
  ];

  it("keeps an allowed selection and falls back to the first allowed featured driver", () => {
    expect(resolveAddProviderDriverSelection(options, undefined, claudeAgent)).toBe(claudeAgent);
    expect(resolveAddProviderDriverSelection(options, policyAllowing([n9]), codex)).toBe(n9);
    expect(resolveAddProviderDriverSelection(options, policyAllowing([]), codex)).toBeNull();
    expect(resolveAddProviderDriverSelection(options, policyAllowing([acpRegistry]), codex)).toBe(
      acpRegistry,
    );
    expect(
      resolveAddProviderDriverSelection(options, policyAllowing([acpRegistry]), acpRegistry),
    ).toBe(acpRegistry);
  });

  it("∀ policy/current selection never resolves to a disallowed driver or disabled codex", () => {
    const pool = [codex, claudeAgent, n9, acpRegistry, pi];
    const currentOptions = [...pool, null] as const;
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.constantFrom(...pool), { maxLength: pool.length }),
        fc.constantFrom(...currentOptions),
        (allowed, current) => {
          const policy = policyAllowing(allowed);
          const resolved = resolveAddProviderDriverSelection(options, policy, current);
          const filtered = filterAddProviderDriverOptions(options, policy);
          if (filtered.length === 0 && !allowed.includes(acpRegistry)) {
            expect(resolved).toBeNull();
            return;
          }
          expect(resolved).not.toBeNull();
          if (resolved !== null) {
            expect(allowed.includes(resolved)).toBe(true);
            expect(
              resolved === acpRegistry || filtered.some((o) => o.driverKind === resolved),
            ).toBe(true);
            if (current !== null && allowed.includes(current)) {
              const currentUsable =
                current === acpRegistry || filtered.some((o) => o.driverKind === current);
              if (currentUsable) expect(resolved).toBe(current);
            }
          }
        },
      ),
      { numRuns: 250 },
    );
  });
});

describe("shouldEnableN9HarnessOnCreate", () => {
  it("is true only for a new n9 instance while the Labs switch is not already on", () => {
    expect(shouldEnableN9HarnessOnCreate(n9, false)).toBe(true);
    expect(shouldEnableN9HarnessOnCreate(n9, undefined)).toBe(true);
    expect(shouldEnableN9HarnessOnCreate(n9, true)).toBe(false);
    expect(shouldEnableN9HarnessOnCreate(codex, false)).toBe(false);

    fc.assert(
      fc.property(
        fc.constantFrom(codex, claudeAgent, n9, acpRegistry, pi),
        arbitraryBooleanOrUndefined,
        (driver, enabled) => {
          expect(shouldEnableN9HarnessOnCreate(driver, enabled)).toBe(
            driver === n9 && enabled !== true,
          );
        },
      ),
      { numRuns: 250 },
    );
  });
});

const PRESET_DEFAULT_BASE_URLS: ReadonlySet<string> = new Set(
  RELAY_STATION_PRESETS.flatMap((preset) =>
    preset.defaultBaseUrl === null ? [] : [preset.defaultBaseUrl],
  ),
);

describe("RELAY_STATION_PRESETS application", () => {
  it("sets pi, protocol and endpoint while preserving unrelated config fields", () => {
    for (const preset of RELAY_STATION_PRESETS) {
      const existing = {
        apiKey: "sk-existing",
        customModels: ["existing-model"],
        binaryPath: "/usr/local/bin/pi",
        baseUrl: "https://old.example.com/v1",
      };
      const next = applyRelayStationPreset(existing, preset);

      expect(next.binaryPath).toBe("pi");
      expect(next.protocol).toBe(preset.protocol);
      expect(next.apiKey).toBe("sk-existing");
      expect(next.customModels).toEqual(["existing-model"]);
      if (preset.defaultBaseUrl !== null) {
        expect(next.baseUrl).toBe(preset.defaultBaseUrl);
      } else {
        expect(next.baseUrl).toBe("https://old.example.com/v1");
      }
      expect(applyRelayStationPreset(next, preset)).toEqual(next);
    }
  });

  it("clears a previous preset official endpoint when switching to a custom preset", () => {
    const presetWithEndpoint = RELAY_STATION_PRESETS.find(
      (preset) => preset.defaultBaseUrl !== null,
    );
    const customPreset = RELAY_STATION_PRESETS.find((preset) => preset.defaultBaseUrl === null);
    expect(presetWithEndpoint?.defaultBaseUrl).toBeDefined();
    expect(customPreset).toBeDefined();
    const officialUrl = presetWithEndpoint?.defaultBaseUrl ?? "";

    const next = applyRelayStationPreset({ baseUrl: ` ${officialUrl} ` }, customPreset!);
    expect(Object.hasOwn(next, "baseUrl")).toBe(false);
  });

  it("normalizes any preset/config combination idempotently and drops blank or old preset base URLs", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...RELAY_STATION_PRESETS),
        fc.dictionary(
          fc.constantFrom("baseUrl", "apiKey", "customModels", "protocol", "binaryPath"),
          fc.oneof(
            fc.string(),
            fc.constantFrom(...RELAY_STATION_PRESETS.map((preset) => preset.defaultBaseUrl)),
            fc.boolean(),
            fc.constant(null),
          ),
        ),
        (preset, existing) => {
          const next = applyRelayStationPreset(existing, preset);

          expect(next.binaryPath).toBe("pi");
          expect(next.protocol).toBe(preset.protocol);
          if (preset.defaultBaseUrl !== null) {
            expect(next.baseUrl).toBe(preset.defaultBaseUrl);
          } else if (
            typeof existing.baseUrl === "string" &&
            (existing.baseUrl.trim().length === 0 ||
              PRESET_DEFAULT_BASE_URLS.has(existing.baseUrl.trim()))
          ) {
            expect(Object.hasOwn(next, "baseUrl")).toBe(false);
          } else if (Object.hasOwn(existing, "baseUrl")) {
            expect(next.baseUrl).toBe(existing.baseUrl);
          }
          for (const key of ["apiKey", "customModels"] as const) {
            if (Object.hasOwn(existing, key)) expect(next[key]).toEqual(existing[key]);
          }
          expect(applyRelayStationPreset(next, preset)).toEqual(next);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("never leaks a previous preset endpoint and keeps user custom URLs across preset switches", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...RELAY_STATION_PRESETS),
        fc.constantFrom(...RELAY_STATION_PRESETS),
        fc.stringMatching(/^https:\/\/custom-[a-z0-9]{1,12}\.example\.com\/v1$/),
        (firstPreset, secondPreset, customUrl) => {
          const switched = applyRelayStationPreset(
            applyRelayStationPreset({}, firstPreset),
            secondPreset,
          );

          expect(switched.binaryPath).toBe("pi");
          expect(switched.protocol).toBe(secondPreset.protocol);
          if (secondPreset.defaultBaseUrl !== null) {
            expect(switched.baseUrl).toBe(secondPreset.defaultBaseUrl);
          } else {
            expect(Object.hasOwn(switched, "baseUrl")).toBe(false);
          }

          const withCustomUrl = applyRelayStationPreset({ baseUrl: customUrl }, secondPreset);
          if (secondPreset.defaultBaseUrl !== null) {
            expect(withCustomUrl.baseUrl).toBe(secondPreset.defaultBaseUrl);
          } else {
            expect(withCustomUrl.baseUrl).toBe(customUrl);
          }
        },
      ),
      { numRuns: 250 },
    );
  });

  it("suggests a preset name only when the label was not customized", () => {
    for (const preset of RELAY_STATION_PRESETS) {
      expect(suggestRelayPresetInstanceLabel("", "N9 Harness", preset)).toBe(preset.displayName);
      expect(suggestRelayPresetInstanceLabel("   ", "N9 Harness", preset)).toBe(preset.displayName);
      expect(suggestRelayPresetInstanceLabel("N9 Harness", "N9 Harness", preset)).toBe(
        preset.displayName,
      );
      expect(suggestRelayPresetInstanceLabel("My Work Relay", "N9 Harness", preset)).toBe(
        "My Work Relay",
      );
    }

    fc.assert(
      fc.property(
        fc.constantFrom(...RELAY_STATION_PRESETS),
        fc.constantFrom(...RELAY_STATION_PRESETS),
        (preset, previousPreset) => {
          expect(
            suggestRelayPresetInstanceLabel(previousPreset.displayName, "N9 Harness", preset),
          ).toBe(preset.displayName);
          expect(suggestRelayPresetInstanceLabel("My Work Relay", "N9 Harness", preset)).toBe(
            "My Work Relay",
          );
        },
      ),
      { numRuns: 250 },
    );
  });
});

describe("resetRelaySelectionForPresetSwitch", () => {
  it("clears selected models and manual draft for the switched driver only", () => {
    expect(
      resetRelaySelectionForPresetSwitch(
        {
          selectedModelsByDriver: {
            n9: ["gpt-4o", "manual-a"],
            claudeAgent: ["claude-sonnet"],
          },
          relayDraftByDriver: { n9: "manual-a, manual-b", claudeAgent: "claude-draft" },
        },
        "n9",
      ),
    ).toEqual({
      selectedModelsByDriver: { n9: [], claudeAgent: ["claude-sonnet"] },
      relayDraftByDriver: { n9: "", claudeAgent: "claude-draft" },
    });
  });

  it("never keeps selected models or manual drafts from a previous preset across switches", () => {
    const modelId = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,15}$/);
    fc.assert(
      fc.property(
        fc.constantFrom(...RELAY_STATION_PRESETS),
        fc.constantFrom(...RELAY_STATION_PRESETS),
        fc.array(modelId, { maxLength: 8 }),
        fc.string(),
        fc.dictionary(fc.constantFrom("codex", "claudeAgent"), fc.array(modelId, { maxLength: 4 })),
        (firstPreset, secondPreset, selectedModels, manualDraft, otherSelections) => {
          const configAfterSwitch = applyRelayStationPreset(
            applyRelayStationPreset({}, firstPreset),
            secondPreset,
          );
          const afterSwitch = resetRelaySelectionForPresetSwitch(
            {
              selectedModelsByDriver: { ...otherSelections, n9: selectedModels },
              relayDraftByDriver: { n9: manualDraft, codex: manualDraft },
            },
            "n9",
          );

          expect(configAfterSwitch.protocol).toBe(secondPreset.protocol);
          if (secondPreset.defaultBaseUrl !== null) {
            expect(configAfterSwitch.baseUrl).toBe(secondPreset.defaultBaseUrl);
          }
          expect(afterSwitch.selectedModelsByDriver.n9).toEqual([]);
          expect(afterSwitch.relayDraftByDriver.n9).toBe("");
          for (const [otherDriver, models] of Object.entries(otherSelections)) {
            expect(afterSwitch.selectedModelsByDriver[otherDriver]).toEqual(models);
          }
          expect(afterSwitch.relayDraftByDriver.codex).toBe(manualDraft);
        },
      ),
      { numRuns: 250 },
    );
  });
});

describe("quick third-party preset switching across claudeAgent and n9", () => {
  const presetById = (id: (typeof RELAY_STATION_PRESETS)[number]["id"]) => {
    const preset = RELAY_STATION_PRESETS.find((candidate) => candidate.id === id);
    expect(preset).toBeDefined();
    return preset!;
  };
  const claudePresetUrls = new Set<string>(
    RELAY_STATION_PRESETS.flatMap((preset) =>
      preset.claudeBaseUrl === null ? [] : [preset.claudeBaseUrl],
    ),
  );
  const n9PresetUrls = new Set<string>(
    RELAY_STATION_PRESETS.flatMap((preset) =>
      preset.defaultBaseUrl === null ? [] : [preset.defaultBaseUrl],
    ),
  );

  it("keeps claudeAgent config untouched and leaves N9 protocol/endpoint to n9 runtime", () => {
    const deepseek = presetById("deepseek");
    const claudeConfig = applyRelayStationPreset(
      { launchArgs: "--chrome", autoCompactWindow: "300000" },
      deepseek,
      "claudeAgent",
    );
    expect(claudeConfig).toEqual({
      launchArgs: "--chrome",
      autoCompactWindow: "300000",
    });
    const switchedAway = applyRelayStationPreset(
      claudeConfig,
      presetById("openrouter"),
      "claudeAgent",
    );
    expect(switchedAway).toEqual({ launchArgs: "--chrome", autoCompactWindow: "300000" });
    expect(
      applyRelayStationPreset(
        { autoCompactWindow: "300000" },
        presetById("openrouter"),
        "claudeAgent",
      ),
    ).toEqual({ autoCompactWindow: "300000" });
    expect(applyRelayStationPreset({}, deepseek, "claudeAgent")).toEqual({});

    expect(applyRelayStationPreset({}, deepseek, "n9")).toEqual({
      binaryPath: "pi",
      protocol: "openai-chat",
      baseUrl: "https://api.deepseek.com",
    });
    expect(applyRelayStationPreset({}, deepseek)).toEqual(
      applyRelayStationPreset({}, deepseek, "n9"),
    );
  });

  it("prefills official endpoints and clears only previous preset endpoints", () => {
    const deepseek = presetById("deepseek");
    const newapi = presetById("newapi-openai");
    expect(applyRelayPresetBaseUrl("", deepseek, "claudeAgent")).toBe(
      "https://api.deepseek.com/anthropic",
    );
    expect(
      applyRelayPresetBaseUrl("https://api.deepseek.com/anthropic", newapi, "claudeAgent"),
    ).toBe("");
    expect(
      applyRelayPresetBaseUrl("https://custom.example.com/anthropic", newapi, "claudeAgent"),
    ).toBe("https://custom.example.com/anthropic");
    expect(applyRelayPresetBaseUrl("", deepseek, "n9")).toBe("https://api.deepseek.com");
    expect(applyRelayPresetBaseUrl("https://api.deepseek.com", newapi, "n9")).toBe("");
    const berserk = presetById("berserk");
    expect(applyRelayPresetBaseUrl("", berserk, "claudeAgent")).toBe(BERSERK_GATEWAY_ORIGIN);
    expect(applyRelayPresetBaseUrl("", berserk, "n9")).toBe(`${BERSERK_GATEWAY_ORIGIN}/v1`);
    expect(applyRelayPresetBaseUrl("https://ai.noexp.net", newapi, "claudeAgent")).toBe("");
  });

  it("derives auto display names from hostname only while the label is untouched", () => {
    expect(relayLabelFromBaseUrl("https://api.deepseek.com/anthropic")).toBe("DeepSeek");
    expect(relayLabelFromBaseUrl("https://openrouter.ai/api")).toBe("OpenRouter");
    expect(relayLabelFromBaseUrl("https://api.siliconflow.cn/anthropic")).toBe("SiliconFlow");
    expect(relayLabelFromBaseUrl("https://ai.noexp.net/v1")).toBe("NOEXP");
    expect(relayLabelFromBaseUrl(`${BERSERK_GATEWAY_ORIGIN}/v1`)).toBe("Berserk");
    expect(relayLabelFromBaseUrl("https://api.berserkapi.com/v1")).toBe("Berserk");
    expect(relayLabelFromBaseUrl("https://my-relay.example.com")).toBe("my-relay.example.com");
    expect(relayLabelFromBaseUrl("not a url")).toBeNull();
    expect(
      suggestRelayLabelFromBaseUrl("Claude", "Claude", "https://api.deepseek.com/anthropic"),
    ).toBe("DeepSeek");
    expect(suggestRelayLabelFromBaseUrl("DeepSeek", "Claude", "https://my-relay.example.com")).toBe(
      "my-relay.example.com",
    );
    expect(
      suggestRelayLabelFromBaseUrl("My Work Relay", "Claude", "https://api.deepseek.com/anthropic"),
    ).toBe("My Work Relay");
    expect(relayRuntimeForDriver(claudeAgent)).toBe("claudeAgent");
    expect(relayRuntimeForDriver(n9)).toBe("n9");
    expect(relayRuntimeForDriver(codex)).toBeNull();
  });

  it("∀ preset switches across both runtimes never leak a previous preset endpoint and stay idempotent", () => {
    const customClaudeUrl = "https://custom-relay.example.com/anthropic";
    const customN9Url = "https://custom-relay.example.com/v1";
    fc.assert(
      fc.property(
        fc.constantFrom(...RELAY_STATION_PRESETS),
        fc.constantFrom(...RELAY_STATION_PRESETS),
        fc.constantFrom("claudeAgent", "n9" as const),
        (firstPreset, secondPreset, runtime) => {
          const customUrl = runtime === "claudeAgent" ? customClaudeUrl : customN9Url;
          const presetUrls = runtime === "claudeAgent" ? claudePresetUrls : n9PresetUrls;
          const firstUrl = relayPresetBaseUrl(firstPreset, runtime);
          const secondUrl = relayPresetBaseUrl(secondPreset, runtime);

          const switched = applyRelayPresetBaseUrl(firstUrl ?? "", secondPreset, runtime);
          if (secondUrl !== null) {
            expect(switched).toBe(secondUrl);
          } else {
            expect(switched).toBe("");
          }

          expect(applyRelayPresetBaseUrl(customUrl, secondPreset, runtime)).toBe(
            secondUrl ?? customUrl,
          );

          const configWithPreset = applyRelayStationPreset({}, firstPreset, runtime);
          const configAfter = applyRelayStationPreset(configWithPreset, secondPreset, runtime);
          expect(applyRelayStationPreset(configAfter, secondPreset, runtime)).toEqual(configAfter);
          if (runtime === "n9") {
            expect(configAfter.binaryPath).toBe("pi");
            expect(configAfter.protocol).toBe(secondPreset.protocol);
            if (secondUrl !== null) expect(configAfter.baseUrl).toBe(secondUrl);
          } else {
            expect(configAfter).toEqual({});
            expect(Object.hasOwn(configAfter, "autoCompactWindow")).toBe(false);
          }
          if (!presetUrls.has(customUrl)) {
            expect(applyRelayPresetBaseUrl(customUrl, secondPreset, runtime)).not.toBe("");
          }
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ existingConfig and preset, claudeAgent preset never writes or mutates autoCompactWindow", () => {
    fc.assert(
      fc.property(
        fc.dictionary(
          fc.constantFrom(
            "autoCompactWindow",
            "launchArgs",
            "protocol",
            "baseUrl",
            "binaryPath",
            "customModels",
            "apiKey",
          ),
          fc.oneof(
            fc.string({ maxLength: 16 }),
            fc.constantFrom("786432", "300000", " 786432 "),
            fc.boolean(),
            fc.constant(null),
          ),
        ),
        fc.constantFrom(...RELAY_STATION_PRESETS),
        (existingConfig, preset) => {
          const snapshot = { ...existingConfig };
          const next = applyRelayStationPreset(existingConfig, preset, "claudeAgent");

          expect(existingConfig).toEqual(snapshot);
          expect(next).toEqual(snapshot);
          expect(next).not.toBe(existingConfig);
          if (Object.hasOwn(snapshot, "autoCompactWindow")) {
            expect(next.autoCompactWindow).toBe(snapshot.autoCompactWindow);
          } else {
            expect(Object.hasOwn(next, "autoCompactWindow")).toBe(false);
          }
          expect(applyRelayStationPreset(next, preset, "claudeAgent")).toEqual(next);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ explicit user autoCompactWindow, buildCreateProviderInstanceEnvironment still writes it", () => {
    const arbitraryBaseUrl = fc.constantFrom(
      "https://api.deepseek.com/anthropic",
      "https://relay.example.com/anthropic",
    );
    const arbitraryWindow = fc.stringMatching(/^[1-9][0-9]{2,6}$/);
    const arbitraryApiKey = fc.constantFrom("", "sk-live");

    fc.assert(
      fc.property(arbitraryBaseUrl, arbitraryWindow, arbitraryApiKey, (baseUrl, window, apiKey) => {
        const environment = buildCreateProviderInstanceEnvironment(
          claudeAgent,
          undefined,
          baseUrl,
          apiKey,
          { autoCompactWindow: ` ${window} ` },
        );
        expect(
          environment.find((variable) => variable.name === "CLAUDE_CODE_AUTO_COMPACT_WINDOW"),
        ).toEqual({
          name: "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
          value: window,
          sensitive: false,
        });
      }),
      { numRuns: 250 },
    );
  });

  it("∀ non-DeepSeek switch clears the DeepSeek default compact window", () => {
    const arbitraryNonDeepSeekUrl = fc.constantFrom(
      "https://relay.example.com/anthropic",
      "https://openrouter.ai/api",
      "https://api.deepseek.com.evil.example/anthropic",
    );
    const arbitraryApiKey = fc.constantFrom("", "sk-live");
    const arbitraryModels: fc.Arbitrary<ReadonlyArray<string> | undefined> = fc.oneof(
      fc.constant(undefined),
      fc.array(fc.constantFrom("deepseek-flash", "deepseek-flash[1m]"), { maxLength: 3 }),
    );

    fc.assert(
      fc.property(
        arbitraryNonDeepSeekUrl,
        arbitraryApiKey,
        arbitraryModels,
        (relayUrl, apiKey, models) => {
          const deepseekEnvironment = buildCreateProviderInstanceEnvironment(
            claudeAgent,
            [{ name: "HTTP_PROXY", value: "http://proxy.local:8080", sensitive: false }],
            "https://api.deepseek.com/anthropic",
            apiKey,
            models === undefined ? undefined : { models },
          );
          expect(deepseekEnvironment).toContainEqual({
            name: "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
            value: "786432",
            sensitive: false,
          });

          const switched = applyCliRelayEnvironment(claudeAgent, deepseekEnvironment, {
            baseUrl: relayUrl,
            apiKey: "",
            keepExistingSecret: true,
          });
          expect(
            switched.some((variable) => variable.name === "CLAUDE_CODE_AUTO_COMPACT_WINDOW"),
          ).toBe(false);
          expect(
            switched.some(
              (variable) => variable.name === "ANTHROPIC_BASE_URL" && variable.value === relayUrl,
            ),
          ).toBe(true);
          expect(switched).toContainEqual({
            name: "HTTP_PROXY",
            value: "http://proxy.local:8080",
            sensitive: false,
          });
        },
      ),
      { numRuns: 250 },
    );
  });
});

describe("single-step quick relay config and environment", () => {
  it("builds the DeepSeek Claude Code instance in one step with models metadata and 11 env vars", () => {
    const selectedModels = [" deepseek-flash[1m] ", "deepseek-flash", "deepseek-v4-pro"];
    const config = buildCreateProviderInstanceConfig(
      claudeAgent,
      { autoCompactWindow: "786432" },
      selectedModels,
      {
        discoveredMetadataById: {
          "deepseek-flash[1m]": { id: "deepseek-flash[1m]", contextWindow: 1_000_000 },
        },
      },
    );
    expect(config).toEqual({
      autoCompactWindow: "786432",
      customModels: [
        { slug: "deepseek-flash[1m]", contextWindow: 1_000_000 },
        "deepseek-flash",
        "deepseek-v4-pro",
      ],
    });

    const environment = buildCreateProviderInstanceEnvironment(
      claudeAgent,
      undefined,
      "https://api.deepseek.com/anthropic",
      " sk-deepseek ",
      { models: selectedModels },
    );
    expect(environment).toStrictEqual([
      { name: "ANTHROPIC_BASE_URL", value: "https://api.deepseek.com/anthropic", sensitive: false },
      { name: "ANTHROPIC_AUTH_TOKEN", value: "sk-deepseek", sensitive: true },
      { name: "ANTHROPIC_MODEL", value: "deepseek-flash[1m]", sensitive: false },
      { name: "ANTHROPIC_DEFAULT_OPUS_MODEL", value: "deepseek-flash[1m]", sensitive: false },
      { name: "ANTHROPIC_DEFAULT_SONNET_MODEL", value: "deepseek-flash[1m]", sensitive: false },
      { name: "ANTHROPIC_DEFAULT_HAIKU_MODEL", value: "deepseek-flash", sensitive: false },
      { name: "CLAUDE_CODE_SUBAGENT_MODEL", value: "deepseek-flash", sensitive: false },
      { name: "CLAUDE_CODE_EFFORT_LEVEL", value: "max", sensitive: false },
      { name: "CLAUDE_CODE_AUTO_COMPACT_WINDOW", value: "786432", sensitive: false },
      { name: "API_TIMEOUT_MS", value: "600000", sensitive: false },
      { name: "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", value: "1", sensitive: false },
    ]);
    expect(
      buildCreateProviderInstanceEnvironment(
        claudeAgent,
        undefined,
        "https://api.deepseek.com/anthropic",
        " sk-deepseek ",
        selectedModels,
      ),
    ).toStrictEqual(environment);
  });

  it("keeps the N9 Harness single-step config with protocol, endpoint and selected models", () => {
    const deepseek = RELAY_STATION_PRESETS.find((preset) => preset.id === "deepseek")!;
    const presetConfig = applyRelayStationPreset({}, deepseek, "n9");
    const config = buildCreateProviderInstanceConfig(n9, presetConfig, [
      " deepseek-chat ",
      "deepseek-reasoner",
    ]);
    expect(config).toEqual({
      binaryPath: "pi",
      protocol: "openai-chat",
      baseUrl: "https://api.deepseek.com",
      customModels: ["deepseek-chat", "deepseek-reasoner"],
    });
    expect(
      buildCreateProviderInstanceEnvironment(
        n9,
        [{ name: "HTTP_PROXY", value: "http://proxy", sensitive: false }],
        "https://api.deepseek.com",
        "sk",
        { models: ["deepseek-chat"] },
      ),
    ).toEqual([{ name: "HTTP_PROXY", value: "http://proxy", sensitive: false }]);
  });

  it("∀ arbitrary model lists map into applyCliRelayEnvironment while preserving unrelated vars", () => {
    const modelArbitrary = fc.oneof(
      fc.stringMatching(/^[A-Za-z][A-Za-z0-9._:/-]{0,11}$/),
      fc.constantFrom("deepseek-flash[1m]", "deepseek-flash", "deepseek-v4-pro", "", "  "),
    );
    const nonManaged = [
      { name: "HTTP_PROXY", value: "http://proxy.local:8080", sensitive: false },
      { name: "CLAUDE_CODE_USE_BEDROCK", value: "0", sensitive: false },
    ] as const;
    const managedSet = new Set<string>(CLAUDE_MANAGED_RELAY_ENVIRONMENT_NAMES);
    fc.assert(
      fc.property(
        fc.constantFrom("https://api.deepseek.com/anthropic", "https://relay.example.com"),
        fc.array(modelArbitrary, { maxLength: 6 }),
        fc.constantFrom("", "sk-live"),
        fc.array(
          fc.constantFrom(...CLAUDE_MANAGED_RELAY_ENVIRONMENT_NAMES).map((name) => ({
            name,
            value: "stale",
            sensitive: false,
          })),
          { maxLength: 4 },
        ),
        (baseUrl, models, apiKey, staleManaged) => {
          const existing = [...nonManaged, ...staleManaged];
          const viaBuilder = buildCreateProviderInstanceEnvironment(
            claudeAgent,
            existing,
            ` ${baseUrl} `,
            apiKey,
            { models },
          );
          const direct = applyCliRelayEnvironment(claudeAgent, existing, {
            baseUrl,
            apiKey,
            keepExistingSecret: false,
            models,
          });
          expect(viaBuilder).toStrictEqual(direct);
          expect(viaBuilder.slice(0, nonManaged.length)).toStrictEqual([...nonManaged]);
          expect(new Set(viaBuilder.map((entry) => entry.name)).size).toBe(viaBuilder.length);
          expect(viaBuilder.some((entry) => entry.name === "ANTHROPIC_BASE_URL")).toBe(true);
          const staleOnly = staleManaged.filter((entry) => !managedSet.has(entry.name));
          expect(staleOnly).toEqual([]);
        },
      ),
      { numRuns: 250 },
    );
  });
});

describe("buildCreateProviderInstanceConfig", () => {
  it("keeps plain codex and claude instances free of extra empty fields", () => {
    expect(buildCreateProviderInstanceConfig(codex, undefined)).toEqual({
      setupMode: "existing",
    });
    expect(buildCreateProviderInstanceConfig(codex, { binaryPath: "codex" })).toEqual({
      binaryPath: "codex",
      setupMode: "existing",
    });
    expect(buildCreateProviderInstanceConfig(claudeAgent, undefined)).toBeUndefined();
    expect(buildCreateProviderInstanceConfig(pi, undefined)).toBeUndefined();
    expect(buildCreateProviderInstanceConfig(n9, undefined)).toEqual({ binaryPath: "pi" });
  });

  it("defaults n9 binary path to pi without overwriting an explicit path", () => {
    expect(
      buildCreateProviderInstanceConfig(n9, { binaryPath: "  ", protocol: "anthropic" }),
    ).toEqual({ binaryPath: "pi", protocol: "anthropic" });
    expect(buildCreateProviderInstanceConfig(n9, { binaryPath: "/opt/pi" })).toEqual({
      binaryPath: "/opt/pi",
    });
  });

  it("normalizes selected models into deduplicated customModels in order", () => {
    expect(
      buildCreateProviderInstanceConfig(n9, { protocol: "openai-chat", binaryPath: "pi" }, [
        " deepseek-chat ",
        "deepseek-reasoner",
        "deepseek-chat",
        "",
        "  ",
      ]),
    ).toEqual({
      protocol: "openai-chat",
      binaryPath: "pi",
      customModels: ["deepseek-chat", "deepseek-reasoner"],
    });

    const rawModelId = fc.oneof(
      fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,12}$/),
      fc.constantFrom("", "  ", " padded-model "),
    );
    const arbitrarySelectedModels = fc.array(rawModelId, { maxLength: 8 });
    fc.assert(
      fc.property(
        fc.constantFrom(n9, claudeAgent, codex, pi),
        arbitrarySelectedModels,
        fc.dictionary(
          fc.constantFrom("binaryPath", "launchArgs", "protocol"),
          fc.oneof(fc.string(), fc.boolean()),
        ),
        (driver, selectedModels, existing) => {
          const normalized = mergeCustomRelayModels([], selectedModels);
          const takesRelayModels = driver === n9 || driver === claudeAgent || driver === codex;
          const result = buildCreateProviderInstanceConfig(driver, existing, selectedModels);

          if (takesRelayModels && normalized.length > 0) {
            expect(result?.customModels).toEqual(normalized);
          } else {
            expect(result?.customModels).toBeUndefined();
          }
          if (result?.customModels !== undefined) {
            const customs = result.customModels as ReadonlyArray<string>;
            expect(new Set(customs).size).toBe(customs.length);
            expect(customs.every((model) => model.length > 0 && model === model.trim())).toBe(true);
          }
          if (Object.hasOwn(existing, "launchArgs")) {
            expect(result?.launchArgs).toEqual(existing.launchArgs);
          }
        },
      ),
      { numRuns: 250 },
    );
  });
});

describe("buildCreateProviderInstanceEnvironment", () => {
  const arbitraryVariableName = fc.constantFrom(
    "HTTP_PROXY",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_API_KEY",
  );
  const arbitraryEnvironment: fc.Arbitrary<ReadonlyArray<ProviderInstanceEnvironmentVariable>> =
    fc.array(
      fc
        .record({
          name: arbitraryVariableName,
          value: fc.oneof(fc.string(), fc.constantFrom("", "   ", "https://old.example.com/v1")),
          sensitive: fc.boolean(),
        })
        .map((entry) => ({
          name: entry.name,
          value: entry.value,
          sensitive: entry.sensitive,
        })),
      { maxLength: 6 },
    );
  const arbitraryBaseUrl = fc.oneof(
    fc.string(),
    fc.constantFrom("", "   ", " https://relay.example.com/v1 "),
  );
  const arbitraryApiKey = fc.oneof(fc.string(), fc.constantFrom("", "  ", " sk-live-key "));

  it("leaves empty relay drafts and non-CLI drivers untouched", () => {
    const existing: ReadonlyArray<ProviderInstanceEnvironmentVariable> = [
      { name: "HTTP_PROXY", value: "http://proxy.local:8080", sensitive: false },
    ];
    for (const driver of [n9, claudeAgent, codex, pi]) {
      expect(buildCreateProviderInstanceEnvironment(driver, existing, "", "   ")).toEqual(existing);
      expect(buildCreateProviderInstanceEnvironment(driver, undefined, "", "")).toEqual([]);
    }
    expect(
      buildCreateProviderInstanceEnvironment(n9, existing, "https://relay.example.com", "sk-key"),
    ).toEqual(existing);
  });

  it("writes anthropic and openai relay variables through applyCliRelayEnvironment", () => {
    expect(
      buildCreateProviderInstanceEnvironment(
        claudeAgent,
        undefined,
        " https://relay.example.com ",
        " sk-ant ",
      ),
    ).toEqual([
      { name: "ANTHROPIC_BASE_URL", value: "https://relay.example.com", sensitive: false },
      { name: "ANTHROPIC_AUTH_TOKEN", value: "sk-ant", sensitive: true },
      { name: "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", value: "1", sensitive: false },
    ]);
    expect(buildCreateProviderInstanceEnvironment(codex, undefined, "", "sk-openai")).toEqual([
      { name: "OPENAI_API_KEY", value: "sk-openai", sensitive: true },
    ]);
  });

  it("matches applyCliRelayEnvironment for every draft and preserves unrelated variables", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(claudeAgent, codex),
        arbitraryEnvironment,
        arbitraryBaseUrl,
        arbitraryApiKey,
        (driver, existing, baseUrl, apiKey) => {
          const result = buildCreateProviderInstanceEnvironment(driver, existing, baseUrl, apiKey);
          if (baseUrl.trim().length === 0 && apiKey.trim().length === 0) {
            expect(result).toEqual(existing);
            return;
          }

          expect(result).toEqual(
            applyCliRelayEnvironment(driver, existing, {
              baseUrl,
              apiKey,
              keepExistingSecret: false,
            }),
          );
          expect(readCliRelayEnvironment(driver, result)).toEqual({
            baseUrl: baseUrl.trim(),
            hasApiKey: apiKey.trim().length > 0,
          });
        },
      ),
      { numRuns: 250 },
    );
  });
});

describe("buildCreateProviderInstanceConfig relay metadata", () => {
  const capabilities: ModelCapabilities = {
    optionDescriptors: [{ id: "effort", label: "Reasoning", type: "select", options: [] }],
  };

  it("keeps discovered contextWindow and label plus existing model metadata", () => {
    const discovered: DiscoveredRelayModel[] = [
      { id: "deepseek-chat", label: "DeepSeek Chat", contextWindow: 65_536 },
      { id: "deepseek-reasoner", label: "deepseek-reasoner", contextWindow: 0 },
    ];
    const result = buildCreateProviderInstanceConfig(
      n9,
      { protocol: "openai-chat", binaryPath: "pi" },
      [" deepseek-chat ", "deepseek-reasoner", "deepseek-chat"],
      {
        existingCustomModels: [
          {
            slug: "deepseek-reasoner",
            name: "DeepSeek Reasoner",
            capabilities,
            contextWindow: 32_768,
          },
        ],
        discoveredModels: discovered,
      },
    );

    expect(result).toEqual({
      protocol: "openai-chat",
      binaryPath: "pi",
      customModels: [
        { slug: "deepseek-chat", name: "DeepSeek Chat", contextWindow: 65_536 },
        {
          slug: "deepseek-reasoner",
          name: "DeepSeek Reasoner",
          capabilities,
          contextWindow: 32_768,
        },
      ],
    });
  });

  it("accepts already merged CustomModelSetting entries and preserves their metadata", () => {
    const merged: ReadonlyArray<CustomModelSetting> = [
      "plain-model",
      { slug: "context-model", name: "Context Model", contextWindow: 128_000 },
      { slug: "capability-model", capabilities },
    ];
    const result = buildCreateProviderInstanceConfig(claudeAgent, { launchArgs: "--x" }, merged);
    expect(result).toEqual({
      launchArgs: "--x",
      customModels: merged,
    });
  });

  it("keeps plain strings when no metadata is supplied", () => {
    expect(
      buildCreateProviderInstanceConfig(n9, { binaryPath: "pi" }, [" m1 ", "m1", "m2", ""]),
    ).toEqual({
      binaryPath: "pi",
      customModels: ["m1", "m2"],
    });
  });

  it("accepts a discovered metadata map keyed by model id", () => {
    const metadata = new Map<string, DiscoveredRelayModel>([
      ["m1", { id: "m1", label: "Model One", contextWindow: 8_192 }],
    ]);
    expect(
      buildCreateProviderInstanceConfig(codex, undefined, ["m1"], {
        discoveredMetadataById: metadata,
      }),
    ).toEqual({
      setupMode: "existing",
      customModels: [{ slug: "m1", name: "Model One", contextWindow: 8_192 }],
    });
  });
});
