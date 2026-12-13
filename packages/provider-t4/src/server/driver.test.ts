// 职责：守住 T4 Harness 驱动的运行门禁：三种运行模式、C11 对 Ultracode 的准入、Labs 关闭后拒绝回合。
// 边界：不启动 Pi；用最小测试 ProviderHost、假 spawner 与临时状态目录。
// 不变量：快照只声明三种模式；没有 C11 pass 就不声明 ultracode；Labs 关闭时 openSession/startTurn 失败。

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  type ServerProvider,
  type ServerSettings,
  ThreadId,
} from "@t4tools/contracts";
import * as ProviderAdapter from "@t4tools/provider-core/server/ProviderAdapter";
import * as IdAllocator from "@t4tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t4tools/provider-core/server/McpProviderSessions";
import * as ProviderHost from "@t4tools/provider-core/server/ProviderHost";
import { noCompatibilityPolicy } from "@t4tools/provider-core/server/compatibility";
import { T4_HARNESS_DRIVER_KIND, T4HarnessSettings } from "@t4tools/provider-t4/settings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HttpClient from "effect/http/HttpClient";

import { T4_HARNESS_SUPPORTED_RUNTIME_MODES } from "./capabilities.ts";
import { t4HarnessEndpointIdentity } from "./conformance.ts";
import { T4HarnessDriver, withT4HarnessLabsGate } from "./driver.ts";

const MODEL = "deepseek-flash";

class TestSettings extends Context.Service<
  TestSettings,
  { readonly set: (settings: ServerSettings) => Effect.Effect<void> }
>()("@t4tools/provider-t4/server/driver.test/TestSettings") {}

const testHostLayer = Layer.effectContext(
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t4-harness-driver-" });
    const stateDir = path.join(baseDir, "userdata");
    const providerStatusCacheDir = path.join(baseDir, "caches");
    const attachmentsDir = path.join(stateDir, "attachments");
    for (const directory of [stateDir, providerStatusCacheDir, attachmentsDir]) {
      yield* fileSystem.makeDirectory(directory, { recursive: true });
    }
    const settings = yield* Ref.make<ServerSettings>({
      ...DEFAULT_SERVER_SETTINGS,
      t4HarnessEnabled: true,
    });
    const host = ProviderHost.ProviderHost.of({
      compatibility: noCompatibilityPolicy,
      paths: {
        cwd: "/machine",
        baseDir,
        stateDir,
        providerStatusCacheDir,
        attachmentsDir,
      },
      settings: {
        get: Ref.get(settings),
        withSnapshot: (use) => Ref.get(settings).pipe(Effect.flatMap(use)),
        changes: Stream.empty,
        subscribe: Effect.succeed(Stream.empty),
      },
      shouldRunBackgroundWork: Effect.fn("TestProviderHost.shouldRunBackgroundWork")(function () {
        return Effect.succeed(false);
      }),
      resolveAttachmentPath: (attachment) => path.join(attachmentsDir, attachment.id),
      credentials: Effect.fn("TestProviderHost.credentials")(function (namespace, bindingId) {
        return Effect.sync(() => {
          const key = `${namespace}:${bindingId}`;
          return {
            binding: { owner: "t4" as const, key },
            get: Effect.sync(() => Option.none<Uint8Array>()),
            set: () => Effect.void,
            remove: Effect.void,
          };
        });
      }),
    });
    return Context.make(ProviderHost.ProviderHost, host).pipe(
      Context.add(TestSettings, {
        set: (next) => Ref.set(settings, next),
      }),
    );
  }),
);

const layerTest = Layer.mergeAll(
  testHostLayer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("Unexpected HTTP")),
  ),
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() => Effect.die("Unexpected player process")),
  ),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const decodeSettings = Schema.decodeSync(T4HarnessSettings);
const config = decodeSettings({
  enabled: true,
  baseUrl: "https://api.deepseek.com",
  protocol: "openai-chat",
  apiKey: "secret-key",
  customModels: [MODEL],
});

const create = (instanceId: ProviderInstanceId) =>
  T4HarnessDriver.create({
    instanceId,
    displayName: "Harness",
    accentColor: undefined,
    environment: [],
    enabled: true,
    config,
  });

