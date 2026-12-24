// 职责：验证中转站预设（含 Claude Code 多模型）、CLI 中转环境变量无损合并与回显、模型集合代数的纯逻辑不变量。
// 边界：只测纯函数，不触网、不依赖 React、Provider 进程或 Provider 实例配置。
// 不变量：合并不丢非中转变量且幂等，read 与 apply 回环一致，模型操作去重保序。
import {
  BERSERK_GATEWAY_ORIGIN,
  ProviderDriverKind,
  SecretReference,
  type DiscoveredRelayModel,
  type ModelCapabilities,
  type ProviderInstanceEnvironmentVariable,
} from "@n9tools/contracts";
import * as fc from "fast-check";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  CLAUDE_MANAGED_RELAY_ENVIRONMENT_NAMES,
  RELAY_STATION_PRESETS,
  applyCliRelayEnvironment,
  clearDiscoveredRelayModels,
  cliRelayBaseUrlError,
  filterDiscoveredRelayModels,
  isDeepSeekClaudeRelayUrl,
  mergeCustomRelayModels,
  mergeRelayCustomModels,
  parseManualRelayModelInput,
  providerDriverDiscoveryProtocol,
  readCliRelayEnvironment,
  relayMissingCredentialGuidance,
  relayPresetBaseUrl,
  relayPresetBaseUrlPlaceholder,
  relayPresetModelMetadata,
  relayPresetSelectedModels,
  relayPresetsForRuntime,
  codexRelayPresets,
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

describe("cliRelayBaseUrlError", () => {
  it("accepts an empty value and clean http(s) absolute URLs", () => {
    for (const valid of [
      "",
      "   ",
      "https://relay.example.com",
      "http://localhost:8080/v1",
      " https://relay.example.com/api/v1 ",
    ]) {
      expect(cliRelayBaseUrlError(valid)).toBeNull();
    }
  });

  it("rejects relative, non-http(s), credential-bearing and query/hash URLs", () => {
    for (const invalid of ["not-a-url", "relay.example.com/v1", "/v1"]) {
      expect(cliRelayBaseUrlError(invalid)).toBe("invalid_url");
    }
    expect(cliRelayBaseUrlError("ftp://relay.example.com")).toBe("unsupported_protocol");
    expect(cliRelayBaseUrlError("https://user:pass@relay.example.com")).toBe(
      "embedded_credentials",
    );
    expect(cliRelayBaseUrlError("https://user@relay.example.com")).toBe("embedded_credentials");
    expect(cliRelayBaseUrlError("https://relay.example.com/v1?key=1")).toBe("query_or_hash");
    expect(cliRelayBaseUrlError("https://relay.example.com/v1#section")).toBe("query_or_hash");
    expect(cliRelayBaseUrlError("https://relay.example.com/v1#")).toBe("query_or_hash");
    expect(cliRelayBaseUrlError("https://relay.example.com/a b")).toBe("invalid_url");
  });

  it("∀ generated clean URLs validate, while credentials, query, hash and non-http schemes fail", () => {
    const host = fc.stringMatching(/^[a-z0-9-]{1,12}(?:\.[a-z0-9-]{1,12}){0,2}$/);
    const path = fc.array(fc.stringMatching(/^[A-Za-z0-9._~-]{1,10}$/), { maxLength: 3 });
    const cleanUrl = fc
      .tuple(fc.constantFrom("http", "https"), host, path)
      .map(
        ([protocol, hostname, segments]) =>
          `${protocol}://${hostname}.example${segments.length === 0 ? "" : `/${segments.join("/")}`}`,
      );

    fc.assert(
      fc.property(
        cleanUrl,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (base, addCredentials, addQuery, addHash) => {
          expect(cliRelayBaseUrlError(base)).toBeNull();
          expect(cliRelayBaseUrlError(`  ${base}  `)).toBeNull();

          const withCredentials = addCredentials ? base.replace("://", "://user:pass@") : base;
          const queried = addQuery
            ? `${withCredentials}${withCredentials.includes("?") ? "&" : "?"}x=1`
            : withCredentials;
          const hashed = addHash ? `${queried}#frag` : queried;
          if (addCredentials) {
            expect(cliRelayBaseUrlError(hashed)).toBe("embedded_credentials");
          } else if (addQuery || addHash) {
            expect(cliRelayBaseUrlError(hashed)).toBe("query_or_hash");
          } else {
            expect(cliRelayBaseUrlError(hashed)).toBeNull();
          }
          expect(cliRelayBaseUrlError(base.replace(/^https?/, "ftp"))).toBe("unsupported_protocol");
        },
      ),
      { numRuns: 250 },
    );
  });
});

describe("relayMissingCredentialGuidance", () => {
  it("distinguishes the add flow, unresolved secret references, and missing drafts", () => {
    expect(relayMissingCredentialGuidance({ hasInstance: false, usesSecretReference: true })).toBe(
      "save_instance_first",
    );
    expect(relayMissingCredentialGuidance({ hasInstance: false, usesSecretReference: false })).toBe(
      "missing_credentials",
    );
    expect(relayMissingCredentialGuidance({ hasInstance: true, usesSecretReference: true })).toBe(
      "secret_reference_unresolved",
    );
    expect(relayMissingCredentialGuidance({ hasInstance: true, usesSecretReference: false })).toBe(
      "missing_credentials",
    );

    fc.assert(
      fc.property(fc.boolean(), fc.boolean(), (hasInstance, usesSecretReference) => {
        const guidance = relayMissingCredentialGuidance({ hasInstance, usesSecretReference });
        expect(guidance).toBe(
          !usesSecretReference
            ? "missing_credentials"
            : hasInstance
              ? "secret_reference_unresolved"
              : "save_instance_first",
        );
      }),
      { numRuns: 250 },
    );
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
      { name: "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", value: "1", sensitive: false },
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
          const reserved =
            driver === CLAUDE
              ? new Set<string>(CLAUDE_MANAGED_RELAY_ENVIRONMENT_NAMES)
              : reservedNames(names);
          const expectedOthers = uniqueByName(
            existing.filter((entry) => !reserved.has(entry.name)),
          );

          expect(applied.slice(0, expectedOthers.length)).toStrictEqual([...expectedOthers]);
          expect(
            applied.slice(expectedOthers.length).every((entry) => reserved.has(entry.name)),
          ).toBe(true);
        }),
        { numRuns: 250 },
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
      { numRuns: 250 },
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
        { numRuns: 250 },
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
      { numRuns: 250 },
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
        { numRuns: 250 },
      );
    },
  );
});

