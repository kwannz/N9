import { assert, describe, it } from "@effect/vitest";
import {
  type CustomModelSetting,
  type ModelCapabilities,
  type ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@n9tools/contracts";
import * as fc from "fast-check";

import { resolveProviderCatalog, type ModelManifestData } from "./ModelManifest.ts";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  type ClaudeModelCatalog,
  claudeEndpointEnvironmentModels,
  claudeReportedModels,
  formatClaudeVersionUpgradeMessage,
  getClaudeCatalogModelCapabilities,
  normalizeClaudeCatalogEffort,
  prioritizeClaudeCustomModels,
  resolveClaudeCatalogApiModelId,
  resolveClaudeCatalogContextWindowTokens,
  resolveClaudeCatalogEffort,
  resolveClaudeModelCatalog,
  resolveClaudeModelsForVersion,
  resolveClaudeModelSlug,
  resolveClaudeUpdateRequiredModels,
  scopeClaudeModelCatalog,
  scopeClaudeUpgradeMessageToChannel,
  withClaudeCodeModelRoutes,
  withClaudeDefaultEffortCapabilities,
  withoutUnservedClaudeCatalogModels,
  withUltracodeToggle,
} from "./ClaudeModelCatalog.ts";

const manifest = (): ModelManifestData => ({
  version: 1,
  currentModels: {},
  providers: {
    claudeAgent: {
      profiles: {
        synthetic: {
          capabilities: {
            optionDescriptors: [
              {
                id: "effort",
                label: "Reasoning",
                type: "select",
                options: [{ id: "extreme", label: "Extreme", isDefault: true }],
              },
              {
                id: "contextWindow",
                label: "Context Window",
                type: "select",
                options: [
                  { id: "large", label: "Large", isDefault: true },
                  { id: "small", label: "Small" },
                ],
              },
            ],
          },
          adapter: {
            claudeCode: {
              effortMap: { extreme: "high" },
              modelSuffixes: { contextWindow: { large: "[large]" } },
            },
          },
        },
      },
      models: [
        {
          slug: "claude-synthetic-next",
          name: "Claude Synthetic Next",
          aliases: ["synthetic"],
          status: "current",
          profile: "synthetic",
          adapter: { claudeCode: { minVersion: "3.2.0" } },
        },
      ],
    },
  },
});

const CLAUDE = ProviderDriverKind.make("claudeAgent");

const catalogFromManifest = (data: ModelManifestData) =>
  resolveClaudeModelCatalog(resolveProviderCatalog(data, CLAUDE) ?? undefined);

