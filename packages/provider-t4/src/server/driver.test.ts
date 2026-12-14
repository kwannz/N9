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
  type ModelSelection,
  type ProviderInstanceEnvironment,
  type ServerProvider,
  type ServerSettings,
  ThreadId,
} from "@t4tools/contracts";
import * as ProviderAdapter from "@t4tools/provider-core/server/ProviderAdapter";
import * as IdAllocator from "@t4tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t4tools/provider-core/server/McpProviderSessions";
import * as ProviderHost from "@t4tools/provider-core/server/ProviderHost";
import { noCompatibilityPolicy } from "@t4tools/provider-core/server/compatibility";
import * as HostProcess from "@t4tools/shared/HostProcess";
import {
  T4_HARNESS_DRIVER_KIND,
  T4_HARNESS_PI_PROVIDER_ID,
  T4HarnessSettings,
  t4HarnessAgentDirName,
} from "@t4tools/provider-t4/settings";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HttpClient from "effect/http/HttpClient";
import * as fc from "fast-check";

import { T4_HARNESS_SUPPORTED_RUNTIME_MODES } from "./capabilities.ts";
import { t4HarnessEndpointIdentity } from "./conformance.ts";
import {
  T4HarnessDriver,
  buildSnapshot,
  mapSettings,
  t4HarnessPiModelSelection,
  t4HarnessPiModelSlug,
  t4HarnessProcessEnvironment,
  withT4HarnessLabsGate,
  withT4HarnessPiModelSelection,
} from "./driver.ts";
import { modelsConfigApiKey } from "./modelsConfig.ts";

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
    const settingsChanges = yield* Effect.acquireRelease(
      PubSub.unbounded<ServerSettings>(),
      PubSub.shutdown,
    );
    const changes = Stream.fromPubSub(settingsChanges);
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
        changes,
        subscribe: Effect.succeed(changes),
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
        set: (next) =>
          Ref.set(settings, next).pipe(
            Effect.andThen(PubSub.publish(settingsChanges, next)),
            Effect.asVoid,
          ),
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
  /** 写方给地址带尾随 `/` 时，读方仍须算出同一个端点身份。 */
  readonly baseUrlSuffix?: string;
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
              baseUrl: `${config.baseUrl}${input.baseUrlSuffix ?? ""}`,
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

/**
 * 最小 Pi RPC 替身：只回答注册/恢复线程需要的 get_state、模型列表与 get_entries。
 * 用于验证注入的 driver 能贯穿真实驱动，而不必启动 Pi。
 */
function makeHandshakeSpawner(sessionFile: string, launches?: Array<ReadonlyArray<string>>) {
  const replyFor = (request: Record<string, unknown>): Record<string, unknown> => {
    const id = request["id"];
    const type = request["type"];
    const data =
      type === "get_state"
        ? { thinkingLevel: "high", isStreaming: false, isCompacting: false, sessionFile }
        : type === "get_available_models"
          ? { models: [] }
          : type === "get_entries"
            ? { entries: [], leafId: null }
            : undefined;
    return {
      id,
      type: "response",
      command: type,
      success: true,
      ...(data === undefined ? {} : { data }),
    };
  };
  return ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (launches !== undefined && ChildProcess.isStandardCommand(command)) {
        launches.push(command.args.map((arg) => String(arg)));
      }
      const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const decoder = new TextDecoder();
      let buffer = "";
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(999_999_997),
        exitCode: Effect.never,
        exitStatus: Effect.never,
        isRunning: Effect.succeed(true),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: Uint8Array) =>
          Effect.sync(() => {
            buffer += decoder.decode(chunk, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const line of lines) {
              if (line.trim().length === 0) continue;
              const reply = replyFor(JSON.parse(line) as Record<string, unknown>);
              Queue.offerUnsafe(stdout, new TextEncoder().encode(`${JSON.stringify(reply)}\n`));
            }
          }),
        ),
        stdout: Stream.fromQueue(stdout),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
}

