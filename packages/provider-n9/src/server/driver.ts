// 职责：实现 n9 驱动：在实例隔离目录写 Pi 模型配置，再用 Pi 运行时注入出一个独立的 flavor。
// 边界：端点与密钥只经 modelsConfig 落到实例目录；不把密钥放进快照、环境变量或日志。
// 不变量：Labs 开关关闭时实例不可运行（每次 openSession/回合都复查）；同一实例始终复用同一
// agentDir；快照不含密钥字面量；C11 未通过的模型不暴露 Ultracode 开关。
import {
  type ModelSelection,
  type ProviderInstanceEnvironment,
  ProviderSetupError,
  type ServerProvider,
  type ServerProviderModel,
  TextGenerationError,
} from "@n9tools/contracts";
import type { ProviderInstance } from "@n9tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProviderHost from "@n9tools/provider-core/server/ProviderHost";
import { ProviderDriverError } from "@n9tools/provider-core/server/errors";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
} from "@n9tools/provider-core/server/driver";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@n9tools/provider-core/server/instanceEnvironment";
import { makeManagedServerProvider } from "@n9tools/provider-core/server/managedProvider";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@n9tools/provider-core/server/snapshotSettings";
import {
  buildServerProvider,
  type ServerProviderDraft,
} from "@n9tools/provider-core/server/snapshotProbe";
import type { ProviderTextGeneration } from "@n9tools/provider-core/server/textGeneration";
import * as HostProcess from "@n9tools/shared/HostProcess";
import { readCustomModelEntries } from "@n9tools/shared/model";
import type { PiAdapterV2DriverEnv } from "@n9tools/provider-pi/server/adapter";
import { mergePiCapabilities } from "@n9tools/provider-pi/server/capabilities";
import { PiSettings } from "@n9tools/provider-pi/settings";
import {
  loadProviderModule,
  makeLazyProviderAdapter,
} from "@n9tools/provider-core/server/lazyAdapter";
import { turnScopedSelectionTransition } from "@n9tools/provider-core/server/selectionTransition";
import * as ProviderAdapter from "@n9tools/provider-core/server/ProviderAdapter";

import {
  N9_HARNESS_DRIVER_KIND,
  N9_HARNESS_PI_PROVIDER_ID,
  N9HarnessSettings,
  n9HarnessAgentDirName,
} from "../settings.ts";
import { appContextDirectory, withAppContextFiles } from "./appContextFiles.ts";
import { N9_HARNESS_SUPPORTED_RUNTIME_MODES } from "./capabilities.ts";
import { readN9HarnessAdmittedModels } from "./conformance.ts";
import { n9HarnessModelCapabilities } from "./modelCapabilities.ts";
import { modelsConfigApiKey, writeN9HarnessModelsConfig } from "./modelsConfig.ts";

const decodeN9HarnessSettings = Schema.decodeSync(N9HarnessSettings);
const decodePiSettings = Schema.decodeSync(PiSettings);
const DRIVER_KIND = N9_HARNESS_DRIVER_KIND;

const N9_HARNESS_PRESENTATION = {
  displayName: "N9 Harness",
  badgeLabel: "Labs",
  reportsContextWindow: true,
  // Clients fall back to every mode when this is missing, which would offer `auto` again.
  supportedRuntimeModes: N9_HARNESS_SUPPORTED_RUNTIME_MODES,
} as const;

const unsupportedTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "N9 Harness does not provide application text generation.",
      }),
    );
  return {
    generateCommitMessage: () => unsupported("generateCommitMessage"),
    generatePrContent: () => unsupported("generatePrContent"),
    generateBranchName: () => unsupported("generateBranchName"),
    generateThreadTitle: () => unsupported("generateThreadTitle"),
    generateReviewGuide: () => unsupported("generateReviewGuide"),
    generateTranscriptionPostProcessing: () => unsupported("generateTranscriptionPostProcessing"),
  };
})();

/**
 * Models Pi will discover from the instance's models.json, without any credential.
 * `admittedModels` holds the bare slugs whose C11 probe passed; everything else gets no
 * Ultracode option, so an unadmitted model never shows the switch (plan 6.8).
 */
