// 职责：实现 t4 驱动：在实例隔离目录写 Pi 模型配置，再用 Pi 运行时注入出一个独立的 flavor。
// 边界：端点与密钥只经 modelsConfig 落到实例目录；不把密钥放进快照、环境变量或日志。
// 不变量：Labs 开关关闭时实例不可运行（每次 openSession/回合都复查）；同一实例始终复用同一
// agentDir；快照不含密钥字面量；C11 未通过的模型不暴露 Ultracode 开关。
import {
  type ModelSelection,
  type ServerProvider,
  type ServerProviderModel,
  TextGenerationError,
} from "@t4tools/contracts";
import type { ProviderInstance } from "@t4tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProviderHost from "@t4tools/provider-core/server/ProviderHost";
import { ProviderDriverError } from "@t4tools/provider-core/server/errors";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
} from "@t4tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t4tools/provider-core/server/instanceEnvironment";
import { makeManagedServerProvider } from "@t4tools/provider-core/server/managedProvider";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t4tools/provider-core/server/snapshotSettings";
import {
  buildServerProvider,
  type ServerProviderDraft,
} from "@t4tools/provider-core/server/snapshotProbe";
import type { ProviderTextGeneration } from "@t4tools/provider-core/server/textGeneration";
import * as HostProcess from "@t4tools/shared/HostProcess";
import { readCustomModelEntries } from "@t4tools/shared/model";
import { makePiAdapterV2, type PiAdapterV2DriverEnv } from "@t4tools/provider-pi/server";
import { PiSettings } from "@t4tools/provider-pi/settings";
import * as ProviderAdapter from "@t4tools/provider-core/server/ProviderAdapter";

import {
  T4_HARNESS_DRIVER_KIND,
  T4_HARNESS_PI_PROVIDER_ID,
  T4HarnessSettings,
  t4HarnessAgentDirName,
} from "../settings.ts";
import { appContextDirectory, withAppContextAdapter } from "./appContextFiles.ts";
import { T4_HARNESS_SUPPORTED_RUNTIME_MODES } from "./capabilities.ts";
import { t4HarnessEndpointIdentity } from "./conformance.ts";
import { t4HarnessModelCapabilities } from "./modelCapabilities.ts";
import { modelsConfigApiKey, writeT4HarnessModelsConfig } from "./modelsConfig.ts";
import { writeHarnessExtensions } from "./extensionFiles.ts";

const decodeT4HarnessSettings = Schema.decodeSync(T4HarnessSettings);
const decodePiSettings = Schema.decodeSync(PiSettings);
const DRIVER_KIND = T4_HARNESS_DRIVER_KIND;

const T4_HARNESS_PRESENTATION = {
  displayName: "T4 Harness",
  badgeLabel: "Labs",
  reportsContextWindow: true,
  // Clients fall back to every mode when this is missing, which would offer `auto` again.
  supportedRuntimeModes: T4_HARNESS_SUPPORTED_RUNTIME_MODES,
} as const;

const unsupportedTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "T4 Harness does not provide application text generation.",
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
export function t4HarnessSnapshotModels(
  settings: T4HarnessSettings,
  admittedModels: ReadonlySet<string> = new Set(),
): ReadonlyArray<ServerProviderModel> {
  return readCustomModelEntries(settings.customModels).map((entry, index) => ({
    slug: `${T4_HARNESS_PI_PROVIDER_ID}/${entry.slug}`,
    name: entry.name,
    // 自定义显示名会遮住裸 slug；别名让选择器仍能解析回带前缀的同一模型。
    aliases: [entry.slug],
    isCustom: true,
    ...(index === 0 ? { isDefault: true } : {}),
    capabilities: t4HarnessModelCapabilities(entry.capabilities, {
      ultracode: admittedModels.has(entry.slug),
    }),
  }));
}

/**
 * Pi 只认 `provider/model` 形式的 slug，而 T4 Harness 的模型都挂在 `t4-harness` 下。
 * 空白与 `default` 原样透传；已带前缀的输入先 trim 再原样返回，保证幂等。
 */
export function t4HarnessPiModelSlug(model: string): string {
  const trimmed = model.trim();
  if (trimmed.length === 0 || trimmed === "default") return model;
  return trimmed.startsWith(`${T4_HARNESS_PI_PROVIDER_ID}/`)
    ? trimmed
    : `${T4_HARNESS_PI_PROVIDER_ID}/${trimmed}`;
}

