// 职责：启动时装好随包的 Claude Code；桌面端首次运行时再为本机安装仍缺失的 Claude Code 与 Codex。
// 边界与依赖：只决定「装不装、装过没有」；下载、进度、取消走 ProviderInstallation，随包归档走 npmCliInstall。
// 核心不变量：每台机器每个 agent 只处理一次并落盘，用户之后删除或取消都不再重装；失败绝不阻塞启动。
import {
  ClaudeSettings,
  CodexSettings,
  ProviderInstanceId,
  ProviderDriverKind,
  type ProviderInstallState,
  type ProviderInstanceConfig,
  resolveProviderInstanceEnabled,
} from "@n9tools/contracts";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@n9tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@n9tools/shared/HostProcess";
import { resolveCommandPath } from "@n9tools/shared/shell";
import { vendorCliBinary } from "@n9tools/shared/vendorCliInstall";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ManagedProviders from "../policy/managedProviders.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { bundledResourcesPath, managedCliDirectory } from "./ManagedCliDirectory.ts";
import * as NpmCliInstall from "./npmCliInstall.ts";
import * as ProviderInstallation from "./providerInstallation.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import { deriveProviderInstanceConfigMap } from "./ProviderInstanceRegistryHydration.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const FIRST_RUN_DRIVERS = ["claudeAgent", "codex"] as const;
type FirstRunDriver = (typeof FIRST_RUN_DRIVERS)[number];

const HandledAgents = Schema.fromJsonString(
  Schema.Struct({ handled: Schema.Array(Schema.String) }),
);
const decodeHandled = Schema.decodeEffect(HandledAgents);
const encodeHandled = Schema.encodeEffect(HandledAgents);
const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);

const isTerminal = (state: ProviderInstallState) =>
  state.phase === "succeeded" || state.phase === "failed" || state.phase === "cancelled";

/** Whether this instance runs the CLI the vendor's installer provides, so N9 may install it. */
function usesVendorCli(driver: FirstRunDriver, instance: ProviderInstanceConfig): boolean {
  if (!resolveProviderInstanceEnabled(instance)) return false;
  const config: unknown = instance.config ?? {};
  if (driver === "codex") {
    const codex = Option.getOrNull(decodeCodexSettings(config));
    // A ChatGPT account instance has its own download.
    if (codex === null || codex.setupMode === "managed") return false;
    return ["", vendorCliBinary(driver)].includes(codex.binaryPath.trim());
  }
  const claude = Option.getOrNull(decodeClaudeSettings(config));
  return claude !== null && ["", vendorCliBinary(driver)].includes(claude.binaryPath.trim());
}

/** Only the desktop app's own server has its telemetry pipe; WSL, remote and `serve` ones do not. */
const isDesktopLocalServer = (config: ServerConfig.ServerConfig["Service"]) =>
  config.mode === "desktop" &&
  config.desktopBootstrapToken !== undefined &&
  config.desktopTelemetryFd !== undefined;