it.layer(layerTest)("T4HarnessDriver snapshot", (it) => {
  it.effect("declares three runtime modes and gates Ultracode on the C11 cache", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* ProviderHost.ProviderHost;
        const passed = ProviderInstanceId.make("t4-pass");
        const failed = ProviderInstanceId.make("t4-fail");
        const slashed = ProviderInstanceId.make("t4-pass-slashed");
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
        // 写方带尾随 `/`：端点身份必须与读方算出的裸地址一致，否则准入会被误判。
        yield* writeAdmission({
          providerStatusCacheDir: host.paths.providerStatusCacheDir,
          instanceId: slashed,
          verdict: "pass",
          baseUrlSuffix: "/",
        });

        const passedInstance = yield* create(passed);
        const passedSnapshot = yield* passedInstance.snapshot.getSnapshot;
        assert.deepEqual(passedSnapshot.supportedRuntimeModes, [
          ...T4_HARNESS_SUPPORTED_RUNTIME_MODES,
        ]);
        assert.deepEqual(ultracodeIds(passedSnapshot), ["ultracode"]);

        const slashedInstance = yield* create(slashed);
        const slashedSnapshot = yield* slashedInstance.snapshot.getSnapshot;
        assert.deepEqual(ultracodeIds(slashedSnapshot), ["ultracode"]);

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

  it.effect("keeps the T4 driver kind through open, register and resume", () => {
    const launches: Array<ReadonlyArray<string>> = [];
    return Effect.scoped(
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("t4-driver-kind");
        // 共享 layer 的上一个用例关掉了 Labs，这里重新打开。
        yield* (yield* TestSettings).set({ ...DEFAULT_SERVER_SETTINGS, t4HarnessEnabled: true });
        const instance = yield* create(instanceId);
        const adapter = instance.orchestrationAdapter;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: null,
        });
        const modelSelection: ModelSelection = { instanceId, model: "default" };

        assert.equal(adapter.driver, T4_HARNESS_DRIVER_KIND);
        const runtime = yield* adapter.openSession({
          threadId: ThreadId.make("thread-t4-driver-kind"),
          providerSessionId: ProviderSessionId.make("session-t4-driver-kind"),
          modelSelection,
          runtimePolicy,
        });
        assert.equal(runtime.driver, T4_HARNESS_DRIVER_KIND);
        assert.equal(runtime.providerSession.driver, T4_HARNESS_DRIVER_KIND);
        assert.isTrue(
          launches.some((args) => args.includes("--no-approve")),
          "the Pi launch command must carry --no-approve",
        );

        const providerThread = yield* runtime.ensureThread({
          threadId: ThreadId.make("thread-t4-driver-kind"),
          modelSelection,
          runtimePolicy,
        });
        assert.equal(providerThread.driver, T4_HARNESS_DRIVER_KIND);
        assert.equal(providerThread.nativeThreadRef?.driver, T4_HARNESS_DRIVER_KIND);

        // 恢复重建 providerThread 时同样不能回落到 "pi"。
        const resumed = yield* runtime.resumeThread({ providerThread });
        assert.equal(resumed.driver, T4_HARNESS_DRIVER_KIND);
        assert.equal(resumed.nativeThreadRef?.driver, T4_HARNESS_DRIVER_KIND);
      }).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          makeHandshakeSpawner("/pi-sessions/t4-harness.jsonl", launches),
        ),
      ),
    );
  });
});

