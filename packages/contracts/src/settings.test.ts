import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { DEFAULT_READ_ALOUD_SETTINGS } from "./readAloud.ts";
import { type CommandId, ProjectId } from "./baseSchemas.ts";
import {
  ProviderDriverKind,
  ProviderInstanceEnvironment,
  ProviderInstanceId,
} from "./providerInstance.ts";
import {
  ClientSettingsSchema,
  ClaudeSettings,
  DEFAULT_SERVER_SETTINGS,
  isNullableProjectSettingsOverride,
  requiredScopesForProjectMutation,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
  ServerSettings,
  ServerSettingsPatch,
  withIdleCompaction,
} from "./settings.ts";

const decodeClientSettings = Schema.decodeUnknownSync(ClientSettingsSchema);
const encodeClientSettings = Schema.encodeSync(ClientSettingsSchema);
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const encodeProviderInstanceEnvironment = Schema.encodeSync(ProviderInstanceEnvironment);
const decodeProviderInstanceEnvironment = Schema.decodeSync(ProviderInstanceEnvironment);
// The environment variable shape builds released before secret references decode.
const decodeStringOnlyEnvironment = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({ name: Schema.String, value: Schema.String, sensitive: Schema.Boolean }),
  ),
);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodeServerSettingsPatch = Schema.encodeSync(ServerSettingsPatch);
const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);
const encodeClaudeSettings = Schema.encodeSync(ClaudeSettings);

describe("dynamic workflow permission settings", () => {
  it("defaults the keyword on and the scale suggestion to large", () => {
    const settings = decodeServerSettings({});
    expect(settings.dynamicWorkflowKeywordEnabled).toBe(true);
    expect(settings.dynamicWorkflowScaleSuggestion).toBe("large");
    expect(DEFAULT_SERVER_SETTINGS.dynamicWorkflowKeywordEnabled).toBe(true);
    expect(DEFAULT_SERVER_SETTINGS.dynamicWorkflowScaleSuggestion).toBe("large");
  });

  it("accepts every scale suggestion and rejects unknown ones", () => {
    for (const scale of ["small", "medium", "large", "unrestricted"] as const) {
      expect(decodeServerSettingsPatch({ dynamicWorkflowScaleSuggestion: scale })).toEqual({
        dynamicWorkflowScaleSuggestion: scale,
      });
    }
    expect(() => decodeServerSettingsPatch({ dynamicWorkflowScaleSuggestion: "huge" })).toThrow();
  });
});

describe("workflow switch defaults", () => {
  const switches = ["workflowsEnabled", "dynamicWorkflowKeywordEnabled"] as const;

  it("turns every switch on when the stored settings omit it", () => {
    // Settings saved before N9 Harness was removed still hold its switch.
    const settings = decodeServerSettings({ n9HarnessEnabled: true });
    expect(settings).not.toHaveProperty("n9HarnessEnabled");
    for (const key of switches) {
      expect(settings[key]).toBe(true);
      expect(DEFAULT_SERVER_SETTINGS[key]).toBe(true);
    }
  });

  it("keeps an explicit false so each switch can still be turned off", () => {
    for (const key of switches) {
      const settings = decodeServerSettings({ [key]: false });
      expect(settings[key]).toBe(false);
      expect(encodeServerSettings(settings)[key]).toBe(false);
      expect(decodeServerSettingsPatch({ [key]: false })).toEqual({ [key]: false });
    }
  });

  it("round-trips every stored boolean and defaults an omitted switch on", () => {
    fc.assert(
      fc.property(fc.constantFrom(...switches), fc.boolean(), (key, value) => {
        const decoded = decodeServerSettings({ [key]: value });
        expect(decoded[key]).toBe(value);
        expect(decodeServerSettings(encodeServerSettings(decoded))[key]).toBe(value);
        expect(decodeServerSettingsPatch({ [key]: value })).toEqual({ [key]: value });
      }),
    );
    fc.assert(
      fc.property(fc.constantFrom(...switches), (key) => {
        expect(decodeServerSettings({})[key]).toBe(true);
        expect(DEFAULT_SERVER_SETTINGS[key]).toBe(true);
      }),
    );
  });
});