/** 引用未变时保持同一对象，避免客户端因选择器身份变化触发无谓更新。 */
export function t4HarnessPiModelSelection(selection: ModelSelection): ModelSelection {
  const model = t4HarnessPiModelSlug(selection.model);
  return model === selection.model ? selection : { ...selection, model };
}

type ModelSelectionInput = { readonly modelSelection: ModelSelection };
type OptionalModelSelectionInput = { readonly modelSelection?: ModelSelection };

function withNormalizedModelSelection<Input extends ModelSelectionInput>(input: Input): Input {
  const modelSelection = t4HarnessPiModelSelection(input.modelSelection);
  return (modelSelection === input.modelSelection ? input : { ...input, modelSelection }) as Input;
}

function withOptionalNormalizedModelSelection<Input extends OptionalModelSelectionInput>(
  input: Input,
): Input {
  const selection = input.modelSelection;
  if (selection === undefined) return input;
  const modelSelection = t4HarnessPiModelSelection(selection);
  return (modelSelection === selection ? input : { ...input, modelSelection }) as Input;
}

/** 包住 session 的所有 ModelSelection 入口，只包装底层实际存在的可选方法。 */
function withT4HarnessPiModelSelectionSession(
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
            getModelContextWindow(t4HarnessPiModelSelection(selection), cwd),
        }),
    ...(canReuseContextUsage === undefined
      ? {}
      : {
          canReuseContextUsage: (previous: ModelSelection, next: ModelSelection) =>
            canReuseContextUsage(
              t4HarnessPiModelSelection(previous),
              t4HarnessPiModelSelection(next),
            ),
        }),
    ...(normalizeThreadLoadModelSelection === undefined
      ? {}
      : {
          normalizeThreadLoadModelSelection: (selection: ModelSelection) =>
            normalizeThreadLoadModelSelection(t4HarnessPiModelSelection(selection)),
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

/** 在 adapter 边界统一补上 `t4-harness/` 前缀，让下层 Pi 始终收到完整 provider/model。 */
export function withT4HarnessPiModelSelection(
  adapter: ProviderAdapter.ProviderAdapterV2["Service"],
): ProviderAdapter.ProviderAdapterV2["Service"] {
  return {
    ...adapter,
    planSelectionTransition: (input) =>
      adapter.planSelectionTransition({
        ...input,
        current: t4HarnessPiModelSelection(input.current),
        target: t4HarnessPiModelSelection(input.target),
      }),
    openSession: (input) =>
      Effect.map(
        adapter.openSession(withNormalizedModelSelection(input)),
        withT4HarnessPiModelSelectionSession,
      ),
  };
}

function endpointOrigin(baseUrl: string): string | undefined {
  const trimmed = baseUrl.trim();
  if (!URL.canParse(trimmed)) return undefined;
  return new URL(trimmed).origin;
}

const T4_HARNESS_ADMISSION_CACHE_DIRECTORY = "t4-harness-conformance";
const T4_HARNESS_ADMISSION_CACHE_SCHEMA = Schema.Struct({
  version: Schema.Literal(1),
  instanceId: Schema.String,
  models: Schema.Record(
    Schema.String,
    Schema.Struct({
      endpoint: Schema.String,
      verdict: Schema.Literals(["pass", "fail"]),
    }),
  ),
});
const decodeAdmissionCache = Schema.decodeUnknownOption(
  Schema.fromJsonString(T4_HARNESS_ADMISSION_CACHE_SCHEMA),
);

/**
 * Reads the C11 admission cache written by the server (`dynamic-workflow-<instance>.json`,
 * same directory and endpoint identity as the P12 report). Only a matching instance, model
 * and endpoint counts as admitted; a missing or unreadable file admits nothing.
 */
const readT4HarnessAdmittedModels = Effect.fn("T4HarnessDriver.readAdmittedModels")(
  function* (input: {
    readonly providerStatusCacheDir: string;
    readonly instanceId: string;
    readonly settings: T4HarnessSettings;
  }): Effect.fn.Return<ReadonlySet<string>, never, FileSystem.FileSystem | Path.Path> {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filePath = path.join(
      input.providerStatusCacheDir,
      T4_HARNESS_ADMISSION_CACHE_DIRECTORY,
      `dynamic-workflow-${input.instanceId}.json`,
    );
    const raw = yield* fileSystem.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
    const cache = raw.length === 0 ? undefined : Option.getOrUndefined(decodeAdmissionCache(raw));
    const admitted = new Set<string>();
    if (cache === undefined || cache.instanceId !== input.instanceId) return admitted;
    const baseUrl = input.settings.baseUrl.trim();
    for (const [model, entry] of Object.entries(cache.models)) {
      if (entry.verdict !== "pass") continue;
      const identity = t4HarnessEndpointIdentity({
        baseUrl,
        protocol: input.settings.protocol,
        model,
      });
      if (entry.endpoint === identity) admitted.add(model);
    }
    return admitted;
  },
);

/**
 * Wraps a session so every prompt re-reads the Labs switch. A turn asked for while T4 Harness
 * is off must fail before the provider process is given anything.
 */
export function withT4HarnessLabsGate(
  session: ProviderAdapter.ProviderAdapterV2SessionRuntime,
  labsEnabled: Effect.Effect<boolean>,
): ProviderAdapter.ProviderAdapterV2SessionRuntime {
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
      cause: new Error("T4 Harness is disabled in Settings → Labs."),
    });
  const resumeTurn = session.resumeTurn;
  const compactThread = session.compactThread;
  return {
    ...session,
    startTurn: Effect.fn("T4HarnessDriver.startTurn")(function* (
      input: ProviderAdapter.ProviderAdapterV2TurnInput,
    ) {
      if (!(yield* labsEnabled)) return yield* disabled(input);
      yield* session.startTurn(input);
    }),
    ...(resumeTurn === undefined
      ? {}
      : {
          resumeTurn: Effect.fn("T4HarnessDriver.resumeTurn")(function* (
            input: ProviderAdapter.ProviderAdapterV2ResumeTurnInput,
          ) {
            if (!(yield* labsEnabled)) return yield* disabled(input);
            yield* resumeTurn(input);
          }),
        }),
    ...(compactThread === undefined
      ? {}
      : {
          compactThread: Effect.fn("T4HarnessDriver.compactThread")(function* (
            input: ProviderAdapter.ProviderAdapterV2TurnInput,
          ) {
            if (!(yield* labsEnabled)) return yield* disabled(input);
            yield* compactThread(input);
          }),
        }),
    steerTurn: Effect.fn("T4HarnessDriver.steerTurn")(function* (
      input: ProviderAdapter.ProviderAdapterV2SteerInput,
    ) {
      if (!(yield* labsEnabled)) return yield* disabled(input);
      yield* session.steerTurn(input);
    }),
  };
}

