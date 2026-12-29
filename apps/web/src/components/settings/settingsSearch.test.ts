import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@n9tools/contracts";
import * as Option from "effect/Option";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { mFallback, type Msg } from "gt-react";

import zhCatalog from "../../i18n/translations/zh.json";
import zhHantCatalog from "../../i18n/translations/zh-Hant.json";
import { getRequirementsRoutingUnsupportedReason } from "./processModelRouting.logic";
import { filterReadyVersionControlSystems } from "./SourceControlSettings";
import {
  filterAvailableSettingsSearchItems,
  environmentMayShareUsageData,
  getProductAnalyticsSearchAvailability,
  getSettingsSearchTargetScope,
  isSettingsSearchScopeAvailable,
  movedSettingsPath,
  searchSettings,
  settingsNavGroups,
  SETTINGS_NAV_LABELS,
  SETTINGS_SECTION_LABELS,
  type SettingsSearchItem,
} from "./settingsSearch";

const ITEMS: ReadonlyArray<SettingsSearchItem> = [
  {
    id: "word-wrap",
    title: "Word wrap",
    to: "/settings/general",
    searchTerms: ["long lines in code previews"],
  },
  {
    id: "network-access",
    title: "Network access",
    to: "/settings/access",
    searchTerms: ["remote pairing backend"],
  },
  {
    id: "providers",
    title: "Providers",
    to: "/settings/providers",
    searchTerms: ["claude codex agents"],
  },
  {
    id: "provider-updates",
    title: "Update checks",
    to: "/settings/general",
  },
  {
    id: "automatic-updates",
    title: "Automatic updates",
    to: "/settings/general",
  },
];