describe("process mode settings", () => {
  it("defaults routing off and keeps no per-thread overrides", () => {
    const settings = decodeServerSettings({});
    expect(settings.processModeDefault).toBe(false);
    expect(DEFAULT_SERVER_SETTINGS.processModeDefault).toBe(false);
    expect(settings.processModeByThread).toEqual({});
    expect(DEFAULT_SERVER_SETTINGS.processModeByThread).toEqual({});
    expect(settings.roleModels).toBe("");
    expect(DEFAULT_SERVER_SETTINGS.roleModels).toBe("");
  });

  it("decodes process mode and role model patches and rejects wrong types", () => {
    expect(
      decodeServerSettingsPatch({
        processModeDefault: false,
        roleModels: "judgment: judge-a\nbuilder: work-a",
      }),
    ).toEqual({
      processModeDefault: false,
      roleModels: "judgment: judge-a\nbuilder: work-a",
    });
    expect(() => decodeServerSettingsPatch({ processModeDefault: "off" })).toThrow();
    expect(() => decodeServerSettingsPatch({ roleModels: 42 })).toThrow();
  });

  it("decodes per-thread overrides and rejects non-boolean values", () => {
    expect(
      decodeServerSettingsPatch({ processModeByThread: { "thread-1": false, "thread-2": true } }),
    ).toEqual({ processModeByThread: { "thread-1": false, "thread-2": true } });
    expect(() =>
      decodeServerSettingsPatch({ processModeByThread: { "thread-1": "off" } }),
    ).toThrow();
  });
});

describe("process role model selections", () => {
  const keys = [
    "requirementsModelSelection",
    "builderModelSelection",
    "interrogateModelSelection",
  ] as const;
  const selection = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.6",
  };

  it("defaults all three selections to null", () => {
    const settings = decodeServerSettings({});
    for (const key of keys) {
      expect(settings[key]).toBeNull();
      expect(DEFAULT_SERVER_SETTINGS[key]).toBeNull();
    }
  });

  it("decodes patched selections and resets them with null", () => {
    for (const key of keys) {
      const patch = { [key]: selection };
      expect(decodeServerSettingsPatch(patch)).toEqual(patch);
      expect(decodeServerSettings(patch)[key]).toEqual(selection);
      expect(decodeServerSettingsPatch({ [key]: null })).toEqual({ [key]: null });
      expect(decodeServerSettings({ [key]: null })[key]).toBeNull();
    }
  });

  it("marks just the role model selections as nullable project overrides", () => {
    for (const key of keys) expect(isNullableProjectSettingsOverride(key)).toBe(true);
    expect(isNullableProjectSettingsOverride("processModeDefault")).toBe(false);
    expect(isNullableProjectSettingsOverride("roleModels")).toBe(false);
  });

  it("round-trips process routing and role models through settings, patches and project overrides", () => {
    const selectionArbitrary = fc.record({
      instanceId: fc
        .constantFrom("codex", "claude", "kiro")
        .map((id) => ProviderInstanceId.make(id)),
      model: fc.oneof(fc.constantFrom("gpt-5.6", "claude-sonnet-5", "default"), fc.uuid()),
    });
    const nullableSelection = fc.option(selectionArbitrary, { nil: null });
    fc.assert(
      fc.property(
        nullableSelection,
        nullableSelection,
        nullableSelection,
        fc.boolean(),
        fc.string(),
        (
          requirementsModelSelection,
          builderModelSelection,
          interrogateModelSelection,
          processModeDefault,
          roleModelsInput,
        ) => {
          const fields = {
            processModeDefault,
            roleModels: roleModelsInput.trim(),
            requirementsModelSelection,
            builderModelSelection,
            interrogateModelSelection,
          };
          const decoded = decodeServerSettings(fields);
          expect(decoded).toMatchObject(fields);
          expect(decodeServerSettings(encodeServerSettings(decoded))).toMatchObject(fields);

          const patch = decodeServerSettingsPatch(fields);
          expect(patch).toEqual(fields);
          expect(decodeServerSettingsPatch(encodeServerSettingsPatch(patch))).toEqual(fields);

          const projectId = ProjectId.make("project");
          const overrides = { [projectId]: fields };
          const withOverrides = decodeServerSettings({ projectSettingsOverrides: overrides });
          expect(withOverrides.projectSettingsOverrides[projectId]).toMatchObject(fields);
          expect(
            decodeServerSettings(encodeServerSettings(withOverrides)).projectSettingsOverrides[
              projectId
            ],
          ).toMatchObject(fields);

          const patchWithOverrides = decodeServerSettingsPatch({
            projectSettingsOverrides: overrides,
          });
          expect(patchWithOverrides.projectSettingsOverrides?.[projectId]).toMatchObject(fields);
          expect(
            decodeServerSettingsPatch(encodeServerSettingsPatch(patchWithOverrides))
              .projectSettingsOverrides?.[projectId],
          ).toMatchObject(fields);
        },
      ),
    );
  });
});