describe("relay station presets for Claude Code and N9 Harness", () => {
  const presetById = (id: string) => {
    const preset = RELAY_STATION_PRESETS.find((candidate) => candidate.id === id);
    expect(preset).toBeDefined();
    return preset!;
  };

  it("exposes the DeepSeek embedded Claude Code profile while keeping N9 defaults backward-compatible", () => {
    const deepseek = presetById("deepseek");
    expect(deepseek).toMatchObject({
      displayName: "DeepSeek",
      protocol: "openai-chat",
      baseUrlPlaceholder: "https://api.deepseek.com",
      defaultBaseUrl: "https://api.deepseek.com",
      binaryPath: "pi",
      supportsClaudeCode: true,
      claudeBaseUrl: "https://api.deepseek.com/anthropic",
      claudeBaseUrlPlaceholder: "https://api.deepseek.com/anthropic",
      claudeDefaultModels: ["deepseek-flash[1m]", "deepseek-flash", "deepseek-v4-pro"],
      claudeEffortLevel: "max",
      claudeAutoCompactWindow: "786432",
      n9DefaultModels: ["deepseek-chat", "deepseek-reasoner"],
    });
  });

  it("keeps every preset's Anthropic endpoint, placeholder and N9 endpoint accurate", () => {
    expect(presetById("newapi-openai")).toMatchObject({
      supportsClaudeCode: true,
      claudeBaseUrl: null,
      claudeBaseUrlPlaceholder: "https://your-relay.example.com",
      protocol: "openai-chat",
      baseUrlPlaceholder: "https://your-relay.example.com/v1",
      defaultBaseUrl: null,
    });
    expect(presetById("openrouter")).toMatchObject({
      supportsClaudeCode: true,
      claudeBaseUrl: "https://openrouter.ai/api",
      claudeBaseUrlPlaceholder: "https://openrouter.ai/api",
      defaultBaseUrl: "https://openrouter.ai/api/v1",
    });
    expect(presetById("siliconflow")).toMatchObject({
      supportsClaudeCode: true,
      claudeBaseUrl: "https://api.siliconflow.cn/anthropic",
      claudeBaseUrlPlaceholder: "https://api.siliconflow.cn/anthropic",
      defaultBaseUrl: "https://api.siliconflow.cn/v1",
    });
    expect(presetById("anthropic-relay")).toMatchObject({
      supportsClaudeCode: true,
      claudeBaseUrl: null,
      claudeBaseUrlPlaceholder: "https://your-relay.example.com",
      protocol: "anthropic",
    });
    expect(presetById("responses-relay")).toMatchObject({
      supportsClaudeCode: false,
      protocol: "openai-responses",
      baseUrlPlaceholder: "https://your-relay.example.com/v1",
    });
    expect(presetById("noexp")).toMatchObject({
      supportsClaudeCode: true,
      claudeBaseUrl: "https://ai.noexp.net",
      protocol: "openai-responses",
      defaultBaseUrl: "https://ai.noexp.net/v1",
      codexBaseUrl: "https://ai.noexp.net/v1",
    });
    // rust/dataplane app.rs routes only Chat Completions: no Responses (Codex), no Messages (Claude).
    expect(presetById("berserk")).toMatchObject({
      protocol: "openai-chat",
      defaultBaseUrl: `${BERSERK_GATEWAY_ORIGIN}/v1`,
      supportsClaudeCode: true,
      claudeBaseUrl: BERSERK_GATEWAY_ORIGIN,
      claudeDefaultModels: ["deepseek-flash"],
      codexBaseUrl: null,
      n9DefaultModels: ["deepseek-flash"],
    });
    expect(RELAY_STATION_PRESETS[0].id).toBe("berserk");
  });

  it("offers Codex only presets with a fixed Responses endpoint", () => {
    expect(codexRelayPresets().map((preset) => preset.id)).toStrictEqual(["noexp"]);
    fc.assert(
      fc.property(fc.constantFrom(...RELAY_STATION_PRESETS), (preset) => {
        const offered = codexRelayPresets().includes(preset);
        expect(offered).toBe(preset.codexBaseUrl !== null);
        if (offered) {
          expect(cliRelayBaseUrlError(preset.codexBaseUrl ?? "")).toBeNull();
          expect(preset.protocol).toBe("openai-responses");
        }
      }),
    );
  });

  it("filters Responses-only presets out of Claude Code while keeping all presets for N9 Harness", () => {
    const claudePresets = relayPresetsForRuntime("claudeAgent");
    expect(claudePresets.length).toBeGreaterThan(0);
    expect(claudePresets.every((preset) => preset.supportsClaudeCode)).toBe(true);
    expect(claudePresets.some((preset) => preset.id === "responses-relay")).toBe(false);
    expect(relayPresetsForRuntime("n9")).toStrictEqual([...RELAY_STATION_PRESETS]);

    fc.assert(
      fc.property(
        fc.constantFrom("claudeAgent", "n9" as const),
        fc.constantFrom(...RELAY_STATION_PRESETS),
        (runtime, preset) => {
          const offered = relayPresetsForRuntime(runtime).includes(preset);
          expect(offered).toBe(runtime === "n9" || preset.supportsClaudeCode);
          const models = relayPresetSelectedModels(preset, runtime);
          expect(new Set(models).size).toBe(models.length);
          const baseUrl = relayPresetBaseUrl(preset, runtime);
          expect(baseUrl).toBe(
            runtime === "claudeAgent" ? preset.claudeBaseUrl : preset.defaultBaseUrl,
          );
          expect(relayPresetBaseUrlPlaceholder(preset, runtime).length).toBeGreaterThan(0);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("marks deepseek-flash[1m] with a 1M context window and leaves other models plain", () => {
    const deepseek = presetById("deepseek");
    const claudeModels = relayPresetSelectedModels(deepseek, "claudeAgent");
    expect(relayPresetModelMetadata(claudeModels)).toStrictEqual([
      { id: "deepseek-flash[1m]", contextWindow: 1_000_000 },
    ]);
    expect(relayPresetModelMetadata([" deepseek-flash[1m] ", "deepseek-flash"])).toStrictEqual([
      { id: "deepseek-flash[1m]", contextWindow: 1_000_000 },
    ]);
    expect(relayPresetModelMetadata(relayPresetSelectedModels(deepseek, "n9"))).toStrictEqual([]);
  });
});

describe("isDeepSeekClaudeRelayUrl", () => {
  it("matches api.deepseek.com and its subdomains only", () => {
    expect(isDeepSeekClaudeRelayUrl("https://api.deepseek.com/anthropic")).toBe(true);
    expect(isDeepSeekClaudeRelayUrl("  https://API.DeepSeek.com  ")).toBe(true);
    expect(isDeepSeekClaudeRelayUrl("https://gateway.deepseek.com/anthropic")).toBe(true);
    expect(isDeepSeekClaudeRelayUrl("https://deepseek.com")).toBe(false);
    expect(isDeepSeekClaudeRelayUrl("https://notdeepseek.com")).toBe(false);
    expect(isDeepSeekClaudeRelayUrl("https://api.deepseek.com.evil.example")).toBe(false);
    expect(isDeepSeekClaudeRelayUrl("")).toBe(false);
    expect(isDeepSeekClaudeRelayUrl("not a url")).toBe(false);
  });

  it("∀ agrees with URL hostname rules for generated hosts", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("api.deepseek.com", "edge.deepseek.com", "deepseek.com", "api.example.com"),
        fc.constantFrom("https", "http"),
        (host, scheme) => {
          const expected = host === "api.deepseek.com" || host.endsWith(".deepseek.com");
          expect(isDeepSeekClaudeRelayUrl(`${scheme}://${host}/anthropic`)).toBe(expected);
        },
      ),
      { numRuns: 250 },
    );
  });
});

describe("applyCliRelayEnvironment Claude Code multi-model profile", () => {
  const deepSeekModels = ["deepseek-flash[1m]", "deepseek-flash", "deepseek-v4-pro"];
  const modelEnvNames = [
    "ANTHROPIC_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "CLAUDE_CODE_SUBAGENT_MODEL",
  ] as const;

  it("writes the exact 9-variable DeepSeek Anthropic profile and strips old relay vars", () => {
    const proxy = variable("HTTP_PROXY", "http://proxy.local:8080", false);
    const applied = applyCliRelayEnvironment(
      CLAUDE,
      [
        proxy,
        variable("ANTHROPIC_BASE_URL", "https://old.example.com", false),
        variable("ANTHROPIC_MODEL", "old-model", false),
        variable("CLAUDE_CODE_EFFORT_LEVEL", "low", false),
        variable("CLAUDE_CODE_AUTO_COMPACT_WINDOW", "100000", false),
      ],
      {
        baseUrl: " https://api.deepseek.com/anthropic ",
        apiKey: " sk-deepseek ",
        keepExistingSecret: false,
        models: deepSeekModels,
      },
    );

    expect(applied).toStrictEqual([
      proxy,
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
  });

  it("routes primary to the first model and fast to haiku/flash/mini preferring non-[1m]", () => {
    const envByModels = (baseUrl: string, models: ReadonlyArray<string>) => {
      const applied = applyCliRelayEnvironment(CLAUDE, [], {
        baseUrl,
        apiKey: "sk-key",
        keepExistingSecret: false,
        models,
      });
      const valueOf = (name: string) => applied.find((entry) => entry.name === name)?.value;
      return {
        primary: valueOf("ANTHROPIC_MODEL"),
        opus: valueOf("ANTHROPIC_DEFAULT_OPUS_MODEL"),
        sonnet: valueOf("ANTHROPIC_DEFAULT_SONNET_MODEL"),
        haiku: valueOf("ANTHROPIC_DEFAULT_HAIKU_MODEL"),
        subagent: valueOf("CLAUDE_CODE_SUBAGENT_MODEL"),
      };
    };

    expect(
      envByModels("https://relay.example.com", ["vendor-opus", "vendor-mini", "vendor-flash"]),
    ).toEqual({
      primary: "vendor-opus",
      opus: "vendor-opus",
      sonnet: "vendor-opus",
      haiku: "vendor-mini",
      subagent: "vendor-mini",
    });
    expect(
      envByModels("https://relay.example.com", ["alpha[1m]", "alpha-flash[1m]", "beta-mini"]),
    ).toEqual({
      primary: "alpha[1m]",
      opus: "alpha[1m]",
      sonnet: "alpha[1m]",
      haiku: "beta-mini",
      subagent: "beta-mini",
    });
    expect(envByModels("https://relay.example.com", ["solo-pro"])).toEqual({
      primary: "solo-pro",
      opus: "solo-pro",
      sonnet: "solo-pro",
      haiku: "solo-pro",
      subagent: "solo-pro",
    });
    expect(
      envByModels("https://api.deepseek.com/anthropic", ["deepseek-flash[1m]", "deepseek-v4-pro"]),
    ).toEqual({
      primary: "deepseek-flash[1m]",
      opus: "deepseek-flash[1m]",
      sonnet: "deepseek-flash[1m]",
      haiku: "deepseek-flash",
      subagent: "deepseek-flash",
    });
    expect(
      envByModels("https://api.deepseek.com/anthropic", ["deepseek-v4-pro", "deepseek-flash"]),
    ).toEqual({
      primary: "deepseek-v4-pro",
      opus: "deepseek-v4-pro",
      sonnet: "deepseek-v4-pro",
      haiku: "deepseek-flash",
      subagent: "deepseek-flash",
    });
  });

  it("preserves legacy model variables when models is omitted and removes them for an empty list", () => {
    const existing = [
      variable("HTTP_PROXY", "http://proxy.local:8080", false),
      variable("ANTHROPIC_MODEL", "claude-opus-custom", false),
      variable("ANTHROPIC_DEFAULT_OPUS_MODEL", "claude-opus-custom", false),
      variable("ANTHROPIC_DEFAULT_SONNET_MODEL", "claude-sonnet-custom", false),
      variable("ANTHROPIC_DEFAULT_HAIKU_MODEL", "claude-haiku-custom", false),
      variable("CLAUDE_CODE_SUBAGENT_MODEL", "claude-haiku-custom", false),
    ];
    const legacy = applyCliRelayEnvironment(CLAUDE, existing, {
      baseUrl: "https://relay.example.com",
      apiKey: "sk-new",
      keepExistingSecret: false,
    });
    expect(legacy.slice(0, 1)).toStrictEqual([existing[0]]);
    expect(
      legacy.filter((entry) =>
        modelEnvNames.includes(entry.name as (typeof modelEnvNames)[number]),
      ),
    ).toStrictEqual(existing.slice(1));

    const cleared = applyCliRelayEnvironment(CLAUDE, existing, {
      baseUrl: "https://relay.example.com",
      apiKey: "sk-new",
      keepExistingSecret: false,
      models: [],
    });
    expect(
      cleared.some((entry) => modelEnvNames.includes(entry.name as (typeof modelEnvNames)[number])),
    ).toBe(false);

    const blank = applyCliRelayEnvironment(CLAUDE, existing, {
      baseUrl: "https://relay.example.com",
      apiKey: "sk-new",
      keepExistingSecret: false,
      models: [" ", "\t"],
    });
    expect(
      blank.some((entry) => modelEnvNames.includes(entry.name as (typeof modelEnvNames)[number])),
    ).toBe(false);

    const deduped = applyCliRelayEnvironment(CLAUDE, [], {
      baseUrl: "https://relay.example.com",
      apiKey: "",
      keepExistingSecret: false,
      models: [" m1 ", "", "m1", "m2"],
    });
    expect(deduped.find((entry) => entry.name === "ANTHROPIC_MODEL")?.value).toBe("m1");
    expect(deduped.find((entry) => entry.name === "ANTHROPIC_DEFAULT_HAIKU_MODEL")?.value).toBe(
      "m1",
    );
  });

  it("strips managed relay variables when the Base URL is cleared, keeping non-relay vars and custom timeout/traffic overrides", () => {
    const proxy = variable("HTTP_PROXY", "http://proxy.local:8080", false);
    const custom = variable("MY_FLAG", "1", false);
    const managed = CLAUDE_MANAGED_RELAY_ENVIRONMENT_NAMES.map((name, index) =>
      variable(name, `value-${index}`, name.includes("TOKEN") || name.includes("API_KEY")),
    );
    const customOverrides = managed.filter(
      (entry) =>
        entry.name === "API_TIMEOUT_MS" ||
        entry.name === "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
    );
    const existing = [proxy, ...managed, custom];

    const cleared = applyCliRelayEnvironment(CLAUDE, existing, {
      baseUrl: "   ",
      apiKey: "",
      keepExistingSecret: false,
      models: deepSeekModels,
    });
    expect(cleared).toStrictEqual([proxy, custom, ...customOverrides]);

    const kept = applyCliRelayEnvironment(CLAUDE, existing, {
      baseUrl: "",
      apiKey: "",
      keepExistingSecret: true,
    });
    expect(kept.slice(0, 2)).toStrictEqual([proxy, custom]);
    expect(
      kept.some(
        (entry) => entry.name === "ANTHROPIC_API_KEY" || entry.name === "ANTHROPIC_AUTH_TOKEN",
      ),
    ).toBe(true);
    expect(
      kept.some(
        (entry) =>
          entry.name === "ANTHROPIC_MODEL" ||
          entry.name === "CLAUDE_CODE_EFFORT_LEVEL" ||
          entry.name === "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
      ),
    ).toBe(false);

    const keyOnly = applyCliRelayEnvironment(CLAUDE, existing, {
      baseUrl: "",
      apiKey: " sk-only ",
      keepExistingSecret: false,
    });
    expect(keyOnly).toStrictEqual([
      proxy,
      custom,
      { name: "ANTHROPIC_AUTH_TOKEN", value: "sk-only", sensitive: true },
      ...customOverrides,
    ]);
  });

  it("emits DeepSeek timeout and relay traffic defaults, keeps custom overrides, and strips defaults when leaving DeepSeek", () => {
    const relayDraft = (baseUrl: string) => ({ baseUrl, apiKey: "sk", keepExistingSecret: false });
    const valueOf = (
      applied: ReadonlyArray<EnvironmentVariable>,
      name: "API_TIMEOUT_MS" | "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
    ) => applied.find((entry) => entry.name === name)?.value;

    const deepSeek = applyCliRelayEnvironment(
      CLAUDE,
      [],
      relayDraft("https://api.deepseek.com/anthropic"),
    );
    expect(valueOf(deepSeek, "API_TIMEOUT_MS")).toBe("600000");
    expect(valueOf(deepSeek, "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC")).toBe("1");

    const leftDeepSeek = applyCliRelayEnvironment(
      CLAUDE,
      deepSeek,
      relayDraft("https://relay.example.com"),
    );
    expect(valueOf(leftDeepSeek, "API_TIMEOUT_MS")).toBeUndefined();
    expect(valueOf(leftDeepSeek, "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC")).toBe("1");

    const customized = [
      variable("API_TIMEOUT_MS", "300000", false),
      variable("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "0", false),
    ];
    for (const baseUrl of ["https://api.deepseek.com/anthropic", "https://relay.example.com", ""]) {
      const applied = applyCliRelayEnvironment(CLAUDE, customized, relayDraft(baseUrl));
      expect(valueOf(applied, "API_TIMEOUT_MS")).toBe("300000");
      expect(valueOf(applied, "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC")).toBe("0");
    }

    const cleared = applyCliRelayEnvironment(CLAUDE, deepSeek, relayDraft(""));
    expect(valueOf(cleared, "API_TIMEOUT_MS")).toBeUndefined();
    expect(valueOf(cleared, "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC")).toBeUndefined();
  });

  it("∀ base URL switches keep timeout/traffic defaults consistent and idempotent", () => {
    const baseUrls = [
      "https://api.deepseek.com/anthropic",
      "https://relay.example.com",
      "",
    ] as const;
    const optionalVariable = (name: string, values: ReadonlyArray<string>) =>
      fc.option(
        fc.constantFrom(...values).map((value) => variable(name, value, false)),
        { nil: undefined },
      );

    fc.assert(
      fc.property(
        arbitraryVariables,
        optionalVariable("API_TIMEOUT_MS", ["600000", "300000", "900000"]),
        optionalVariable("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", ["1", "0", "true"]),
        fc.array(fc.constantFrom(...baseUrls), { minLength: 1, maxLength: 4 }),
        (others, timeout, traffic, switches) => {
          let current: ReadonlyArray<EnvironmentVariable> = [
            ...others.filter((entry) => !entry.name.startsWith("ANTHROPIC_")),
            ...(timeout === undefined ? [] : [timeout]),
            ...(traffic === undefined ? [] : [traffic]),
          ];
          const customTimeout = timeout?.value === "600000" ? undefined : timeout?.value;
          for (const baseUrl of switches) {
            const draft = { baseUrl, apiKey: "", keepExistingSecret: true };
            current = applyCliRelayEnvironment(CLAUDE, current, draft);
            const valueOf = (name: string) => current.find((entry) => entry.name === name)?.value;

            const expectedTimeout =
              customTimeout ?? (isDeepSeekClaudeRelayUrl(baseUrl) ? "600000" : undefined);
            expect(valueOf("API_TIMEOUT_MS")).toBe(expectedTimeout);
            const expectedTraffic =
              baseUrl.length > 0
                ? (traffic?.value ?? "1")
                : traffic?.value === "1"
                  ? undefined
                  : traffic?.value;
            expect(valueOf("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC")).toBe(expectedTraffic);
            expect(applyCliRelayEnvironment(CLAUDE, current, draft)).toStrictEqual(current);
          }
        },
      ),
      { numRuns: 250 },
    );
  });

  it("handles explicit effort/compact overrides and cleans stale DeepSeek values when leaving DeepSeek", () => {
    const explicit = applyCliRelayEnvironment(CLAUDE, [], {
      baseUrl: "https://api.deepseek.com/anthropic",
      apiKey: "sk",
      keepExistingSecret: false,
      effortLevel: " high ",
      autoCompactWindow: " 300000 ",
    });
    expect(explicit.find((entry) => entry.name === "CLAUDE_CODE_EFFORT_LEVEL")?.value).toBe("high");
    expect(explicit.find((entry) => entry.name === "CLAUDE_CODE_AUTO_COMPACT_WINDOW")?.value).toBe(
      "300000",
    );

    const stale = [
      variable("CLAUDE_CODE_EFFORT_LEVEL", "max", false),
      variable("CLAUDE_CODE_AUTO_COMPACT_WINDOW", "786432", false),
    ];
    const switched = applyCliRelayEnvironment(CLAUDE, stale, {
      baseUrl: "https://openrouter.ai/api",
      apiKey: "sk",
      keepExistingSecret: false,
    });
    expect(
      switched.some(
        (entry) =>
          entry.name === "CLAUDE_CODE_EFFORT_LEVEL" ||
          entry.name === "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
      ),
    ).toBe(false);

    const custom = [
      variable("CLAUDE_CODE_EFFORT_LEVEL", "high", false),
      variable("CLAUDE_CODE_AUTO_COMPACT_WINDOW", "300000", false),
    ];
    const preserved = applyCliRelayEnvironment(CLAUDE, custom, {
      baseUrl: "https://openrouter.ai/api",
      apiKey: "sk",
      keepExistingSecret: false,
    });
    expect(preserved.filter((entry) => entry.name === "CLAUDE_CODE_EFFORT_LEVEL")).toStrictEqual([
      custom[0],
    ]);
    expect(
      preserved.filter((entry) => entry.name === "CLAUDE_CODE_AUTO_COMPACT_WINDOW"),
    ).toStrictEqual([custom[1]]);

    const clearedExplicit = applyCliRelayEnvironment(CLAUDE, custom, {
      baseUrl: "https://openrouter.ai/api",
      apiKey: "sk",
      keepExistingSecret: false,
      effortLevel: "",
      autoCompactWindow: "   ",
    });
    expect(
      clearedExplicit.some(
        (entry) =>
          entry.name === "CLAUDE_CODE_EFFORT_LEVEL" ||
          entry.name === "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
      ),
    ).toBe(false);
  });

  it("∀ model lists maps primary/fast deterministically and stays idempotent", () => {
    const modelArbitrary = fc.oneof(
      fc.stringMatching(/^[A-Za-z][A-Za-z0-9._-]{0,11}$/),
      fc.constantFrom(
        "deepseek-flash[1m]",
        "deepseek-flash",
        "vendor-flash[1m]",
        "vendor-haiku",
        "vendor-mini",
        "",
        "  ",
      ),
    );
    fc.assert(
      fc.property(
        fc.constantFrom("https://api.deepseek.com/anthropic", "https://relay.example.com"),
        fc.array(modelArbitrary, { maxLength: 8 }),
        (baseUrl, rawModels) => {
          const models = normalizeModels(rawModels);
          const draft: CliRelaySettingsDraft = {
            baseUrl,
            apiKey: "sk-key",
            keepExistingSecret: false,
            models: rawModels,
          };
          const applied = applyCliRelayEnvironment(CLAUDE, [], draft);
          expect(applyCliRelayEnvironment(CLAUDE, applied, draft)).toStrictEqual(applied);
          expect(new Set(applied.map((entry) => entry.name)).size).toBe(applied.length);

          const valueOf = (name: string) => applied.find((entry) => entry.name === name)?.value;
          if (models.length === 0) {
            for (const name of modelEnvNames) expect(valueOf(name)).toBeUndefined();
            return;
          }

          const primary = models[0]!;
          const lowerPrimary = primary.toLowerCase();
          const deepSeek =
            isDeepSeekClaudeRelayUrl(baseUrl) || lowerPrimary.startsWith("deepseek-flash");
          const deepSeekFlash =
            deepSeek &&
            (models.includes("deepseek-flash") || lowerPrimary === "deepseek-flash[1m]");
          const matching = models.filter((model) => /haiku|flash|mini|fast|lite|nano/i.test(model));
          const preferred =
            matching.find((model) => !model.toLowerCase().includes("[1m]")) ?? matching[0];
          const fast = deepSeekFlash ? "deepseek-flash" : (preferred ?? primary);

          expect(valueOf("ANTHROPIC_MODEL")).toBe(primary);
          expect(valueOf("ANTHROPIC_DEFAULT_OPUS_MODEL")).toBe(primary);
          expect(valueOf("ANTHROPIC_DEFAULT_SONNET_MODEL")).toBe(primary);
          expect(valueOf("ANTHROPIC_DEFAULT_HAIKU_MODEL")).toBe(fast);
          expect(valueOf("CLAUDE_CODE_SUBAGENT_MODEL")).toBe(fast);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ drafts preserve non-relay order, unique names and clear every managed variable", () => {
    const arbitraryClaudeVariables = fc
      .array(arbitraryVariable, { maxLength: 6 })
      .map((entries) => entries.filter((entry) => entry.name !== "ANTHROPIC_BASE_URL"));
    const managedArbitrary = fc.constantFrom(...CLAUDE_MANAGED_RELAY_ENVIRONMENT_NAMES);
    const managedSet = new Set<string>(CLAUDE_MANAGED_RELAY_ENVIRONMENT_NAMES);
    // 清除中转后仅凭据与用户自定义的超时/流量开关可留存（managed-* 取值都不是默认值）。
    const keptOnClear = new Set([
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_API_KEY",
      "API_TIMEOUT_MS",
      "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
    ]);

    fc.assert(
      fc.property(
        arbitraryClaudeVariables,
        fc.array(managedArbitrary, { maxLength: 4 }),
        arbitraryDraft,
        fc.array(fc.constantFrom(...deepSeekModels, "m", ""), { maxLength: 4 }),
        (existing, managedNames, draft, models) => {
          const input = [
            ...existing,
            ...managedNames.map((name, index) =>
              variable(name, `managed-${index}`, name.includes("TOKEN")),
            ),
          ];
          const applied = applyCliRelayEnvironment(CLAUDE, input, { ...draft, models });
          const expectedOthers = uniqueByName(input.filter((entry) => !managedSet.has(entry.name)));
          expect(applied.slice(0, expectedOthers.length)).toStrictEqual([...expectedOthers]);
          expect(new Set(applied.map((entry) => entry.name)).size).toBe(applied.length);
          expect(applyCliRelayEnvironment(CLAUDE, applied, { ...draft, models })).toStrictEqual(
            applied,
          );

          if (draft.baseUrl.trim().length === 0) {
            expect(
              applied.slice(expectedOthers.length).every((entry) => keptOnClear.has(entry.name)),
            ).toBe(true);
            expect(
              applied.some((entry) => managedSet.has(entry.name) && !keptOnClear.has(entry.name)),
            ).toBe(false);
          } else {
            expect(applied.some((entry) => entry.name === "ANTHROPIC_BASE_URL")).toBe(true);
          }
        },
      ),
      { numRuns: 250 },
    );
  });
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
      { numRuns: 250 },
    );
  });
});

describe("filterDiscoveredRelayModels", () => {
  const arbitraryDiscoveredModels = fc
    .uniqueArray(
      fc.record({
        id: cleanModelId,
        label: fc.option(fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,12}$/), {
          nil: undefined,
        }),
        ownedBy: fc.option(fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,12}$/), {
          nil: undefined,
        }),
      }),
      { maxLength: 8, selector: (model) => model.id },
    )
    .map((models): DiscoveredRelayModel[] =>
      models.map((model) => ({
        id: model.id,
        ...(model.label === undefined ? {} : { label: model.label }),
        ...(model.ownedBy === undefined ? {} : { ownedBy: model.ownedBy }),
      })),
    );
  const arbitraryFilterQuery = fc.oneof(
    fc.constantFrom("", "  ", "\t\n"),
    fc.string({ maxLength: 6 }),
    fc.constantFrom("gpt", "MODEL", "relay", "a", "."),
  );
  const arbitrarySelectedModels = fc.array(
    fc.oneof(cleanModelId, paddedModelId, fc.constantFrom("@manual-a", "@manual-b")),
    { maxLength: 8 },
  );

  it("scopes filtered select-all and clear to visible models while preserving the rest", () => {
    fc.assert(
      fc.property(
        arbitraryDiscoveredModels,
        arbitraryFilterQuery,
        arbitrarySelectedModels,
        (models, filter, selected) => {
          const visibleModels = filterDiscoveredRelayModels(models, filter);
          const visibleIds = visibleModels.map((model) => model.id);
          const normalizedFilter = filter.trim().toLowerCase();
          const expectedVisible =
            normalizedFilter.length === 0
              ? models
              : models.filter((model) => {
                  const haystacks = [model.id, model.label, model.ownedBy];
                  return haystacks.some(
                    (value) =>
                      value !== undefined && value.toLowerCase().includes(normalizedFilter),
                  );
                });

          expect(visibleModels).toStrictEqual(expectedVisible);
          if (normalizedFilter.length === 0) {
            expect(visibleIds).toStrictEqual(models.map((model) => model.id));
          }

          const visibleSet = new Set(visibleIds);
          const normalizedSelected = normalizeModels(selected);
          const selectedAll = selectAllDiscoveredRelayModels(selected, visibleIds);

          expect(selectedAll).toStrictEqual(normalizeModels([...selected, ...visibleIds]));
          for (const id of visibleIds) expect(selectedAll).toContain(id);
          const hiddenDiscoveredIds = normalizeModels(models.map((model) => model.id)).filter(
            (id) => !visibleSet.has(id),
          );
          for (const id of hiddenDiscoveredIds) {
            expect(selectedAll.includes(id)).toBe(normalizedSelected.includes(id));
          }

          const cleared = clearDiscoveredRelayModels(selectedAll, visibleIds);
          expect(cleared).toStrictEqual(normalizedSelected.filter((id) => !visibleSet.has(id)));
          for (const id of visibleIds) expect(cleared).not.toContain(id);
          for (const id of normalizedSelected) {
            if (!visibleSet.has(id)) expect(cleared).toContain(id);
          }
        },
      ),
      { numRuns: 250 },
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
      { numRuns: 250 },
    );
  });

  it("toggles a discovered model on and off without disturbing the rest", () => {
    expect(toggleDiscoveredRelayModel(["a", "b"], "a")).toStrictEqual(["b"]);
    expect(toggleDiscoveredRelayModel(["a", "b"], "c")).toStrictEqual(["a", "b", "c"]);
    expect(toggleDiscoveredRelayModel(["a", "b", "a"], "a")).toStrictEqual(["b"]);
    expect(toggleDiscoveredRelayModel([" a ", "b", "", " a "], " a ")).toStrictEqual(["b"]);
    expect(toggleDiscoveredRelayModel([], " gpt-4o ")).toStrictEqual(["gpt-4o"]);
    expect(toggleDiscoveredRelayModel(["gpt-4o"], "   ")).toStrictEqual(["gpt-4o"]);
    expect(toggleDiscoveredRelayModel(["4-", "A"], "4-")).toStrictEqual(["A"]);
    expect(toggleDiscoveredRelayModel(["A"], "4-")).toStrictEqual(["A", "4-"]);

    fc.assert(
      fc.property(
        fc.uniqueArray(cleanModelId, { maxLength: 6 }),
        cleanModelId,
        (selected, modelId) => {
          const toggled = toggleDiscoveredRelayModel(selected, modelId);
          const expected = selected.includes(modelId)
            ? selected.filter((id) => id !== modelId)
            : [...selected, modelId];
          const expectedRoundTrip = selected.includes(modelId)
            ? [...selected.filter((id) => id !== modelId), modelId]
            : selected;

          expect(toggled).toStrictEqual(expected);
          expect(toggleDiscoveredRelayModel(toggled, modelId)).toStrictEqual(expectedRoundTrip);
        },
      ),
      { numRuns: 250 },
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
      { numRuns: 250 },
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
      { numRuns: 250 },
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
      { numRuns: 250 },
    );
  });
});

describe("providerDriverDiscoveryProtocol", () => {
  const n9 = ProviderDriverKind.make("n9");
  const validProtocols = ["anthropic", "openai-responses", "openai-chat"] as const;

  it("maps built-in relay drivers and validates the n9 raw protocol", () => {
    expect(providerDriverDiscoveryProtocol(CLAUDE)).toBe("anthropic");
    expect(providerDriverDiscoveryProtocol(CODEX)).toBe("openai-responses");
    for (const protocol of validProtocols) {
      expect(providerDriverDiscoveryProtocol(n9, protocol)).toBe(protocol);
    }
    for (const invalid of [undefined, "", " google ", "ANTHROPIC", "bogus"]) {
      expect(providerDriverDiscoveryProtocol(n9, invalid)).toBe("openai-chat");
    }
    for (const driver of [
      ProviderDriverKind.make("pi"),
      ProviderDriverKind.make("opencode"),
      null,
      undefined,
    ]) {
      expect(providerDriverDiscoveryProtocol(driver, "anthropic")).toBeNull();
    }
  });

  it("agrees with the relay protocol table for arbitrary driver and protocol input", () => {
    const drivers = [
      CLAUDE,
      CODEX,
      n9,
      ProviderDriverKind.make("pi"),
      ProviderDriverKind.make("opencode"),
      null,
      undefined,
    ];
    const rawProtocols = fc.oneof(
      fc.constantFrom(...validProtocols),
      fc.string(),
      fc.constant<string | undefined>(undefined),
    );
    fc.assert(
      fc.property(fc.constantFrom(...drivers), rawProtocols, (driver, rawProtocol) => {
        const result = providerDriverDiscoveryProtocol(driver, rawProtocol);
        if (driver === CLAUDE) {
          expect(result).toBe("anthropic");
        } else if (driver === CODEX) {
          expect(result).toBe("openai-responses");
        } else if (driver === n9) {
          expect(result).toBe(
            typeof rawProtocol === "string" &&
              (validProtocols as ReadonlyArray<string>).includes(rawProtocol)
              ? rawProtocol
              : "openai-chat",
          );
        } else {
          expect(result).toBeNull();
        }
      }),
      { numRuns: 250 },
    );
  });
});

describe("mergeRelayCustomModels", () => {
  const capabilities: ModelCapabilities = {
    optionDescriptors: [{ id: "thinking", label: "Thinking", type: "boolean", currentValue: true }],
  };

  it("trims, drops blanks, deduplicates slugs in first-seen order and emits plain strings", () => {
    expect(
      mergeRelayCustomModels({
        existingCustomModels: [" old-model "],
        selectedSlugs: [" gpt-4o ", "", "gpt-4o", " deepseek-chat ", "  "],
        discoveredMetadataById: { "old-model": { id: "old-model", label: "Old Model" } },
      }),
    ).toStrictEqual(["gpt-4o", "deepseek-chat"]);
  });

  it("persists valid discovered contextWindow and readable labels without empty metadata", () => {
    const discoveredMetadataById = new Map<string, DiscoveredRelayModel>([
      ["relay-a", { id: "relay-a", label: "Relay A", contextWindow: 65_536 }],
      ["relay-b", { id: "relay-b", label: "relay-b", contextWindow: 0 }],
      ["relay-c", { id: "relay-c", contextWindow: 1.5 }],
      ["relay-d", { id: "relay-d", label: "  Relay D  ", contextWindow: 1 }],
    ]);
    expect(
      mergeRelayCustomModels({
        selectedSlugs: ["relay-a", "relay-b", "relay-c", "relay-d"],
        discoveredMetadataById,
      }),
    ).toStrictEqual([
      { slug: "relay-a", name: "Relay A", contextWindow: 65_536 },
      "relay-b",
      "relay-c",
      { slug: "relay-d", name: "Relay D", contextWindow: 1 },
    ]);
  });

  it("preserves existing name, capabilities and contextWindow while letting new valid windows win", () => {
    expect(
      mergeRelayCustomModels({
        existingCustomModels: [
          "plain",
          {
            slug: "existing-named",
            name: "Pretty Name",
            capabilities,
            contextWindow: 32_768,
          },
          { slug: "existing-window", contextWindow: 8_192 },
          { slug: "existing-invalid", contextWindow: 0 },
          { slug: "same-name", name: "same-name" },
        ],
        selectedSlugs: [
          "plain",
          "existing-named",
          "existing-window",
          "existing-invalid",
          "same-name",
        ],
        discoveredMetadataById: {
          "existing-named": {
            id: "existing-named",
            label: "New Label",
            contextWindow: 128_000,
          },
          "existing-window": {
            id: "existing-window",
            label: "Pretty Window",
            contextWindow: Number.NaN,
          },
          "existing-invalid": {
            id: "existing-invalid",
            label: "Bad Window",
            contextWindow: 0,
          },
          "same-name": { id: "same-name", label: "Discovered Name" },
        },
      }),
    ).toStrictEqual([
      "plain",
      {
        slug: "existing-named",
        name: "Pretty Name",
        capabilities,
        contextWindow: 128_000,
      },
      { slug: "existing-window", name: "Pretty Window", contextWindow: 8_192 },
      { slug: "existing-invalid", name: "Bad Window" },
      { slug: "same-name", name: "Discovered Name" },
    ]);
  });

  it("preserves supportsTextGeneration and excludes image models from text choices", () => {
    expect(
      mergeRelayCustomModels({
        existingCustomModels: [
          { slug: "text-only", supportsTextGeneration: false },
          { slug: "gpt-image-1" },
        ],
        selectedSlugs: ["gpt-4o", "gpt-image-1", "text-only"],
        discoveredMetadataById: {
          "gpt-4o": { id: "gpt-4o", supportsTextGeneration: true },
          "text-only": { id: "text-only", supportsTextGeneration: false },
        },
      }),
    ).toStrictEqual([
      { slug: "gpt-4o", supportsTextGeneration: true },
      { slug: "gpt-image-1", supportsTextGeneration: false },
      { slug: "text-only", supportsTextGeneration: false },
    ]);
  });

  it("accepts record and map metadata identically", () => {
    const model: DiscoveredRelayModel = { id: "m", label: "Model M", contextWindow: 4_096 };
    const fromRecord = mergeRelayCustomModels({
      selectedSlugs: ["m"],
      discoveredMetadataById: { m: model },
    });
    const fromMap = mergeRelayCustomModels({
      selectedSlugs: ["m"],
      discoveredMetadataById: new Map([["m", model]]),
    });
    expect(fromRecord).toStrictEqual(fromMap);
  });

  it("preserves metadata and remains idempotent across arbitrary slugs and windows", () => {
    const labelArbitrary = fc.oneof(
      fc.constant<string | undefined>(undefined),
      fc.constant(""),
      fc.constant("   "),
      fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,11}$/),
    );
    const windowArbitrary = fc.oneof(
      fc.integer({ min: 1, max: 1_000_000 }),
      fc.constantFrom(0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY),
    );
    const rawSlugArbitrary = fc.oneof(
      cleanModelId,
      cleanModelId.map((slug) => ` ${slug} `),
      fc.constantFrom("", "   "),
    );
    const discoveredMetadataArbitrary = fc
      .array(fc.tuple(cleanModelId, labelArbitrary, windowArbitrary), { maxLength: 6 })
      .map((entries) => {
        const byId = new Map<string, DiscoveredRelayModel>();
        for (const [id, label, window] of entries) {
          if (byId.has(id)) continue;
          byId.set(id, {
            id,
            ...(label === undefined ? {} : { label }),
            ...(Number.isFinite(window) ? { contextWindow: window } : {}),
          });
        }
        return byId;
      });
    const existingModelArbitrary = fc
      .tuple(cleanModelId, labelArbitrary, windowArbitrary, fc.boolean())
      .map(([slug, name, window, withCapabilities]) => {
        if (name === undefined && !Number.isFinite(window) && !withCapabilities) return slug;
        return {
          slug,
          ...(name === undefined ? {} : { name }),
          ...(Number.isFinite(window) ? { contextWindow: window } : {}),
          ...(withCapabilities ? { capabilities } : {}),
        };
      });

    fc.assert(
      fc.property(
        fc.array(rawSlugArbitrary, { maxLength: 8 }),
        fc.array(existingModelArbitrary, { maxLength: 6 }),
        discoveredMetadataArbitrary,
        (rawSlugs, existingCustomModels, discoveredMetadataById) => {
          const merged = mergeRelayCustomModels({
            existingCustomModels,
            selectedSlugs: rawSlugs,
            discoveredMetadataById,
          });

          expect(
            merged.map((model) => (typeof model === "string" ? model : model.slug)),
          ).toStrictEqual(normalizeModels(rawSlugs));
          for (const model of merged) {
            if (typeof model !== "string") {
              expect(model.slug).toBe(model.slug.trim());
              if (model.name !== undefined) {
                expect(model.name.trim().length).toBeGreaterThan(0);
                expect(model.name.trim()).not.toBe(model.slug);
              }
              if (model.contextWindow !== undefined) {
                expect(Number.isSafeInteger(model.contextWindow)).toBe(true);
                expect(model.contextWindow).toBeGreaterThanOrEqual(1);
              }
            }
          }
          expect(
            mergeRelayCustomModels({
              existingCustomModels: merged,
              selectedSlugs: rawSlugs,
              discoveredMetadataById,
            }),
          ).toStrictEqual(merged);
        },
      ),
      { numRuns: 250 },
    );
  });
});