describe("searchSettings", () => {
  it("matches titles, sections, and remembered setting details", () => {
    expect(searchSettings("word", ITEMS).map((item) => item.id)).toEqual(["word-wrap"]);
    expect(searchSettings("network", ITEMS).map((item) => item.id)).toEqual(["network-access"]);
    expect(searchSettings("sharing", ITEMS).map((item) => item.id)).toEqual(["network-access"]);
    expect(searchSettings("claude", ITEMS).map((item) => item.id)).toEqual(["providers"]);
    expect(searchSettings("long lines", ITEMS).map((item) => item.id)).toEqual(["word-wrap"]);
    const spanish = (message: string | Msg) =>
      message === "Word wrap" ? "Ajuste de línea" : mFallback(message);
    expect(searchSettings("ajuste", ITEMS, spanish).map((item) => item.id)).toEqual(["word-wrap"]);
    const sourceControlItems: ReadonlyArray<SettingsSearchItem> = [
      { id: "commit-style", title: "Commit style", to: "/settings/source-control" },
    ];
    for (const [section, nav] of [
      ["Versionshantering och ärenden", "Versioner och ärenden"],
      ["Page title", "Navigation: localized suffix"],
    ] as const) {
      const translate = (message: string | Msg) =>
        message === SETTINGS_NAV_LABELS["/settings/source-control"]
          ? nav
          : message === SETTINGS_SECTION_LABELS["/settings/source-control"]
            ? section
            : mFallback(message);
      for (const query of [section, nav]) {
        expect(
          searchSettings(query, sourceControlItems, translate).map((item) => item.id),
          query,
        ).toEqual(["commit-style"]);
      }
    }
    expect(searchSettings("default model")[0]).toMatchObject({
      id: "default-model",
      to: "/settings/threads",
      targetId: "default-model",
    });
    for (const query of ["fallback", "fallback agent", "fallback model"]) {
      expect(searchSettings(query)[0]).toMatchObject({
        id: "fallback-model",
        to: "/settings/threads",
        scope: "environment-defaults",
      });
    }
    expect(searchSettings("group by project")[0]).toMatchObject({
      id: "group-by-project",
      to: "/settings/general",
    });
  });

  it("shows the Tools page in nav and search only when an environment has the Labs MCP gateway on", () => {
    for (const enabled of [false, true]) {
      const navPaths = settingsNavGroups(false, enabled).flatMap((group) => group.paths);
      const searchPaths = searchSettings(
        "mcp",
        filterAvailableSettingsSearchItems({
          hasCloudPublicConfig: false,
          hasEnvironment: true,
          hasProviderSettingsEnvironment: true,
          canManageLocalBackend: false,
          isWslSettingsRowVisible: false,
          hasThreadAutoSettlement: false,
          hasMcpGatewayEnvironment: enabled,
        }),
      ).map((item) => item.to);
      expect(navPaths.includes("/settings/tools")).toBe(enabled);
      expect(searchPaths.includes("/settings/tools")).toBe(enabled);
    }
  });

  it("finds settings by the section heading they sit under", () => {
    const ids = (query: string) => searchSettings(query).map((item) => item.id);
    expect(ids("creation")).toEqual(
      expect.arrayContaining([
        "storage-worktrees-location",
        "worktree-submodules",
        "start-from-origin",
      ]),
    );
    expect(ids("confirmations")).toEqual(
      expect.arrayContaining(["unpin-confirmation", "terminal-close-confirmation"]),
    );
  });

  it("matches query words across fields and ranks the strongest result first", () => {
    expect(searchSettings("pairing remote", ITEMS).map((item) => item.id)).toEqual([
      "network-access",
    ]);
    expect(
      searchSettings("remote pairing")
        .slice(0, 2)
        .map((item) => item.id),
    ).toEqual(["network-access", "connections-environment"]);
  });

  it("hides settings whose controls are unavailable", () => {
    const available = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: false,
      hasEnvironment: false,
      hasProviderSettingsEnvironment: false,
      canManageLocalBackend: false,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: false,
    });

    const gatedIds = new Set<string>([
      "follow-change-request-templates",
      "git-fetch-interval",
      "network-access",
      "publish-agent-activity",
      "provider-health-check-interval",
      "source-control-writer-model",
      "review-guide-model",
      "review-guide-instructions",
      "source-control-writing-style",
      "n9-connect",
      "hold-webhooks-while-offline",
      "tailscale-https",
      "wsl-backend",
      "auto-settle-inactive-threads",
      "auto-settle-merged-threads",
      "days-before-auto-settle",
      "linked-environments",
      "share-usage-data",
      "reset-environment-defaults",
    ]);
    expect(available.map((item) => item.id).filter((id) => gatedIds.has(id))).toEqual([]);
  });

  it("hides SnapShots in web nav/search, hides dead/cloud items, and exposes Rooms, telemetry, and moved anchors", () => {
    const webNavPaths = settingsNavGroups(false, true, false).flatMap((group) => group.paths);
    const desktopNavPaths = settingsNavGroups(false, true, true).flatMap((group) => group.paths);
    expect(webNavPaths).not.toContain("/settings/snap-shot");
    expect(desktopNavPaths).toContain("/settings/snap-shot");

    // In jsdom/non-Electron test environment, SnapShots items are desktopOnly and excluded from search.
    expect(searchSettings("snapshots").some((item) => item.to === "/settings/snap-shot")).toBe(
      false,
    );

    // Dead / removed items are absent from search.
    expect(searchSettings("guest links").some((item) => item.id === "guest-links")).toBe(false);
    expect(
      searchSettings("install agents on first run").some(
        (item) => item.id === "install-agents-on-first-run",
      ),
    ).toBe(false);
    expect(searchSettings("welcome page").some((item) => item.id === "welcome-page")).toBe(false);

    // Hosted N9 Connect cloud relay items stay hidden in personal builds even if hasCloudPublicConfig is true.
    const withCloudFlag = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: true,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: true,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: true,
      managedTunnelActive: true,
    });
    expect(
      withCloudFlag.some((item) =>
        [
          "n9-connect",
          "connect-device-approval",
          "hold-webhooks-while-offline",
          "publish-agent-activity",
        ].includes(item.id),
      ),
    ).toBe(false);
    expect(searchSettings("n9 connect", withCloudFlag)).toEqual([]);

    // Rooms lives in General > Sidebar and is searchable by both English and Chinese ("房间").
    expect(searchSettings("rooms")[0]).toMatchObject({
      id: "rooms-labs",
      to: "/settings/general",
    });
    expect(searchSettings("房间")[0]).toMatchObject({
      id: "rooms-labs",
      to: "/settings/general",
    });
    expect(movedSettingsPath("/settings/labs", "rooms-labs")).toBe("/settings/general");

    // Share usage data is gated by productAnalytics capability.
    const withoutTelemetry = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: false,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: false,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: false,
      hasProductAnalyticsEnvironment: false,
    });
    const withTelemetry = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: false,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: false,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: false,
      hasProductAnalyticsEnvironment: true,
    });
    expect(withoutTelemetry.some((item) => item.id === "share-usage-data")).toBe(false);
    expect(withTelemetry.some((item) => item.id === "share-usage-data")).toBe(true);

    // Health check interval points to Maintenance > Background activity.
    expect(searchSettings("health check interval")[0]).toMatchObject({
      id: "provider-health-check-interval",
      to: "/settings/maintenance",
      targetId: "background-activity",
    });
    expect(movedSettingsPath("/settings/providers", "provider-health-check-interval")).toBe(
      "/settings/maintenance",
    );

    // New projects settings moved from Threads to Projects.
    expect(searchSettings("add project starts in")[0]).toMatchObject({
      id: "add-project-starts-in",
      to: "/settings/projects",
    });
    expect(searchSettings("clone into host folders")[0]).toMatchObject({
      id: "ghq-clone-layout",
      to: "/settings/projects",
    });
    expect(movedSettingsPath("/settings/threads", "add-project-starts-in")).toBe(
      "/settings/projects",
    );
    expect(movedSettingsPath("/settings/threads", "new-projects")).toBe("/settings/projects");

    // Reset environment defaults lives on Maintenance under environment-defaults scope.
    expect(searchSettings("reset environment defaults")[0]).toMatchObject({
      id: "reset-environment-defaults",
      to: "/settings/maintenance",
      scope: "environment-defaults",
    });

    // Browser profiles targets its own row id so Web F3 fold auto-expands instead of stopping at #browser.
    const browserProfilesItem = searchSettings("browser profiles")[0];
    expect(browserProfilesItem).toMatchObject({
      id: "browser-profiles",
      to: "/settings/browser",
    });
    expect(browserProfilesItem?.targetId).toBeUndefined();
    expect(searchSettings("default browser profile")[0]).toMatchObject({
      id: "browser-default-profile",
      to: "/settings/browser",
      targetId: "browser-profiles",
    });

    // Multi-environment telemetry search boundary reports eligible environments when current scope cannot send.
    const envWithTelemetry = EnvironmentId.make("env-telemetry");
    const envWithoutTelemetry = EnvironmentId.make("env-plain");
    // An older server may be sending without saying so, so its opt-out stays reachable.
    const olderServer = { serverConfig: { environment: { capabilities: {} } } };
    expect(environmentMayShareUsageData(olderServer)).toBe(true);
    expect(
      getProductAnalyticsSearchAvailability(
        [
          {
            ...olderServer,
            environmentId: envWithTelemetry,
            connection: { phase: "connected" as const },
          },
        ],
        { kind: "environment", environmentIds: [envWithTelemetry] },
      ),
    ).toEqual({ eligibleEnvironmentIds: [envWithTelemetry], isTargetAvailable: true });
    expect(environmentMayShareUsageData({ serverConfig: null })).toBe(false);
    const telemetryTarget = getSettingsSearchTargetScope("share-usage-data");
    expect(telemetryTarget).toMatchObject({
      scope: "environment-defaults",
      productAnalyticsOnly: true,
    });
    const mixedEnvs = [
      {
        environmentId: envWithTelemetry,
        connection: { phase: "connected" as const },
        serverConfig: { environment: { capabilities: { productAnalytics: true } } },
      },
      {
        environmentId: envWithoutTelemetry,
        connection: { phase: "connected" as const },
        serverConfig: { environment: { capabilities: { productAnalytics: false } } },
      },
    ];
    expect(
      getProductAnalyticsSearchAvailability(mixedEnvs, {
        kind: "environment",
        environmentIds: [envWithoutTelemetry],
      }),
    ).toEqual({
      eligibleEnvironmentIds: [envWithTelemetry],
      isTargetAvailable: false,
    });
    expect(
      getProductAnalyticsSearchAvailability(mixedEnvs, {
        kind: "environment",
        environmentIds: [envWithTelemetry],
      }),
    ).toEqual({
      eligibleEnvironmentIds: [envWithTelemetry],
      isTargetAvailable: true,
    });
    expect(
      getProductAnalyticsSearchAvailability(mixedEnvs, {
        kind: "all",
        environmentIds: [envWithTelemetry, envWithoutTelemetry],
      }),
    ).toEqual({
      eligibleEnvironmentIds: [envWithTelemetry],
      isTargetAvailable: true,
    });

    // B3 Chinese translations have no stray spaces after terminology normalization.
    expect(zhCatalog["04fd2d6964a523ac"]).toBe("动态工作流关键词");
    expect(zhCatalog["ff048f1d7f147743"]).toBe("动态工作流规模建议");
    expect(zhCatalog["cf6b871479751d7b"]).toBe(
      "提示 agent 规划的动态工作流的规模。这只是给模型的建议，不是上限。",
    );
    expect(zhCatalog["6098c24bf1ab71d1"]).toBe("无法加载议题跟踪器");
    expect(zhHantCatalog["04fd2d6964a523ac"]).toBe("動態工作流關鍵詞");
    expect(zhHantCatalog["ff048f1d7f147743"]).toBe("動態工作流規模建議");
    expect(zhHantCatalog["cf6b871479751d7b"]).toBe(
      "提示 agent 規劃的動態工作流的規模。這只是給模型的建議，不是上限。",
    );
    expect(zhHantCatalog["6098c24bf1ab71d1"]).toBe("無法加載議題跟蹤器");

    // Source control filters out unimplemented VCS placeholders such as Jujutsu.
    expect(
      filterReadyVersionControlSystems([
        {
          kind: "git",
          label: "Git",
          executable: "git",
          implemented: true,
          status: "available",
          version: Option.some("2.45.0"),
          installHint: "git",
          detail: Option.none(),
        },
        {
          kind: "jj",
          label: "Jujutsu",
          executable: "jj",
          implemented: false,
          status: "missing",
          version: Option.none(),
          installHint: "jj",
          detail: Option.none(),
        },
      ]).map((item) => item.kind),
    ).toEqual(["git"]);
  });

  it("finds keybinding commands by label, command id, and default key", () => {
    expect(searchSettings("toggle sidebar")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("sidebar.toggle")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("mod+b")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("copy link")[0]).toMatchObject({
      id: "keybinding-thread.copyReference",
      to: "/settings/keybindings",
    });
  });

  it("opens Labs search results under All environments", () => {
    const labsItems = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: true,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: true,
      isWslSettingsRowVisible: true,
      hasThreadAutoSettlement: true,
      managedTunnelActive: true,
      hasPeerLinkHost: true,
      hasFastWorktreeCheckoutEnvironment: true,
      hasProductAnalyticsEnvironment: true,
      hasTextGeneratorsEnvironment: true,
      hasSecretProvidersEnvironment: true,
      hasMcpGatewayEnvironment: true,
    }).filter((item) => item.to === "/settings/labs");

    const blockedInAllScope = labsItems
      .filter(
        (item) =>
          !isSettingsSearchScopeAvailable(getSettingsSearchTargetScope(item.id)!.scope, "all"),
      )
      .map((item) => item.id);

    expect(blockedInAllScope).toEqual(["worktree-fast-checkout"]);
  });

  it("opens commit and pull request writing targets from project and checkout scopes", () => {
    for (const id of ["source-control-writing-style", "follow-change-request-templates"]) {
      const scope = getSettingsSearchTargetScope(id)!.scope;
      expect(isSettingsSearchScopeAvailable(scope, "project")).toBe(true);
      expect(isSettingsSearchScopeAvailable(scope, "checkout")).toBe(true);
    }
  });

  it("finds process mode, model, and role model settings in environment and project scopes", () => {
    for (const id of [
      "process-mode-default",
      "process-requirements-model",
      "process-builder-model",
      "process-interrogate-model",
      "process-role-models",
    ] as const) {
      expect(searchSettings(id.replaceAll("-", " ")).some((item) => item.id === id)).toBe(true);
      const target = getSettingsSearchTargetScope(id);
      expect(target?.scope).toBe("project-defaults");
      for (const scope of ["environment", "all", "project", "checkout"] as const) {
        expect(isSettingsSearchScopeAvailable(target?.scope ?? null, scope)).toBe(true);
      }
    }
  });
});

