import {
  defaultInstanceIdForDriver,
  LOCAL_AGENT_CATALOG,
  type ManagedPolicySummary,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  resolveProviderInstanceEnabled,
} from "@t4tools/contracts";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveLocalAgentRows,
  flippedInstance,
  turnedOffInstance,
  turnedOnInstance,
} from "./localAgents.ts";

describe("deriveLocalAgentRows", () => {
  const entryArb = fc.record({
    detected: fc.boolean(),
    // undefined: never configured; otherwise an instance with this enabled flag.
    configured: fc.option(fc.boolean(), { nil: undefined }),
    // Native drivers: older settings keep the off switch inside config. ACP: added from the Registry.
    legacyOrRegistry: fc.boolean(),
  });
  const scenarioArb = fc.record({
    entries: fc.array(entryArb, {
      minLength: LOCAL_AGENT_CATALOG.length,
      maxLength: LOCAL_AGENT_CATALOG.length,
    }),
    acpLaunchLocked: fc.boolean(),
  });

  it("gives every detected agent its on state and an action that flips it", () => {
    fc.assert(
      fc.property(scenarioArb, ({ entries, acpLaunchLocked }) => {
        const instances: Record<string, ProviderInstanceConfig> = {};
        const detected = [];
        for (const [index, entry] of LOCAL_AGENT_CATALOG.entries()) {
          const { detected: isDetected, configured, legacyOrRegistry } = entries[index]!;
          if (isDetected) detected.push({ command: entry.command, path: `/bin/${entry.command}` });
          if (configured === undefined) continue;
          const driver = ProviderDriverKind.make(entry.driver);
          if ("acpArgs" in entry) {
            instances[`${entry.command}-acp`] = {
              driver,
              enabled: configured,
              config: legacyOrRegistry
                ? { agentId: entry.acpAgentId }
                : { source: "local", commandPath: `/opt/${entry.command}` },
            };
          } else {
            instances[defaultInstanceIdForDriver(driver)] = legacyOrRegistry
              ? { driver, config: { enabled: configured } }
              : { driver, enabled: configured };
          }
        }
        const policy: ManagedPolicySummary | undefined = acpLaunchLocked
          ? {
              organization: "Acme",
              lockedSettings: [],
              limits: {
                providers: {
                  lockedInstanceFields: {
                    [ProviderDriverKind.make("acpRegistry")]: ["config.commandPath"],
                  },
                },
              },
            }
          : undefined;

        const rows = deriveLocalAgentRows(detected, instances, policy);
        const expected = LOCAL_AGENT_CATALOG.filter((entry, index) => {
          const { detected: isDetected, configured } = entries[index]!;
          if (!isDetected) return false;
          // Adding is the only write the launch lock refuses.
          return !("acpArgs" in entry) || configured !== undefined || !acpLaunchLocked;
        });
        expect(rows.map((row) => row.entry.command)).toEqual(
          expected.map((entry) => entry.command),
        );
        for (const row of rows) {
          const index = LOCAL_AGENT_CATALOG.findIndex(
            (entry) => entry.command === row.entry.command,
          );
          const { configured } = entries[index]!;
          const driver = ProviderDriverKind.make(row.entry.driver);
          const current =
            "acpArgs" in row.entry
              ? instances[`${row.entry.command}-acp`]
              : (instances[defaultInstanceIdForDriver(driver)] ?? { driver });
          expect(row.path).toBe(`/bin/${row.entry.command}`);
          expect(row.on).toBe(current !== undefined && resolveProviderInstanceEnabled(current));
          // The action always flips the agent, and only ever writes where it already lives.
          expect(resolveProviderInstanceEnabled(row.action.instance)).toBe(!row.on);
          if (current === undefined) {
            expect(row.action.kind).toBe("add");
            expect(configured).toBeUndefined();
            expect(Object.hasOwn(instances, row.action.instanceId)).toBe(false);
          } else if (row.on) {
            expect(row.action).toEqual({
              kind: "disable",
              instanceId: row.action.instanceId,
              instance: turnedOffInstance(current),
            });
          } else {
            expect(row.action.kind).toBe("enable");
            expect(row.action.instance).toEqual(turnedOnInstance(current));
          }
          if (current !== undefined && !("acpArgs" in row.entry)) {
            expect(row.action.instanceId).toBe(defaultInstanceIdForDriver(driver));
          }
          if (current !== undefined && "acpArgs" in row.entry) {
            expect(row.action.instanceId).toBe(`${row.entry.command}-acp`);
          }
        }
      }),
    );
  });
});

describe("provider instance switch", () => {
  const instanceArb = fc.record({
    enabled: fc.option(fc.boolean(), { nil: undefined }),
    // Older settings keep the switch inside config; other config keys must survive a flip.
    config: fc.option(
      fc.record({ enabled: fc.option(fc.boolean(), { nil: undefined }), binaryPath: fc.string() }),
      { nil: undefined },
    ),
    driver: fc.constantFrom(...LOCAL_AGENT_CATALOG.map((entry) => entry.driver)),
  });
  it("flips the on state, and flipping twice restores it without losing config", () => {
    fc.assert(
      fc.property(instanceArb, ({ enabled, config, driver }) => {
        const instance: ProviderInstanceConfig = {
          driver: ProviderDriverKind.make(driver),
          ...(enabled === undefined ? {} : { enabled }),
          ...(config === undefined
            ? {}
            : {
                config: {
                  binaryPath: config.binaryPath,
                  ...(config.enabled === undefined ? {} : { enabled: config.enabled }),
                },
              }),
        };
        const on = resolveProviderInstanceEnabled(instance);
        const once = flippedInstance(instance);
        const twice = flippedInstance(once);
        expect(resolveProviderInstanceEnabled(once)).toBe(!on);
        expect(resolveProviderInstanceEnabled(twice)).toBe(on);
        expect(resolveProviderInstanceEnabled(turnedOnInstance(instance))).toBe(true);
        expect(resolveProviderInstanceEnabled(turnedOffInstance(instance))).toBe(false);
        expect(resolveProviderInstanceEnabled(turnedOffInstance(turnedOnInstance(instance)))).toBe(
          false,
        );
        expect((twice.config as { binaryPath?: string } | undefined)?.binaryPath).toBe(
          config?.binaryPath,
        );
      }),
    );
  });
});
