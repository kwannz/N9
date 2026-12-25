import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstallState,
} from "@n9tools/contracts";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as FirstRunAgents from "./FirstRunAgents.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import { ProviderDriverError } from "@n9tools/provider-core/server/errors";
import type { ProviderInstance } from "@n9tools/provider-core/server/driver";
import * as ProviderInstallation from "./providerInstallation.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import * as VendorCliInstallation from "./VendorCliInstallation.ts";

const instanceId = ProviderInstanceId.make("antigravity");
const driver = ProviderDriverKind.make("antigravity");
const state: ProviderInstallState = {
  driver,
  operationId: null,
  phase: "idle",
  downloadedBytes: 0,
  totalBytes: null,
  version: null,
  installedVersion: null,
  canRemove: false,
  message: null,
};

function instance(kind = driver, id = instanceId): ProviderInstance {
  return {
    instanceId: id,
    driverKind: kind,
    enabled: false,
    displayName: undefined,
    continuationIdentity: { driverKind: kind, continuationKey: instanceId },
    get orchestrationAdapter(): never {
      throw new Error("Installation must not start a provider session.");
    },
    get snapshot(): never {
      throw new Error("Installation routing must not probe the provider.");
    },
    get textGeneration(): never {
      throw new Error("Installation must not generate text.");
    },
  };
}

const makeHarness = Effect.fn("providerInstallation.test.makeHarness")(function* (
  input: {
    instance?: ProviderInstance;
    others?: ReadonlyArray<ProviderInstance>;
    settings?: Parameters<typeof ServerSettings.layerTest>[0];
    /** The states an install passes through, whoever started it. */
    installStates?: ReadonlyArray<ProviderInstallState>;
    /** A managed Antigravity runtime is on disk. */
    managedRuntime?: boolean;
    /** A compatible `agy` resolves on PATH. */
    agyOnPath?: boolean;
    /** Operation ids the vendor service owns. */
    vendorOperations?: ReadonlyArray<string>;
    /** The vendor service's current phase. */
    vendorPhase?: ProviderInstallState["phase"] | undefined;
  } = {},
) {
  const calls: string[] = [];
  const vendorStarts: VendorCliInstallation.VendorCliInstallInput[] = [];
  const observed = yield* Deferred.make<void>();
  let protectedPaths: ReadonlyArray<string> = [];
  const configured = input.instance ?? instance();
  const all = [configured, ...(input.others ?? [])];
  const refreshedInstances: ProviderInstanceId[] = [];
  const dependencies = Layer.mergeAll(
    ServerSettings.layerTest(input.settings),
    Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
      getInstance: (id) => Effect.succeed(all.find((entry) => entry.instanceId === id)),
      listInstances: Effect.succeed(all),
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      refreshInstance: (id) =>
        Effect.sync(() => {
          calls.push("refresh");
          refreshedInstances.push(id);
          return [];
        }),
    }),
    Layer.mock(VendorCliInstallation.VendorCliInstallation)({
      start: (input) =>
        Effect.sync(() => {
          calls.push(`vendor-start:${input.driver}`);
          vendorStarts.push(input);
          return { ...state, driver: ProviderDriverKind.make(input.driver) };
        }),
      cancel: (vendorDriver, operationId) =>
        input.vendorOperations?.includes(operationId)
          ? Effect.sync(() => {
              calls.push(`vendor-cancel:${vendorDriver}`);
              return { ...state, driver: ProviderDriverKind.make(vendorDriver) };
            })
          : Effect.fail(
              new VendorCliInstallation.VendorCliInstallationError({
                driver: vendorDriver,
                operation: "cancel",
                detail: "This installation is no longer current.",
              }),
            ),
      state: (vendorDriver) =>
        Effect.succeed({
          ...state,
          driver: ProviderDriverKind.make(vendorDriver),
          phase: input.vendorPhase ?? "idle",
        }),
      changes: (vendorDriver) =>
        Stream.succeed({ ...state, driver: ProviderDriverKind.make(vendorDriver) }),
    }),
    Layer.mock(CodexInstallation.CodexInstallation)({
      managedDirectory: "/unused-managed-codex",
      start: Effect.sync(() => {
        calls.push("codex-start");
        return { ...state, driver: ProviderDriverKind.make("codex") };
      }),
      cancel: () =>
        Effect.sync(() => {
          calls.push("codex-cancel");
          return { ...state, driver: ProviderDriverKind.make("codex") };
        }),
      state: Effect.succeed({ ...state, driver: ProviderDriverKind.make("codex") }),
      changes: Stream.succeed({ ...state, driver: ProviderDriverKind.make("codex") }),
      checkForUpdate: Effect.void,
      remove: (paths) =>
        Effect.sync(() => {
          protectedPaths = paths ?? [];
          calls.push("codex-remove");
        }),
    }),
    Layer.mock(AntigravityInstallation.AntigravityInstallation)({
      managedDirectory: "/unused-managed-runtime",
      supported: true,
      latestVersion: Effect.succeed(null),
      latestVersionChanges: Stream.succeed(null),
      checkForUpdate: Effect.void,
      fetchChannelVersion: Effect.succeed(null),
      invalidateUpdateCheck: Effect.void,
      start: Effect.sync(() => {
        calls.push("start");
        return { ...state, operationId: "install-1", phase: "downloading" as const };
      }),
      cancel: () =>
        Effect.sync(() => {
          calls.push("cancel");
          return state;
        }),
      state: Effect.succeed({ ...state, canRemove: input.managedRuntime ?? false }),
      resolveCompatiblePath: () =>
        Effect.succeed(
          input.agyOnPath
            ? {
                executablePath: "/usr/local/bin/agy",
                source: "path" as const,
                version: "1.0.0",
                managedVersionDirectory: null,
              }
            : null,
        ),
      // Ends after its last state is handled, so `observed` marks the end of the service's watch.
      changes: Stream.fromIterable(input.installStates ?? [state]).pipe(
        Stream.ensuring(Deferred.succeed(observed, undefined)),
      ),
      remove: (paths) =>
        Effect.sync(() => {
          protectedPaths = paths ?? [];
          calls.push("remove");
        }),
    }),
  );
  const context = yield* Layer.build(ProviderInstallation.layer.pipe(Layer.provide(dependencies)));
  const router = yield* Effect.service(ProviderInstallation.ProviderInstallation).pipe(
    Effect.provide(context),
  );
  return {
    router,
    calls,
    vendorStarts,
    observed,
    refreshedInstances,
    protectedPaths: () => protectedPaths,
  };
});

