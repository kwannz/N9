// 职责：验证中转站预设、CLI 中转环境变量的无损合并与回显、手动与已发现模型集合代数的纯逻辑不变量。
// 边界：只测纯函数，不触网、不依赖 React、Provider 进程或 Provider 实例配置。
// 不变量：合并不丢非中转变量且幂等，read 与 apply 回环一致，模型操作去重保序。
import {
  ProviderDriverKind,
  SecretReference,
  type ProviderInstanceEnvironmentVariable,
} from "@t4tools/contracts";
import * as fc from "fast-check";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  RELAY_STATION_PRESETS,
  applyCliRelayEnvironment,
  clearDiscoveredRelayModels,
  mergeCustomRelayModels,
  parseManualRelayModelInput,
  readCliRelayEnvironment,
  selectAllDiscoveredRelayModels,
  toggleDiscoveredRelayModel,
  type CliRelaySettingsDraft,
} from "./providerRelay.logic";

const decodeSecretReference = Schema.decodeSync(SecretReference);

const secretReference = (reference: string): SecretReference =>
  decodeSecretReference({ provider: "personal", reference });

type EnvironmentVariable = ProviderInstanceEnvironmentVariable;

const variable = (
  name: string,
  value: EnvironmentVariable["value"],
  sensitive: boolean,
  valueRedacted?: boolean,
): EnvironmentVariable => ({
  name,
  value,
  sensitive,
  ...(valueRedacted === undefined ? {} : { valueRedacted }),
});

const CLAUDE = ProviderDriverKind.make("claudeAgent");
const CODEX = ProviderDriverKind.make("codex");

const RELAY_CASES = [
  {
    label: "claudeAgent",
    driver: CLAUDE,
    names: {
      baseUrl: "ANTHROPIC_BASE_URL",
      token: "ANTHROPIC_AUTH_TOKEN",
      legacyToken: "ANTHROPIC_API_KEY" as string | null,
    },
  },
  {
    label: "codex",
    driver: CODEX,
    names: {
      baseUrl: "OPENAI_BASE_URL",
      token: "OPENAI_API_KEY",
      legacyToken: null as string | null,
    },
  },
] as const;

const tokenNames = (names: (typeof RELAY_CASES)[number]["names"]): ReadonlyArray<string> =>
  [names.token, names.legacyToken].filter((name): name is string => name !== null);

const reservedNames = (names: (typeof RELAY_CASES)[number]["names"]): ReadonlySet<string> =>
  new Set([names.baseUrl, ...tokenNames(names)]);

/** 已配置凭据：明文非空、SecretReference，或服务端只回了 valueRedacted。 */
const holdsSecret = (entry: EnvironmentVariable): boolean =>
  entry.valueRedacted === true || typeof entry.value !== "string" || entry.value.trim().length > 0;

const uniqueByName = (
  entries: ReadonlyArray<EnvironmentVariable>,
): ReadonlyArray<EnvironmentVariable> => {
  const firstByName = new Map<string, EnvironmentVariable>();
  for (const entry of entries) {
    if (!firstByName.has(entry.name)) firstByName.set(entry.name, entry);
  }
  return [...firstByName.values()];
};

const uniqueOrdered = (entries: ReadonlyArray<string>): string[] => [...new Set(entries)];

/** 规格侧归一化：去首尾空白、丢空串、按首次出现顺序去重。 */
const normalizeModels = (entries: ReadonlyArray<string>): string[] =>
  uniqueOrdered(entries.map((entry) => entry.trim()).filter((entry) => entry.length > 0));

const arbitraryVariableName = fc.oneof(
  fc.constantFrom(
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "CLAUDE_CODE_USE_BEDROCK",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_API_KEY",
  ),
  fc.stringMatching(/^[A-Z_][A-Z0-9_]{0,11}$/),
);

