import {
  AuthProvidersManageScope,
  defaultInstanceIdForDriver,
  EnvironmentId,
  LOCAL_AGENT_CATALOG,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  resolveProviderInstanceEnabled,
  ProjectId,
  ProviderInstanceId,
  type ServerSettings,
} from "@t4tools/contracts";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  buildProviderEnvironmentOptions,
  buildProviderInstanceOverridePatch,
  deriveLocalAgentRows,
  resolveRemoteOperateAccess,
  resolveSelectedProviderEnvironmentId,
} from "./ProviderSettingsPanel.logic";

describe("buildProviderInstanceOverridePatch", () => {
  const projectId = ProjectId.make("project-a");
  const instanceId = ProviderInstanceId.make("codex_work");

  it("writes the same choice to every checkout of the project", () => {
    const siblingId = ProjectId.make("project-a-worktree");
    const settings: Pick<ServerSettings, "projectSettingsOverrides"> = {
      projectSettingsOverrides: {
        [siblingId]: { newWorktreesStartFromOrigin: true },
      },
    };

    expect(
      buildProviderInstanceOverridePatch(settings, [projectId, siblingId], instanceId, false),
    ).toEqual({
      [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      [siblingId]: {
        newWorktreesStartFromOrigin: true,
        providerInstances: { [instanceId]: { enabled: false } },
      },
    });
  });

  it("sends providerInstances: {} explicitly when clearing the last instance override leaves other keys", () => {
    const settings: Pick<ServerSettings, "projectSettingsOverrides"> = {
      projectSettingsOverrides: {
        [projectId]: {
          newWorktreesStartFromOrigin: true,
          providerInstances: { [instanceId]: { enabled: true } },
        },
      },
    };

    expect(
      buildProviderInstanceOverridePatch(settings, [projectId], instanceId, undefined),
    ).toEqual({
      [projectId]: { newWorktreesStartFromOrigin: true, providerInstances: {} },
    });
  });
});

describe("remote operate access", () => {
  it("does not treat the old orchestration grant as provider management", () => {
    expect(
      resolveRemoteOperateAccess({
        session: {
          authenticated: true,
          scopes: ["orchestration:operate"],
          auth: { serverUpdateScope: "environment:maintain" },
        },
        isPending: false,
        hasError: false,
      }),
    ).toBe("denied");
  });

  it("accepts the orchestration grant from a server that predates providers:manage", () => {
    expect(
      resolveRemoteOperateAccess({
        session: { authenticated: true, scopes: ["orchestration:operate"], auth: {} },
        isPending: false,
        hasError: false,
      }),
    ).toBe("granted");
  });
  it("derives access from the environment session's granted scopes", () => {
    expect(
      resolveRemoteOperateAccess({
        session: { authenticated: true, scopes: [AuthProvidersManageScope] },
        isPending: false,
        hasError: false,
      }),
    ).toBe("granted");
    expect(
      resolveRemoteOperateAccess({
        session: { authenticated: true, scopes: ["orchestration:read"] },
        isPending: false,
        hasError: false,
      }),
    ).toBe("denied");
    expect(
      resolveRemoteOperateAccess({
        session: { authenticated: false },
        isPending: false,
        hasError: false,
      }),
    ).toBe("denied");
  });
});

describe("buildProviderEnvironmentOptions", () => {
  it("orders pinned environments ahead of the primary and unpinned environments", () => {
    const primary = EnvironmentId.make("env-primary");
    const alpha = EnvironmentId.make("env-alpha");
    const zeta = EnvironmentId.make("env-zeta");
    const beta = EnvironmentId.make("env-beta");

    const ordered = buildProviderEnvironmentOptions(
      [
        { environmentId: alpha, label: "Alpha" },
        { environmentId: primary, label: "Primary" },
        { environmentId: zeta, label: "Zeta", pinned: true },
        { environmentId: beta, label: "Beta", pinned: true },
      ],
      primary,
    );

    expect(ordered.map((env) => env.environmentId)).toEqual([beta, zeta, primary, alpha]);
    // Implicit selection ignores pin order so pinning does not silently switch the active server.
    expect(resolveSelectedProviderEnvironmentId(ordered, null, null)).toBe(alpha);
  });
});

describe("deriveLocalAgentRows", () => {
  const entryArb = fc.record({
    detected: fc.boolean(),
    // undefined: never configured; otherwise an instance with this enabled flag.
    configured: fc.option(fc.boolean(), { nil: undefined }),
  });
  const scenarioArb = fc.array(entryArb, {
    minLength: LOCAL_AGENT_CATALOG.length,
    maxLength: LOCAL_AGENT_CATALOG.length,
  });

  it("offers exactly the detected agents not yet on, with the matching action", () => {
    fc.assert(
      fc.property(scenarioArb, (scenario) => {
        const instances: Record<string, ProviderInstanceConfig> = {};
        const detected = [];
        for (const [index, entry] of LOCAL_AGENT_CATALOG.entries()) {
          const { detected: isDetected, configured } = scenario[index]!;
          if (isDetected) detected.push({ command: entry.command, path: `/bin/${entry.command}` });
          if (configured === undefined) continue;
          const driver = ProviderDriverKind.make(entry.driver);
          if ("acpArgs" in entry) {
            instances[`${entry.command}-acp`] = {
              driver,
              enabled: configured,
              config: { source: "local", commandPath: `/opt/${entry.command}` },
            };
          } else {
            instances[defaultInstanceIdForDriver(driver)] = { driver, enabled: configured };
          }
        }

        const rows = deriveLocalAgentRows(detected, instances);
        const expected = LOCAL_AGENT_CATALOG.filter((entry, index) => {
          const { detected: isDetected, configured } = scenario[index]!;
          if (!isDetected) return false;
          if ("acpArgs" in entry) return configured === undefined;
          const driver = ProviderDriverKind.make(entry.driver);
          return !resolveProviderInstanceEnabled(
            instances[defaultInstanceIdForDriver(driver)] ?? { driver },
          );
        });
        expect(rows.map((row) => row.entry.command)).toEqual(
          expected.map((entry) => entry.command),
        );
        for (const row of rows) {
          expect(row.path).toBe(`/bin/${row.entry.command}`);
          if ("acpArgs" in row.entry) {
            expect(row.action.kind).toBe("add");
            expect(Object.hasOwn(instances, row.action.instanceId)).toBe(false);
          } else {
            expect(row.action).toEqual({
              kind: "enable",
              instanceId: defaultInstanceIdForDriver(ProviderDriverKind.make(row.entry.driver)),
            });
          }
        }
      }),
    );
  });
});