function providerWithTextGeneration(input: {
  readonly instanceId: string;
  readonly supportsTextGeneration?: boolean;
  readonly models: ReadonlyArray<{
    readonly slug: string;
    readonly supportsTextGeneration?: boolean;
  }>;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    ...(input.supportsTextGeneration === undefined
      ? {}
      : { supportsTextGeneration: input.supportsTextGeneration }),
    models: input.models.map((model) => ({
      slug: model.slug,
      name: model.slug,
      isCustom: false,
      capabilities: {},
      ...(model.supportsTextGeneration === undefined
        ? {}
        : { supportsTextGeneration: model.supportsTextGeneration }),
    })),
    slashCommands: [],
    skills: [],
  };
}

describe("getRequirementsRoutingUnsupportedReason", () => {
  it("reports provider and model flags that disable one-shot text routing", () => {
    const reason = "unsupported";
    const instanceId = ProviderInstanceId.make("kiro");
    const model = "kiro-model";
    expect(
      getRequirementsRoutingUnsupportedReason(
        {
          providersByEnvironment: [
            [
              providerWithTextGeneration({
                instanceId,
                supportsTextGeneration: false,
                models: [{ slug: model }],
              }),
            ],
          ],
          instanceId,
          model,
        },
        reason,
      ),
    ).toBe(reason);
    expect(
      getRequirementsRoutingUnsupportedReason(
        {
          providersByEnvironment: [
            [
              providerWithTextGeneration({
                instanceId,
                models: [{ slug: model, supportsTextGeneration: false }],
              }),
            ],
          ],
          instanceId,
          model,
        },
        reason,
      ),
    ).toBe(reason);
    expect(
      getRequirementsRoutingUnsupportedReason(
        {
          providersByEnvironment: [
            [
              providerWithTextGeneration({
                instanceId,
                models: [{ slug: model, supportsTextGeneration: true }],
              }),
            ],
          ],
          instanceId,
          model,
        },
        reason,
      ),
    ).toBeNull();
  });

  it("rejects exactly when any target environment disables the provider or model", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            providerSupported: fc.option(fc.boolean(), { nil: null }),
            modelSupported: fc.option(fc.boolean(), { nil: null }),
          }),
          { maxLength: 4 },
        ),
        (environments) => {
          const instanceId = ProviderInstanceId.make("p");
          const reason = "unsupported";
          const providersByEnvironment = environments.map((environment) => [
            providerWithTextGeneration({
              instanceId,
              ...(environment.providerSupported === null
                ? {}
                : { supportsTextGeneration: environment.providerSupported }),
              models: [
                {
                  slug: "m",
                  ...(environment.modelSupported === null
                    ? {}
                    : { supportsTextGeneration: environment.modelSupported }),
                },
              ],
            }),
          ]);
          const expected = environments.some(
            (environment) =>
              environment.providerSupported === false || environment.modelSupported === false,
          );
          expect(
            getRequirementsRoutingUnsupportedReason(
              { providersByEnvironment, instanceId, model: "m" },
              reason,
            ),
          ).toBe(expected ? reason : null);
        },
      ),
    );
  });
});