describe("Claude model catalog", () => {
  it("resolves capacity from selected options and fixed catalog windows without guessing custom models", () => {
    const source = manifest();
    const profile = source.providers!.claudeAgent!.profiles.synthetic!;
    const catalog = catalogFromManifest({
      ...source,
      providers: {
        claudeAgent: {
          ...source.providers!.claudeAgent!,
          profiles: {
            fixed: {
              capabilities: { optionDescriptors: [] },
              adapter: { claudeCode: { fixedContextWindowTokens: 64_000 } },
            },
            synthetic: {
              ...profile,
              adapter: { claudeCode: { contextWindowTokens: { large: 1_000_000, small: 32_000 } } },
            },
          },
          models: [
            ...source.providers!.claudeAgent!.models,
            {
              slug: "fixed",
              name: "Fixed",
              status: "current",
              profile: "fixed",
            },
          ],
        },
      },
    });
    const selection = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "synthetic" };
    assert.equal(resolveClaudeCatalogContextWindowTokens(catalog, selection), 1_000_000);
    assert.equal(
      resolveClaudeCatalogContextWindowTokens(catalog, {
        ...selection,
        options: [{ id: "contextWindow", value: "small" }],
      }),
      32_000,
    );
    assert.equal(
      resolveClaudeCatalogContextWindowTokens(catalog, { ...selection, model: "fixed" }),
      64_000,
    );
    assert.isUndefined(
      resolveClaudeCatalogContextWindowTokens(catalog, { ...selection, model: "custom" }),
    );
  });

  it("filters models at runtime-version boundaries and derives the upgrade message", () => {
    const catalog = catalogFromManifest(manifest());
    assert.deepStrictEqual(resolveClaudeModelsForVersion(catalog, "3.1.9"), []);
    assert.deepStrictEqual(
      resolveClaudeModelsForVersion(catalog, "3.2.0").map((model) => model.slug),
      ["claude-synthetic-next"],
    );
    assert.deepStrictEqual(resolveClaudeUpdateRequiredModels(catalog, "3.1.9"), [
      { slug: "claude-synthetic-next", name: "Claude Synthetic Next", minVersion: "3.2.0" },
    ]);
    assert.deepStrictEqual(resolveClaudeUpdateRequiredModels(catalog, "3.2.0"), []);
    assert.strictEqual(
      formatClaudeVersionUpgradeMessage(catalog, "3.1.9"),
      "Claude Code v3.1.9 is too old for Claude Synthetic Next. Upgrade to v3.2.0 or newer to access it.",
    );
    // A Homebrew cask that still ships 3.1.9 cannot deliver the upgrade the check asked for.
    const probed = {
      version: "3.1.9",
      message: formatClaudeVersionUpgradeMessage(catalog, "3.1.9"),
      versionAdvisory: { latestVersion: "3.1.9", updateCommand: "brew upgrade --cask claude-code" },
    };
    assert.strictEqual(
      scopeClaudeUpgradeMessageToChannel(catalog, probed).message,
      "Claude Code v3.1.9 is too old for Claude Synthetic Next, which needs v3.2.0 or newer, but the claude-code Homebrew cask only has v3.1.9. Switch to the claude-code@latest cask: brew uninstall --cask claude-code && brew install --cask claude-code@latest",
    );
    assert.strictEqual(
      scopeClaudeUpgradeMessageToChannel(catalog, {
        ...probed,
        versionAdvisory: { latestVersion: "3.1.9", updateCommand: null },
      }).message,
      "Claude Code v3.1.9 is too old for Claude Synthetic Next, which needs v3.2.0 or newer, but the newest version this install can update to is v3.1.9. Install Claude Code another way or wait for a newer release.",
    );
    assert.strictEqual(
      scopeClaudeUpgradeMessageToChannel(catalog, {
        ...probed,
        versionAdvisory: { ...probed.versionAdvisory, latestVersion: "3.2.0" },
      }).message,
      probed.message,
    );
    // Claude Code before 2.1.321 does not know claude-fable-5-2 and runs it with a 200K window.
    assert.notInclude(
      resolveClaudeModelsForVersion(BUNDLED_CLAUDE_MODEL_CATALOG, "2.1.320").map(
        (model) => model.slug,
      ),
      "claude-fable-5-2",
    );
  });

  it("resolves aliases and declarative adapter mappings", () => {
    const base = manifest();
    const input: ModelManifestData = {
      ...base,
      providers: {
        ...base.providers,
        claudeAgent: {
          ...base.providers!.claudeAgent!,
          models: [
            {
              slug: "claude-synthetic-collision",
              name: "Claude Synthetic Collision",
              aliases: ["claude-synthetic-next"],
              status: "current",
            },
            ...base.providers!.claudeAgent!.models,
          ],
        },
      },
    };
    const catalog = catalogFromManifest(input);
    assert.strictEqual(resolveClaudeModelSlug(catalog, "synthetic"), "claude-synthetic-next");
    assert.strictEqual(
      resolveClaudeModelSlug(catalog, "claude-synthetic-next"),
      "claude-synthetic-next",
    );
    assert.strictEqual(normalizeClaudeCatalogEffort(catalog, "extreme", "synthetic"), "high");
    assert.strictEqual(
      resolveClaudeCatalogApiModelId(catalog, {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "synthetic",
      }),
      "claude-synthetic-next[large]",
    );
  });

  it("counts a configured gateway alias as reported even when it resolves to a catalog model", () => {
    const catalog = catalogFromManifest(manifest());
    const reported = [
      {
        value: "gateway/current[1m]",
        resolvedModel: "claude-synthetic-next",
        displayName: "Current",
        description: "",
      },
    ];

    assert.deepStrictEqual(claudeReportedModels(catalog, ["GATEWAY/current"], reported), {
      models: [],
      hasNonCatalogModels: true,
    });
    assert.deepStrictEqual(claudeReportedModels(catalog, [], reported), {
      models: [],
      hasNonCatalogModels: false,
    });
  });

  it("lists a modelPicker model that the family aliases resolve to", () => {
    // Claude Code 2.1.337 folds the picker row into opus/sonnet/haiku when ANTHROPIC_DEFAULT_*_MODEL names it.
    const reported = [
      { value: "default", resolvedModel: "codex-2/gpt-6.1-sol[1m]", displayName: "Default" },
      { value: "opus", resolvedModel: "codex-2/gpt-6.1-sol", displayName: "codex-2/gpt-6.1-sol" },
      { value: "sonnet", resolvedModel: "codex-2/gpt-6.1-sol", displayName: "codex-2/gpt-6.1-sol" },
      { value: "haiku", resolvedModel: "codex-2/gpt-6.1-sol", displayName: "codex-2/gpt-6.1-sol" },
      {
        value: "codex-2/gpt-6-astra",
        resolvedModel: "codex-2/gpt-6-astra",
        displayName: "codex-2/gpt-6-astra",
      },
    ].map((model) => ({ ...model, description: "" }));

    const slugs = claudeReportedModels(BUNDLED_CLAUDE_MODEL_CATALOG, [], reported).models.map(
      (model) => model.slug,
    );

    assert.include(slugs, "codex-2/gpt-6-astra");
    assert.include(slugs, "codex-2/gpt-6.1-sol");
  });

  it.each([
    ["synthetic", "gateway/current", ["synthetic"], true],
    ["synthetic", "gateway/current", [], false],
    ["sonnet", "gateway/current", ["sonnet"], false],
  ])(
    "checks gateway inventory for %s resolving to %s with custom models %j",
    (value, resolvedModel, customModels, hasNonCatalogModels) => {
      const catalog =
        value === "sonnet" ? BUNDLED_CLAUDE_MODEL_CATALOG : catalogFromManifest(manifest());
      const reported = [{ value, resolvedModel, displayName: "", description: "" }];

      assert.strictEqual(
        claudeReportedModels(catalog, customModels, reported).hasNonCatalogModels,
        hasNonCatalogModels,
      );
    },
  );

  it("appends custom models with their own descriptors and keeps bare slugs opaque", () => {
    const catalog = scopeClaudeModelCatalog(catalogFromManifest(manifest()), [
      "synthetic",
      {
        slug: "claude-custom-tuned",
        name: "Tuned",
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Reasoning",
              type: "select",
              options: [
                { id: "gentle", label: "Gentle", isDefault: true },
                { id: "brutal", label: "Brutal" },
                { id: "ultracode", label: "Ultracode" },
              ],
            },
          ],
        },
      },
    ]);

    assert.strictEqual(resolveClaudeModelSlug(catalog, "synthetic"), "synthetic");
    assert.isUndefined(resolveClaudeCatalogEffort(catalog, "synthetic", "extreme"));
    assert.strictEqual(resolveClaudeCatalogEffort(catalog, "synthetic", "max"), "max");
    assert.strictEqual(normalizeClaudeCatalogEffort(catalog, "max", "synthetic"), "max");

    assert.strictEqual(
      resolveClaudeCatalogEffort(catalog, "claude-custom-tuned", "brutal"),
      "brutal",
    );
    assert.strictEqual(
      resolveClaudeCatalogEffort(catalog, "claude-custom-tuned", "bogus"),
      "gentle",
    );
    assert.deepStrictEqual(
      getClaudeCatalogModelCapabilities(catalog, "claude-custom-tuned").optionDescriptors?.map(
        ({ id, type }) => `${id}:${type}`,
      ),
      ["effort:select", "ultracode:boolean"],
    );
    assert.strictEqual(
      normalizeClaudeCatalogEffort(catalog, "brutal", "claude-custom-tuned"),
      "brutal",
    );
    assert.strictEqual(
      resolveClaudeCatalogApiModelId(catalog, {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-custom-tuned",
        options: [{ id: "effort", value: "brutal" }],
      }),
      "claude-custom-tuned",
    );
    assert.deepStrictEqual(
      resolveClaudeModelsForVersion(catalog, "3.2.0").map((model) => model.slug),
      ["claude-synthetic-next", "synthetic", "claude-custom-tuned"],
    );
  });

  // Rows Claude Code 2.1.310 reports from initialization for each configuration.
  it("sends the model id Claude Code reports when it serves a catalog model under another id", () => {
    const apiModel = (
      catalog: ClaudeModelCatalog,
      model: string,
      options?: ModelSelection["options"],
    ) =>
      resolveClaudeCatalogApiModelId(catalog, {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model,
        ...(options ? { options } : {}),
      });

    // Bedrock with ANTHROPIC_DEFAULT_*_MODEL and an availableModels allowlist of their ids.
    const configuredBedrock = withClaudeCodeModelRoutes(BUNDLED_CLAUDE_MODEL_CATALOG, [
      { value: "default", resolvedModel: "global.anthropic.claude-opus-5-5" },
      { value: "sonnet", resolvedModel: "global.anthropic.claude-sonnet-5-5[1m]" },
      { value: "opus", resolvedModel: "global.anthropic.claude-opus-5-5" },
      { value: "haiku", resolvedModel: "global.anthropic.claude-haiku-5-5" },
    ]);
    assert.strictEqual(apiModel(configuredBedrock, "claude-haiku-5-5"), "haiku");
    assert.strictEqual(apiModel(configuredBedrock, "haiku-5.5"), "haiku");
    assert.strictEqual(apiModel(configuredBedrock, "claude-sonnet-5-5"), "sonnet");
    assert.strictEqual(apiModel(configuredBedrock, "claude-opus-5-5"), "opus");
    assert.strictEqual(apiModel(configuredBedrock, "claude-opus-5"), "claude-opus-5");

    // Bedrock with no model settings: Claude Code's `haiku` is Haiku 4.5 there.
    const defaultBedrock = withClaudeCodeModelRoutes(BUNDLED_CLAUDE_MODEL_CATALOG, [
      {
        value: "us.anthropic.claude-opus-4-6-v1",
        resolvedModel: "us.anthropic.claude-opus-4-6-v1",
      },
      {
        value: "us.anthropic.claude-opus-4-6-v1[1m]",
        resolvedModel: "us.anthropic.claude-opus-4-6-v1[1m]",
      },
      { value: "haiku", resolvedModel: "us.anthropic.claude-haiku-4-5-20251001-v1:0" },
    ]);
    assert.strictEqual(
      apiModel(defaultBedrock, "claude-opus-4-6", [{ id: "contextWindow", value: "1m" }]),
      "us.anthropic.claude-opus-4-6-v1[1m]",
    );
    assert.strictEqual(
      apiModel(defaultBedrock, "claude-opus-4-6", [{ id: "contextWindow", value: "200k" }]),
      "us.anthropic.claude-opus-4-6-v1",
    );
    assert.strictEqual(apiModel(defaultBedrock, "claude-haiku-4-5"), "haiku");
    assert.strictEqual(apiModel(defaultBedrock, "claude-haiku-5-5"), "claude-haiku-5-5");

    // First-party ids already are what Claude Code runs, even when an alias points elsewhere.
    const firstParty = withClaudeCodeModelRoutes(BUNDLED_CLAUDE_MODEL_CATALOG, [
      { value: "default", resolvedModel: "claude-opus-5-5" },
      { value: "opus", resolvedModel: "claude-opus-5-5" },
      { value: "claude-fable-5-1[1m]", resolvedModel: "claude-fable-5-1[1m]" },
      { value: "haiku", resolvedModel: "claude-haiku-4-5-20251001" },
    ]);
    assert.strictEqual(firstParty, BUNDLED_CLAUDE_MODEL_CATALOG);
  });
});