it.layer(layerTest)("T4 Harness Labs snapshot refresh", (it) => {
  it.effect("maps settings to Pi settings with --no-approve", () =>
    Effect.sync(() => {
      const mapped = mapSettings(config);
      assert.include(mapped.launchArgs.split(/\s+/u), "--no-approve");
      assert.equal(mapped.binaryPath, config.binaryPath);
      assert.equal(mapped.enabled, config.enabled);
      assert.deepEqual(mapped.customModels, []);
    }),
  );

  it.effect("∀ settings: mapSettings preserves binaryPath and enabled and pins --no-approve", () =>
    Effect.sync(() => {
      fc.assert(
        fc.property(
          fc.stringMatching(/^[A-Za-z0-9 _./-]{0,32}$/u),
          fc.boolean(),
          (binaryPath, enabled) => {
            const mapped = mapSettings({ ...config, binaryPath, enabled });
            assert.equal(mapped.enabled, enabled);
            assert.equal(mapped.binaryPath, binaryPath.trim() || "pi");
            assert.deepEqual(mapped.launchArgs.split(/\s+/u), ["--no-approve"]);
            assert.deepEqual(mapped.customModels, []);
            assert.equal(
              mapSettings({ ...config, binaryPath, enabled }).launchArgs,
              mapped.launchArgs,
            );
          },
        ),
      );
    }),
  );

  it.effect("refreshes the snapshot when t4HarnessEnabled toggles at runtime", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const instance = yield* create(ProviderInstanceId.make("t4-live-labs"));
        const disabledSnapshots = yield* Deferred.make<ServerProvider>();
        const enabledSnapshots = yield* Deferred.make<ServerProvider>();
        yield* Effect.forkScoped(
          instance.snapshot.streamChanges.pipe(
            Stream.runForEach((snapshot) =>
              snapshot.enabled
                ? Deferred.succeed(enabledSnapshots, snapshot).pipe(Effect.asVoid)
                : snapshot.message === "T4 Harness is disabled in Labs settings."
                  ? Deferred.succeed(disabledSnapshots, snapshot).pipe(Effect.asVoid)
                  : Effect.void,
            ),
          ),
        );
        yield* Effect.yieldNow;
        const settings = yield* TestSettings;
        yield* settings.set({ ...DEFAULT_SERVER_SETTINGS, t4HarnessEnabled: false });
        const disabled = yield* Deferred.await(disabledSnapshots);
        assert.isFalse(disabled.enabled);
        yield* settings.set({ ...DEFAULT_SERVER_SETTINGS, t4HarnessEnabled: true });
        const enabled = yield* Deferred.await(enabledSnapshots);
        assert.isTrue(enabled.enabled);
      }),
    ),
  );
});