export function n9HarnessSnapshotModels(
  settings: N9HarnessSettings,
  admittedModels: ReadonlySet<string> = new Set(),
): ReadonlyArray<ServerProviderModel> {
  return readCustomModelEntries(settings.customModels).map((entry, index) => ({
    slug: `${N9_HARNESS_PI_PROVIDER_ID}/${entry.slug}`,
    name: entry.name,
    // 自定义显示名会遮住裸 slug；别名让选择器仍能解析回带前缀的同一模型。
    aliases: [entry.slug],
    isCustom: true,
    ...(index === 0 ? { isDefault: true } : {}),
    capabilities: n9HarnessModelCapabilities(entry.capabilities, {
      ultracode: admittedModels.has(entry.slug),
    }),
  }));
}

/**
 * Pi 只认 `provider/model` 形式的 slug，而 N9 Harness 的模型都挂在 `n9-harness` 下。
 * 空白与 `default` 原样透传；已带前缀的输入先 trim 再原样返回，保证幂等。
 */
export function n9HarnessPiModelSlug(model: string): string {
  const trimmed = model.trim();
  if (trimmed.length === 0 || trimmed === "default") return model;
  return trimmed.startsWith(`${N9_HARNESS_PI_PROVIDER_ID}/`)
    ? trimmed
    : `${N9_HARNESS_PI_PROVIDER_ID}/${trimmed}`;
}

/** 引用未变时保持同一对象，避免客户端因选择器身份变化触发无谓更新。 */
export function n9HarnessPiModelSelection(selection: ModelSelection): ModelSelection {
  const model = n9HarnessPiModelSlug(selection.model);
  return model === selection.model ? selection : { ...selection, model };
}

type ModelSelectionInput = { readonly modelSelection: ModelSelection };
type OptionalModelSelectionInput = { readonly modelSelection?: ModelSelection };

function withNormalizedModelSelection<Input extends ModelSelectionInput>(input: Input): Input {
  const modelSelection = n9HarnessPiModelSelection(input.modelSelection);
  return (modelSelection === input.modelSelection ? input : { ...input, modelSelection }) as Input;
}

function withOptionalNormalizedModelSelection<Input extends OptionalModelSelectionInput>(
  input: Input,
): Input {
  const selection = input.modelSelection;
  if (selection === undefined) return input;
  const modelSelection = n9HarnessPiModelSelection(selection);
  return (modelSelection === selection ? input : { ...input, modelSelection }) as Input;
}

/** 包住 session 的所有 ModelSelection 入口，只包装底层实际存在的可选方法。 */
function withN9HarnessPiModelSelectionSession(
  session: ProviderAdapter.ProviderAdapterV2SessionRuntime,
): ProviderAdapter.ProviderAdapterV2SessionRuntime {
  const getModelContextWindow = session.getModelContextWindow;
  const canReuseContextUsage = session.canReuseContextUsage;
  const normalizeThreadLoadModelSelection = session.normalizeThreadLoadModelSelection;
  const resumeTurn = session.resumeTurn;
  const compactThread = session.compactThread;
  const prepareCompaction = session.prepareCompaction;
  const applyPreparedCompaction = session.applyPreparedCompaction;
  const applyModelSelection = session.applyModelSelection;
  return {
    ...session,
    ...(getModelContextWindow === undefined
      ? {}
      : {
          getModelContextWindow: (selection: ModelSelection, cwd?: string | null) =>
            getModelContextWindow(n9HarnessPiModelSelection(selection), cwd),
        }),
    ...(canReuseContextUsage === undefined
      ? {}
      : {
          canReuseContextUsage: (previous: ModelSelection, next: ModelSelection) =>
            canReuseContextUsage(
              n9HarnessPiModelSelection(previous),
              n9HarnessPiModelSelection(next),
            ),
        }),
    ...(normalizeThreadLoadModelSelection === undefined
      ? {}
      : {
          normalizeThreadLoadModelSelection: (selection: ModelSelection) =>
            normalizeThreadLoadModelSelection(n9HarnessPiModelSelection(selection)),
        }),
    ensureThread: (input) => session.ensureThread(withNormalizedModelSelection(input)),
    resumeThread: (input) => session.resumeThread(withOptionalNormalizedModelSelection(input)),
    startTurn: (input) => session.startTurn(withNormalizedModelSelection(input)),
    steerTurn: (input) => session.steerTurn(withOptionalNormalizedModelSelection(input)),
    ...(resumeTurn === undefined
      ? {}
      : { resumeTurn: (input) => resumeTurn(withNormalizedModelSelection(input)) }),
    ...(compactThread === undefined
      ? {}
      : { compactThread: (input) => compactThread(withNormalizedModelSelection(input)) }),
    ...(prepareCompaction === undefined
      ? {}
      : { prepareCompaction: (input) => prepareCompaction(withNormalizedModelSelection(input)) }),
    ...(applyPreparedCompaction === undefined
      ? {}
      : {
          applyPreparedCompaction: (input) =>
            applyPreparedCompaction(withNormalizedModelSelection(input)),
        }),
    ...(applyModelSelection === undefined
      ? {}
      : {
          applyModelSelection: (input) => applyModelSelection(withNormalizedModelSelection(input)),
        }),
    forkThread: (input) => session.forkThread(withOptionalNormalizedModelSelection(input)),
  };
}