describe("storage cleanup settings", () => {
  it("keeps cleanup disabled for existing installations", () => {
    expect(decodeServerSettings({}).worktreeCleanup).toBeNull();
    expect(decodeServerSettings({}).storageCleanup).toEqual({
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
      worktreeKeepWhen: "uncommitted-changes",
      browserArtifactsAfterDays: null,
      logsAfterDays: null,
    });
  });

  it("decodes older custom rules with the default local-file policy", () => {
    const settings = decodeServerSettings({
      worktreeCleanup: {
        mode: "custom",
        rules: {
          worktreeAfterDays: 8,
          worktreeOnMerge: false,
          worktreeOnDelete: false,
          worktreeUnchanged: false,
        },
      },
    });
    expect(settings.worktreeCleanup).toMatchObject({
      rules: { worktreeKeepWhen: "uncommitted-changes" },
    });
    expect(
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } }),
    ).toEqual({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } });
    expect(() =>
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "unknown" } }),
    ).toThrow();
  });
});

describe("ServerSettings secret providers", () => {
  it("stores a provider environment secret reference in a layout older builds still decode", () => {
    const providerInstances = (secret: unknown) => ({
      codex: {
        driver: "codex",
        environment: [
          { name: "OPENAI_API_KEY", sensitive: true, value: "", secret },
          { name: "BASE_URL", value: "https://example.test" },
        ],
      },
    });
    const secret = { provider: "personal", reference: "op://Private/OpenAI/credential" };
    const environment = decodeServerSettings({ providerInstances: providerInstances(secret) })
      .providerInstances[ProviderInstanceId.make("codex")]?.environment;
    expect(environment).toEqual([
      { name: "OPENAI_API_KEY", value: secret, sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    const encoded = encodeProviderInstanceEnvironment(environment ?? []);
    expect(encoded).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true, secret },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);
    expect(decodeProviderInstanceEnvironment(encoded)).toEqual(environment);
    expect(decodeStringOnlyEnvironment(encoded)).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    for (const invalid of [
      { provider: "My Vault", reference: "op://a/b/c" },
      { provider: "personal", reference: " " },
      { provider: "personal", reference: "op://Private/OpenAI\n/credential" },
      { provider: "personal", reference: "x".repeat(1025) },
    ]) {
      expect(() =>
        decodeServerSettings({ providerInstances: providerInstances(invalid) }),
      ).toThrow();
    }
  });
});

describe("custom model settings", () => {
  const capabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [{ id: "high", label: "High", isDefault: true }],
      },
    ],
  };

  it("accepts legacy bare slugs alongside full entries", () => {
    const decoded = decodeClaudeSettings({
      customModels: ["bare-slug", { slug: "named", name: "Named", capabilities }],
    });
    expect(decoded.customModels).toEqual([
      "bare-slug",
      { slug: "named", name: "Named", capabilities },
    ]);
  });

  it("carries a per-model context window through the instance settings", () => {
    const decoded = decodeClaudeSettings({
      customModels: [{ slug: "named", contextWindow: 32_000 }],
    });
    expect(decoded.customModels).toEqual([{ slug: "named", contextWindow: 32_000 }]);
    expect(encodeClaudeSettings(decoded).customModels).toEqual([
      { slug: "named", contextWindow: 32_000 },
    ]);
  });
});

