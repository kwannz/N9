import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
  SecretProviderKind,
  isUnconfiguredDefaultInstanceEnabled,
  resolveProviderInstanceEnabled,
  type ServerSettings,
} from "@n9tools/contracts";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";
import { ServerSettingsService } from "../serverSettings.ts";
import { BUILT_IN_DRIVERS } from "./builtInDrivers.ts";
import {
  deriveProviderInstanceConfigMap,
  layerSettingsWatcher,
} from "./ProviderInstanceRegistryHydration.ts";
import { ProviderInstanceRegistryMutator } from "./ProviderInstanceRegistryMutator.ts";

const projectId = ProjectId.make("project-a");
const instanceId = ProviderInstanceId.make("codex_work");

function settingsWith(overrides: Partial<ServerSettings>): ServerSettings {
  return { ...DEFAULT_SERVER_SETTINGS, ...overrides };
}

it("agrees with every driver about whether it starts enabled", () => {
  const settings = settingsWith({ providerInstances: {} });
  const defaults = Object.entries(deriveProviderInstanceConfigMap(settings));
  const enabled = defaults.filter(([, instance]) => resolveProviderInstanceEnabled(instance));
  for (const [id, instance] of defaults) {
    const driver = BUILT_IN_DRIVERS.find((candidate) => candidate.driverKind === instance.driver);
    expect([id, (driver?.defaultConfig() as { enabled?: boolean } | undefined)?.enabled]).toEqual([
      id,
      resolveProviderInstanceEnabled(instance),
    ]);
  }
  expect(enabled.map(([id]) => id)).toEqual(expect.arrayContaining(["codex", "claudeAgent", "pi"]));
  for (const id of ["codex", "claudeAgent", "pi"]) {
    expect(isUnconfiguredDefaultInstanceEnabled(ProviderInstanceId.make(id))).toBe(true);
  }
});

describe("deriveProviderInstanceConfigMap", () => {
  it("turns a machine-disabled instance on when a project enables it", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: false },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toEqual({ driver: ProviderDriverKind.make("codex"), enabled: true });
  });

  it("ignores a project override that disables an instance, leaving the machine's config in charge", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toBe(settings.providerInstances[instanceId]);
  });
});

describe("layerSettingsWatcher", () => {
  const provider = (label: string) => ({
    [SecretProviderId.make("personal")]: {
      kind: SecretProviderKind.make("one_password"),
      label,
      config: { account: "my" },
    },
  });

  const watch = (initial: ServerSettings | undefined) =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<ServerSettings>();
      const reconciled = yield* Queue.unbounded<void>();
      let reloads = 0;
      const rebuilds: Array<ReadonlyArray<ProviderInstanceId>> = [];
      const mutator = Layer.succeed(ProviderInstanceRegistryMutator, {
        reconcile: () => Queue.offer(reconciled, undefined),
        reloadSecrets: () => Effect.sync(() => void reloads++),
        rebuild: (instanceIds) =>
          Effect.sync(() => {
            rebuilds.push(instanceIds);
          }),
        applySecret: () => Effect.succeed([]),
      });
      yield* Layer.build(
        layerSettingsWatcher(Stream.fromQueue(changes), initial).pipe(Layer.provide(mutator)),
      );
      return {
        reloads: () => reloads,
        rebuilds: () => rebuilds,
        // Changes run one at a time, so the repeat's reconcile means the first one's reload decision is done.
        change: (settings: ServerSettings) =>
          Queue.offerAll(changes, [settings, settings]).pipe(
            Effect.andThen(Queue.take(reconciled)),
            Effect.andThen(Queue.take(reconciled)),
          ),
      };
    });

  effectIt.effect(
    "retries unreadable secrets when a secret provider changes, not when it is renamed",
    () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsService;
        const { reloads, change } = yield* watch(yield* settings.getSettings);

        yield* change(yield* settings.updateSettings({ secretProviders: provider("Personal") }));
        expect(reloads()).toBe(1);

        // A label is not read by any vault, so renaming a provider retries nothing.
        yield* change(yield* settings.updateSettings({ secretProviders: provider("Renamed") }));
        expect(reloads()).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(ServerSettingsService.layerTest())),
  );

  effectIt.effect("rebuilds n9 instances in real time when n9HarnessEnabled toggles", () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettingsService;
      const n9InstanceId = ProviderInstanceId.make("n9_main");
      const codexInstanceId = ProviderInstanceId.make("codex_work");
      const initial = yield* settings.updateSettings({
        n9HarnessEnabled: false,
        providerInstances: {
          [n9InstanceId]: { driver: ProviderDriverKind.make("n9"), enabled: true },
          [codexInstanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
        },
      });
      const { rebuilds, change } = yield* watch(initial);

      yield* change(yield* settings.updateSettings({ n9HarnessEnabled: true }));
      expect(rebuilds()).toEqual([[n9InstanceId]]);

      yield* change(yield* settings.updateSettings({ n9HarnessEnabled: false }));
      expect(rebuilds()).toEqual([[n9InstanceId], [n9InstanceId]]);

      yield* change(yield* settings.updateSettings({ enableProviderUpdateChecks: false }));
      expect(rebuilds()).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.provide(ServerSettingsService.layerTest())),
  );
});