const arbitraryVariable = fc
  .record({
    name: arbitraryVariableName,
    value: fc.oneof(
      fc.string(),
      fc.constantFrom("", "   ", "\t\n", "https://relay.example.com/v1"),
    ),
    sensitive: fc.boolean(),
    valueRedacted: fc.option(fc.boolean(), { nil: undefined }),
  })
  .map(({ name, value, sensitive, valueRedacted }) =>
    variable(name, value, sensitive, valueRedacted),
  );

const arbitraryVariables = fc.array(arbitraryVariable, { maxLength: 6 });

const arbitraryDraft: fc.Arbitrary<CliRelaySettingsDraft> = fc.record({
  baseUrl: fc.oneof(fc.string(), fc.constantFrom("", "  ", "  https://relay.example.com/v1  ")),
  apiKey: fc.oneof(fc.string(), fc.constantFrom("", "   ", "sk-live-key")),
  keepExistingSecret: fc.boolean(),
});

const cleanModelId = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,15}$/);
const paddedModelId = fc
  .tuple(fc.constantFrom("", " ", "\t"), cleanModelId, fc.constantFrom("", " ", "\t"))
  .map(([lead, model, trail]) => `${lead}${model}${trail}`);
const arbitraryRawModelId = fc.oneof(paddedModelId, fc.constantFrom("", "  ", "\t"));
const arbitraryModelIds = fc.array(
  fc.oneof(cleanModelId, paddedModelId, fc.constant(""), fc.constant("   ")),
  { maxLength: 6 },
);

describe("RELAY_STATION_PRESETS", () => {
  it("lists exactly the six supported relay stations in order", () => {
    expect(RELAY_STATION_PRESETS.map((preset) => preset.id)).toEqual([
      "newapi-openai",
      "anthropic-relay",
      "responses-relay",
      "openrouter",
      "deepseek",
      "siliconflow",
    ]);
    expect(new Set(RELAY_STATION_PRESETS.map((preset) => preset.id)).size).toBe(
      RELAY_STATION_PRESETS.length,
    );
  });

  it.each([
    ["newapi-openai", "openai-chat", null, "https://your-relay.example.com/v1", "pi"],
    ["anthropic-relay", "anthropic", null, "https://your-relay.example.com", "pi"],
    ["responses-relay", "openai-responses", null, "https://your-relay.example.com/v1", "pi"],
    [
      "openrouter",
      "openai-chat",
      "https://openrouter.ai/api/v1",
      "https://openrouter.ai/api/v1",
      "pi",
    ],
    ["deepseek", "openai-chat", "https://api.deepseek.com", "https://api.deepseek.com", "pi"],
    [
      "siliconflow",
      "openai-chat",
      "https://api.siliconflow.cn/v1",
      "https://api.siliconflow.cn/v1",
      "pi",
    ],
  ] as const)(
    "%s carries its protocol, endpoint, placeholder and CLI",
    (id, protocol, defaultBaseUrl, baseUrlPlaceholder, binaryPath) => {
      const preset = RELAY_STATION_PRESETS.find((candidate) => candidate.id === id);
      expect(preset).toBeDefined();
      expect(preset?.protocol).toBe(protocol);
      expect(preset?.defaultBaseUrl).toBe(defaultBaseUrl);
      expect(preset?.baseUrlPlaceholder).toBe(baseUrlPlaceholder);
      expect(preset?.binaryPath).toBe(binaryPath);
    },
  );

  it("prefills only the stations with a canonical endpoint and names every station", () => {
    expect(
      RELAY_STATION_PRESETS.filter((preset) => preset.defaultBaseUrl !== null).map(
        (preset) => preset.id,
      ),
    ).toEqual(["openrouter", "deepseek", "siliconflow"]);
    expect(RELAY_STATION_PRESETS.map((preset) => preset.binaryPath)).toEqual([
      "pi",
      "pi",
      "pi",
      "pi",
      "pi",
      "pi",
    ]);
    expect(
      RELAY_STATION_PRESETS.every(
        (preset) =>
          preset.displayName.trim().length > 0 && preset.baseUrlPlaceholder.startsWith("https://"),
      ),
    ).toBe(true);
  });
});