describe("Claude custom model effort capabilities", () => {
  const expectedEffortDescriptor = {
    id: "effort",
    label: "Reasoning",
    type: "select" as const,
    options: [
      { id: "default", label: "Default", isDefault: true },
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
      { id: "xhigh", label: "Extra High" },
      { id: "max", label: "Max" },
    ],
  };

  it("gives custom models without capabilities the full Claude effort descriptor", () => {
    const capabilities = withClaudeDefaultEffortCapabilities(null);
    assert.deepStrictEqual(capabilities.optionDescriptors, [expectedEffortDescriptor]);
    assert.deepStrictEqual(
      withUltracodeToggle(capabilities)?.optionDescriptors,
      capabilities.optionDescriptors,
    );
  });

  it("adds fallback effort to partial custom capabilities and preserves existing descriptors", () => {
    const thinking = {
      id: "thinking",
      label: "Thinking",
      type: "boolean" as const,
      currentValue: true,
    };
    const capabilities = withClaudeDefaultEffortCapabilities({
      optionDescriptors: [thinking],
    });
    assert.deepStrictEqual(capabilities.optionDescriptors, [expectedEffortDescriptor, thinking]);
    assert.strictEqual(
      withClaudeDefaultEffortCapabilities(capabilities),
      capabilities,
      "an existing effort descriptor is kept untouched",
    );
  });

  it("applies the fallback to scoped custom models with non-effort descriptors", () => {
    const catalog = scopeClaudeModelCatalog(catalogFromManifest(manifest()), [
      {
        slug: "custom-partial",
        name: "Custom Partial",
        capabilities: {
          optionDescriptors: [{ id: "thinking", label: "Thinking", type: "boolean" }],
        },
      },
    ]);
    const capabilities = getClaudeCatalogModelCapabilities(catalog, "custom-partial");
    assert.deepStrictEqual(capabilities.optionDescriptors, [
      expectedEffortDescriptor,
      { id: "thinking", label: "Thinking", type: "boolean" },
    ]);
    assert.strictEqual(resolveClaudeCatalogEffort(catalog, "custom-partial", "max"), "max");
    assert.isUndefined(resolveClaudeCatalogEffort(catalog, "custom-partial", undefined));
    assert.isUndefined(resolveClaudeCatalogEffort(catalog, "custom-partial", "default"));
  });

  it("keeps full effort options while preserving ultracode toggle behavior", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(
          fc.stringMatching(/^[a-z][a-z0-9_-]{0,12}$/u).filter((id) => id !== "effort"),
          { maxLength: 5 },
        ),
        (ids) => {
          const existing = ids.map((id) => ({
            id,
            label: id,
            type: "boolean" as const,
          }));
          const capabilities = withClaudeDefaultEffortCapabilities({
            optionDescriptors: existing,
          });
          assert.deepStrictEqual(capabilities.optionDescriptors, [
            expectedEffortDescriptor,
            ...existing,
          ]);
          const toggled = withUltracodeToggle(capabilities);
          assert.deepStrictEqual(toggled?.optionDescriptors, capabilities.optionDescriptors);
        },
      ),
      { numRuns: 250 },
    );
  });
});