/** 在 adapter 边界统一补上 `n9-harness/` 前缀，让下层 Pi 始终收到完整 provider/model。 */
export function withN9HarnessPiModelSelection(
  adapter: ProviderAdapter.ProviderAdapterV2["Service"],
): ProviderAdapter.ProviderAdapterV2["Service"] {
  return {
    ...adapter,
    planSelectionTransition: (input) =>
      adapter.planSelectionTransition({
        ...input,
        current: n9HarnessPiModelSelection(input.current),
        target: n9HarnessPiModelSelection(input.target),
      }),
    openSession: (input) =>
      Effect.map(
        adapter.openSession(withNormalizedModelSelection(input)),
        withN9HarnessPiModelSelectionSession,
      ),
  };
}

function endpointOrigin(baseUrl: string): string | undefined {
  const trimmed = baseUrl.trim();
  if (!URL.canParse(trimmed)) return undefined;
  return new URL(trimmed).origin;
}

const LABS_DISABLED_DETAIL =
  "N9 Harness is disabled in Settings → Labs. Turn it on there, or choose another provider, then retry.";

// 只有 ProviderSetupError 的 detail 会原样给用户；普通 Error 会被失败信息收敛层隐藏。
const labsDisabledError = (instanceId: ProviderInstance["instanceId"]) =>
  new ProviderSetupError({ instanceId, operation: "session", detail: LABS_DISABLED_DETAIL });

/**
 * Wraps a session so every prompt/provider action re-reads the Labs switch. A turn or
 * compaction asked for while N9 Harness is off must fail before the provider gets a request.
 */