describe("readCliRelayEnvironment", () => {
  it("trims the claude base URL and treats a redacted token as configured", () => {
    expect(
      readCliRelayEnvironment(CLAUDE, [
        variable("ANTHROPIC_BASE_URL", "  https://relay.example.com  ", false),
        variable("ANTHROPIC_AUTH_TOKEN", "", true, true),
      ]),
    ).toEqual({ baseUrl: "https://relay.example.com", hasApiKey: true });
  });

  it("falls back to ANTHROPIC_API_KEY and accepts a secret reference", () => {
    expect(
      readCliRelayEnvironment(CLAUDE, [variable("ANTHROPIC_API_KEY", "sk-ant", true)]),
    ).toEqual({ baseUrl: "", hasApiKey: true });
    expect(
      readCliRelayEnvironment(CLAUDE, [
        variable("ANTHROPIC_AUTH_TOKEN", secretReference("op://Private/Relay/token"), true),
      ]),
    ).toEqual({ baseUrl: "", hasApiKey: true });
  });

  it("reads the codex variables without cross-reading ANTHROPIC_*", () => {
    expect(
      readCliRelayEnvironment(CODEX, [
        variable("OPENAI_BASE_URL", "https://relay.example.com/v1 ", false),
        variable("ANTHROPIC_AUTH_TOKEN", "sk-ant", true),
      ]),
    ).toEqual({ baseUrl: "https://relay.example.com/v1", hasApiKey: false });
  });

  it("treats a blank token and a secret-reference base URL as absent", () => {
    expect(
      readCliRelayEnvironment(CODEX, [
        variable("OPENAI_API_KEY", "   ", true),
        variable("OPENAI_BASE_URL", secretReference("op://Private/Relay/url"), true),
      ]),
    ).toEqual({ baseUrl: "", hasApiKey: false });
  });

  it.each([null, undefined, ProviderDriverKind.make("pi")])(
    "returns an empty state for driver %s",
    (driver) => {
      expect(
        readCliRelayEnvironment(driver, [
          variable("OPENAI_BASE_URL", "https://relay.example.com", false),
          variable("OPENAI_API_KEY", "sk-1", true),
        ]),
      ).toEqual({ baseUrl: "", hasApiKey: false });
    },
  );
});