describe("Claude custom model context windows", () => {
  const customSelection = (model: string): ModelSelection => ({
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model,
  });
  const contextWindow = (catalog: ClaudeModelCatalog, model: string) =>
    resolveClaudeCatalogContextWindowTokens(catalog, customSelection(model));

  it("reads explicit context windows, derives [1m], and keeps ordinary custom models unknown", () => {
    const catalog = scopeClaudeModelCatalog(catalogFromManifest(manifest()), [
      { slug: "deepseek-flash[1m]", contextWindow: 1_000_000 },
      "deepseek-v4-pro[1M]",
      { slug: "custom-explicit", contextWindow: 200_000 },
      { slug: "custom-override[1m]", contextWindow: 512_000 },
      { slug: "custom-invalid-window", contextWindow: 0 },
      { slug: "custom-plain" },
      { slug: "dup-model[1m]" },
      { slug: " dup-model[1m] ", contextWindow: 64_000 },
    ]);

    assert.strictEqual(contextWindow(catalog, "deepseek-flash[1m]"), 1_000_000);
    assert.strictEqual(contextWindow(catalog, "deepseek-v4-pro[1M]"), 1_000_000);
    assert.strictEqual(contextWindow(catalog, "custom-explicit"), 200_000);
    assert.strictEqual(contextWindow(catalog, "custom-override[1m]"), 512_000);
    assert.isUndefined(contextWindow(catalog, "custom-invalid-window"));
    assert.isUndefined(contextWindow(catalog, "custom-plain"));
    assert.strictEqual(contextWindow(catalog, "dup-model[1m]"), 1_000_000);
  });

  it("injects default effort capabilities into custom models without capabilities", () => {
    const catalog = scopeClaudeModelCatalog(catalogFromManifest(manifest()), [
      "bare-custom",
      { slug: "named-bare-custom", name: "Named Bare Custom" },
    ]);
    for (const slug of ["bare-custom", "named-bare-custom"]) {
      const capabilities = getClaudeCatalogModelCapabilities(catalog, slug);
      assert.strictEqual(capabilities.optionDescriptors?.[0]?.id, "effort", slug);
      assert.strictEqual(resolveClaudeCatalogEffort(catalog, slug, "max"), "max", slug);
      assert.isUndefined(resolveClaudeCatalogEffort(catalog, slug, "default"), slug);
    }
  });

  it("keeps context windows, capabilities, and deduplication invariants for arbitrary custom models", () => {
    const expectedEffortDescriptor = {
      id: "effort",
      label: "Reasoning",
      type: "select" as const,
      options: [
        { id: "default", label: "Default", isDefault: true },
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
        { id: "xhigh", label: "Extra High" },
        { id: "max", label: "Max" },
      ],
    };
    const slugArb = fc
      .tuple(
        fc.constantFrom("", " ", "  "),
        fc.stringMatching(/^[a-z][a-z0-9-]{0,8}$/u),
        fc.constantFrom("", "[1m]", "[1M]", "[2m]", "[1m] "),
      )
      .map(([lead, core, suffix]) => `${lead}m-${core}${suffix}`);
    const explicitWindowArb = fc.oneof(
      fc.integer({ min: 1, max: 2_000_000 }),
      fc.integer({ min: -10, max: 0 }),
      fc.constant(1.5),
      fc.constant(Number.NaN),
    );
    const capabilitiesArb = fc.constantFrom<ModelCapabilities | null | undefined>(
      undefined,
      null,
      { optionDescriptors: [] },
      {
        optionDescriptors: [{ id: "thinking", label: "Thinking", type: "boolean" }],
      },
      {
        optionDescriptors: [
          {
            id: "effort",
            label: "Reasoning",
            type: "select",
            options: [{ id: "low", label: "Low" }],
          },
        ],
      },
    );
    const entryArb: fc.Arbitrary<CustomModelSetting> = fc.oneof(
      slugArb,
      fc
        .record({
          slug: slugArb,
          name: fc.option(fc.stringMatching(/^[A-Za-z][A-Za-z0-9 -]{0,10}$/u), {
            nil: undefined,
          }),
          contextWindow: fc.option(explicitWindowArb, { nil: undefined }),
          capabilities: capabilitiesArb,
        })
        .map(({ slug, name, contextWindow, capabilities }) => ({
          slug,
          ...(name === undefined ? {} : { name }),
          ...(contextWindow === undefined ? {} : { contextWindow }),
          ...(capabilities === undefined || capabilities === null ? {} : { capabilities }),
        })),
    );

    fc.assert(
      fc.property(fc.array(entryArb, { maxLength: 8 }), (rawCustomModels) => {
        const catalog = scopeClaudeModelCatalog(catalogFromManifest(manifest()), rawCustomModels);
        const expected = new Map<
          string,
          { readonly contextWindow: number | undefined; readonly customEffort: boolean }
        >();
        const seen = new Set<string>();
        for (const raw of rawCustomModels) {
          const slug = (typeof raw === "string" ? raw : raw.slug).trim();
          if (slug.length === 0 || seen.has(slug)) continue;
          seen.add(slug);
          const explicit = typeof raw === "string" ? undefined : raw.contextWindow;
          const contextWindow =
            typeof explicit === "number" && Number.isSafeInteger(explicit) && explicit > 0
              ? explicit
              : explicit === undefined && slug.toLowerCase().endsWith("[1m]")
                ? 1_000_000
                : undefined;
          const customEffort =
            typeof raw !== "string" &&
            raw.capabilities?.optionDescriptors?.some(
              (descriptor) => descriptor.id === "effort",
            ) === true;
          expected.set(slug, { contextWindow, customEffort });
        }

        assert.strictEqual(
          catalog.models.filter(({ model }) => model.isCustom === true).length,
          expected.size,
        );
        for (const [slug, expectation] of expected) {
          const entry = catalog.models.find(({ model }) => model.slug === slug);
          assert.isDefined(entry, slug);
          assert.isTrue(entry?.model.isCustom === true, slug);
          assert.strictEqual(
            entry?.runtime.fixedContextWindowTokens,
            expectation.contextWindow,
            slug,
          );
          assert.strictEqual(contextWindow(catalog, slug), expectation.contextWindow, slug);
          const effort = getClaudeCatalogModelCapabilities(catalog, slug).optionDescriptors?.find(
            (descriptor) => descriptor.id === "effort",
          );
          assert.isDefined(effort, slug);
          if (!expectation.customEffort) {
            assert.deepStrictEqual(effort, expectedEffortDescriptor, slug);
          }
        }
      }),
      { numRuns: 250 },
    );
  });
});