function buildSnapshot(
  settings: T4HarnessSettings,
  enabled: boolean,
  checkedAt: string,
  labsEnabled: boolean,
  admittedModels: ReadonlySet<string>,
): ServerProviderDraft {
  const models = t4HarnessSnapshotModels(settings, admittedModels);
  const configured = settings.baseUrl.trim().length > 0 && models.length > 0;
  const apiKey = modelsConfigApiKey(settings);
  const invalidKey =
    apiKey === undefined &&
    typeof settings.apiKey === "string" &&
    settings.apiKey.trim().length > 0;
  const endpoint = endpointOrigin(settings.baseUrl);
  return buildServerProvider({
    presentation: T4_HARNESS_PRESENTATION,
    enabled,
    checkedAt,
    models,
    probe: {
      installed: true,
      version: null,
      status: enabled && configured ? "ready" : "warning",
      auth:
        apiKey === undefined
          ? { status: "unknown" }
          : {
              status: "authenticated",
              type: "api-key",
              ...(endpoint === undefined ? {} : { endpoint }),
            },
      ...(labsEnabled ? {} : { message: "T4 Harness is disabled in Labs settings." }),
      ...(invalidKey
        ? {
            message:
              "The API key contains whitespace, invisible characters, or characters Pi treats as an environment or command reference. Re-enter it and try again.",
          }
        : {}),
      ...(enabled && !configured && !invalidKey
        ? { message: "Add an endpoint URL and at least one model to use this instance." }
        : {}),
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

function mapSettings(settings: T4HarnessSettings): PiSettings {
  return decodePiSettings({
    enabled: settings.enabled,
    binaryPath: settings.binaryPath,
    // T4 owns the session mode and session selection; the endpoint form adds no launch flags.
    launchArgs: "",
    customModels: [],
  });
}

export type T4HarnessDriverEnv = PiAdapterV2DriverEnv;

export const T4HarnessDriver: ProviderDriver<T4HarnessSettings, T4HarnessDriverEnv> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "T4 Harness",
    supportsMultipleInstances: true,
    hasDefaultInstance: false,
  },
  configSchema: T4HarnessSettings,
  defaultConfig: (): T4HarnessSettings => decodeT4HarnessSettings({}),
  create: Effect.fn("T4HarnessDriver.create")(function* ({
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
            detail: "Failed to read the Labs switch for T4 Harness.",
            cause,
          }),
      ),
    );
    const labsEnabled = serverSettings.t4HarnessEnabled === true;
    const effectiveEnabled = enabled && labsEnabled;
    const effectiveConfig = { ...config, enabled: effectiveEnabled } satisfies T4HarnessSettings;

    const agentDir = pathService.join(
      host.paths.stateDir,
      t4HarnessAgentDirName(String(instanceId)),
    );
    const appContextDir = appContextDirectory(agentDir, pathService);
    yield* writeT4HarnessModelsConfig(agentDir, effectiveConfig).pipe(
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
    const harnessExtensions = yield* writeHarnessExtensions(agentDir).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to write the T4 Harness extensions.",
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
    const processEnvironment = {
      ...(yield* mergeProviderInstanceEnvironment(environment, hostEnvironment)),
      // T4 owns these paths; an instance environment must not redirect them.
      T4_HARNESS_APP_CONTEXT_DIR: appContextDir,
      // Pi 内置工具把超长输出写到 os.tmpdir()；把子进程临时目录钉在 T4 状态目录内。
      TMPDIR: tempDir,
      TMP: tempDir,
      TEMP: tempDir,
    };
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });

    const piAdapter = yield* makePiAdapterV2<T4HarnessSettings>({
      instanceId,
      settings: effectiveConfig,
      environment: processEnvironment,
      injection: {
        driver: DRIVER_KIND,
        mapSettings,
        agentDir,
        extensions: harnessExtensions,
      },
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build the T4 Harness orchestration adapter.",
            cause,
          }),
      ),
    );
    const readAdmittedModels = (settings: T4HarnessSettings) =>
      readT4HarnessAdmittedModels({
        providerStatusCacheDir: host.paths.providerStatusCacheDir,
        instanceId: String(instanceId),
        settings,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      );
    // Read the Labs switch live: the registry keeps this instance alive across settings changes,
    // so only a per-open/turn check can stop a turn once the switch is off. An unreadable switch
    // fails closed: starting a turn is the wrong moment to guess.
    const labsEnabledNow = host.settings.get.pipe(
      Effect.map((now) => now.t4HarnessEnabled === true),
      Effect.orElseSucceed(() => false),
    );

    // The Pi flavor keeps Pi's event vocabulary; the registry still needs this driver's kind.
    // The wrapper writes each turn's appContext for the in-process extension to consume.
    const orchestrationAdapter = withT4HarnessPiModelSelection(
      withAppContextAdapter(
        ProviderAdapter.ProviderAdapterV2.of({
          ...piAdapter,
          driver: DRIVER_KIND,
          openSession: Effect.fn("T4HarnessDriver.openSession")(function* (input) {
            if (!(yield* labsEnabledNow)) {
              return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: DRIVER_KIND,
                providerSessionId: input.providerSessionId,
                cause: new Error("T4 Harness is disabled in Settings → Labs."),
              });
            }
            return withT4HarnessLabsGate(yield* piAdapter.openSession(input), labsEnabledNow);
          }),
        }),
        appContextDir,
      ),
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
      const labsNow = settingsNow.t4HarnessEnabled === true;
      const enabledNow = enabled && labsNow;
      const configNow = { ...config, enabled: enabledNow };
      const admittedNow = yield* readAdmittedModels(configNow);
      const now = yield* DateTime.now;
      return stampIdentity(
        buildSnapshot(configNow, enabledNow, DateTime.formatIso(now), labsNow, admittedNow),
      );
    });

    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<T4HarnessSettings>>({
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
            detail: "Failed to build the T4 Harness snapshot.",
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