describe("applyCliRelayEnvironment", () => {
  it("keeps unrelated variables in order and replaces the claude relay", () => {
    const proxy = variable("HTTP_PROXY", "http://proxy.local:8080", false);
    const bedrock = variable("CLAUDE_CODE_USE_BEDROCK", "0", false);
    const existing = [
      proxy,
      variable("ANTHROPIC_API_KEY", "sk-old", true),
      bedrock,
      variable("ANTHROPIC_BASE_URL", "https://old.example.com", false),
    ];

    expect(
      applyCliRelayEnvironment(CLAUDE, existing, {
        baseUrl: " https://relay.example.com ",
        apiKey: " sk-new ",
        keepExistingSecret: true,
      }),
    ).toStrictEqual([
      proxy,
      bedrock,
      { name: "ANTHROPIC_BASE_URL", value: "https://relay.example.com", sensitive: false },
      { name: "ANTHROPIC_AUTH_TOKEN", value: "sk-new", sensitive: true },
    ]);
  });

  it("keeps an existing claude API key verbatim when the draft keeps the secret", () => {
    const legacyKey = variable("ANTHROPIC_API_KEY", "", true, true);

    expect(
      applyCliRelayEnvironment(CLAUDE, [legacyKey], {
        baseUrl: "",
        apiKey: "",
        keepExistingSecret: true,
      }),
    ).toStrictEqual([legacyKey]);
  });

  it("drops both claude credentials when the draft does not keep the secret", () => {
    expect(
      applyCliRelayEnvironment(
        CLAUDE,
        [
          variable("ANTHROPIC_AUTH_TOKEN", "sk-token", true),
          variable("ANTHROPIC_API_KEY", "sk-key", true),
          variable("HTTP_PROXY", "http://proxy.local:8080", false),
        ],
        { baseUrl: "", apiKey: "", keepExistingSecret: false },
      ),
    ).toStrictEqual([{ name: "HTTP_PROXY", value: "http://proxy.local:8080", sensitive: false }]);
  });

  it("removes the base URL when the draft is blank and dedupes duplicate names", () => {
    const proxy = variable("HTTP_PROXY", "http://proxy.local:8080", false);
    const applied = applyCliRelayEnvironment(
      CODEX,
      [proxy, variable("OPENAI_BASE_URL", "https://old.example.com", false), proxy],
      { baseUrl: "   ", apiKey: "", keepExistingSecret: false },
    );

    expect(applied).toStrictEqual([proxy]);
  });

  it("only dedupes unrelated variables for drivers without a CLI relay", () => {
    const proxy = variable("HTTP_PROXY", "http://proxy.local:8080", false);
    const applied = applyCliRelayEnvironment(
      ProviderDriverKind.make("pi"),
      [proxy, variable("OPENAI_BASE_URL", "https://old.example.com", false), proxy],
      { baseUrl: "https://relay.example.com", apiKey: "sk-new", keepExistingSecret: false },
    );

    expect(applied).toStrictEqual([
      proxy,
      variable("OPENAI_BASE_URL", "https://old.example.com", false),
    ]);
  });
});

describe("applyCliRelayEnvironment invariants", () => {
  it.each(RELAY_CASES)(
    "preserves every unrelated $label variable verbatim",
    ({ driver, names }) => {
      fc.assert(
        fc.property(arbitraryVariables, arbitraryDraft, (existing, draft) => {
          const applied = applyCliRelayEnvironment(driver, existing, draft);
          const reserved = reservedNames(names);
          const expectedOthers = uniqueByName(
            existing.filter((entry) => !reserved.has(entry.name)),
          );

          expect(applied.slice(0, expectedOthers.length)).toStrictEqual([...expectedOthers]);
          expect(
            applied.slice(expectedOthers.length).every((entry) => reserved.has(entry.name)),
          ).toBe(true);
        }),
      );
    },
  );

  it.each(RELAY_CASES)("keeps a configured $label credential when asked", ({ driver, names }) => {
    fc.assert(
      fc.property(
        arbitraryVariables,
        fc.constantFrom(...tokenNames(names)),
        fc.string(),
        fc.boolean(),
        fc.nat({ max: 6 }),
        (existing, name, rawValue, redacted, index) => {
          const credential = redacted
            ? variable(name, "", true, true)
            : variable(name, rawValue.trim().length > 0 ? rawValue : "sk-secret", true);
          const others = existing.filter((entry) => entry.name !== name);
          const input = [...others.slice(0, index), credential, ...others.slice(index)];

          const applied = applyCliRelayEnvironment(driver, input, {
            baseUrl: "",
            apiKey: "   ",
            keepExistingSecret: true,
          });

          expect(applied.filter((entry) => entry.name === name)).toStrictEqual([credential]);
          expect(readCliRelayEnvironment(driver, applied).hasApiKey).toBe(true);
        },
      ),
    );
  });

  it.each(RELAY_CASES)(
    "clears every $label credential when not asked to keep it",
    ({ driver, names }) => {
      const tokens = tokenNames(names);
      fc.assert(
        fc.property(arbitraryVariables, fc.constantFrom("", "  ", "\t"), (existing, apiKey) => {
          const applied = applyCliRelayEnvironment(driver, existing, {
            baseUrl: "https://relay.example.com",
            apiKey,
            keepExistingSecret: false,
          });

          expect(applied.filter((entry) => tokens.includes(entry.name))).toStrictEqual([]);
          expect(readCliRelayEnvironment(driver, applied)).toEqual({
            baseUrl: "https://relay.example.com",
            hasApiKey: false,
          });
        }),
      );
    },
  );

  it.each(RELAY_CASES)("is idempotent and name-unique for $label", ({ driver }) => {
    fc.assert(
      fc.property(arbitraryVariables, arbitraryDraft, (existing, draft) => {
        const once = applyCliRelayEnvironment(driver, existing, draft);
        const twice = applyCliRelayEnvironment(driver, once, draft);

        expect(twice).toStrictEqual(once);
        expect(new Set(once.map((entry) => entry.name)).size).toBe(once.length);
      }),
    );
  });

  it.each(RELAY_CASES)(
    "round-trips the $label draft through apply and read",
    ({ driver, names }) => {
      const tokens = tokenNames(names);
      fc.assert(
        fc.property(arbitraryVariables, arbitraryDraft, (existing, draft) => {
          const applied = applyCliRelayEnvironment(driver, existing, draft);
          const keptSecret =
            draft.keepExistingSecret &&
            existing.some((entry) => tokens.includes(entry.name) && holdsSecret(entry));

          expect(readCliRelayEnvironment(driver, applied)).toEqual({
            baseUrl: draft.baseUrl.trim(),
            hasApiKey: draft.apiKey.trim().length > 0 || keptSecret,
          });
        }),
      );
    },
  );
});