describe("resolveIdleCompaction", () => {
  it("lets a Claude instance override the global default", () => {
    const settings = decodeServerSettings({
      idleCompaction: "off",
      providerInstances: {
        claude_work: { driver: "claudeAgent", config: { idleCompaction: "onReturn" } },
        claude_personal: { driver: "claudeAgent" },
      },
    });
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_work"))).toBe(
      "onReturn",
    );
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_personal"))).toBe("off");
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claudeAgent"))).toBe("off");
  });

  it("keeps the legacy switch a boolean, as shipped clients decode it", () => {
    const encode = Schema.encodeSync(Schema.toCodecJson(ServerSettings));
    for (const mode of ["onReturn", "beforeCacheExpires", "off"] as const) {
      const encoded = encode(withIdleCompaction(DEFAULT_SERVER_SETTINGS, mode)) as {
        readonly compactIdleThreads: unknown;
        readonly idleCompaction: unknown;
      };
      expect(encoded.compactIdleThreads).toBe(mode === "beforeCacheExpires");
      expect(encoded.idleCompaction).toBe(mode);
    }
  });
});

describe("ClientSettings quit confirmation", () => {
  it.each([
    [true, "hold"],
    [false, "direct"],
  ] as const)("migrates the legacy %s value to %s", (legacyValue, mode) => {
    const settings = decodeClientSettings({ confirmQuit: legacyValue });

    expect(settings.confirmQuit).toBe(mode);
    expect(encodeClientSettings(settings).confirmQuit).toBe(mode);
  });
});

describe("provider enabled defaults", () => {
  it("resolves instance enabled state with explicit false winning", () => {
    const cursor = ProviderDriverKind.make("cursor");
    const codex = ProviderDriverKind.make("codex");
    expect(resolveProviderInstanceEnabled({ driver: cursor, config: {} })).toBe(false);
    expect(resolveProviderInstanceEnabled({ driver: codex, config: {} })).toBe(true);
    expect(
      resolveProviderInstanceEnabled({ driver: ProviderDriverKind.make("ollama"), config: {} }),
    ).toBe(true);
    expect(resolveProviderInstanceEnabled({ driver: cursor, enabled: true, config: {} })).toBe(
      true,
    );
    expect(resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: {} })).toBe(
      false,
    );
    expect(resolveProviderInstanceEnabled({ driver: cursor, config: { enabled: true } })).toBe(
      true,
    );
    expect(
      resolveProviderInstanceEnabled({ driver: cursor, enabled: true, config: { enabled: false } }),
    ).toBe(false);
    expect(
      resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: { enabled: true } }),
    ).toBe(false);
  });
});

describe("ServerSettings.sourceControlWritingStyle", () => {
  it.each([
    { legacy: "", mode: "repo_conventions", customInstructions: "" },
    {
      legacy: "  Prefer concise wording.\nKeep issue references.  ",
      mode: "custom",
      customInstructions: "Prefer concise wording.\nKeep issue references.",
    },
  ])("normalizes legacy writing style $legacy in snapshots only", ({ legacy, ...expected }) => {
    const style = { ...expected, followChangeRequestTemplates: true };
    for (const [input, normalized] of [
      [{ sourceControlWritingStyle: legacy }, { sourceControlWritingStyle: style }],
      [
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: legacy } } },
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: style } } },
      ],
    ] as const) {
      const settings = decodeServerSettings(input);
      expect(settings).toMatchObject(normalized);
      expect(encodeServerSettings(settings)).toMatchObject(normalized);
      expect(() => decodeServerSettingsPatch(input)).toThrow();
    }
  });
});