describe("T4 Harness process environment", () => {
  const build = (input: {
    readonly environment?: ProviderInstanceEnvironment;
    readonly path?: string;
    readonly appContextDir?: string;
    readonly tempDir?: string;
  }) =>
    t4HarnessProcessEnvironment({
      environment: input.environment ?? [],
      hostEnvironment: { PATH: input.path ?? "/usr/bin" },
      appContextDir: input.appContextDir ?? "/state/app-context",
      tempDir: input.tempDir ?? "/state/app-context/temp",
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
    );

  it.effect("finds the default pi binary through ~/.local/bin outside a login shell", () =>
    Effect.gen(function* () {
      // 服务器常由非登录 shell 启动：PATH 里没有安装脚本写入的 `~/.local/bin`。
      const environment = yield* build({});
      assert.equal(environment.PATH, "/usr/bin:/home/ada/.local/bin");
    }),
  );

  it.effect("appends the install folder after the instance's own PATH and HOME", () =>
    Effect.gen(function* () {
      const environment = yield* build({
        path: "/opt/tools",
        environment: [
          { name: "PATH", value: "/opt/tools", sensitive: false },
          { name: "HOME", value: "/srv/work", sensitive: false },
        ],
      });
      assert.equal(environment.PATH, "/opt/tools:/srv/work/.local/bin");
      assert.equal(environment.HOME, "/srv/work");
    }),
  );

  it.effect("keeps T4's appContext and temp paths over the instance environment", () =>
    Effect.gen(function* () {
      const environment = yield* build({
        environment: [
          { name: "T4_HARNESS_APP_CONTEXT_DIR", value: "/hijacked", sensitive: false },
          { name: "TMPDIR", value: "/hijacked", sensitive: false },
        ],
      });
      assert.equal(environment.T4_HARNESS_APP_CONTEXT_DIR, "/state/app-context");
      assert.equal(environment.TMPDIR, "/state/app-context/temp");
      assert.equal(environment.TMP, "/state/app-context/temp");
      assert.equal(environment.TEMP, "/state/app-context/temp");
    }),
  );

  it.effect("∀ instance environments: T4 pins appContext and all temp variables under it", () =>
    Effect.gen(function* () {
      const suffixes = fc.sample(fc.stringMatching(/^[a-z0-9-]{1,8}$/u), {
        numRuns: 24,
        seed: 0x65f0_7c11,
      });
      const hijacks = fc.sample(fc.string({ maxLength: 24 }), {
        numRuns: 24,
        seed: 0x1b2c_3d4e,
      });
      for (let index = 0; index < suffixes.length; index += 1) {
        const appContextDir = `/state/app-context-${suffixes[index]}`;
        const tempDir = `${appContextDir}/tmp`;
        const hijack = hijacks[index] ?? "";
        const environment = yield* build({
          appContextDir,
          tempDir,
          environment: [
            { name: "T4_HARNESS_APP_CONTEXT_DIR", value: hijack, sensitive: false },
            { name: "TMPDIR", value: hijack, sensitive: false },
            { name: "TMP", value: hijack, sensitive: false },
            { name: "TEMP", value: hijack, sensitive: false },
          ],
        });
        assert.equal(environment.T4_HARNESS_APP_CONTEXT_DIR, appContextDir);
        assert.equal(environment.TMPDIR, tempDir);
        assert.equal(environment.TMP, tempDir);
        assert.equal(environment.TEMP, tempDir);
        assert.equal(environment.TMPDIR?.startsWith(appContextDir), true);
      }
    }),
  );
});

describe("T4 Harness Pi model selection", () => {
  const arbitraryModel = fc.oneof(
    fc
      .tuple(fc.constantFrom("alpha", "deepseek", "z"), fc.string())
      .map(([head, tail]) => `${head}${tail}`),
    fc.constantFrom(
      "deepseek-flash",
      "vendor/model",
      "t4-harness/deepseek-flash",
      "  deepseek-flash  ",
      "\t t4-harness/deepseek-flash \n",
    ),
  );

  const selectionOf = (model: string): ModelSelection => ({
    instanceId: ProviderInstanceId.make("t4-harness-selection"),
    model,
  });

  function makeRecordingSession(calls: Array<string>, includeOptional: boolean) {
    const session = {
      instanceId: ProviderInstanceId.make("t4-harness-selection"),
      driver: T4_HARNESS_DRIVER_KIND,
      providerSessionId: ProviderSessionId.make("session"),
      providerSession: {},
      events: Stream.empty,
      ensureThread: (input: { readonly modelSelection: ModelSelection }) => {
        calls.push(`ensureThread:${input.modelSelection.model}`);
        return Effect.succeed({} as never);
      },
      resumeThread: (input: { readonly modelSelection?: ModelSelection }) => {
        calls.push(`resumeThread:${input.modelSelection?.model ?? "none"}`);
        return Effect.succeed({} as never);
      },
      startTurn: (input: { readonly modelSelection: ModelSelection }) => {
        calls.push(`startTurn:${input.modelSelection.model}`);
        return Effect.void;
      },
      steerTurn: (input: { readonly modelSelection?: ModelSelection }) => {
        calls.push(`steerTurn:${input.modelSelection?.model ?? "none"}`);
        return Effect.void;
      },
      forkThread: (input: { readonly modelSelection?: ModelSelection }) => {
        calls.push(`forkThread:${input.modelSelection?.model ?? "none"}`);
        return Effect.succeed({} as never);
      },
      ...(includeOptional
        ? {
            getModelContextWindow: (selection: ModelSelection) => {
              calls.push(`getModelContextWindow:${selection.model}`);
              return 4096;
            },
            canReuseContextUsage: (previous: ModelSelection, next: ModelSelection) => {
              calls.push(`canReuseContextUsage:${previous.model}->${next.model}`);
              return true;
            },
            normalizeThreadLoadModelSelection: (selection: ModelSelection) => {
              calls.push(`normalizeThreadLoadModelSelection:${selection.model}`);
              return selection;
            },
            resumeTurn: (input: { readonly modelSelection: ModelSelection }) => {
              calls.push(`resumeTurn:${input.modelSelection.model}`);
              return Effect.void;
            },
            compactThread: (input: { readonly modelSelection: ModelSelection }) => {
              calls.push(`compactThread:${input.modelSelection.model}`);
              return Effect.void;
            },
            prepareCompaction: (input: { readonly modelSelection: ModelSelection }) => {
              calls.push(`prepareCompaction:${input.modelSelection.model}`);
              return Effect.succeed({} as never);
            },
            applyPreparedCompaction: (input: { readonly modelSelection: ModelSelection }) => {
              calls.push(`applyPreparedCompaction:${input.modelSelection.model}`);
              return Effect.succeed({} as never);
            },
            applyModelSelection: (input: { readonly modelSelection: ModelSelection }) => {
              calls.push(`applyModelSelection:${input.modelSelection.model}`);
              return Effect.void;
            },
          }
        : {}),
    };
    return session as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
  }

  function makeRecordingAdapter(
    calls: Array<string>,
    session: ProviderAdapter.ProviderAdapterV2SessionRuntime,
  ) {
    return {
      instanceId: ProviderInstanceId.make("t4-harness-selection"),
      driver: T4_HARNESS_DRIVER_KIND,
      getCapabilities: () => Effect.succeed({} as never),
      planSelectionTransition: (input: {
        readonly current: ModelSelection;
        readonly target: ModelSelection;
      }) => {
        calls.push(`planSelectionTransition:${input.current.model}->${input.target.model}`);
        return Effect.succeed({ type: "apply_on_next_turn" } as const);
      },
      openSession: (input: { readonly modelSelection: ModelSelection }) => {
        calls.push(`openSession:${input.modelSelection.model}`);
        return Effect.succeed(session);
      },
    } as unknown as ProviderAdapter.ProviderAdapterV2["Service"];
  }

  it.effect("is idempotent and always prefixes non-empty, non-default slugs", () =>
    Effect.sync(() => {
      fc.assert(
        fc.property(arbitraryModel, (model) => {
          const normalized = t4HarnessPiModelSlug(model);
          assert.isTrue(normalized.startsWith(`${T4_HARNESS_PI_PROVIDER_ID}/`));
          assert.equal(t4HarnessPiModelSlug(normalized), normalized);
        }),
      );
    }),
  );

  it.effect("passes empty and default selections through unchanged", () =>
    Effect.sync(() => {
      for (const model of ["", "   ", "default", " default ", "\tdefault\n"]) {
        assert.equal(t4HarnessPiModelSlug(model), model);
      }
      for (const model of ["deepseek-flash", " default ", "t4-harness/deepseek-flash"]) {
        const selection = selectionOf(model);
        const normalized = t4HarnessPiModelSelection(selection);
        assert.equal(t4HarnessPiModelSelection(normalized), normalized);
      }
    }),
  );

  it.effect("normalizes every ModelSelection before it reaches the Pi adapter", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const calls: Array<string> = [];
        const adapter = withT4HarnessPiModelSelection(
          makeRecordingAdapter(calls, makeRecordingSession(calls, true)),
        );

        yield* adapter.planSelectionTransition({
          current: selectionOf("plain"),
          target: selectionOf("vendor/model"),
          sessionCapabilities: {},
        } as never);
        const opened = yield* adapter.openSession({
          modelSelection: selectionOf("deepseek-flash"),
        } as never);

        assert.equal(opened.getModelContextWindow?.(selectionOf("deepseek-flash")), 4096);
        assert.equal(
          opened.canReuseContextUsage?.(selectionOf("first"), selectionOf("vendor/second")),
          true,
        );
        assert.deepEqual(opened.normalizeThreadLoadModelSelection?.(selectionOf("plain")), {
          instanceId: ProviderInstanceId.make("t4-harness-selection"),
          model: "t4-harness/plain",
        });

        yield* opened.ensureThread({ modelSelection: selectionOf("plain") } as never);
        yield* opened.resumeThread({
          providerThread: {},
          modelSelection: selectionOf("vendor/model"),
        } as never);
        yield* opened.resumeThread({ providerThread: {} } as never);
        yield* opened.startTurn({ modelSelection: selectionOf("plain") } as never);
        yield* (
          opened.resumeTurn?.({ modelSelection: selectionOf("plain") } as never) ?? Effect.void
        );
        yield* (
          opened.compactThread?.({ modelSelection: selectionOf("plain") } as never) ?? Effect.void
        );
        yield* (
          opened.prepareCompaction?.({ modelSelection: selectionOf("plain") } as never) ??
          Effect.void
        );
        yield* (
          opened.applyPreparedCompaction?.({
            modelSelection: selectionOf("plain"),
          } as never) ?? Effect.void
        );
        yield* (
          opened.applyModelSelection?.({ modelSelection: selectionOf("plain") } as never) ??
          Effect.void
        );
        yield* opened.forkThread({ modelSelection: selectionOf("vendor/model") } as never);
        yield* opened.forkThread({} as never);
        yield* opened.steerTurn({ modelSelection: selectionOf("plain") } as never);
        yield* opened.steerTurn({} as never);

        assert.deepEqual(calls, [
          "planSelectionTransition:t4-harness/plain->t4-harness/vendor/model",
          "openSession:t4-harness/deepseek-flash",
          "getModelContextWindow:t4-harness/deepseek-flash",
          "canReuseContextUsage:t4-harness/first->t4-harness/vendor/second",
          "normalizeThreadLoadModelSelection:t4-harness/plain",
          "ensureThread:t4-harness/plain",
          "resumeThread:t4-harness/vendor/model",
          "resumeThread:none",
          "startTurn:t4-harness/plain",
          "resumeTurn:t4-harness/plain",
          "compactThread:t4-harness/plain",
          "prepareCompaction:t4-harness/plain",
          "applyPreparedCompaction:t4-harness/plain",
          "applyModelSelection:t4-harness/plain",
          "forkThread:t4-harness/vendor/model",
          "forkThread:none",
          "steerTurn:t4-harness/plain",
          "steerTurn:none",
        ]);
      }),
    ),
  );

  it.effect("does not fabricate optional methods the Pi session lacks", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const calls: Array<string> = [];
        const adapter = withT4HarnessPiModelSelection(
          makeRecordingAdapter(calls, makeRecordingSession(calls, false)),
        );
        const opened = yield* adapter.openSession({
          modelSelection: selectionOf("deepseek-flash"),
        } as never);

        assert.isUndefined(opened.getModelContextWindow);
        assert.isUndefined(opened.canReuseContextUsage);
        assert.isUndefined(opened.normalizeThreadLoadModelSelection);
        assert.isUndefined(opened.resumeTurn);
        assert.isUndefined(opened.compactThread);
        assert.isUndefined(opened.prepareCompaction);
        assert.isUndefined(opened.applyPreparedCompaction);
        assert.isUndefined(opened.applyModelSelection);
        assert.isFunction(opened.startTurn);

        yield* opened.startTurn({ modelSelection: selectionOf("plain") } as never);
        assert.deepEqual(calls, [
          "openSession:t4-harness/deepseek-flash",
          "startTurn:t4-harness/plain",
        ]);
      }),
    ),
  );

  const gatedTurnOperation = fc.constantFrom("startTurn", "resumeTurn", "steerTurn");

  const runGatedTurnOperation = (
    session: ProviderAdapter.ProviderAdapterV2SessionRuntime,
    operation: string,
  ) => {
    const input = {
      threadId: ThreadId.make("thread"),
      providerThread: { id: "provider-thread" },
      runId: RunId.make("run"),
      modelSelection: selectionOf("plain"),
    } as never;
    return operation === "startTurn"
      ? session.startTurn(input)
      : operation === "resumeTurn"
        ? (session.resumeTurn?.(input) ?? Effect.void)
        : session.steerTurn(input);
  };

  // Labs 开关、跨轮次恢复与分叉都不得把 driver 改回 "pi"，拒绝路径的错误也必须报 t4。
  it.effect("∀ gated turn sequences: the driver stays t4 through recovery and fork", () =>
    Effect.gen(function* () {
      const sequences = fc.sample(fc.array(gatedTurnOperation, { minLength: 1, maxLength: 6 }), {
        numRuns: 24,
        seed: 0x6b3e_0a51,
      });
      for (const sequence of sequences) {
        const calls: Array<string> = [];
        const adapter = withT4HarnessPiModelSelection(
          makeRecordingAdapter(calls, makeRecordingSession(calls, true)),
        );
        assert.equal(adapter.driver, T4_HARNESS_DRIVER_KIND);
        const opened = yield* adapter.openSession({
          modelSelection: selectionOf("plain"),
        } as never);
        assert.equal(opened.driver, T4_HARNESS_DRIVER_KIND);

        const enabled = withT4HarnessLabsGate(opened, Effect.succeed(true));
        const blocked = withT4HarnessLabsGate(opened, Effect.succeed(false));
        for (const operation of ["ensureThread", "resumeThread", "forkThread"] as const) {
          assert.equal(enabled.driver, T4_HARNESS_DRIVER_KIND);
          yield* operation === "ensureThread"
            ? enabled.ensureThread({ modelSelection: selectionOf("plain") } as never)
            : operation === "resumeThread"
              ? enabled.resumeThread({ providerThread: {} } as never)
              : enabled.forkThread({} as never);
        }

        for (const operation of sequence) {
          assert.equal(enabled.driver, T4_HARNESS_DRIVER_KIND);
          yield* runGatedTurnOperation(enabled, operation);
          const error = yield* Effect.flip(runGatedTurnOperation(blocked, operation));
          assert.equal((error as { readonly driver?: string }).driver, T4_HARNESS_DRIVER_KIND);
        }
      }
    }),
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

  const resourceSession = (calls: Array<string>) =>
    ({
      ...fakeSession(calls),
      providerSessionId: ProviderSessionId.make("provider-session"),
      ensureThread: (_input: never) =>
        Effect.sync(() => {
          calls.push("ensureThread");
          return { id: "thread" };
        }),
      resumeThread: (_input: never) =>
        Effect.sync(() => {
          calls.push("resumeThread");
          return { id: "thread" };
        }),
      forkThread: (_input: never) =>
        Effect.sync(() => {
          calls.push("forkThread");
          return { id: "thread" };
        }),
      prepareCompaction: (_input: never) =>
        Effect.sync(() => {
          calls.push("prepareCompaction");
          return {} as never;
        }),
      applyPreparedCompaction: (_input: never) =>
        Effect.sync(() => {
          calls.push("applyPreparedCompaction");
          return null;
        }),
      discardPreparedCompaction: (_input: never) =>
        Effect.sync(() => {
          calls.push("discardPreparedCompaction");
        }),
    }) as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;

  it.effect("gates thread and compaction process methods while Labs is off", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const gated = withT4HarnessLabsGate(resourceSession(calls), Effect.succeed(false));
      const ensureError = yield* Effect.flip(
        gated.ensureThread({ threadId: ThreadId.make("thread"), modelSelection: {} } as never),
      );
      assert.equal((ensureError as { readonly driver?: string }).driver, T4_HARNESS_DRIVER_KIND);
      const resumeError = yield* Effect.flip(
        gated.resumeThread({ providerThread: { id: "pt" } } as never),
      );
      assert.equal((resumeError as { readonly driver?: string }).driver, T4_HARNESS_DRIVER_KIND);
      const forkError = yield* Effect.flip(
        gated.forkThread({
          sourceProviderThread: { id: "pt" },
          targetThreadId: ThreadId.make("thread"),
        } as never),
      );
      assert.equal((forkError as { readonly driver?: string }).driver, T4_HARNESS_DRIVER_KIND);
      const prepare = gated.prepareCompaction;
      assert.isDefined(prepare);
      if (prepare !== undefined) {
        const error = yield* Effect.flip(
          prepare({ providerThread: { id: "pt" }, modelSelection: {} } as never),
        );
        assert.equal((error as { readonly driver?: string }).driver, T4_HARNESS_DRIVER_KIND);
      }
      const apply = gated.applyPreparedCompaction;
      assert.isDefined(apply);
      if (apply !== undefined) {
        const error = yield* Effect.flip(
          apply({
            providerThread: { id: "pt" },
            prepared: {} as never,
            modelSelection: {} as never,
          } as never),
        );
        assert.equal((error as { readonly driver?: string }).driver, T4_HARNESS_DRIVER_KIND);
      }
      if (gated.discardPreparedCompaction !== undefined) {
        yield* gated.discardPreparedCompaction({} as never);
      }
      assert.deepEqual(calls, []);
    }),
  );

  it.effect("passes thread and compaction methods through when Labs is on", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const gated = withT4HarnessLabsGate(resourceSession(calls), Effect.succeed(true));
      yield* gated.ensureThread({ threadId: ThreadId.make("thread"), modelSelection: {} } as never);
      yield* gated.resumeThread({ providerThread: { id: "pt" } } as never);
      yield* gated.forkThread({
        sourceProviderThread: { id: "pt" },
        targetThreadId: ThreadId.make("thread"),
      } as never);
      const prepare = gated.prepareCompaction;
      if (prepare !== undefined) {
        yield* prepare({ providerThread: { id: "pt" }, modelSelection: {} } as never);
      }
      const apply = gated.applyPreparedCompaction;
      if (apply !== undefined) {
        yield* apply({
          providerThread: { id: "pt" },
          prepared: {} as never,
          modelSelection: {} as never,
        } as never);
      }
      if (gated.discardPreparedCompaction !== undefined) {
        yield* gated.discardPreparedCompaction({} as never);
      }
      assert.deepEqual(calls, [
        "ensureThread",
        "resumeThread",
        "forkThread",
        "prepareCompaction",
        "applyPreparedCompaction",
        "discardPreparedCompaction",
      ]);
    }),
  );
});