const installed = (operationId: string, phase: ProviderInstallState["phase"]) => ({
  ...state,
  operationId,
  phase,
  installedVersion: phase === "succeeded" ? "1.5.8" : null,
});

describe("provider installation routing", () => {
  it.effect.each([
    { phase: "succeeded", enabled: true, checkFails: false, expectedChecks: 1 },
    { phase: "succeeded", enabled: true, checkFails: true, expectedChecks: 1 },
    { phase: "cancelled", enabled: true, checkFails: false, expectedChecks: 0 },
  ] as const)(
    "checks account access once after an installation is $phase, enabled=$enabled, checkFails=$checkFails",
    ({ phase, enabled, checkFails, expectedChecks }) =>
      Effect.gen(function* () {
        let checks = 0;
        // No client starts this install: the provider update flow runs the installer itself.
        const harness = yield* makeHarness({
          installStates: [
            installed("install-1", "downloading"),
            installed("install-1", phase),
            { ...installed("install-1", phase), version: "1.5.8" },
          ],
          instance: Object.assign(instance(), {
            enabled,
            refreshModels: () =>
              Effect.sync(() => {
                checks++;
              }).pipe(
                Effect.andThen(
                  checkFails
                    ? Effect.fail(
                        new ProviderDriverError({
                          driver,
                          instanceId,
                          detail: "Sign in required.",
                        }),
                      )
                    : Effect.void,
                ),
              ),
          }),
        });
        yield* Deferred.await(harness.observed);
        assert.strictEqual(checks, expectedChecks);
        assert.deepEqual(harness.calls, expectedChecks > 0 ? ["refresh"] : []);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("protects another instance's binary found through its own PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "n9-provider-install-route-" });
      const binary = platform === "win32" ? "agy-test.exe" : "agy-test";
      const executable = path.join(directory, binary);
      yield* fs.writeFileString(executable, "test");
      yield* fs.chmod(executable, 0o755);
      const other = ProviderInstanceId.make("antigravity-work");
      const harness = yield* makeHarness({
        settings: {
          providerInstances: {
            [other]: {
              driver,
              config: { binaryPath: binary },
              environment: [{ name: "PATH", value: directory, sensitive: false }],
            },
          },
        },
      });
      yield* harness.router.remove({ instanceId });
      assert.include(harness.protectedPaths(), executable);
      assert.deepEqual(harness.calls, ["remove", "refresh"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { kind: "claudeAgent", config: {}, expected: "vendor-start:claudeAgent" },
    { kind: "claudeAgent", config: { binaryPath: "claude" }, expected: "vendor-start:claudeAgent" },
    { kind: "codex", config: {}, expected: "vendor-start:codex" },
    { kind: "codex", config: { setupMode: "existing" }, expected: "vendor-start:codex" },
    { kind: "codex", config: { setupMode: "managed" }, expected: "codex-start" },
    { kind: "pi", config: { binaryPath: "pi" }, expected: "vendor-start:pi" },
    { kind: "antigravity", config: {}, expected: "vendor-start:antigravity" },
    // Settings' Update and Reinstall keep maintaining a managed runtime that is already there.
    { kind: "antigravity", config: {}, managedRuntime: true, expected: "start" },
    // A runtime the running vendor install's fallback just made does not take the request over.
    {
      kind: "antigravity",
      config: {},
      managedRuntime: true,
      vendorPhase: "downloading",
      expected: "vendor-start:antigravity",
    },
    // Settings' Install managed runtime next to a compatible `agy` on PATH, which the script would keep.
    { kind: "antigravity", config: {}, agyOnPath: true, expected: "start" },
  ] as const)(
    "installs $kind with $config through $expected",
    ({ kind, config, managedRuntime, agyOnPath, vendorPhase, expected }) =>
      Effect.gen(function* () {
        const id = ProviderInstanceId.make(kind);
        const harness = yield* makeHarness({
          managedRuntime: managedRuntime === true,
          agyOnPath: agyOnPath === true,
          vendorPhase,
          instance: instance(ProviderDriverKind.make(kind), id),
          settings: {
            providerInstances: { [id]: { driver: ProviderDriverKind.make(kind), config } },
          },
        });
        yield* harness.router.start({ instanceId: id });
        assert.deepEqual(harness.calls, [expected]);
        // Only Antigravity has a fallback, and it is the managed runtime.
        assert.strictEqual(
          harness.vendorStarts[0]?.fallback !== undefined,
          expected === "vendor-start:antigravity",
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { operationId: "vendor-1", expected: "vendor-cancel:antigravity" },
    { operationId: "install-1", expected: "cancel" },
  ])("cancels Antigravity operation $operationId through $expected", ({ operationId, expected }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ vendorOperations: ["vendor-1"] });
      yield* harness.router.cancel({ instanceId, operationId });
      assert.deepEqual(harness.calls, [expected]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { kind: "claudeAgent", binaryPath: "/opt/claude/bin/claude" },
    { kind: "codex", binaryPath: "~/bin/codex" },
    { kind: "pi", binaryPath: "~/bin/pi" },
  ])("refuses to install $kind over a custom executable", ({ kind, binaryPath }) =>
    Effect.gen(function* () {
      const id = ProviderInstanceId.make(kind);
      const harness = yield* makeHarness({
        instance: instance(ProviderDriverKind.make(kind), id),
        settings: {
          providerInstances: {
            [id]: { driver: ProviderDriverKind.make(kind), config: { binaryPath } },
          },
        },
      });
      const error = yield* Effect.flip(harness.router.start({ instanceId: id }));
      assert.include(error.detail, "custom executable");
      assert.deepEqual(harness.calls, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("first-run agent installs", () => {
  /** One computer across app launches: its files, and what each launch asked to install. */
  interface Launch {
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
    readonly server?: Partial<ServerConfig.ServerConfig["Service"]>;
    readonly projects?: number;
    readonly outcome?: ProviderInstallState["phase"];
    readonly allowedDrivers?: ReadonlyArray<ProviderDriverKind>;
    /** Installs report here and then never end. */
    readonly downloading?: Queue.Queue<string>;
  }
  const makeComputer = Effect.fn("FirstRunAgents.test.makeComputer")(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "n9-first-run-" });
    const bin = `${root}/user-bin`;
    yield* fs.makeDirectory(bin);
    const config = yield* Effect.service(ServerConfig.ServerConfig).pipe(
      Effect.provide(ServerConfig.layerTest(root, `${root}/base`)),
    );
    const started: string[] = [];
    const launch = (input: Launch = {}) =>
      FirstRunAgents.run().pipe(
        Effect.provideService(HostProcess.Environment, { HOME: root, PATH: bin }),
        Effect.provideService(HostProcess.HomeDirectory, root),
        Effect.provideService(ServerConfig.ServerConfig, {
          ...config,
          mode: "desktop",
          desktopBootstrapToken: "token",
          desktopTelemetryFd: 4,
          ...input.server,
        }),
        Effect.provide(
          Layer.mergeAll(
            Layer.effect(
              ServerSettings.ServerSettingsService,
              Effect.service(ServerSettings.ServerSettingsService).pipe(
                Effect.map((service) => ({
                  ...service,
                  ...(input.allowedDrivers
                    ? {
                        managedPolicy: {
                          limits: { providers: { allowedDrivers: input.allowedDrivers } },
                        } as never,
                      }
                    : {}),
                })),
              ),
            ).pipe(Layer.provide(ServerSettings.layerTest(input.settings))),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              list: () =>
                Effect.succeed(Array.from({ length: input.projects ?? 0 }, () => ({}) as never)),
            }),
            Layer.mock(ProviderInstallation.ProviderInstallation)({
              start: (target) =>
                Effect.sync(() => {
                  started.push(target.instanceId);
                  return { ...state, operationId: "first", phase: "verifying" as const };
                }),
              subscribe: (target) =>
                Stream.make({ ...state, operationId: "first", phase: "downloading" as const }).pipe(
                  Stream.concat(
                    input.downloading
                      ? Stream.fromEffect(
                          Queue.offer(input.downloading, target.instanceId).pipe(
                            Effect.andThen(Effect.never),
                          ),
                        )
                      : Stream.make({
                          ...state,
                          operationId: "first",
                          phase: input.outcome ?? "succeeded",
                        }),
                  ),
                ),
            }),
          ),
        ),
      );
    const own = (cli: string) =>
      fs.writeFileString(`${bin}/${cli}`, "#!/bin/sh\n", { mode: 0o755 });
    const disown = (cli: string) => fs.remove(`${bin}/${cli}`, { force: true });
    /** Starts the app and quits it while `count` installs are still downloading. */
    const launchAndQuit = Effect.fn(function* (count: number) {
      const downloading = yield* Queue.unbounded<string>();
      const app = yield* launch({ downloading }).pipe(Effect.forkChild);
      yield* Queue.takeN(downloading, count);
      yield* Fiber.interrupt(app);
    });
    return { started, launch, launchAndQuit, own, disown };
  });

  // Every starting state with every ending, then launches after the user removes both CLIs.
  const clis = { claudeAgent: "claude", codex: "codex" } as const;
  const starts = [[], ["claudeAgent"], ["codex"], ["claudeAgent", "codex"]] as const;
  const outcomes = ["succeeded", "failed", "cancelled"] as const;
  it.live.each(
    starts.flatMap((owned) => outcomes.map((outcome) => ({ owned: [...owned], outcome }))),
  )(
    "installs only what is missing, once, with $owned present and installs that end $outcome",
    ({ owned, outcome }) =>
      Effect.gen(function* () {
        const computer = yield* makeComputer();
        for (const driver of owned) yield* computer.own(clis[driver]);
        yield* computer.launch({ outcome });
        const missing = (["claudeAgent", "codex"] as const).filter(
          (driver) => !owned.includes(driver),
        );
        assert.sameMembers(computer.started, missing);

        for (const cli of Object.values(clis)) yield* computer.disown(cli);
        yield* computer.launch({ outcome });
        yield* computer.launch({ outcome });
        assert.lengthOf(computer.started, missing.length);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each(
    starts.flatMap((owned) =>
      [1, 2].flatMap((quits) => [0, 1].map((projects) => ({ owned: [...owned], quits, projects }))),
    ),
  )(
    "resumes after quitting mid-install $quits time(s), with $owned present and $projects project(s) added",
    ({ owned, quits, projects }) =>
      Effect.gen(function* () {
        const computer = yield* makeComputer();
        for (const driver of owned) yield* computer.own(clis[driver]);
        const missing = (["claudeAgent", "codex"] as const).filter(
          (driver) => !owned.includes(driver),
        );
        for (let quit = 0; quit < quits; quit++) yield* computer.launchAndQuit(missing.length);
        computer.started.length = 0;

        yield* computer.launch({ projects });
        assert.sameMembers(computer.started, missing);
        yield* computer.launch({ projects });
        assert.lengthOf(computer.started, missing.length);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("does not install an agent that only becomes eligible after the first run", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer();
      yield* computer.launch({ allowedDrivers: [ProviderDriverKind.make("codex")] });
      yield* computer.launch({ projects: 1 });
      assert.deepEqual(computer.started, ["codex"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each([
    { name: "a headless server", input: { server: { mode: "web" } }, expected: [] },
    {
      name: "a desktop-mode server without the app's pipe, such as WSL",
      input: { server: { desktopTelemetryFd: undefined } },
      expected: [],
    },
    {
      name: "the setting off",
      input: { settings: { installAgentsOnFirstRun: false } },
      expected: [],
    },
    { name: "projects from before this feature", input: { projects: 1 }, expected: [] },
    {
      name: "a policy that allows only Codex",
      input: { allowedDrivers: [ProviderDriverKind.make("codex")] },
      expected: ["codex"],
    },
    {
      name: "a custom Claude path and a ChatGPT account Codex",
      input: {
        settings: {
          providerInstances: {
            [ProviderInstanceId.make("claudeAgent")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              config: { binaryPath: "/opt/claude" },
            },
            [ProviderInstanceId.make("codex")]: {
              driver: ProviderDriverKind.make("codex"),
              config: { setupMode: "managed" },
            },
          },
        },
      },
      expected: [],
    },
  ] as const)("starts $expected with $name", ({ input, expected }) =>
    Effect.gen(function* () {
      const computer = yield* makeComputer();
      yield* computer.launch(input);
      assert.deepEqual(computer.started, [...expected]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
