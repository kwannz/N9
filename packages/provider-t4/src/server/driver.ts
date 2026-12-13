// 职责：实现 t4 驱动：在实例隔离目录写 Pi 模型配置，再用 Pi 运行时注入出一个独立的 flavor。
// 边界：端点与密钥只经 modelsConfig 落到实例目录；不把密钥放进快照、环境变量或日志。
// 不变量：Labs 开关关闭时实例不可运行；同一实例始终复用同一 agentDir；快照不含密钥字面量。
import {
  type ServerProvider,
  type ServerProviderModel,
  TextGenerationError,
} from "@t4tools/contracts";
import type { ProviderInstance } from "@t4tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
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

/** Models Pi will discover from the instance's models.json, without any credential. */
export function t4HarnessSnapshotModels(
  settings: T4HarnessSettings,
): ReadonlyArray<ServerProviderModel> {
  return readCustomModelEntries(settings.customModels).map((entry, index) => ({
    slug: `${T4_HARNESS_PI_PROVIDER_ID}/${entry.slug}`,
    name: entry.name,
    isCustom: true,
    ...(index === 0 ? { isDefault: true } : {}),
    capabilities: t4HarnessModelCapabilities(entry.capabilities),
  }));
}

function endpointOrigin(baseUrl: string): string | undefined {
  const trimmed = baseUrl.trim();
  if (!URL.canParse(trimmed)) return undefined;
  return new URL(trimmed).origin;
}

function buildSnapshot(
  settings: T4HarnessSettings,
  enabled: boolean,
  checkedAt: string,
  labsEnabled: boolean,
): ServerProviderDraft {
  const models = t4HarnessSnapshotModels(settings);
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
              "The API key contains whitespace or invisible characters. Re-enter it and try again.",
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
    // The Pi flavor keeps Pi's event vocabulary; the registry still needs this driver's kind.
    // The wrapper writes each turn's appContext for the in-process extension to consume.
    const orchestrationAdapter = withAppContextAdapter(
      ProviderAdapter.ProviderAdapterV2.of({
        ...piAdapter,
        driver: DRIVER_KIND,
      }),
      appContextDir,
    );

    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const initialSnapshot = buildSnapshot(
      effectiveConfig,
      effectiveEnabled,
      checkedAt,
      labsEnabled,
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
      const now = yield* DateTime.now;
      return stampIdentity(
        buildSnapshot(
          { ...config, enabled: enabledNow },
          enabledNow,
          DateTime.formatIso(now),
          labsNow,
        ),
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