describe("parseManualRelayModelInput", () => {
  it("splits on every supported separator and drops blanks, padding and duplicates", () => {
    expect(
      parseManualRelayModelInput("gpt-4o, claude-sonnet；deepseek-chat,，\r\n gpt-4o;； "),
    ).toStrictEqual(["gpt-4o", "claude-sonnet", "deepseek-chat"]);
    expect(parseManualRelayModelInput("")).toStrictEqual([]);
    expect(parseManualRelayModelInput(" , ,，;；\n")).toStrictEqual([]);
  });

  it("parses any separator and padding mix into trimmed, unique, non-empty models", () => {
    const token = fc.stringMatching(/^[a-z0-9][a-z0-9._:/-]{0,11}$/);
    const fragment = fc.tuple(
      fc.constantFrom("", " ", "\t", "  \r\n"),
      token,
      fc.constantFrom("", " "),
    );
    const separator = fc.constantFrom("\n", "\r\n", ",", "，", ";", "；", " , ", "\n,");

    fc.assert(
      fc.property(fc.array(fc.tuple(fragment, separator), { maxLength: 10 }), (segments) => {
        const rawText = segments
          .map(([[lead, model, trail], delimiter]) => `${lead}${model}${trail}${delimiter}`)
          .join("");
        const parsed = parseManualRelayModelInput(rawText);

        expect(parsed).toStrictEqual(normalizeModels(segments.map(([[, model]]) => model)));
        expect(parsed.every((model) => model.length > 0 && model === model.trim())).toBe(true);
      }),
    );
  });
});