/** Resolves once every install it started has ended. */
export const run = Effect.fn("FirstRunAgents.run")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  if (!isDesktopLocalServer(config)) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const recordPath = path.join(config.baseDir, "tools", "first-run-agents.json");
  // The record exists from the moment a first run begins, so an interrupted one is resumed.
  const record = yield* fs.readFileString(recordPath).pipe(
    Effect.flatMap(decodeHandled),
    Effect.orElseSucceed(() => null),
  );
  const handled = new Set(record?.handled);
  const open = FIRST_RUN_DRIVERS.filter((driver) => !handled.has(driver));
  if (open.length === 0) return;

  const recordGate = yield* Semaphore.make(1);
  const markHandled = (drivers: ReadonlyArray<FirstRunDriver>) =>
    recordGate.withPermit(
      Effect.gen(function* () {
        for (const driver of drivers) handled.add(driver);
        yield* fs.makeDirectory(path.dirname(recordPath), { recursive: true });
        const staged = `${recordPath}.tmp`;
        yield* fs.writeFileString(staged, yield* encodeHandled({ handled: [...handled] }));
        yield* fs.rename(staged, recordPath);
      }),
    );

  const serverSettings = yield* ServerSettings.ServerSettingsService;
  if (!(yield* serverSettings.getSettings).installAgentsOnFirstRun) return;
  if (record === null) {
    // Projects mean N9 was in use before this feature: what is missing here is missing by choice.
    const projects = yield* ProjectStore.ProjectStoreV2;
    const inUse = (yield* projects.list({ includeDeleted: true })).length > 0;
    yield* markHandled(inUse ? open : []);
    if (inUse) return;
  }

  // Until the login shell answers, PATH can lack a CLI the user already has.
  const environment = yield* HostProcess.Environment;
  const shellAnswered = yield* Effect.sync(
    () => environment.N9CODE_DESKTOP_SHELL_DISCOVERY_PENDING !== "1",
  ).pipe(
    Effect.repeat({ until: (answered) => answered, schedule: Schedule.spaced("500 millis") }),
    Effect.timeoutOption("2 minutes"),
  );
  if (Option.isNone(shellAnswered)) return;

  const installation = yield* ProviderInstallation.ProviderInstallation;
  const instances = deriveProviderInstanceConfigMap(yield* serverSettings.getSettings);
  const installOne = Effect.fn("FirstRunAgents.installOne")(function* (driver: FirstRunDriver) {
    const instanceId = ProviderInstanceId.make(driver);
    const instance = instances[instanceId];
    if (
      instance === undefined ||
      ManagedProviders.disallowedDriverReason(
        serverSettings.managedPolicy,
        ProviderDriverKind.make(driver),
      ) !== undefined ||
      !usesVendorCli(driver, instance)
    ) {
      return;
    }
    const env = yield* withVendorCliInstallPath(
      yield* mergeProviderInstanceEnvironment(instance.environment, environment),
    );
    if ((yield* resolveCommandPath(vendorCliBinary(driver), { env })) !== null) return;
    yield* Effect.logInfo("Installing a coding agent on first run.", { driver });
    const { operationId } = yield* installation.start({ instanceId }, { automatic: true });
    yield* installation.subscribe({ instanceId }).pipe(
      Stream.takeUntil((state) => state.operationId !== operationId || isTerminal(state)),
      Stream.runDrain,
    );
  });
  yield* Effect.forEach(
    open,
    (driver) => {
      const logFailure = Effect.catchCause((cause) =>
        Effect.logWarning("Could not install a coding agent on first run.", { driver, cause }),
      );
      return installOne(driver).pipe(
        logFailure,
        // Skipped and failed agents count too: enabling one months later is not a first run.
        // Quitting interrupts before this, so the next start tries again.
        Effect.andThen(markHandled([driver])),
        logFailure,
      );
    },
    { concurrency: "unbounded", discard: true },
  );
});

/**
 * Installs the Claude Code in this package on every server, desktop or not, and replaces the copy
 * an older N9 installed. The user's own `claude` is left alone and keeps running first.
 */
export const installBundledClaude = Effect.fn("FirstRunAgents.installBundledClaude")(function* () {
  const resourcesPath = yield* bundledResourcesPath;
  if (resourcesPath === undefined) return;
  const config = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const claude = ProviderDriverKind.make("claudeAgent");
  if (ManagedProviders.disallowedDriverReason(serverSettings.managedPolicy, claude) !== undefined) {
    return;
  }
  const path = yield* Path.Path;
  const found = yield* resolveCommandPath("claude", {
    env: yield* withVendorCliInstallPath(yield* HostProcess.Environment),
  });
  const managed = managedCliDirectory(path, config.baseDir);
  if (found !== null && path.dirname(found) !== managed) return;
  const { installBundled } = yield* NpmCliInstall.make({ baseDir: config.baseDir });
  if (!(yield* installBundled(resourcesPath))) return;
  yield* Effect.logInfo("Installed the Claude Code that ships with N9.");
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const instances = yield* (yield* ProviderInstanceRegistry.ProviderInstanceRegistry).listInstances;
  yield* Effect.forEach(
    instances.filter((instance) => instance.driverKind === claude),
    (instance) => providers.refreshInstance(instance.instanceId),
    { discard: true },
  );
});

export const layer = Layer.effectDiscard(
  installBundledClaude().pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not install the Claude Code that ships with N9.", { cause }),
    ),
    Effect.andThen(run()),
    Effect.catchCause((cause) => Effect.logWarning("First-run agent setup failed.", { cause })),
    forkParked,
  ),
);