describe("Claude custom endpoint model ordering", () => {
  const customSlugs = [
    "deepseek-flash[1m]",
    "deepseek-flash",
    "deepseek-v4-pro",
    "qwen3-coder-plus",
  ] as const;

  it("puts configured custom models first and defaults to ANTHROPIC_MODEL case-insensitively", () => {
    const models = [
      {
        slug: "claude-opus-5-5",
        name: "Opus 5.5",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
      {
        slug: "deepseek-v4-pro",
        name: "DeepSeek V4 Pro",
        isCustom: true,
        capabilities: null,
      },
      {
        slug: "claude-sonnet-5-5",
        name: "Sonnet 5.5",
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "deepseek-flash",
        name: "DeepSeek Flash",
        isCustom: true,
        capabilities: null,
      },
      {
        slug: "deepseek-flash[1m]",
        name: "DeepSeek Flash 1M",
        isCustom: true,
        capabilities: null,
      },
    ];
    const ordered = prioritizeClaudeCustomModels(
      models,
      ["deepseek-flash[1m]", "deepseek-flash", "deepseek-v4-pro"],
      { ANTHROPIC_MODEL: "  deepseek-FLASH[1M]  " },
    );
    assert.deepStrictEqual(
      ordered.map((model) => model.slug),
      [
        "deepseek-flash[1m]",
        "deepseek-flash",
        "deepseek-v4-pro",
        "claude-opus-5-5",
        "claude-sonnet-5-5",
      ],
    );
    assert.deepStrictEqual(
      ordered.filter((model) => model.isDefault === true).map((model) => model.slug),
      ["deepseek-flash[1m]"],
    );
    assert.isFalse("isDefault" in ordered[3]!);
  });

  it("falls back to the first configured custom model when ANTHROPIC_MODEL does not match one", () => {
    const ordered = prioritizeClaudeCustomModels(
      [
        {
          slug: "claude-opus-5-5",
          name: "Opus",
          isCustom: false,
          isDefault: true,
          capabilities: null,
        },
        { slug: "deepseek-v4-pro", name: "Pro", isCustom: true, capabilities: null },
        { slug: "deepseek-flash[1m]", name: "Flash 1M", isCustom: true, capabilities: null },
      ],
      ["deepseek-flash[1m]", "deepseek-v4-pro"],
      { ANTHROPIC_MODEL: "claude-opus-5-5" },
    );
    assert.deepStrictEqual(
      ordered.map((model) => [model.slug, model.isDefault === true]),
      [
        ["deepseek-flash[1m]", true],
        ["deepseek-v4-pro", false],
        ["claude-opus-5-5", false],
      ],
    );
  });

  it("orders arbitrary configured custom models ahead of arbitrary built-ins with one default", () => {
    const slugArb = fc.constantFrom(...customSlugs);
    const builtInArb = fc
      .uniqueArray(fc.stringMatching(/^[a-z][a-z0-9-]{0,12}$/u), { maxLength: 5 })
      .map((slugs) => slugs.map((slug) => `builtin-${slug}`));
    fc.assert(
      fc.property(
        fc.uniqueArray(slugArb, { minLength: 1, maxLength: customSlugs.length }),
        builtInArb,
        fc.array(fc.boolean(), { maxLength: 5 }),
        fc.option(
          fc.oneof(
            slugArb.map((slug) => slug.toUpperCase()),
            slugArb,
            fc.constant("unrelated-model"),
          ),
          { nil: undefined },
        ),
        (customModels, builtInSlugs, builtInDefaults, requestedModel) => {
          const builtIns = builtInSlugs.map((slug, index) => ({
            slug,
            name: slug,
            isCustom: false,
            ...(builtInDefaults[index] ? { isDefault: true } : {}),
            capabilities: null,
          }));
          const customs = customModels.map((slug) => ({
            slug,
            name: slug,
            isCustom: true,
            capabilities: null,
          }));
          const models = [...builtIns, ...customs.toReversed()];
          const ordered = prioritizeClaudeCustomModels(
            models,
            customModels,
            requestedModel === undefined ? {} : { ANTHROPIC_MODEL: requestedModel },
          );
          assert.deepStrictEqual(
            ordered.map((model) => model.slug),
            [...customModels, ...builtInSlugs],
          );
          const primary =
            requestedModel === undefined
              ? customModels[0]!
              : (customModels.find(
                  (slug) => slug.toLowerCase() === requestedModel.trim().toLowerCase(),
                ) ?? customModels[0]!);
          assert.deepStrictEqual(
            ordered.filter((model) => model.isDefault === true).map((model) => model.slug),
            [primary],
          );
          assert.isTrue(
            ordered.slice(customModels.length).every((model) => !("isDefault" in model)),
          );
        },
      ),
      { numRuns: 250 },
    );
  });
});

describe("Claude endpoint models named in env", () => {
  const catalogSlugs = BUNDLED_CLAUDE_MODEL_CATALOG.models.map(({ model }) => model.slug);
  const pointers = ["opus", "sonnet[1m]", "HAIKU", "fable", "opusplan", "best", "default"];
  const endpointSlugs = ["deepseek-flash[1m]", "deepseek-flash", "DeepSeek-Flash", "qwen3[1M]"];
  const slugOf = (model: CustomModelSetting) => (typeof model === "string" ? model : model.slug);

  it("collects the DeepSeek models Claude settings route to, keeping [1m] as a 1M window", () => {
    const models = claudeEndpointEnvironmentModels([
      {
        ANTHROPIC_MODEL: " deepseek-flash[1m] ",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "opus",
        ANTHROPIC_DEFAULT_HAIKU_MODEL: "deepseek-flash",
      },
      { ANTHROPIC_MODEL: "deepseek-v4-pro", CLAUDE_CODE_SUBAGENT_MODEL: catalogSlugs[0] },
    ]);
    assert.deepStrictEqual(models, [
      { slug: "deepseek-flash[1m]", contextWindow: 1_000_000 },
      "deepseek-flash",
      "deepseek-v4-pro",
    ]);
    const catalog = scopeClaudeModelCatalog(BUNDLED_CLAUDE_MODEL_CATALOG, models);
    const select = (model: string): ModelSelection => ({
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model,
    });
    assert.strictEqual(
      resolveClaudeCatalogContextWindowTokens(catalog, select("deepseek-flash[1m]")),
      1_000_000,
    );
    assert.strictEqual(
      resolveClaudeCatalogContextWindowTokens(catalog, select("deepseek-flash")),
      undefined,
    );
  });

  it("keeps the first spelling of each endpoint model and skips aliases and catalog slugs", () => {
    const valueArb = fc.option(
      fc.constantFrom("", "   ", ...pointers, ...endpointSlugs, catalogSlugs[0]!),
      { nil: undefined },
    );
    const sourceArb = fc.option(
      fc.record({
        ANTHROPIC_MODEL: valueArb,
        ANTHROPIC_DEFAULT_OPUS_MODEL: valueArb,
        ANTHROPIC_DEFAULT_SONNET_MODEL: valueArb,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: valueArb,
        CLAUDE_CODE_SUBAGENT_MODEL: valueArb,
        UNRELATED_MODEL: valueArb,
      }),
      { nil: undefined },
    );
    fc.assert(
      fc.property(fc.array(sourceArb, { maxLength: 3 }), (sources) => {
        const models = claudeEndpointEnvironmentModels(sources);
        const expected: Array<string> = [];
        for (const source of sources) {
          for (const value of [
            source?.ANTHROPIC_MODEL,
            source?.ANTHROPIC_DEFAULT_OPUS_MODEL,
            source?.ANTHROPIC_DEFAULT_SONNET_MODEL,
            source?.ANTHROPIC_DEFAULT_HAIKU_MODEL,
            source?.CLAUDE_CODE_SUBAGENT_MODEL,
          ]) {
            const slug = value?.trim();
            if (
              slug &&
              endpointSlugs.includes(slug) &&
              !expected.some((seen) => seen.toLowerCase() === slug.toLowerCase())
            ) {
              expected.push(slug);
            }
          }
        }
        assert.deepStrictEqual(models.map(slugOf), expected);
        for (const model of models) {
          const is1m = slugOf(model).toLowerCase().endsWith("[1m]");
          assert.strictEqual(
            typeof model === "string" ? undefined : model.contextWindow,
            is1m ? 1_000_000 : undefined,
          );
        }
      }),
      { numRuns: 250 },
    );
  });

  it("keeps [1m] on models Claude Code routes its family aliases to", () => {
    const reported = [
      { value: "default", resolvedModel: "deepseek-flash[1m]", displayName: "Default" },
      { value: "opus", resolvedModel: "deepseek-flash[1m]", displayName: "Opus" },
      { value: "sonnet[1m]", resolvedModel: "deepseek-flash[1m]", displayName: "Sonnet 1M" },
      { value: "haiku", resolvedModel: "deepseek-flash", displayName: "Haiku" },
    ].map((model) => ({ ...model, description: "" }));
    const { models } = claudeReportedModels(BUNDLED_CLAUDE_MODEL_CATALOG, [], reported);
    assert.deepStrictEqual(
      models.map((model) => [model.slug, model.name, model.isCustom]),
      [
        ["deepseek-flash[1m]", "deepseek-flash[1m]", false],
        ["deepseek-flash", "deepseek-flash", false],
      ],
    );
    assert.deepStrictEqual(models[0]?.capabilities, withClaudeDefaultEffortCapabilities(null));
    assert.deepStrictEqual(
      claudeReportedModels(
        BUNDLED_CLAUDE_MODEL_CATALOG,
        ["deepseek-flash[1m]"],
        reported,
      ).models.map((model) => model.slug),
      ["deepseek-flash"],
    );
  });

  it("lists each routed endpoint model once by exact slug, catalog routes never", () => {
    const resolvedArb = fc.constantFrom(...endpointSlugs, "deepseek-v4-pro", catalogSlugs[0]!);
    const aliasArb = fc.constantFrom("opus", "sonnet", "haiku", "fable", "opus[1m]", "sonnet[1m]");
    fc.assert(
      fc.property(
        fc.array(fc.tuple(aliasArb, resolvedArb), { maxLength: 8 }),
        fc.subarray(["deepseek-flash", "qwen3[1M]"]),
        (routes, customModels) => {
          const reported = routes.map(([value, resolvedModel]) => ({
            value,
            resolvedModel,
            displayName: value,
            description: "",
          }));
          const slugs = claudeReportedModels(
            BUNDLED_CLAUDE_MODEL_CATALOG,
            customModels,
            reported,
          ).models.map((model) => model.slug);
          const expected: Array<string> = [];
          for (const [, resolved] of routes) {
            const key = resolved.toLowerCase();
            if (
              catalogSlugs.includes(resolved) ||
              customModels.some((slug) => slug.toLowerCase() === key) ||
              expected.some((slug) => slug.toLowerCase() === key)
            ) {
              continue;
            }
            expected.push(resolved);
          }
          assert.deepStrictEqual(slugs, expected);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("drops bundled Claude rows only on endpoints that serve none once they list their own", () => {
    const model = (slug: string, isCustom = false) => ({
      slug,
      name: slug,
      isCustom,
      capabilities: null,
    });
    const rowArb = fc.oneof(
      fc.constantFrom(...catalogSlugs).map((slug) => model(slug)),
      fc.constantFrom(...endpointSlugs).map((slug) => model(slug)),
      fc.constantFrom(...endpointSlugs, catalogSlugs[0]!).map((slug) => model(slug, true)),
    );
    const hostArb = fc.constantFrom(
      [undefined, false],
      ["api.deepseek.com", true],
      ["API.DeepSeek.com", true],
      ["eu.api.deepseek.com", true],
      ["api.siliconflow.cn", true],
      // BerserkAPI serves only deepseek-v4.1-flash on /anthropic; a Claude catalog row there always 404s.
      ["api.berserkapi.com", true],
      ["berserkapi.com.evil.test", false],
      ["openrouter.ai", false],
      ["deepseek.com.evil.test", false],
      ["notdeepseek.com", false],
    );
    fc.assert(
      fc.property(fc.array(rowArb, { maxLength: 10 }), hostArb, (models, [host, pure]) => {
        const scoped = withoutUnservedClaudeCatalogModels(
          models,
          BUNDLED_CLAUDE_MODEL_CATALOG,
          host,
        );
        const served = models.filter((row) => row.isCustom || !catalogSlugs.includes(row.slug));
        assert.deepStrictEqual(scoped, pure && served.length > 0 ? served : models);
      }),
      { numRuns: 250 },
    );
  });
});