export function withN9HarnessLabsGate(
  session: ProviderAdapter.ProviderAdapterV2SessionRuntime,
  labsEnabled: Effect.Effect<boolean>,
): ProviderAdapter.ProviderAdapterV2SessionRuntime {
  const disabledCause = () => labsDisabledError(session.instanceId);
  const disabled = (
    input: Pick<
      ProviderAdapter.ProviderAdapterV2TurnInput,
      "threadId" | "providerThread" | "runId"
    >,
  ) =>
    new ProviderAdapter.ProviderAdapterTurnStartError({
      driver: DRIVER_KIND,
      threadId: input.threadId,
      providerThreadId: input.providerThread.id,
      runId: input.runId,
      cause: disabledCause(),
    });
  const protocolDisabled = () =>
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: DRIVER_KIND,
      detail: LABS_DISABLED_DETAIL,
      cause: disabledCause(),
    });
  const resumeTurn = session.resumeTurn;
  const compactThread = session.compactThread;
  const prepareCompaction = session.prepareCompaction;
  const applyPreparedCompaction = session.applyPreparedCompaction;
  const discardPreparedCompaction = session.discardPreparedCompaction;
  const ensureThread = session.ensureThread;
  const resumeThread = session.resumeThread;
  const forkThread = session.forkThread;
  return {
    ...session,
    ensureThread: Effect.fn("N9HarnessDriver.ensureThread")(function* (input) {
      if (!(yield* labsEnabled)) {
        return yield* new ProviderAdapter.ProviderAdapterEnsureThreadError({
          driver: DRIVER_KIND,
          threadId: input.threadId,
          cause: disabledCause(),
        });
      }
      return yield* ensureThread(input);
    }),
    resumeThread: Effect.fn("N9HarnessDriver.resumeThread")(function* (input) {
      if (!(yield* labsEnabled)) {
        return yield* new ProviderAdapter.ProviderAdapterResumeThreadError({
          driver: DRIVER_KIND,
          providerSessionId: session.providerSessionId,
          providerThreadId: input.providerThread.id,
          cause: disabledCause(),
        });
      }
      return yield* resumeThread(input);
    }),
    forkThread: Effect.fn("N9HarnessDriver.forkThread")(function* (input) {
      if (!(yield* labsEnabled)) {
        return yield* new ProviderAdapter.ProviderAdapterForkThreadError({
          driver: DRIVER_KIND,
          providerThreadId: input.sourceProviderThread.id,
          cause: disabledCause(),
        });
      }
      return yield* forkThread(input);
    }),
    ...(prepareCompaction === undefined
      ? {}
      : {
          prepareCompaction: Effect.fn("N9HarnessDriver.prepareCompaction")(function* (input) {
            if (!(yield* labsEnabled)) return yield* protocolDisabled();
            return yield* prepareCompaction(input);
          }),
        }),
    ...(applyPreparedCompaction === undefined
      ? {}
      : {
          applyPreparedCompaction: Effect.fn("N9HarnessDriver.applyPreparedCompaction")(
            function* (input) {
              if (!(yield* labsEnabled)) return yield* protocolDisabled();
              return yield* applyPreparedCompaction(input);
            },
          ),
        }),
    ...(discardPreparedCompaction === undefined
      ? {}
      : {
          discardPreparedCompaction: Effect.fn("N9HarnessDriver.discardPreparedCompaction")(
            function* (input: Parameters<typeof discardPreparedCompaction>[0]) {
              if (!(yield* labsEnabled)) return;
              yield* discardPreparedCompaction(input);
            },
          ),
        }),
    startTurn: Effect.fn("N9HarnessDriver.startTurn")(function* (
      input: ProviderAdapter.ProviderAdapterV2TurnInput,
    ) {
      if (!(yield* labsEnabled)) return yield* disabled(input);
      yield* session.startTurn(input);
    }),
    ...(resumeTurn === undefined
      ? {}
      : {
          resumeTurn: Effect.fn("N9HarnessDriver.resumeTurn")(function* (
            input: ProviderAdapter.ProviderAdapterV2ResumeTurnInput,
          ) {
            if (!(yield* labsEnabled)) return yield* disabled(input);
            yield* resumeTurn(input);
          }),
        }),
    ...(compactThread === undefined
      ? {}
      : {
          compactThread: Effect.fn("N9HarnessDriver.compactThread")(function* (
            input: ProviderAdapter.ProviderAdapterV2TurnInput,
          ) {
            if (!(yield* labsEnabled)) return yield* disabled(input);
            yield* compactThread(input);
          }),
        }),
    steerTurn: Effect.fn("N9HarnessDriver.steerTurn")(function* (
      input: ProviderAdapter.ProviderAdapterV2SteerInput,
    ) {
      if (!(yield* labsEnabled)) return yield* disabled(input);
      yield* session.steerTurn(input);
    }),
  };
}

export function buildSnapshot(
  settings: N9HarnessSettings,
  enabled: boolean,
  checkedAt: string,
  labsEnabled: boolean,
  admittedModels: ReadonlySet<string>,
): ServerProviderDraft {
  const models = n9HarnessSnapshotModels(settings, admittedModels);
  const configured = settings.baseUrl.trim().length > 0 && models.length > 0;
  const apiKey = modelsConfigApiKey(settings);
  const invalidKey =
    apiKey === undefined &&
    typeof settings.apiKey === "string" &&
    settings.apiKey.trim().length > 0;
  const endpoint = endpointOrigin(settings.baseUrl);
  return buildServerProvider({
    presentation: N9_HARNESS_PRESENTATION,
    enabled,
    checkedAt,
    models,
    probe: {
      installed: true,
      version: null,
      status: enabled && configured && labsEnabled && !invalidKey ? "ready" : "warning",
      auth:
        apiKey === undefined
          ? { status: "unknown" }
          : {
              status: "authenticated",
              type: "api-key",
              ...(endpoint === undefined ? {} : { endpoint }),
            },
      ...(invalidKey
        ? {
            message:
              "The API key contains whitespace, invisible characters, or characters Pi treats as an environment or command reference. Re-enter it and try again.",
          }
        : {}),
      ...(enabled && !configured && !invalidKey
        ? { message: "Add an endpoint URL and at least one model to use this instance." }
        : {}),
      // Labs 关闭是最外层的门禁：提示必须压过密钥格式等实例内问题。
      ...(labsEnabled ? {} : { message: "N9 Harness is disabled in Labs settings." }),
    },
  });
}