describe("relay model set algebra", () => {
  it("merges custom models as a trimmed ordered union", () => {
    expect(mergeCustomRelayModels(["gpt-4o", " b ", ""], ["b", "c", "  "])).toStrictEqual([
      "gpt-4o",
      "b",
      "c",
    ]);

    fc.assert(
      fc.property(arbitraryModelIds, arbitraryModelIds, (existing, additions) => {
        const merged = mergeCustomRelayModels(existing, additions);

        expect(merged).toStrictEqual(normalizeModels([...existing, ...additions]));
        expect(merged.every((id) => id.length > 0 && id === id.trim())).toBe(true);
        expect(new Set(merged).size).toBe(merged.length);
      }),
    );
  });

  it("toggles a discovered model on and off without disturbing the rest", () => {
    expect(toggleDiscoveredRelayModel(["a", "b"], "a")).toStrictEqual(["b"]);
    expect(toggleDiscoveredRelayModel(["a", "b"], "c")).toStrictEqual(["a", "b", "c"]);
    expect(toggleDiscoveredRelayModel(["a", "b", "a"], "a")).toStrictEqual(["b"]);
    expect(toggleDiscoveredRelayModel([" a ", "b", "", " a "], " a ")).toStrictEqual(["b"]);
    expect(toggleDiscoveredRelayModel([], " gpt-4o ")).toStrictEqual(["gpt-4o"]);
    expect(toggleDiscoveredRelayModel(["gpt-4o"], "   ")).toStrictEqual(["gpt-4o"]);

    fc.assert(
      fc.property(
        fc.uniqueArray(cleanModelId, { maxLength: 6 }),
        cleanModelId,
        (selected, modelId) => {
          const toggled = toggleDiscoveredRelayModel(selected, modelId);
          const expected = selected.includes(modelId)
            ? selected.filter((id) => id !== modelId)
            : [...selected, modelId];

          expect(toggled).toStrictEqual(expected);
          expect(toggleDiscoveredRelayModel(toggled, modelId)).toStrictEqual(selected);
        },
      ),
    );
  });

  it("normalizes padded and blank ids while toggling", () => {
    fc.assert(
      fc.property(arbitraryModelIds, arbitraryRawModelId, (selected, rawModelId) => {
        const modelId = rawModelId.trim();
        const normalized = normalizeModels(selected);
        const wasSelected = normalized.includes(modelId);
        const remaining = normalized.filter((id) => id !== modelId);

        const toggled = toggleDiscoveredRelayModel(selected, rawModelId);
        let expected = normalized;
        if (modelId.length > 0) expected = wasSelected ? remaining : [...normalized, modelId];

        expect(toggled).toStrictEqual(expected);
        expect(toggled.every((id) => id.length > 0 && id === id.trim())).toBe(true);
        expect(toggleDiscoveredRelayModel(toggled, rawModelId)).toStrictEqual(
          wasSelected && modelId.length > 0 ? [...remaining, modelId] : normalized,
        );
      }),
    );
  });

  it("selects every discovered model in order and never duplicates a selection", () => {
    expect(selectAllDiscoveredRelayModels([" a "], ["a", " b ", "", "c"])).toStrictEqual([
      "a",
      "b",
      "c",
    ]);

    fc.assert(
      fc.property(arbitraryModelIds, arbitraryModelIds, (selected, discovered) => {
        const selectedAll = selectAllDiscoveredRelayModels(selected, discovered);

        expect(selectedAll).toStrictEqual(normalizeModels([...selected, ...discovered]));
        expect(selectedAll.every((id) => id.length > 0 && id === id.trim())).toBe(true);
        expect(selectAllDiscoveredRelayModels(selectedAll, discovered)).toStrictEqual(selectedAll);
      }),
    );
  });

  it("clears only discovered models and keeps manually selected ones", () => {
    expect(clearDiscoveredRelayModels(["a", "b", "c"], ["b"])).toStrictEqual(["a", "c"]);
    expect(clearDiscoveredRelayModels(["gpt-4o"], [" gpt-4o ", ""])).toStrictEqual([]);
    expect(clearDiscoveredRelayModels([" a ", "b", " b ", "", "c"], [" a "])).toStrictEqual([
      "b",
      "c",
    ]);

    fc.assert(
      fc.property(arbitraryModelIds, arbitraryModelIds, (selected, discovered) => {
        const discoveredSet = new Set(normalizeModels(discovered));
        const selectedAll = selectAllDiscoveredRelayModels(selected, discovered);
        const cleared = clearDiscoveredRelayModels(selectedAll, discovered);

        expect(cleared).toStrictEqual(
          normalizeModels(selected).filter((id) => !discoveredSet.has(id)),
        );
        expect(cleared.every((id) => !discoveredSet.has(id))).toBe(true);
        expect(clearDiscoveredRelayModels(cleared, discovered)).toStrictEqual(cleared);
      }),
    );
  });
});