it.layer(layerTest)("T4 Harness status and models.json credential boundaries", (it) => {
  it.effect("∀ keys and Labs/enabled states: invalid keys are warnings and Labs message wins", () =>
    Effect.sync(() => {
      const keyArb = fc.constantFrom(
        "secret-key",
        "sk-valid_123",
        "bad key",
        "key\twith-space",
        "key$variable",
        "!shell-command",
        "non-ascii-ª",
      );
      fc.assert(
        fc.property(keyArb, fc.boolean(), fc.boolean(), (apiKey, enabled, labsEnabled) => {
          const settings = decodeSettings({ ...config, apiKey });
          const snapshot = buildSnapshot(
            settings,
            enabled && labsEnabled,
            "2026-12-13T00:00:00.000Z",
            labsEnabled,
            new Set(),
          );
          const invalidKey =
            modelsConfigApiKey(settings) === undefined &&
            typeof settings.apiKey === "string" &&
            settings.apiKey.trim().length > 0;
          const active = enabled && labsEnabled;
          const expected = !active
            ? "disabled"
            : invalidKey || settings.baseUrl.trim().length === 0
              ? "warning"
              : "ready";
          assert.equal(snapshot.status, expected);
          if (!labsEnabled) {
            assert.equal(snapshot.message, "T4 Harness is disabled in Labs settings.");
          } else if (invalidKey) {
            assert.include(snapshot.message ?? "", "API key contains whitespace");
          }
          if (invalidKey) assert.notEqual(snapshot.status, "ready");
        }),
        { numRuns: 250 },
      );
    }),
  );

  it.effect("omits plaintext apiKey from models.json while Labs or the instance is disabled", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* ProviderHost.ProviderHost;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const settings = yield* TestSettings;
        const modelsPath = (instanceId: ProviderInstanceId) =>
          path.join(host.paths.stateDir, t4HarnessAgentDirName(String(instanceId)), "models.json");

        yield* settings.set({ ...DEFAULT_SERVER_SETTINGS, t4HarnessEnabled: false });
        const labsOffId = ProviderInstanceId.make("t4-models-labs-off");
        yield* T4HarnessDriver.create({
          instanceId: labsOffId,
          displayName: "Harness",
          accentColor: undefined,
          environment: [],
          enabled: true,
          config,
        });
        const labsOffRaw = yield* fs.readFileString(modelsPath(labsOffId));
        assert.notInclude(labsOffRaw, "secret-key");

        yield* settings.set({ ...DEFAULT_SERVER_SETTINGS, t4HarnessEnabled: true });
        const disabledId = ProviderInstanceId.make("t4-models-disabled");
        yield* T4HarnessDriver.create({
          instanceId: disabledId,
          displayName: "Harness",
          accentColor: undefined,
          environment: [],
          enabled: false,
          config,
        });
        const disabledRaw = yield* fs.readFileString(modelsPath(disabledId));
        assert.notInclude(disabledRaw, "secret-key");

        const enabledId = ProviderInstanceId.make("t4-models-enabled");
        const enabledInstance = yield* T4HarnessDriver.create({
          instanceId: enabledId,
          displayName: "Harness",
          accentColor: undefined,
          environment: [],
          enabled: true,
          config,
        });
        assert.include(yield* fs.readFileString(modelsPath(enabledId)), "secret-key");

        const disabledSnapshots = yield* Deferred.make<ServerProvider>();
        yield* Effect.forkScoped(
          enabledInstance.snapshot.streamChanges.pipe(
            Stream.runForEach((snapshot) =>
              snapshot.enabled
                ? Effect.void
                : Deferred.succeed(disabledSnapshots, snapshot).pipe(Effect.asVoid),
            ),
          ),
        );
        yield* Effect.yieldNow;
        yield* settings.set({ ...DEFAULT_SERVER_SETTINGS, t4HarnessEnabled: false });
        const disabledSnapshot = yield* Deferred.await(disabledSnapshots);
        assert.isFalse(disabledSnapshot.enabled);
        assert.notInclude(yield* fs.readFileString(modelsPath(enabledId)), "secret-key");
      }),
    ),
  );
});