const withIdentity =
  (input: {
    readonly instanceId: ProviderInstance["instanceId"];
    readonly displayName: string | undefined;
    readonly accentColor: string | undefined;
    readonly continuationGroupKey: string;
  }) =>
  (snapshot: ServerProviderDraft): ServerProvider => ({
    ...snapshot,
    instanceId: input.instanceId,
    driver: DRIVER_KIND,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    continuation: { groupKey: input.continuationGroupKey },
  });

/** 映射到 Pi 设置；`--no-approve` 避免 Pi 在聊天里发出项目未信任目录警告。 */
export function mapSettings(settings: N9HarnessSettings): PiSettings {
  return decodePiSettings({
    enabled: settings.enabled,
    binaryPath: settings.binaryPath,
    // N9 owns the session mode and session selection; only trust approval is skipped.
    launchArgs: "--no-approve",
    customModels: [],
  });
}

export type N9HarnessDriverEnv = PiAdapterV2DriverEnv;

/**
 * 进程环境：实例覆盖合并进宿主环境后，补上供应商安装脚本写入的目录，再钉死 N9 自己的路径。
 * 服务器由非登录 shell 启动时 PATH 里没有 `~/.local/bin`，默认 `binaryPath: "pi"` 就找不到 Pi。
 */
export const n9HarnessProcessEnvironment = Effect.fn("N9HarnessDriver.processEnvironment")(
  function* (input: {
    readonly environment: ProviderInstanceEnvironment | undefined;
    readonly hostEnvironment: NodeJS.ProcessEnv;
    readonly appContextDir: string;
    readonly tempDir: string;
  }) {
    const merged = yield* withVendorCliInstallPath(
      yield* mergeProviderInstanceEnvironment(input.environment, input.hostEnvironment),
    );
    const environment: NodeJS.ProcessEnv = { ...merged };
    // N9 owns these paths; an instance environment must not redirect them.
    environment.N9_HARNESS_APP_CONTEXT_DIR = input.appContextDir;
    // Pi 内置工具把超长输出写到 os.tmpdir()；把子进程临时目录钉在 N9 状态目录内。
    environment.TMPDIR = input.tempDir;
    environment.TMP = input.tempDir;
    environment.TEMP = input.tempDir;
    return environment;
  },
);