const decodeDeviceHostSettings = Schema.decodeSync(ServerSettings);

it("validates remote device hosts and rejects ambiguous host ids", () => {
  const host = { id: "mini", label: "Mac mini", target: "user@mini", port: 2222 };
  // Hosts saved before Expo hosts existed have no `kind`; they are SSH hosts.
  expect(decodeDeviceHostSettings({ deviceHosts: [host] }).deviceHosts).toEqual([
    { kind: "ssh", ...host },
  ]);
  expect(() => decodeDeviceHostSettings({ deviceHosts: [host, host] })).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, id: "local" }] })).toThrow();
  expect(() =>
    decodeDeviceHostSettings({ deviceHosts: [{ ...host, target: "-oProxyCommand=bad" }] }),
  ).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, port: 0 }] })).toThrow();
});

describe("ServerSettings project overrides across versions", () => {
  it("sends back an override key from a newer server when an older client edits the entry", () => {
    const projectId = ProjectId.make("project-a");
    // As an older client reads a newer server's settings, with one key it does not know.
    const entry = decodeServerSettings({
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: true, addedByNewerServer: { mode: "kept" } },
      },
    }).projectSettingsOverrides[projectId];

    const sent = encodeServerSettingsPatch({
      projectSettingsOverrides: { [projectId]: { ...entry, defaultAutoPull: false } },
    });

    expect(decodeServerSettingsPatch(sent).projectSettingsOverrides?.[projectId]).toEqual({
      defaultAutoPull: false,
      addedByNewerServer: { mode: "kept" },
    });
  });
});

describe("resolveProjectProviderInstanceEnabled", () => {
  const projectId = "project-a" as ProjectId;
  const instanceId = ProviderInstanceId.make("codex_work");

  it("lets a project disable an instance the machine enabled", () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    };
    expect(resolveProjectProviderInstanceEnabled(settings, projectId, instanceId)).toBe(false);
  });
});

describe("requiredScopesForProjectMutation", () => {
  it("adds the settings scope only when a mutation carries scripts", () => {
    const projectId = "project-1" as ProjectId;
    const commandId = "command-1" as CommandId;
    expect(
      requiredScopesForProjectMutation({ type: "project.update", commandId, projectId }),
    ).toEqual(["orchestration:operate"]);
    expect(
      requiredScopesForProjectMutation({
        type: "project.update",
        commandId,
        projectId,
        scripts: [],
      }),
    ).toEqual(["orchestration:operate", "settings:write"]);
  });
});

describe("server model preferences", () => {
  it("distinguishes unmigrated lists from deliberately cleared lists", () => {
    expect(decodeServerSettings({})).toMatchObject({
      favorites: null,
      providerModelPreferences: null,
    });
    const input = { favorites: [], providerModelPreferences: {} };
    expect(encodeServerSettings(decodeServerSettings(input))).toMatchObject(input);
    expect(decodeServerSettingsPatch(input)).toEqual(input);
  });
});

it.each(["chatgpt", "openai"])(
  "disables retired %s read aloud without resetting other preferences",
  (provider) => {
    const settings = decodeClientSettings({
      speechCorrectionWord: "correct",
      readAloud: {
        ...DEFAULT_READ_ALOUD_SETTINGS,
        provider,
        speed: 1.25,
        backgroundPlayback: false,
      },
    });
    expect(settings.readAloud).toEqual({
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "off",
      speed: 1.25,
      backgroundPlayback: false,
    });
    expect(settings.speechCorrectionWord).toBe("correct");
  },
);