const writeAdmission = (input: {
  readonly providerStatusCacheDir: string;
  readonly instanceId: ProviderInstanceId;
  readonly verdict: "pass" | "fail";
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(input.providerStatusCacheDir, "t4-harness-conformance");
    yield* fs.makeDirectory(directory, { recursive: true });
    yield* fs.writeFileString(
      path.join(directory, `dynamic-workflow-${input.instanceId}.json`),
      JSON.stringify({
        version: 1,
        instanceId: String(input.instanceId),
        models: {
          [MODEL]: {
            endpoint: t4HarnessEndpointIdentity({
              baseUrl: config.baseUrl,
              protocol: config.protocol,
              model: MODEL,
            }),
            verdict: input.verdict,
            reason: "scripted",
            checkedAt: "2026-12-13T00:00:00.000Z",
          },
        },
      }),
    );
  });

const ultracodeIds = (snapshot: ServerProvider) =>
  snapshot.models[0]?.capabilities?.optionDescriptors?.map((descriptor) => descriptor.id) ?? [];

it.layer(layerTest)("T4HarnessDriver snapshot", (it) => {
  it.effect("declares three runtime modes and gates Ultracode on the C11 cache", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* ProviderHost.ProviderHost;
        const passed = ProviderInstanceId.make("t4-pass");
        const failed = ProviderInstanceId.make("t4-fail");
        yield* writeAdmission({
          providerStatusCacheDir: host.paths.providerStatusCacheDir,
          instanceId: passed,
          verdict: "pass",
        });
        yield* writeAdmission({
          providerStatusCacheDir: host.paths.providerStatusCacheDir,
          instanceId: failed,
          verdict: "fail",
        });

        const passedInstance = yield* create(passed);
        const passedSnapshot = yield* passedInstance.snapshot.getSnapshot;
        assert.deepEqual(passedSnapshot.supportedRuntimeModes, [
          ...T4_HARNESS_SUPPORTED_RUNTIME_MODES,
        ]);
        assert.deepEqual(ultracodeIds(passedSnapshot), ["ultracode"]);

        const failedInstance = yield* create(failed);
        const failedSnapshot = yield* failedInstance.snapshot.getSnapshot;
        assert.deepEqual(ultracodeIds(failedSnapshot), []);
      }),
    ),
  );

  it.effect("refuses to open a session once Labs is turned off", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const instance = yield* create(ProviderInstanceId.make("t4-labs-off"));
        const settings = yield* TestSettings;
        yield* settings.set({ ...DEFAULT_SERVER_SETTINGS, t4HarnessEnabled: false });

        const error = yield* Effect.flip(
          instance.orchestrationAdapter.openSession({
            threadId: ThreadId.make("thread"),
            providerSessionId: ProviderSessionId.make("session"),
            modelSelection: { model: MODEL } as never,
            runtimePolicy: { runtimeMode: "approval-required" } as never,
          }),
        );
        assert.instanceOf(error, ProviderAdapter.ProviderAdapterOpenSessionError);
      }),
    ),
  );
});

describe("T4 Harness Labs gate on an open session", () => {
  const turn = {
    threadId: ThreadId.make("thread"),
    providerThread: { id: "provider-thread" },
    runId: RunId.make("run"),
  } as never;

  const fakeSession = (calls: Array<string>) =>
    ({
      startTurn: () =>
        Effect.sync(() => {
          calls.push("startTurn");
        }),
      resumeTurn: () =>
        Effect.sync(() => {
          calls.push("resumeTurn");
        }),
      steerTurn: () =>
        Effect.sync(() => {
          calls.push("steerTurn");
        }),
    }) as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;

  it.effect("fails a turn start without touching the provider when Labs is off", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const gated = withT4HarnessLabsGate(fakeSession(calls), Effect.succeed(false));
      const startError = yield* Effect.flip(gated.startTurn(turn));
      assert.instanceOf(startError, ProviderAdapter.ProviderAdapterTurnStartError);
      assert.equal(startError.driver, T4_HARNESS_DRIVER_KIND);
      const resumeTurn = gated.resumeTurn;
      assert.isDefined(resumeTurn);
      if (resumeTurn !== undefined) {
        const resumeError = yield* Effect.flip(resumeTurn(turn));
        assert.instanceOf(resumeError, ProviderAdapter.ProviderAdapterTurnStartError);
      }
      const steerError = yield* Effect.flip(gated.steerTurn(turn));
      assert.instanceOf(steerError, ProviderAdapter.ProviderAdapterTurnStartError);
      assert.deepEqual(calls, []);
    }),
  );

  it.effect("runs the turn when Labs is on", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const gated = withT4HarnessLabsGate(fakeSession(calls), Effect.succeed(true));
      yield* gated.startTurn(turn);
      const resumeTurn = gated.resumeTurn;
      if (resumeTurn !== undefined) yield* resumeTurn(turn);
      yield* gated.steerTurn(turn);
      assert.deepEqual(calls, ["startTurn", "resumeTurn", "steerTurn"]);
    }),
  );
});