export const N9HarnessDriver: ProviderDriver<N9HarnessSettings, N9HarnessDriverEnv> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "N9 Harness",
    supportsMultipleInstances: true,
    hasDefaultInstance: false,
  },
  configSchema: N9HarnessSettings,
  defaultConfig: (): N9HarnessSettings => decodeN9HarnessSettings({}),
  create: Effect.fn("N9HarnessDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const host = yield* ProviderHost.ProviderHost;
    const hostEnvironment = yield* HostProcess.Environment;

    const serverSettings = yield* host.settings.get.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to read the Labs switch for N9 Harness.",
            cause,
          }),
      ),
    );
    const labsEnabled = serverSettings.n9HarnessEnabled === true;
    const effectiveEnabled = enabled && labsEnabled;
    const effectiveConfig = { ...config, enabled: effectiveEnabled } satisfies N9HarnessSettings;

    const agentDir = pathService.join(
      host.paths.stateDir,
      n9HarnessAgentDirName(String(instanceId)),
    );
    const appContextDir = appContextDirectory(agentDir, pathService);
    // 禁用或 Labs 关闭时不留明文密钥：恢复启用/开启 Labs 时再写回。
    const modelsConfigForState = (
      settings: N9HarnessSettings,
      active: boolean,
    ): N9HarnessSettings => (active ? settings : { ...settings, apiKey: "" });
    let lastModelsConfigActive = effectiveEnabled;
    yield* writeN9HarnessModelsConfig(
      agentDir,
      modelsConfigForState(effectiveConfig, effectiveEnabled),
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to write the instance's Pi models configuration.",
            cause,
          }),
      ),
    );

    // Materialize the harness extensions beside the Pi models config. They load after the
    // base bridge, and the harness permissions extension takes over tool_call approvals.
    const harnessExtensions = yield* loadProviderModule(() => import("./extensionFiles.ts")).pipe(
      Effect.flatMap(({ writeHarnessExtensions }) => writeHarnessExtensions(agentDir)),
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to write the N9 Harness extensions.",
            cause,
          }),
      ),
    );
    const tempDir = pathService.join(appContextDir, "tmp");
    yield* fileSystem.makeDirectory(tempDir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to create the instance's appContext directory.",
            cause,
          }),
      ),
    );
    const processEnvironment = yield* n9HarnessProcessEnvironment({
      environment,
      hostEnvironment,
      appContextDir,
      tempDir,
    });
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });

    // The todo harness extension gives the model todo_write; the adapter projects it.
    const capabilities = { planning: { emitsTodoList: true } };
    const piAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: DRIVER_KIND,
      getCapabilities: () => Effect.succeed(mergePiCapabilities(capabilities)),
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      loadModule: () => import("@n9tools/provider-pi/server/adapter"),
      create: ({ makePiAdapterV2 }) =>
        makePiAdapterV2<N9HarnessSettings>({
          instanceId,
          settings: effectiveConfig,
          environment: processEnvironment,
          injection: {
            driver: DRIVER_KIND,
            mapSettings,
            agentDir,
            extensions: harnessExtensions,
            capabilities,
          },
        }),
    });
    const readAdmittedModels = (settings: N9HarnessSettings) =>
      readN9HarnessAdmittedModels({
        providerStatusCacheDir: host.paths.providerStatusCacheDir,
        instanceId: String(instanceId),
        baseUrl: settings.baseUrl,
        protocol: settings.protocol,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      );
    // Read the Labs switch live: the registry keeps this instance alive across settings changes,
    // so only a per-open/turn check can stop a turn once the switch is off. An unreadable switch
    // fails closed: starting a turn is the wrong moment to guess.
    const labsEnabledNow = host.settings.get.pipe(
      Effect.map((now) => now.n9HarnessEnabled === true),
      Effect.orElseSucceed(() => false),
    );

    // The Pi flavor keeps Pi's event vocabulary; the registry still needs this driver's kind.
    // appContext writes sit inside the Labs gate: a disabled session rejects before touching disk.
    const orchestrationAdapter = withN9HarnessPiModelSelection(
      ProviderAdapter.ProviderAdapterV2.of({
        ...piAdapter,
        driver: DRIVER_KIND,
        openSession: Effect.fn("N9HarnessDriver.openSession")(function* (input) {
          if (!(yield* labsEnabledNow)) {
            return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: DRIVER_KIND,
              providerSessionId: input.providerSessionId,
              cause: labsDisabledError(instanceId),
            });
          }
          const opened = yield* piAdapter.openSession(input);
          return withN9HarnessLabsGate(withAppContextFiles(opened, appContextDir), labsEnabledNow);
        }),
      }),
    );

    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const initialAdmittedModels = yield* readAdmittedModels(effectiveConfig);
    const initialSnapshot = buildSnapshot(
      effectiveConfig,
      effectiveEnabled,
      checkedAt,
      labsEnabled,
      initialAdmittedModels,
    );
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const stampIdentity = withIdentity({
      instanceId,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    // Re-read the Labs switch on every check: turning it off must disable existing instances.
    const checkProvider = Effect.gen(function* () {
      // A failed read falls back to the settings this instance started with; a check must not
      // fail because the Labs switch could not be read.
      const settingsNow = yield* host.settings.get.pipe(Effect.orElseSucceed(() => serverSettings));
      const labsNow = settingsNow.n9HarnessEnabled === true;
      const enabledNow = enabled && labsNow;
      const configNow = { ...config, enabled: enabledNow };
      if (enabledNow !== lastModelsConfigActive) {
        yield* writeN9HarnessModelsConfig(
          agentDir,
          modelsConfigForState(configNow, enabledNow),
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, pathService),
          Effect.tap(() =>
            Effect.sync(() => {
              lastModelsConfigActive = enabledNow;
            }),
          ),
          Effect.catch((error) =>
            Effect.logWarning("failed to refresh N9 Harness models configuration", error),
          ),
        );
      }
      const admittedNow = yield* readAdmittedModels(configNow);
      const now = yield* DateTime.now;
      return stampIdentity(
        buildSnapshot(configNow, enabledNow, DateTime.formatIso(now), labsNow, admittedNow),
      );
    });

    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<N9HarnessSettings>>({
      resolveMaintenance: () =>
        Effect.succeed({ provider: DRIVER_KIND, packageName: null, update: null }),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (_settings) => Effect.succeed(stampIdentity(initialSnapshot)),
      checkProvider,
      refreshOnInterval: false,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build the N9 Harness snapshot.",
            cause,
          }),
      ),
    );

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled: effectiveEnabled,
      snapshot,
      snapshotForCwd: () => snapshot.getSnapshot,
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration,
    } satisfies ProviderInstance;
  }),
};
