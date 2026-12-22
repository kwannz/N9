// 职责：桌面端更新状态机与 electron-updater 驱动，解析受信 Generic Feed，并为默认稳定版提供 R2 镜像优先与 GitHub 回退。
// 边界：只通过 Electron updater 与本地文件系统交互；不直接实现网络下载或改写协议契约。
// 不变量：仅接受 provider=generic 且 HTTPS/loopback 合法的 Feed；自定义或 nightly 源保持单源不回退，信任校验失败时禁用更新。
import {
  DESKTOP_UPDATE_RESTART_MARKER_FILE,
  DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
  DESKTOP_UPDATE_IN_PROGRESS_TTL_MS,
  DesktopUpdateChannelSchema,
  type DesktopRuntimeInfo,
  type DesktopUpdateActionResult,
  type DesktopUpdateChannel,
  type DesktopUpdateCheckResult,
  type DesktopUpdateState,
} from "@n9tools/contracts";
import { errorTag } from "@n9tools/shared/observability";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import * as DesktopUpdatePolicy from "./DesktopUpdatePolicy.ts";
import {
  normalizeDesktopUpdateReleaseNotes,
  releaseNotesOfOfferedVersion,
} from "./releaseNotes.ts";
import {
  DEFAULT_MIRROR_RELEASE_FEED_URL,
  DEFAULT_RELEASE_FEED_URL,
  desktopUpdateChannelOf,
  desktopUpdaterFeedUrl,
  releaseDownloadPageUrl,
  resolveConfiguredReleaseFeedUrl,
} from "@n9tools/shared/cliRelease";
import { compareSemverVersions } from "@n9tools/shared/semver";
import {
  createInitialDesktopUpdateState,
  reduceDesktopUpdateStateOnCheckFailure,
  reduceDesktopUpdateStateOnCheckStart,
  reduceDesktopUpdateStateOnDownloadComplete,
  reduceDesktopUpdateStateOnDownloadFailure,
  reduceDesktopUpdateStateOnDownloadLost,
  reduceDesktopUpdateStateOnDownloadProgress,
  reduceDesktopUpdateStateOnDownloadStart,
  reduceDesktopUpdateStateOnInstallFailure,
  reduceDesktopUpdateStateOnNoUpdate,
  reduceDesktopUpdateStateOnUpdateAvailable,
  resolveNotAppliedInstallVersion,
} from "./updateMachine.ts";

const CHANNEL_CHANGE_RETRY_DELAY = Duration.seconds(1);
const CHANNEL_CHANGE_RETRIES = 30;
const AUTO_UPDATE_STARTUP_DELAY = "15 seconds";
const AUTO_UPDATE_POLL_INTERVAL = "15 minutes";
const FOCUS_CHECK_INTERVAL_MS = 5 * 60_000;
// Polls repeat every few minutes; a download that keeps failing must not repeat with them.
const AUTO_DOWNLOAD_RETRY_INTERVAL_MS = 60 * 60_000;
const AUTO_UPDATE_RETRY_DELAY = "2 minutes";
const UPDATE_CHECK_WAIT = Duration.seconds(90);
// The Windows installer can take over a minute to replace the app (Defender scans the payload), and
// an old-version launch in that window is not a failed install.
const INSTALL_APPLY_GRACE_MS = 5 * 60_000;

type UpdateAction = "check" | "download" | "install" | "install-recovery" | "channel";

interface DesktopPreparedUpdateInstallResult extends DesktopUpdateActionResult {
  readonly failed: boolean;
}

const AppUpdateYmlConfig = Schema.Record(Schema.String, Schema.String);
type AppUpdateYmlConfig = typeof AppUpdateYmlConfig.Type;

const UpdateInfo = Schema.Struct({
  version: Schema.String,
  // Malformed notes must not block update-state decoding; normalizeDesktopUpdateReleaseNotes validates separately.
  releaseNotes: Schema.optional(Schema.Unknown),
  releaseName: Schema.optional(Schema.NullOr(Schema.String)),
  releaseDate: Schema.optional(Schema.String),
  downloadedFile: Schema.optional(Schema.String),
});

const DownloadProgressInfo = Schema.Struct({
  percent: Schema.Number,
});
export const DESKTOP_UPDATE_INSTALL_RECORD_FILE = "desktop-update-install.json";
const DesktopUpdateInstallRecord = Schema.fromJsonString(
  Schema.Struct({
    fromVersion: Schema.String,
    targetVersion: Schema.String,
    startedAt: Schema.optional(Schema.Number),
  }),
);
const decodeInstallRecord = Schema.decodeUnknownEffect(DesktopUpdateInstallRecord);
const encodeInstallRecord = Schema.encodeEffect(DesktopUpdateInstallRecord);

const decodeAppUpdateYmlConfig = Schema.decodeUnknownEffect(AppUpdateYmlConfig);
const decodeUpdateInfo = Schema.decodeUnknownEffect(UpdateInfo);
const decodeDownloadProgressInfo = Schema.decodeUnknownEffect(DownloadProgressInfo);

const currentIsoTimestamp = DateTime.now.pipe(Effect.map(DateTime.formatIso));

export class DesktopUpdateActionInProgressError extends Schema.TaggedError<DesktopUpdateActionInProgressError>()(
  "DesktopUpdateActionInProgressError",
  {
    action: Schema.Literals(["check", "download", "install", "channel"]),
    requestedChannel: DesktopUpdateChannelSchema,
  },
) {
  override get message(): string {
    return `Cannot change the desktop update channel to ${this.requestedChannel} while an update ${this.action} action is in progress.`;
  }
}

export class DesktopUpdateChannelPersistenceError extends Schema.TaggedError<DesktopUpdateChannelPersistenceError>()(
  "DesktopUpdateChannelPersistenceError",
  {
    channel: DesktopUpdateChannelSchema,
    cause: Schema.instanceOf(DesktopAppSettings.DesktopSettingsWriteError),
  },
) {
  override get message(): string {
    return `Failed to persist the ${this.channel} desktop update channel.`;
  }
}

export class DesktopUpdatePollerError extends Schema.TaggedError<DesktopUpdatePollerError>()(
  "DesktopUpdatePollerError",
  {
    poller: Schema.Literals(["startup", "poll", "resume", "focus", "automatic-download"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop update ${this.poller} poller failed.`;
  }
}

export class DesktopUpdateEventHandlingError extends Schema.TaggedError<DesktopUpdateEventHandlingError>()(
  "DesktopUpdateEventHandlingError",
  {
    event: Schema.Literals(["update-available", "download-progress", "update-downloaded"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to handle desktop update ${this.event} event.`;
  }
}

export class DesktopUpdaterReportedError extends Schema.TaggedError<DesktopUpdaterReportedError>()(
  "DesktopUpdaterReportedError",
  {
    operation: Schema.Literals(["check", "download", "install", "channel", "background"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop updater ${this.operation} operation reported an error.`;
  }
}

export class DesktopUpdateUnexpectedActionError extends Schema.TaggedError<DesktopUpdateUnexpectedActionError>()(
  "DesktopUpdateUnexpectedActionError",
  {
    action: Schema.Literals(["download", "install"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop update ${this.action} action failed unexpectedly.`;
  }
}

export class DesktopUpdateChannelManagedError extends Schema.TaggedError<DesktopUpdateChannelManagedError>()(
  "DesktopUpdateChannelManagedError",
  {
    channel: DesktopUpdateChannelSchema,
    policyMessage: Schema.String,
  },
) {
  override get message(): string {
    return `${this.policyMessage} The ${this.channel} channel is not available.`;
  }
}

export const DesktopUpdateSetChannelError = Schema.Union([
  DesktopUpdateActionInProgressError,
  DesktopUpdateChannelPersistenceError,
  DesktopUpdateChannelManagedError,
]);
export type DesktopUpdateSetChannelError = typeof DesktopUpdateSetChannelError.Type;

export class DesktopUpdates extends Context.Service<
  DesktopUpdates,
  {
    readonly getState: Effect.Effect<DesktopUpdateState>;
    readonly isActionActive: Effect.Effect<boolean>;
    readonly isInstallActive: Effect.Effect<boolean>;
    readonly subscribe: Effect.Effect<
      {
        readonly latest: DesktopUpdateState;
        readonly changes: Stream.Stream<DesktopUpdateState>;
      },
      never,
      Scope.Scope
    >;
    readonly emitState: Effect.Effect<void>;
    readonly disabledReason: Effect.Effect<Option.Option<string>>;
    readonly configure: Effect.Effect<void, never, Scope.Scope>;
    /** `minimumVersion` is a track switch's checked release; nothing older is offered after. */
    readonly setChannel: (
      channel: DesktopUpdateChannel,
      options?: { readonly minimumVersion?: string | undefined },
    ) => Effect.Effect<DesktopUpdateState, DesktopUpdateSetChannelError>;
    /** Whether offers download in the background and install on quit. */
    readonly setAutomatic: (
      enabled: boolean,
    ) => Effect.Effect<DesktopUpdateState, DesktopAppSettings.DesktopSettingsWriteError>;
    /** `allowDowngrade` is for a guarded track switch, which checked that older release. */
    readonly check: (
      reason: string,
      options?: { readonly allowDowngrade?: boolean },
    ) => Effect.Effect<DesktopUpdateCheckResult>;
    /** Joins a download already running. A build that cannot replace itself opens the release page. */
    readonly download: Effect.Effect<DesktopUpdateActionResult>;
    readonly install: Effect.Effect<DesktopUpdateActionResult>;
    readonly installPrepared: (
      expectedVersion: string,
    ) => Effect.Effect<DesktopPreparedUpdateInstallResult>;
  }
>()("@n9tools/desktop/updates/DesktopUpdates") {}

const {
  logInfo: logUpdaterInfo,
  logWarning: logUpdaterWarning,
  logError: logUpdaterError,
} = DesktopObservability.makeComponentLogger("desktop-updater");

function redactMessage(message: string): string {
  return (message.split(/[\r\n]/, 1)[0] ?? "")
    .replace(/\b(?:https?|file):\/\/[^\s"'<>]+/gi, "[redacted URL]")
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;]+/gi, "[redacted credential]")
    .replace(
      /\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*[:=].*$/gi,
      "[redacted header]",
    )
    .replace(
      /\b[\w-]*(?:token|password|secret|credential|api[_-]?key)[\w-]*\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "[redacted credential]",
    )
    .slice(0, 512)
    .replace(/\p{Surrogate}$/u, "");
}

const UPDATE_MANIFEST_FILE_PATTERN =
  /\b((?:latest|nightly)(?:-(?:mac|linux|win|arm64|x64))*\.ya?ml)\b/i;

function isInvalidUpdateInfoError(tag: string, code: string, message: string): boolean {
  return (
    code === " [ERR_UPDATER_INVALID_UPDATE_INFO]" ||
    tag === "YAMLException" ||
    /Cannot parse update info from [\w.-]+\.ya?ml\b/i.test(message)
  );
}

function summarizeCause(cause: unknown, depth: number): string {
  if (depth >= 3) return "[truncated cause]";
  if (Cause.isCause(cause)) {
    return cause.reasons
      .slice(0, 3)
      .map((reason) =>
        reason._tag === "Fail"
          ? summarizeCause(reason.error, depth + 1)
          : reason._tag === "Die"
            ? summarizeCause(reason.defect, depth + 1)
            : "Interrupted",
      )
      .join("; ");
  }
  if (typeof cause === "string") return redactMessage(cause);
  if (typeof cause !== "object" || cause === null) return errorTag(cause);

  const error = cause as {
    readonly message?: unknown;
    readonly code?: unknown;
    readonly cause?: unknown;
  };
  const tag = errorTag(cause);
  const code =
    typeof error.code === "string" && /^[A-Z][A-Z0-9_]{0,127}$/.test(error.code)
      ? ` [${error.code}]`
      : "";
  const rawMessage = typeof error.message === "string" ? error.message : "";
  const redactedMessage = rawMessage === "" ? "" : redactMessage(rawMessage);
  if (isInvalidUpdateInfoError(tag, code, rawMessage)) {
    const manifest = rawMessage.match(UPDATE_MANIFEST_FILE_PATTERN)?.[1] ?? "latest.yml";
    const effectiveCode = code || " [ERR_UPDATER_INVALID_UPDATE_INFO]";
    return `${tag}${effectiveCode}: Could not parse update manifest ${manifest} from the update feed. An HTTP proxy, firewall, or corrupted response may have intercepted the request.`;
  }
  const message = typeof error.message === "string" ? `: ${redactedMessage}` : "";
  const nested =
    error.cause === undefined ? "" : `; caused by ${summarizeCause(error.cause, depth + 1)}`;
  return `${tag}${code}${message}${nested}`;
}

export function describeUpdateErrorCause(cause: unknown): string {
  try {
    return summarizeCause(cause, 0)
      .slice(0, 1024)
      .replace(/\p{Surrogate}$/u, "");
  } catch {
    return "UnknownError";
  }
}

function stripYamlQuotes(value: string): string {
  const trimmed = value.trim();
  return trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
    ? trimmed.slice(1, -1)
    : trimmed;
}

export function parseAppUpdateYml(raw: string): Effect.Effect<Option.Option<AppUpdateYmlConfig>> {
  const entries: Record<string, string> = {};
  for (const line of raw.split("\n")) {
    const match = line.match(/^(\w+):\s*(.+)$/);
    if (match?.[1] && match[2]) {
      entries[match[1]] = stripYamlQuotes(match[2]);
    }
  }

  return decodeAppUpdateYmlConfig(entries).pipe(
    Effect.map((config) => {
      if (config.provider !== "generic") return Option.none<AppUpdateYmlConfig>();
      const url = resolveConfiguredReleaseFeedUrl(config.url);
      return url === undefined
        ? Option.none<AppUpdateYmlConfig>()
        : Option.some({ ...config, url });
    }),
    Effect.orElseSucceed(() => Option.none<AppUpdateYmlConfig>()),
  );
}

function createBaseUpdateState(
  channel: DesktopUpdateChannel,
  disabledReason: Option.Option<string>,
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
): DesktopUpdateState {
  const enabled = Option.isNone(disabledReason);
  return {
    ...createInitialDesktopUpdateState(environment.appVersion, environment.runtimeInfo, channel),
    enabled,
    status: enabled ? "idle" : "disabled",
    message: Option.getOrNull(disabledReason),
  };
}

function getCanRetryFromState(state: DesktopUpdateState): boolean {
  return state.availableVersion !== null || state.downloadedVersion !== null;
}

function hasInstallableDownload(state: DesktopUpdateState): boolean {
  return (
    state.downloadedVersion !== null &&
    (state.status === "downloaded" ||
      (state.status === "error" &&
        (state.errorContext === null || state.errorContext === "install")))
  );
}

function isOffered(state: DesktopUpdateState): boolean {
  return state.status === "available" || state.status === "downloaded";
}

function shouldBroadcastDownloadProgress(
  currentState: DesktopUpdateState,
  nextPercent: number,
): boolean {
  if (currentState.status !== "downloading") {
    return true;
  }

  const currentPercent = currentState.downloadPercent;
  if (currentPercent === null) {
    return true;
  }

  const previousStep = Math.floor(currentPercent / 10);
  const nextStep = Math.floor(nextPercent / 10);
  return nextStep !== previousStep || nextPercent === 100;
}

function getAutoUpdateDisabledReason(args: {
  policy: DesktopUpdatePolicy.UpdatePolicy;
  isDevelopment: boolean;
  isPackaged: boolean;
  platform: NodeJS.Platform;
  appImage?: string | undefined;
  isDebPackage: boolean;
  disabledByEnv: boolean;
  hasUpdateFeedConfig: boolean;
}): string | null {
  if (args.policy.mode === "off") {
    return args.policy.message ?? "Updates are turned off on this machine.";
  }
  if (!args.hasUpdateFeedConfig) {
    return "Automatic updates are not available because no update feed is configured.";
  }
  if (args.isDevelopment || !args.isPackaged) {
    return "Automatic updates are only available in packaged production builds.";
  }
  if (args.disabledByEnv) {
    return "Automatic updates are disabled by the N9_DISABLE_AUTO_UPDATE setting.";
  }
  if (args.platform === "linux" && !args.appImage && !args.isDebPackage) {
    return "Automatic updates on Linux require the AppImage or the .deb package.";
  }
  return null;
}

const trackLabel = (channel: DesktopUpdateChannel) =>
  channel === "nightly" ? "Nightly" : "Stable";

// Clients localize `trackMismatch`; this English text serves older renderers and remote reports.
const trackMismatchMessage = (build: DesktopUpdateChannel, saved: DesktopUpdateChannel) =>
  `This ${trackLabel(build)} build can't update from the ${trackLabel(saved)} track on its own. Switch the update track back to ${trackLabel(build)}, or use Review beside Update track to retry the switch to ${trackLabel(saved)}.`;

const DEFAULT_MIRROR_UPDATER_FEED_URL = desktopUpdaterFeedUrl(DEFAULT_MIRROR_RELEASE_FEED_URL);
const DEFAULT_GITHUB_UPDATER_FEED_URL = desktopUpdaterFeedUrl(DEFAULT_RELEASE_FEED_URL);

export function isBuiltInDefaultFeedUrl(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const normalized = resolveConfiguredReleaseFeedUrl(raw);
  if (normalized === undefined) return false;
  const key = normalized.toLowerCase();
  return (
    key === DEFAULT_MIRROR_RELEASE_FEED_URL.toLowerCase() ||
    key === DEFAULT_RELEASE_FEED_URL.toLowerCase()
  );
}

function isArm64HostRunningIntelBuild(runtimeInfo: DesktopRuntimeInfo): boolean {
  return runtimeInfo.hostArch === "arm64" && runtimeInfo.appArch === "x64";
}

/** @public */
export const make = Effect.gen(function* () {
  const config = yield* DesktopConfig.DesktopConfig;
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const sshEnvironment = yield* DesktopSshEnvironment.DesktopSshEnvironment;
  const desktopState = yield* DesktopState.DesktopState;
  const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronShell = yield* ElectronShell.ElectronShell;
  const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const policy = yield* DesktopUpdatePolicy.DesktopUpdatePolicy;
  // Any user can set the mock flag, so it never replaces an administrator's update source.
  const mockUpdates = config.mockUpdates && policy.message === null;

  const appUpdateYmlConfigRef = yield* Ref.make<Option.Option<AppUpdateYmlConfig>>(Option.none());
  const usesBuiltInDefaultFeedRef = yield* Ref.make(false);
  const activeDefaultFeedRef = yield* Ref.make<"mirror" | "github">("mirror");
  const offeredDefaultFeedRef = yield* Ref.make<Option.Option<"mirror" | "github">>(Option.none());
  const activeUpdateActionRef = yield* Ref.make<Option.Option<UpdateAction>>(Option.none());
  const installRunningBackendsRef = yield* Ref.make<
    ReadonlyArray<DesktopBackendPool.DesktopBackendInstance>
  >([]);
  const finishedUpdateActions = yield* PubSub.unbounded<UpdateAction>();
  const updaterConfiguredRef = yield* Ref.make(false);
  const lastCheckFailedRef = yield* Ref.make(false);
  const lastCheckErrorRef = yield* Ref.make<string | null>(null);
  const lastCheckStartedAtRef = yield* Ref.make(0);
  const manualInstallRef = yield* Ref.make(false);
  const quitRequestedRef = yield* Ref.make(false);
  const autoDownloadRequests = yield* Queue.sliding<void>(1);
  const autoDownloadAttemptRef = yield* Ref.make({ version: "", at: 0 });
  const lastLoggedDownloadMilestoneRef = yield* Ref.make(-1);
  const notAppliedVersionRef = yield* Ref.make(Option.none<string>());
  const downloadedFileRef = yield* Ref.make(Option.none<string>());
  // The release a track switch's database check cleared. A build crosses to another track only
  // through such a switch, and never below that release: version order alone cannot tell whether
  // a Stable knows a Nightly's migrations.
  const releaseFloorRef = yield* Ref.make(Option.none<string>());
  const offerable = (version: string, state: DesktopUpdateState) =>
    Ref.get(releaseFloorRef).pipe(
      Effect.map(
        (floor) =>
          desktopUpdateChannelOf(version) === state.channel &&
          (Option.isSome(floor)
            ? compareSemverVersions(version, floor.value) >= 0
            : desktopUpdateChannelOf(environment.appVersion) === state.channel),
      ),
    );
  const updateStateRef = yield* Ref.make<DesktopUpdateState>(
    createInitialDesktopUpdateState(
      environment.appVersion,
      environment.runtimeInfo,
      environment.defaultDesktopSettings.updateChannel,
    ),
  );

  const stateChanges = yield* PubSub.sliding<DesktopUpdateState>(16);
  // Serialize writes and publishes against subscription so snapshots cannot overlap the first change.
  const stateMutex = yield* Semaphore.make(1);

  const emitState = Ref.get(updateStateRef).pipe(
    Effect.flatMap((state) => electronWindow.sendAll(IpcChannels.UPDATE_STATE_CHANNEL, state)),
  );

  const setState = (state: DesktopUpdateState): Effect.Effect<void> =>
    stateMutex
      .withPermits(1)(
        Ref.set(updateStateRef, state).pipe(Effect.andThen(PubSub.publish(stateChanges, state))),
      )
      .pipe(Effect.andThen(emitState));

  const updateState = (
    f: (state: DesktopUpdateState) => DesktopUpdateState,
  ): Effect.Effect<DesktopUpdateState> =>
    Ref.get(updateStateRef).pipe(
      Effect.flatMap((state) => {
        const nextState = f(state);
        return setState(nextState).pipe(Effect.as(nextState));
      }),
    );

  const readAppUpdateYml = fileSystem.readFileString(environment.appUpdateYmlPath, "utf-8").pipe(
    Effect.option,
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(Option.none<AppUpdateYmlConfig>()),
        onSome: parseAppUpdateYml,
      }),
    ),
  );

  // electron-updater uses this marker to install .deb updates with dpkg.
  const isDebPackage =
    environment.platform === "linux" && environment.isPackaged
      ? yield* fileSystem
          .readFileString(environment.path.join(environment.resourcesPath, "package-type"))
          .pipe(
            Effect.map((packageType) => packageType.trim() === "deb"),
            Effect.orElseSucceed(() => false),
          )
      : false;

  const hasUpdateFeedConfig = Ref.get(appUpdateYmlConfigRef).pipe(
    Effect.map(
      (appUpdateYmlConfig) =>
        Option.isSome(appUpdateYmlConfig) || mockUpdates || policy.feedUrl !== undefined,
    ),
  );

  const resolveDisabledReason = Effect.gen(function* () {
    const hasFeedConfig = yield* hasUpdateFeedConfig;
    return Option.fromNullishOr(
      getAutoUpdateDisabledReason({
        policy,
        isDevelopment: environment.isDevelopment,
        isPackaged: environment.isPackaged,
        platform: environment.platform,
        appImage: Option.getOrUndefined(config.appImagePath),
        isDebPackage,
        disabledByEnv: config.disableAutoUpdate,
        hasUpdateFeedConfig: hasFeedConfig,
      }),
    );
  });

  // Without nightly, an install on that channel stays put until its user picks stable: moving it
  // silently would be a downgrade nobody asked for, and checking nightly would break the policy.
  const channelBlockedReason = (channel: DesktopUpdateChannel): Option.Option<string> =>
    channel === "nightly" && !policy.allowNightly
      ? Option.some(
          `${policy.message ?? "Nightly updates are turned off on this machine."} Switch to the stable channel to keep getting updates.`,
        )
      : Option.none();

  // Without a release floor, a build on another track than its saved one never offers anything.
  // A track the policy blocks is never named as the one to switch to.
  const noOfferState = (state: DesktopUpdateState, checkedAt: string) =>
    Effect.map(Ref.get(releaseFloorRef), (floor) => {
      const buildChannel = desktopUpdateChannelOf(environment.appVersion);
      if (Option.isSome(floor) || buildChannel === state.channel) {
        return reduceDesktopUpdateStateOnNoUpdate(state, checkedAt);
      }
      const blocked = channelBlockedReason(buildChannel);
      if (Option.isSome(blocked)) {
        return reduceDesktopUpdateStateOnCheckFailure(state, blocked.value, checkedAt);
      }
      return reduceDesktopUpdateStateOnCheckFailure(
        state,
        trackMismatchMessage(buildChannel, state.channel),
        checkedAt,
        { buildChannel },
      );
    });

  const resolveStateDisabledReason = (channel: DesktopUpdateChannel) =>
    resolveDisabledReason.pipe(Effect.map(Option.orElse(() => channelBlockedReason(channel))));

  const activeUpdateAction = Ref.get(activeUpdateActionRef);

  const tryStartUpdateAction = (action: UpdateAction): Effect.Effect<boolean> =>
    Ref.modify(activeUpdateActionRef, (activeAction) =>
      Option.isSome(activeAction) ? [false, activeAction] : [true, Option.some(action)],
    );

  const tryStartChannelChange = Ref.modify(activeUpdateActionRef, (activeAction) =>
    Option.isSome(activeAction)
      ? [activeAction, activeAction]
      : [Option.none<UpdateAction>(), Option.some<UpdateAction>("channel")],
  );

  const finishUpdateAction = (action: UpdateAction): Effect.Effect<void> =>
    Ref.modify(activeUpdateActionRef, (activeAction) => {
      const finished = Option.isSome(activeAction) && activeAction.value === action;
      return [finished, finished ? Option.none() : activeAction] as const;
    }).pipe(
      Effect.flatMap((finished) =>
        finished ? PubSub.publish(finishedUpdateActions, action).pipe(Effect.asVoid) : Effect.void,
      ),
    );

  // Re-runs admit after each finished action, so a caller waiting on a check decides on its result.
  const admitAfterCheck = Effect.fn("desktop.updates.admitAfterCheck")(function* (
    admit: Effect.Effect<"admitted" | "refused" | "wait-for-check">,
  ) {
    const actionCompletions = yield* PubSub.subscribe(finishedUpdateActions);
    let admission = yield* stateMutex.withPermits(1)(admit);
    while (admission === "wait-for-check") {
      const finishedAction = yield* PubSub.take(actionCompletions).pipe(
        Effect.timeoutOption(UPDATE_CHECK_WAIT),
      );
      admission = Option.isNone(finishedAction)
        ? "refused"
        : yield* stateMutex.withPermits(1)(admit);
    }
    return admission;
  });

  const setDefaultUpdaterFeed = (feedKind: "mirror" | "github") =>
    Ref.set(activeDefaultFeedRef, feedKind).pipe(
      Effect.andThen(
        electronUpdater.setFeedURL({
          provider: "generic",
          url:
            feedKind === "mirror"
              ? DEFAULT_MIRROR_UPDATER_FEED_URL
              : DEFAULT_GITHUB_UPDATER_FEED_URL,
        } as ElectronUpdater.ElectronUpdaterFeedUrl),
      ),
    );

  const canFallbackToGithub = (channel: DesktopUpdateChannel) =>
    Effect.all([Ref.get(usesBuiltInDefaultFeedRef), Ref.get(activeDefaultFeedRef)]).pipe(
      Effect.map(
        ([usesBuiltInDefaultFeed, activeDefaultFeed]) =>
          usesBuiltInDefaultFeed && channel === "latest" && activeDefaultFeed === "mirror",
      ),
    );

  const canFallbackDownloadToGithub = (channel: DesktopUpdateChannel) =>
    Effect.all([Ref.get(usesBuiltInDefaultFeedRef), Ref.get(offeredDefaultFeedRef)]).pipe(
      Effect.map(
        ([usesBuiltInDefaultFeed, offeredDefaultFeed]) =>
          usesBuiltInDefaultFeed &&
          channel === "latest" &&
          Option.getOrElse(offeredDefaultFeed, () => "mirror" as const) === "mirror",
      ),
    );

  const switchDefaultFeedToGithub = Effect.fn("desktop.updates.switchDefaultFeedToGithub")(
    function* (reason: "check" | "download", cause: string) {
      yield* setDefaultUpdaterFeed("github");
      yield* logUpdaterWarning(
        `mirror feed failed during ${reason}; falling back to GitHub releases`,
        {
          cause,
          fallbackFeedUrl: DEFAULT_GITHUB_UPDATER_FEED_URL,
        },
      );
    },
  );

  const applyAutoUpdaterChannel = Effect.fn("desktop.updates.applyAutoUpdaterChannel")(function* (
    channel: DesktopUpdateChannel,
  ) {
    yield* Effect.annotateCurrentSpan({ channel });
    if (yield* Ref.get(usesBuiltInDefaultFeedRef)) {
      yield* setDefaultUpdaterFeed(channel === "latest" ? "mirror" : "github");
    }
    const allowsPrerelease = channel === "nightly";
    yield* electronUpdater.setChannel(channel);
    yield* electronUpdater.setAllowPrerelease(allowsPrerelease);
    // An older build can lack migrations this one ran. Only a guarded track switch's own check
    // may offer one.
    yield* electronUpdater.setAllowDowngrade(false);
    yield* electronUpdater.setFullChangelog(allowsPrerelease);
    yield* logUpdaterInfo("using update channel", {
      channel,
      allowPrerelease: allowsPrerelease,
      fullChangelog: allowsPrerelease,
    });
  });

  // The flag is shared updater state, so callers flip it only while holding a reservation.
  const runSingleUpdaterCheck = Effect.fn("desktop.updates.runSingleUpdaterCheck")(function* (
    allowDowngrade: boolean,
  ) {
    const restoreDowngrade = yield* electronUpdater.allowDowngrade;
    if (allowDowngrade) yield* electronUpdater.setAllowDowngrade(true);
    return yield* electronUpdater.checkForUpdates.pipe(
      Effect.ensuring(electronUpdater.setAllowDowngrade(restoreDowngrade).pipe(Effect.ignore)),
    );
  });

  const runUpdaterCheck = Effect.fn("desktop.updates.runUpdaterCheck")(function* (
    allowDowngrade: boolean,
  ) {
    const channel = (yield* Ref.get(updateStateRef)).channel;
    const usesBuiltInDefaultFeed = yield* Ref.get(usesBuiltInDefaultFeedRef);
    if (
      usesBuiltInDefaultFeed &&
      channel === "latest" &&
      (yield* Ref.get(activeDefaultFeedRef)) !== "mirror"
    ) {
      yield* setDefaultUpdaterFeed("mirror");
    }
    return yield* runSingleUpdaterCheck(allowDowngrade).pipe(
      Effect.tap(() =>
        usesBuiltInDefaultFeed
          ? Ref.get(activeDefaultFeedRef).pipe(
              Effect.flatMap((feed) => Ref.set(offeredDefaultFeedRef, Option.some(feed))),
            )
          : Effect.void,
      ),
      Effect.catchTags({
        ElectronUpdaterCheckForUpdatesError: (error) =>
          canFallbackToGithub(channel).pipe(
            Effect.flatMap((shouldFallback) =>
              shouldFallback
                ? switchDefaultFeedToGithub("check", describeUpdateErrorCause(error.cause)).pipe(
                    Effect.andThen(runSingleUpdaterCheck(allowDowngrade)),
                    Effect.tap(() => Ref.set(offeredDefaultFeedRef, Option.some("github"))),
                  )
                : Effect.fail(error),
            ),
          ),
      }),
    );
  });

  const checkForUpdates = Effect.fn("desktop.updates.checkForUpdates")(function* (
    reason: string,
    actionReservation: "acquire" | "held" = "acquire",
    allowDowngrade = false,
  ) {
    yield* Effect.annotateCurrentSpan({ reason });
    if (yield* Ref.get(desktopState.quitting)) return false;
    if (!(yield* Ref.get(updaterConfiguredRef))) return false;

    const state = yield* Ref.get(updateStateRef);
    // A configured updater is disabled only by a channel the managed policy blocks.
    if (state.status === "disabled") return false;
    if (state.status === "downloading") {
      yield* logUpdaterInfo("skipping update check while update is active", {
        reason,
        status: state.status,
      });
      return false;
    }

    if (actionReservation === "acquire" && !(yield* tryStartUpdateAction("check"))) {
      yield* logUpdaterInfo("skipping update check while another update action runs", { reason });
      return false;
    }

    const check = Effect.gen(function* () {
      yield* Ref.set(lastCheckStartedAtRef, yield* Clock.currentTimeMillis);
      // An offer stays on screen while re-checking, so finding it again changes nothing.
      if (!isOffered(state)) {
        yield* setState(reduceDesktopUpdateStateOnCheckStart(state, yield* currentIsoTimestamp));
      }
      yield* logUpdaterInfo("checking for updates", { reason });

      return yield* runUpdaterCheck(allowDowngrade).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            yield* Ref.set(lastCheckFailedRef, false);
            yield* Ref.set(lastCheckErrorRef, null);
          }),
        ),
        Effect.as(true),
        Effect.catchTags({
          ElectronUpdaterCheckForUpdatesError: Effect.fn(
            "desktop.updates.handleCheckForUpdatesFailure",
          )(function* (error) {
            const cause = describeUpdateErrorCause(error.cause);
            const failureMessage = `${error.message} ${cause}`;
            yield* Ref.set(lastCheckFailedRef, true);
            yield* Ref.set(lastCheckErrorRef, failureMessage);
            const failedAt = yield* currentIsoTimestamp;
            yield* updateState((current) =>
              // A failed check does not withdraw the offer an earlier check found.
              current.status === "available"
                ? { ...current, checkedAt: failedAt }
                : reduceDesktopUpdateStateOnCheckFailure(current, failureMessage, failedAt),
            );
            yield* logUpdaterError(error.message, {
              errorTag: error._tag,
              cause,
              channel: error.channel,
            });
            return true;
          }),
        }),
      );
    });

    return yield* actionReservation === "held"
      ? check
      : check.pipe(
          Effect.onInterrupt(() => setState(state)),
          Effect.ensuring(finishUpdateAction("check")),
        );
  });

  const failDownload = Effect.fn("desktop.updates.failDownload")(function* (message: string) {
    yield* updateState((current) => reduceDesktopUpdateStateOnDownloadFailure(current, message));
    yield* logUpdaterWarning(message);
  });

  // Install refreshes before downloading, and a second check could pick a stale, older release.
  const downloadAvailableUpdate = Effect.fn("desktop.updates.downloadAvailableUpdate")(function* (
    refresh: boolean,
    minimumVersion?: string,
  ) {
    const admission = yield* Effect.scoped(
      admitAfterCheck(
        Effect.gen(function* () {
          const state = yield* Ref.get(updateStateRef);
          if (!(yield* Ref.get(updaterConfiguredRef)) || state.status !== "available") {
            return "refused" as const;
          }
          const activeAction = yield* Ref.get(activeUpdateActionRef);
          if (Option.isSome(activeAction)) {
            return activeAction.value === "check"
              ? ("wait-for-check" as const)
              : ("refused" as const);
          }
          return (yield* tryStartUpdateAction("download"))
            ? ("admitted" as const)
            : ("refused" as const);
        }),
      ),
    );
    if (admission === "refused") {
      return { accepted: false, completed: false };
    }

    const offered = yield* Ref.get(updateStateRef);
    let state = offered;
    return yield* Effect.gen(function* () {
      if (refresh) {
        // electron-updater downloads what its last check found, which can be hours old.
        yield* logUpdaterInfo("checking for updates", { reason: "download" });
        const checked = yield* runUpdaterCheck(
          offered.channel !== desktopUpdateChannelOf(environment.appVersion),
        ).pipe(
          Effect.as(true),
          // A failed check keeps electron-updater's earlier result, so the known offer still downloads.
          Effect.catchTags({
            ElectronUpdaterCheckForUpdatesError: (error) =>
              logUpdaterWarning(error.message, {
                errorTag: error._tag,
                cause: describeUpdateErrorCause(error.cause),
              }).pipe(Effect.as(false)),
          }),
        );
        // That earlier result can be older than the version a recovery must restore.
        if (!checked && minimumVersion !== undefined) {
          yield* failDownload(`Could not check for ${minimumVersion} again.`);
          return { accepted: true, completed: false };
        }
      }
      state = yield* Ref.get(updateStateRef);
      if (
        minimumVersion !== undefined &&
        (state.status !== "available" ||
          state.availableVersion === null ||
          compareSemverVersions(state.availableVersion, minimumVersion) < 0)
      ) {
        yield* failDownload(`The update feed no longer offers ${minimumVersion}.`);
        return { accepted: true, completed: false };
      }
      if (state.status !== "available") {
        return { accepted: true, completed: false };
      }
      yield* setState(reduceDesktopUpdateStateOnDownloadStart(state));
      yield* electronUpdater.setDisableDifferentialDownload(
        isArm64HostRunningIntelBuild(environment.runtimeInfo),
      );
      // Squirrel.Mac installs on quit only a build it already holds, so it takes it while downloading.
      yield* electronUpdater.setAutoInstallOnAppQuit(
        environment.platform === "darwin" && state.automaticUpdates === true,
      );
      yield* logUpdaterInfo("downloading update");
      yield* electronUpdater.downloadUpdate.pipe(
        Effect.catchTags({
          ElectronUpdaterDownloadUpdateError: (error) =>
            canFallbackDownloadToGithub(state.channel).pipe(
              Effect.flatMap((shouldFallback) => {
                if (!shouldFallback) return Effect.fail(error);
                return Effect.gen(function* () {
                  // electron-updater pins downloadUpdate to the provider from the last checkForUpdates call.
                  yield* switchDefaultFeedToGithub(
                    "download",
                    describeUpdateErrorCause(error.cause),
                  );
                  yield* runSingleUpdaterCheck(
                    offered.channel !== desktopUpdateChannelOf(environment.appVersion),
                  ).pipe(
                    Effect.mapError(
                      (checkError) =>
                        new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
                          channel: error.channel,
                          cause: checkError.cause,
                        }),
                    ),
                  );
                  yield* Ref.set(offeredDefaultFeedRef, Option.some("github"));
                  const refreshedState = yield* Ref.get(updateStateRef);
                  if (refreshedState.status === "up-to-date" || refreshedState.status === "error") {
                    return yield* new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
                      channel: error.channel,
                      cause: new Error("The GitHub fallback feed did not offer the update."),
                    });
                  }
                  if (
                    minimumVersion !== undefined &&
                    (refreshedState.availableVersion === null ||
                      compareSemverVersions(refreshedState.availableVersion, minimumVersion) < 0)
                  ) {
                    return yield* new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
                      channel: error.channel,
                      cause: new Error(
                        `The GitHub fallback feed no longer offers ${minimumVersion}.`,
                      ),
                    });
                  }
                  if (refreshedState.status === "available") {
                    yield* setState(reduceDesktopUpdateStateOnDownloadStart(refreshedState));
                  }
                  yield* electronUpdater.downloadUpdate;
                });
              }),
            ),
        }),
      );
      return { accepted: true, completed: true };
    }).pipe(
      Effect.catchTags({
        ElectronUpdaterDownloadUpdateError: Effect.fn("desktop.updates.handleDownloadFailure")(
          function* (error) {
            const cause = describeUpdateErrorCause(error.cause);
            yield* updateState((current) =>
              reduceDesktopUpdateStateOnDownloadFailure(current, `${error.message} ${cause}`),
            );
            yield* logUpdaterError(error.message, {
              errorTag: error._tag,
              cause,
              channel: error.channel,
            });
            return { accepted: true, completed: false };
          },
        ),
      }),
      Effect.onInterrupt(() =>
        updateState((current) => (current.status === "downloading" ? state : current)).pipe(
          Effect.asVoid,
        ),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.failCause(cause);
        }
        const error = new DesktopUpdateUnexpectedActionError({ action: "download", cause });
        return Effect.gen(function* () {
          yield* updateState((current) =>
            reduceDesktopUpdateStateOnDownloadFailure(current, error.message),
          );
          yield* logUpdaterError(error.message, {
            errorTag: error._tag,
            cause: describeUpdateErrorCause(error.cause),
            action: error.action,
          });
          return { accepted: true, completed: false };
        });
      }),
      Effect.ensuring(finishUpdateAction("download")),
    );
  });

  const openManualDownloadPage = Effect.fn("desktop.updates.openManualDownloadPage")(function* (
    version: string,
  ) {
    const packagedUrl = Option.getOrUndefined(
      Option.map(yield* Ref.get(appUpdateYmlConfigRef), ({ url }) => url),
    );
    const isStableVersion = desktopUpdateChannelOf(version) === "latest";
    const isDefaultFeed = packagedUrl === undefined || isBuiltInDefaultFeedUrl(packagedUrl);
    const offeredDefaultFeed = Option.getOrUndefined(yield* Ref.get(offeredDefaultFeedRef));
    const downloadFeedUrl =
      policy.feedUrl ??
      (isDefaultFeed
        ? isStableVersion && offeredDefaultFeed !== "github"
          ? DEFAULT_MIRROR_RELEASE_FEED_URL
          : DEFAULT_RELEASE_FEED_URL
        : packagedUrl);
    const page = releaseDownloadPageUrl(version, downloadFeedUrl);
    if (!(yield* electronShell.openExternal(page))) {
      yield* failDownload(`Could not open the download page ${page}`);
      return;
    }
    yield* updateState((state) =>
      state.message === null ? state : { ...state, message: null, errorContext: null },
    );
  });

  const downloadOrJoin = Effect.gen(function* () {
    const offered = yield* Ref.get(updateStateRef);
    if (offered.manualInstall && offered.availableVersion !== null) {
      yield* openManualDownloadPage(offered.availableVersion);
      return { accepted: true, completed: false };
    }
    const finishedActions = yield* PubSub.subscribe(finishedUpdateActions);
    const result = yield* downloadAvailableUpdate(true);
    if (result.accepted) return result;
    // A background download can start between the offer on screen and the click on it.
    if (Option.contains(yield* Ref.get(activeUpdateActionRef), "download")) {
      yield* PubSub.take(finishedActions).pipe(
        Effect.repeat({ until: (action) => action === "download" }),
      );
      const completed = hasInstallableDownload(yield* Ref.get(updateStateRef));
      return { accepted: true, completed };
    }
    const completed = hasInstallableDownload(yield* Ref.get(updateStateRef));
    return { accepted: completed, completed };
  }).pipe(Effect.scoped, Effect.withSpan("desktop.updates.downloadOrJoin"));

  const downloadOfferAutomatically = Effect.fn("desktop.updates.downloadOfferAutomatically")(
    function* () {
      const { automaticUpdates, status, availableVersion, notAppliedVersion } =
        yield* Ref.get(updateStateRef);
      if (automaticUpdates !== true || status !== "available" || availableVersion === null) return;
      // Installing it on quit already failed once; another try is the user's choice.
      if (availableVersion === notAppliedVersion) return;
      const now = yield* Clock.currentTimeMillis;
      const attempt = yield* Ref.get(autoDownloadAttemptRef);
      if (
        attempt.version === availableVersion &&
        now - attempt.at < AUTO_DOWNLOAD_RETRY_INTERVAL_MS
      ) {
        return;
      }
      yield* Ref.set(autoDownloadAttemptRef, { version: availableVersion, at: now });
      yield* downloadAvailableUpdate(false);
    },
  );

  const updateRestartMarkerDir = environment.path.join(environment.baseDir, "runtime");
  const updateRestartMarkerPath = environment.path.join(
    updateRestartMarkerDir,
    DESKTOP_UPDATE_RESTART_MARKER_FILE,
  );
  const writeUpdateRestartMarker = fileSystem
    .makeDirectory(updateRestartMarkerDir, { recursive: true })
    .pipe(
      Effect.andThen(fileSystem.writeFileString(updateRestartMarkerPath, "")),
      Effect.catch((error) =>
        logUpdaterWarning("Could not write the update restart marker.", { errorTag: error._tag }),
      ),
    );

  const updateInProgressMarkerPath = environment.path.join(
    updateRestartMarkerDir,
    DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
  );
  const encodeUpdateMarker = Schema.encodeEffect(
    Schema.fromJsonString(Schema.Struct({ startedAt: Schema.Number, expiresAt: Schema.Number })),
  );
  const updateInProgressTempPath = `${updateInProgressMarkerPath}.tmp`;
  const writeUpdateInProgressMarker = Effect.gen(function* () {
    const startedAt = DateTime.toEpochMillis(yield* DateTime.now);
    const contents = yield* encodeUpdateMarker({
      startedAt,
      expiresAt: startedAt + DESKTOP_UPDATE_IN_PROGRESS_TTL_MS,
    });
    yield* fileSystem.writeFileString(updateInProgressTempPath, contents);
    yield* fileSystem.rename(updateInProgressTempPath, updateInProgressMarkerPath);
  }).pipe(
    Effect.ensuring(
      fileSystem.remove(updateInProgressTempPath, { force: true }).pipe(Effect.ignore),
    ),
    Effect.catch((error) =>
      logUpdaterWarning("Could not write the update-in-progress marker.", { errorTag: error._tag }),
    ),
  );
  const removeUpdateInProgressMarker = fileSystem
    .remove(updateInProgressMarkerPath, { force: true })
    .pipe(Effect.ignore);

  // Failed or interrupted installs leave no replacement backend; later quits must release the tunnel.
  const removeUpdateRestartMarker = fileSystem
    .remove(updateRestartMarkerPath, { force: true })
    .pipe(Effect.ignore);

  const installRecordPath = environment.path.join(
    updateRestartMarkerDir,
    DESKTOP_UPDATE_INSTALL_RECORD_FILE,
  );
  const writeInstallRecord = (targetVersion: string) =>
    DateTime.now.pipe(
      Effect.flatMap((now) =>
        encodeInstallRecord({
          fromVersion: environment.appVersion,
          targetVersion,
          startedAt: DateTime.toEpochMillis(now),
        }),
      ),
      Effect.tap(() => fileSystem.makeDirectory(updateRestartMarkerDir, { recursive: true })),
      Effect.flatMap((text) => fileSystem.writeFileString(installRecordPath, text)),
      Effect.catch((error) =>
        logUpdaterWarning("Could not record the update install.", { errorTag: error._tag }),
      ),
    );
  const removeInstallRecord = fileSystem
    .remove(installRecordPath, { force: true })
    .pipe(Effect.ignore);

  const downloadedFileMissing = Ref.get(downloadedFileRef).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(false),
        onSome: (path) =>
          fileSystem.exists(path).pipe(
            Effect.map((exists) => !exists),
            Effect.orElseSucceed(() => false),
          ),
      }),
    ),
  );

  // Runs while the app shuts down; the caller stops the backends before Electron quits.
  const installOnQuit = Effect.gen(function* () {
    const state = yield* Ref.get(updateStateRef);
    if (
      !(yield* Ref.get(quitRequestedRef)) ||
      Option.isSome(yield* Ref.get(activeUpdateActionRef)) ||
      state.automaticUpdates !== true ||
      state.downloadedVersion === null ||
      state.downloadedVersion === state.notAppliedVersion ||
      !hasInstallableDownload(state) ||
      (yield* downloadedFileMissing)
    ) {
      return;
    }
    if (!(yield* electronUpdater.installOnQuit)) return;
    yield* writeInstallRecord(state.downloadedVersion);
    yield* logUpdaterInfo("installing the downloaded update on quit", {
      version: state.downloadedVersion,
    });
  }).pipe(Effect.withSpan("desktop.updates.installOnQuit"));

  const readNotAppliedInstall = Effect.gen(function* () {
    const record = yield* fileSystem
      .readFileString(installRecordPath)
      .pipe(Effect.flatMap(decodeInstallRecord), Effect.option);
    const version = Option.flatMap(record, (value) =>
      Option.fromNullishOr(resolveNotAppliedInstallVersion(value, environment.appVersion)),
    );
    if (Option.isNone(record) || Option.isNone(version)) {
      yield* removeInstallRecord;
      return { version, pendingMs: 0 };
    }
    const { startedAt } = record.value;
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const pendingMs =
      startedAt === undefined || !Number.isFinite(startedAt)
        ? 0
        : Math.min(INSTALL_APPLY_GRACE_MS, Math.max(0, startedAt + INSTALL_APPLY_GRACE_MS - now));
    return { version, pendingMs };
  });
  const flagNotAppliedInstall = (version: string) =>
    Ref.set(notAppliedVersionRef, Option.some(version)).pipe(
      Effect.andThen(
        logUpdaterWarning("the last update install did not apply", {
          version: environment.appVersion,
          targetVersion: version,
        }),
      ),
    );

  const baseUpdateState = (channel: DesktopUpdateChannel, disabledReason: Option.Option<string>) =>
    Effect.all([
      Ref.get(notAppliedVersionRef),
      Ref.get(manualInstallRef),
      desktopSettings.get,
    ]).pipe(
      Effect.map(([notAppliedVersion, manualInstall, { automaticUpdates }]) => ({
        ...createBaseUpdateState(channel, disabledReason, environment),
        // Callers fall back to the channel's reason only when nothing else turns updates off.
        ...(Option.isSome(disabledReason) &&
        disabledReason.value === Option.getOrUndefined(channelBlockedReason(channel))
          ? { channelBlockedByPolicy: true as const }
          : {}),
        ...(manualInstall ? { manualInstall: true as const } : {}),
        // A managed `auto` policy promises that updates install only when a user asks.
        ...(manualInstall || policy.message !== null ? {} : { automaticUpdates }),
        ...Option.match(notAppliedVersion, {
          onNone: () => ({}),
          onSome: (version) => ({ notAppliedVersion: version }),
        }),
      })),
    );

  const resetInstallAction = Effect.all(
    [
      finishUpdateAction("install"),
      Ref.set(desktopState.quitting, false),
      Ref.set(installRunningBackendsRef, []),
      removeUpdateRestartMarker,
      removeUpdateInProgressMarker,
      removeInstallRecord,
    ],
    { discard: true },
  );

  const recoverFailedInstall = Effect.fn("desktop.updates.recoverFailedInstall")(function* (
    message: string,
  ) {
    const ownsRecovery = yield* Ref.modify(activeUpdateActionRef, (activeAction) =>
      Option.isSome(activeAction) && activeAction.value === "install"
        ? ([true, Option.some<UpdateAction>("install-recovery")] as const)
        : ([false, activeAction] as const),
    );
    if (!ownsRecovery) return;

    yield* Ref.set(desktopState.quitting, false);
    yield* removeUpdateRestartMarker;
    yield* removeUpdateInProgressMarker;
    yield* removeInstallRecord;
    yield* Effect.gen(function* () {
      const runningInstances = yield* Ref.getAndSet(installRunningBackendsRef, []);
      const instances = (yield* pool.list).filter((instance) =>
        runningInstances.includes(instance),
      );
      const restartExit = yield* Effect.forEach(instances, (instance) => instance.start, {
        concurrency: "unbounded",
        discard: true,
      }).pipe(Effect.exit);
      yield* updateState((current) => reduceDesktopUpdateStateOnInstallFailure(current, message));
      if (Exit.isFailure(restartExit)) {
        yield* logUpdaterError("Desktop update install recovery could not restart every backend.");
      }
    }).pipe(
      Effect.catchCause(() =>
        logUpdaterError("Desktop update install recovery failed unexpectedly."),
      ),
      Effect.ensuring(finishUpdateAction("install-recovery")),
    );
  });

  const installDownloadedUpdate = (expectedVersion?: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const admission = yield* admitAfterCheck(
          Effect.gen(function* () {
            const state = yield* Ref.get(updateStateRef);
            const activeAction = yield* Ref.get(activeUpdateActionRef);
            const hasExpectedDownload =
              state.downloadedVersion !== null &&
              (expectedVersion === undefined || state.downloadedVersion === expectedVersion);
            if (
              (yield* Ref.get(desktopState.quitting)) ||
              !(yield* Ref.get(updaterConfiguredRef)) ||
              !hasExpectedDownload
            ) {
              return "refused" as const;
            }
            if (Option.isSome(activeAction)) {
              return activeAction.value === "check"
                ? ("wait-for-check" as const)
                : ("refused" as const);
            }
            if (!hasInstallableDownload(state)) return "refused" as const;
            return (yield* tryStartUpdateAction("install"))
              ? ("admitted" as const)
              : ("refused" as const);
          }),
        );
        if (admission === "refused") {
          return { accepted: false, completed: false, failed: false };
        }

        yield* Ref.set(desktopState.quitting, true);
        yield* Ref.set(installRunningBackendsRef, []);

        return yield* Effect.gen(function* () {
          yield* writeUpdateRestartMarker;
          yield* writeUpdateInProgressMarker;
          const { downloadedVersion } = yield* Ref.get(updateStateRef);
          if (downloadedVersion !== null) yield* writeInstallRecord(downloadedVersion);
          // Stop pooled backends and SSH tunnels before quitAndInstall can outrun their scope finalizers.
          const instances = yield* pool.list;
          // stop clears desiredRunning, so retain the recovery set beforehand.
          const runningInstances = yield* Effect.filter(instances, (instance) =>
            instance.snapshot.pipe(Effect.map((snapshot) => snapshot.desiredRunning)),
          );
          yield* Ref.set(installRunningBackendsRef, runningInstances);
          yield* Effect.all(
            [
              Effect.forEach(
                instances,
                (instance) =>
                  instance.stop({ timeout: DesktopBackendManager.BACKEND_QUIT_STOP_TIMEOUT }),
                { concurrency: "unbounded" },
              ),
              sshEnvironment.closeAllTunnels,
            ],
            { concurrency: "unbounded" },
          );
          yield* electronUpdater.quitAndInstall({
            isSilent: true,
            isForceRunAfter: true,
          });
          return { accepted: true, completed: false, failed: false };
        }).pipe(
          Effect.catchTags({
            ElectronUpdaterQuitAndInstallError: Effect.fn("desktop.updates.handleInstallFailure")(
              function* (error) {
                yield* recoverFailedInstall(error.message);
                yield* logUpdaterError(error.message, {
                  errorTag: error._tag,
                  cause: describeUpdateErrorCause(error.cause),
                  channel: error.channel,
                  isSilent: error.isSilent,
                  isForceRunAfter: error.isForceRunAfter,
                });
                return { accepted: true, completed: false, failed: true };
              },
            ),
          }),
          Effect.onInterrupt(() => resetInstallAction),
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              if (Cause.hasInterruptsOnly(cause)) {
                return yield* Effect.failCause(cause);
              }
              const error = new DesktopUpdateUnexpectedActionError({ action: "install", cause });
              yield* recoverFailedInstall(error.message);
              yield* logUpdaterError(error.message, {
                errorTag: error._tag,
                cause: describeUpdateErrorCause(error.cause),
                action: error.action,
              });
              return { accepted: true, completed: false, failed: true };
            }),
          ),
        );
      }),
    ).pipe(Effect.withSpan("desktop.updates.installDownloadedUpdate"));

  const installWithExpectedVersion = Effect.fn("desktop.updates.install")(function* (
    expectedVersion?: string,
  ) {
    if (yield* Ref.get(desktopState.quitting)) {
      return {
        accepted: false,
        completed: false,
        failed: false,
        state: yield* Ref.get(updateStateRef),
      };
    }
    let installVersion = expectedVersion;
    const retained = yield* Ref.get(updateStateRef);
    const retainedVersion = retained.downloadedVersion;
    const retainsExpectedDownload =
      retainedVersion !== null &&
      (expectedVersion === undefined || retainedVersion === expectedVersion);
    // A cache cleaner can delete the archive; Squirrel.Mac would then fail every install attempt.
    if (retainsExpectedDownload && (yield* downloadedFileMissing)) {
      yield* logUpdaterWarning("the downloaded update file is gone; downloading it again", {
        version: retainedVersion,
      });
      yield* updateState(reduceDesktopUpdateStateOnDownloadLost);
      const download = yield* downloadAvailableUpdate(true, retainedVersion);
      if (!download.completed) {
        return {
          accepted: download.accepted,
          completed: false,
          failed: download.accepted,
          state: yield* Ref.get(updateStateRef),
        };
      }
      if (expectedVersion !== undefined) {
        installVersion = (yield* Ref.get(updateStateRef)).downloadedVersion ?? expectedVersion;
      }
    } else if (
      // A download can be hours old: a release published since replaces it before restarting.
      retainsExpectedDownload &&
      (yield* checkForUpdates(
        "install",
        "acquire",
        retained.channel !== desktopUpdateChannelOf(environment.appVersion),
      )) &&
      (yield* Ref.get(updateStateRef)).status === "available"
    ) {
      const refreshed = yield* Ref.get(updateStateRef);
      // electron-updater compares a stale feed with the running build, not the retained download.
      if (
        refreshed.availableVersion === null ||
        compareSemverVersions(refreshed.availableVersion, retainedVersion) <= 0
      ) {
        yield* setState(retained);
      } else {
        const download = yield* downloadAvailableUpdate(false);
        if (!download.completed) {
          return {
            accepted: download.accepted,
            completed: false,
            failed: download.accepted,
            state: yield* Ref.get(updateStateRef),
          };
        }
        if (expectedVersion !== undefined) {
          installVersion = (yield* Ref.get(updateStateRef)).downloadedVersion ?? expectedVersion;
        }
      }
    }
    const result = yield* installDownloadedUpdate(installVersion);
    return {
      accepted: result.accepted,
      completed: result.completed,
      failed: result.failed,
      state: yield* Ref.get(updateStateRef),
    };
  });

  // A check can fire before the network is back, as right after a wake. It gets one retry.
  const pollForUpdates = Effect.fn("desktop.updates.pollForUpdates")(function* (
    poller: DesktopUpdatePollerError["poller"],
  ) {
    if (!(yield* checkForUpdates(poller))) return;
    if (yield* Ref.get(lastCheckFailedRef)) {
      yield* Effect.sleep(AUTO_UPDATE_RETRY_DELAY);
      if (yield* Ref.get(lastCheckFailedRef)) yield* checkForUpdates(`${poller}-retry`);
    }
    if (!(yield* Ref.get(lastCheckFailedRef))) yield* Queue.offer(autoDownloadRequests, undefined);
  });

  const forkPoller = (
    poller: DesktopUpdatePollerError["poller"],
    schedule: (poll: Effect.Effect<void>) => Effect.Effect<unknown>,
  ) =>
    schedule(pollForUpdates(poller)).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.void;
        }
        const error = new DesktopUpdatePollerError({ poller, cause });
        return logUpdaterError(error.message, {
          errorTag: error._tag,
          cause: describeUpdateErrorCause(error.cause),
          poller: error.poller,
        });
      }),
      Effect.forkScoped,
    );

  const startUpdatePollers: Effect.Effect<void, never, Scope.Scope> = Effect.gen(function* () {
    yield* forkPoller("startup", (poll) =>
      Effect.sleep(AUTO_UPDATE_STARTUP_DELAY).pipe(Effect.andThen(poll)),
    );
    yield* forkPoller("poll", (poll) =>
      Effect.sleep(AUTO_UPDATE_POLL_INTERVAL).pipe(Effect.andThen(poll), Effect.forever),
    );
    // A user back from another app sees a release published meanwhile without waiting for the poll.
    const focuses = yield* Queue.sliding<void>(1);
    yield* electronApp.on("browser-window-focus", () => {
      Queue.offerUnsafe(focuses, undefined);
    });
    yield* Ref.set(lastCheckStartedAtRef, yield* Clock.currentTimeMillis);
    yield* forkPoller("focus", (poll) =>
      Effect.gen(function* () {
        yield* Queue.take(focuses);
        const elapsed = (yield* Clock.currentTimeMillis) - (yield* Ref.get(lastCheckStartedAtRef));
        if (elapsed >= FOCUS_CHECK_INTERVAL_MS) yield* poll;
      }).pipe(Effect.forever),
    );
    yield* forkPoller("automatic-download", () =>
      Queue.take(autoDownloadRequests).pipe(
        Effect.andThen(downloadOfferAutomatically()),
        Effect.forever,
      ),
    );
    // A machine that slept through releases checks when it wakes, not at the next interval.
    const resumes = yield* Queue.sliding<void>(1);
    yield* powerMonitor.onSimpleEvent("resume", () => {
      Queue.offerUnsafe(resumes, undefined);
    });
    yield* forkPoller("resume", (poll) =>
      Queue.take(resumes).pipe(
        Effect.andThen(Effect.sleep(AUTO_UPDATE_STARTUP_DELAY)),
        Effect.andThen(poll),
        Effect.forever,
      ),
    );
  }).pipe(Effect.withSpan("desktop.updates.startPollers"));

  const handleUpdateAvailable = Effect.fn("desktop.updates.handleUpdateAvailable")(function* (
    raw: unknown,
  ) {
    yield* decodeUpdateInfo(raw).pipe(
      Effect.flatMap(
        Effect.fn("desktop.updates.applyUpdateAvailable")(function* (info) {
          const state = yield* Ref.get(updateStateRef);
          if (!(yield* offerable(info.version, state))) {
            yield* logUpdaterInfo("ignoring update outside the selected channel or its floor", {
              version: info.version,
              channel: state.channel,
            });
            const checkedAt = yield* currentIsoTimestamp;
            yield* setState(yield* noOfferState(state, checkedAt));
            yield* Ref.set(offeredDefaultFeedRef, Option.none());
            yield* Ref.set(lastLoggedDownloadMilestoneRef, -1);
            return;
          }
          if (yield* Ref.get(usesBuiltInDefaultFeedRef)) {
            const activeFeed = yield* Ref.get(activeDefaultFeedRef);
            yield* Ref.set(offeredDefaultFeedRef, Option.some(activeFeed));
          }
          if (isOffered(state) && state.availableVersion === info.version) return;

          const checkedAt = yield* currentIsoTimestamp;
          const { releaseNotes, omittedReleaseCount } = normalizeDesktopUpdateReleaseNotes(
            // A mirror's notes come from the offered version's own manifest, not a GitHub feed entry.
            policy.feedUrl !== undefined ? info.releaseNotes : releaseNotesOfOfferedVersion(info),
            info.version,
            state.channel,
            info.releaseDate,
          );
          yield* setState(
            reduceDesktopUpdateStateOnUpdateAvailable(
              state,
              info.version,
              checkedAt,
              releaseNotes,
              omittedReleaseCount,
            ),
          );
          yield* Ref.set(lastLoggedDownloadMilestoneRef, -1);
          yield* logUpdaterInfo("update available", {
            version: info.version,
            releaseNoteGroups: releaseNotes.length,
            omittedReleaseCount,
          });
        }),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.void;
        }
        const error = new DesktopUpdateEventHandlingError({ event: "update-available", cause });
        return logUpdaterWarning(error.message, {
          errorTag: error._tag,
          cause: describeUpdateErrorCause(error.cause),
          event: error.event,
        });
      }),
    );
  });

  const handleUpdateNotAvailable = Effect.gen(function* () {
    const checkedAt = yield* currentIsoTimestamp;
    const state = yield* Ref.get(updateStateRef);
    yield* setState(yield* noOfferState(state, checkedAt));
    yield* Ref.set(offeredDefaultFeedRef, Option.none());
    yield* Ref.set(lastLoggedDownloadMilestoneRef, -1);
    yield* logUpdaterInfo("no updates available");
  }).pipe(Effect.withSpan("desktop.updates.handleUpdateNotAvailable"));

  const handleUpdaterError = Effect.fn("desktop.updates.handleUpdaterError")(function* (
    cause: unknown,
  ) {
    const activeAction = yield* activeUpdateAction;
    const error = new DesktopUpdaterReportedError({
      operation: Option.match(activeAction, {
        onNone: () => "background" as const,
        onSome: (action) => (action === "install-recovery" ? "install" : action),
      }),
      cause,
    });
    if (Option.isSome(activeAction) && activeAction.value === "install") {
      yield* recoverFailedInstall(error.message);
      yield* logUpdaterError(error.message, {
        errorTag: error._tag,
        cause: describeUpdateErrorCause(error.cause),
        operation: error.operation,
      });
      return;
    }

    if (Option.isNone(activeAction)) {
      const checkedAt = yield* currentIsoTimestamp;
      yield* updateState(({ trackMismatch: _trackMismatch, ...current }) => ({
        ...current,
        status: "error",
        message: `${error.message} ${describeUpdateErrorCause(error.cause)}`,
        checkedAt,
        downloadPercent: null,
        errorContext: current.errorContext,
        canRetry: getCanRetryFromState(current),
      }));
    }

    yield* logUpdaterError(error.message, {
      errorTag: error._tag,
      cause: describeUpdateErrorCause(error.cause),
      operation: error.operation,
    });
  });

  const handleDownloadProgress = Effect.fn("desktop.updates.handleDownloadProgress")(function* (
    raw: unknown,
  ) {
    yield* decodeDownloadProgressInfo(raw).pipe(
      Effect.flatMap(
        Effect.fn("desktop.updates.applyDownloadProgress")(function* (progress) {
          const state = yield* Ref.get(updateStateRef);
          const percent = Math.floor(progress.percent);
          if (shouldBroadcastDownloadProgress(state, progress.percent) || state.message !== null) {
            yield* setState(reduceDesktopUpdateStateOnDownloadProgress(state, progress.percent));
          }
          const milestone = percent - (percent % 10);
          const lastLoggedMilestone = yield* Ref.get(lastLoggedDownloadMilestoneRef);
          if (milestone > lastLoggedMilestone) {
            yield* Ref.set(lastLoggedDownloadMilestoneRef, milestone);
            yield* logUpdaterInfo("download progress", { percent });
          }
        }),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.void;
        }
        const error = new DesktopUpdateEventHandlingError({ event: "download-progress", cause });
        return logUpdaterWarning(error.message, {
          errorTag: error._tag,
          cause: describeUpdateErrorCause(error.cause),
          event: error.event,
        });
      }),
    );
  });

  const handleUpdateDownloaded = Effect.fn("desktop.updates.handleUpdateDownloaded")(function* (
    raw: unknown,
  ) {
    yield* decodeUpdateInfo(raw).pipe(
      Effect.flatMap(
        Effect.fn("desktop.updates.applyUpdateDownloaded")(function* (info) {
          const state = yield* Ref.get(updateStateRef);
          // A download can finish after its track switch moved on; never offer that build.
          if (!(yield* offerable(info.version, state))) {
            yield* logUpdaterInfo("ignoring download outside the selected channel or its floor", {
              version: info.version,
              channel: state.channel,
            });
            // Its progress events left the updater "downloading", which would block every check.
            if (state.status === "downloading") {
              yield* setState(
                reduceDesktopUpdateStateOnNoUpdate(state, yield* currentIsoTimestamp),
              );
            }
            return;
          }
          yield* Ref.set(downloadedFileRef, Option.fromNullishOr(info.downloadedFile));
          yield* setState(reduceDesktopUpdateStateOnDownloadComplete(state, info.version));
          yield* logUpdaterInfo("update downloaded", { version: info.version });
        }),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.void;
        }
        const error = new DesktopUpdateEventHandlingError({ event: "update-downloaded", cause });
        return logUpdaterWarning(error.message, {
          errorTag: error._tag,
          cause: describeUpdateErrorCause(error.cause),
          event: error.event,
        });
      }),
    );
  });

  return DesktopUpdates.of({
    getState: Ref.get(updateStateRef),
    isActionActive: activeUpdateAction.pipe(Effect.map(Option.isSome)),
    isInstallActive: activeUpdateAction.pipe(
      Effect.map((action) => Option.isSome(action) && action.value === "install"),
    ),
    subscribe: stateMutex.withPermits(1)(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(stateChanges);
        const latest = yield* Ref.get(updateStateRef);
        return { latest, changes: Stream.fromSubscription(subscription) };
      }),
    ),
    emitState,
    disabledReason: Ref.get(updateStateRef).pipe(
      Effect.flatMap((state) => resolveStateDisabledReason(state.channel)),
    ),
    configure: Effect.gen(function* () {
      const context = yield* Effect.context<never>();
      // Runs synchronously up to the first await, so a check's outcome is applied before the
      // check's promise resolves and wakes the actions waiting on it.
      const runEffect = (effect: Effect.Effect<void>) => {
        void Effect.runPromiseWith(context)(effect);
      };

      const appUpdateYmlConfig = yield* readAppUpdateYml;
      yield* Ref.set(appUpdateYmlConfigRef, appUpdateYmlConfig);

      const notAppliedInstall = yield* readNotAppliedInstall;
      if (Option.isSome(notAppliedInstall.version)) {
        if (notAppliedInstall.pendingMs === 0) {
          yield* flagNotAppliedInstall(notAppliedInstall.version.value);
        } else {
          // Decide once the installer has had time to finish; it usually ends this process first.
          yield* Effect.sleep(Duration.millis(notAppliedInstall.pendingMs)).pipe(
            Effect.andThen(readNotAppliedInstall),
            Effect.flatMap(({ version, pendingMs }) =>
              Option.isNone(version) || pendingMs > 0
                ? Effect.void
                : flagNotAppliedInstall(version.value).pipe(
                    Effect.andThen(
                      updateState((state) => ({ ...state, notAppliedVersion: version.value })),
                    ),
                  ),
            ),
            Effect.forkScoped,
          );
        }
      }

      if (mockUpdates) {
        yield* electronUpdater.setFeedURL({
          provider: "generic",
          url: `http://localhost:${config.mockUpdateServerPort}`,
        } as ElectronUpdater.ElectronUpdaterFeedUrl);
      } else if (policy.feedUrl !== undefined) {
        // The administrator's mirror replaces the GitHub feed baked into app-update.yml.
        yield* electronUpdater.setFeedURL({
          provider: "generic",
          url: desktopUpdaterFeedUrl(policy.feedUrl),
        } as ElectronUpdater.ElectronUpdaterFeedUrl);
      }
      const usesBuiltInDefaultFeed =
        !mockUpdates &&
        policy.feedUrl === undefined &&
        isBuiltInDefaultFeedUrl(
          Option.getOrUndefined(Option.map(appUpdateYmlConfig, ({ url }) => url)),
        );
      yield* Ref.set(usesBuiltInDefaultFeedRef, usesBuiltInDefaultFeed);

      const settings = yield* desktopSettings.get;
      const disabledReason = yield* resolveDisabledReason;
      const manualInstall =
        Option.isNone(disabledReason) &&
        environment.platform === "darwin" &&
        !(yield* electronUpdater.canReplaceApp(
          environment.path.resolve(environment.resourcesPath, "..", ".."),
        ));
      yield* Ref.set(manualInstallRef, manualInstall);
      if (manualInstall) {
        yield* logUpdaterInfo("this build's ad hoc signature rules out replacing itself");
      }
      // A blocked nightly channel still lets the user switch back to stable, so it stays updatable.
      yield* Ref.set(
        desktopState.canInstallUpdates,
        Option.isNone(disabledReason) && !manualInstall,
      );
      yield* setState(
        yield* baseUpdateState(
          settings.updateChannel,
          Option.orElse(disabledReason, () => channelBlockedReason(settings.updateChannel)),
        ),
      );
      if (Option.isSome(disabledReason)) {
        return;
      }
      yield* Ref.set(updaterConfiguredRef, true);

      yield* electronUpdater.setAutoDownload(false);
      yield* electronUpdater.setAutoInstallOnAppQuit(false);
      yield* applyAutoUpdaterChannel(settings.updateChannel);
      yield* electronUpdater.setDisableDifferentialDownload(
        isArm64HostRunningIntelBuild(environment.runtimeInfo),
      );

      if (isArm64HostRunningIntelBuild(environment.runtimeInfo)) {
        yield* logUpdaterInfo(
          "Apple Silicon host detected while running Intel build; updates will switch to arm64 packages",
        );
      }

      yield* electronUpdater.on("checking-for-update", () => {
        runEffect(
          logUpdaterInfo("looking for updates").pipe(
            Effect.withSpan("desktop.updates.handleCheckingForUpdate"),
          ),
        );
      });
      yield* electronUpdater.on("update-available", (info: unknown) => {
        runEffect(handleUpdateAvailable(info));
      });
      yield* electronUpdater.on("update-not-available", () => {
        runEffect(handleUpdateNotAvailable);
      });
      yield* electronUpdater.on("error", (error: unknown) => {
        runEffect(handleUpdaterError(error));
      });
      yield* electronUpdater.on("download-progress", (progress: unknown) => {
        runEffect(handleDownloadProgress(progress));
      });
      yield* electronUpdater.on("update-downloaded", (info: unknown) => {
        runEffect(handleUpdateDownloaded(info));
      });

      yield* electronApp.on("before-quit", () => {
        runEffect(Ref.set(quitRequestedRef, true));
      });
      yield* Effect.addFinalizer(() => installOnQuit);

      yield* startUpdatePollers;
    }).pipe(Effect.withSpan("desktop.updates.configure")),
    setAutomatic: Effect.fn("desktop.updates.setAutomatic")(function* (enabled: boolean) {
      yield* desktopSettings.setAutomaticUpdates(enabled);
      const state = yield* updateState((current) =>
        current.automaticUpdates === undefined
          ? current
          : { ...current, automaticUpdates: enabled },
      );
      yield* Queue.offer(autoDownloadRequests, undefined);
      return state;
    }),
    setChannel: Effect.fn("desktop.updates.setChannel")(function* (
      nextChannel: DesktopUpdateChannel,
      options?: { readonly minimumVersion?: string | undefined },
    ) {
      yield* Effect.annotateCurrentSpan({ channel: nextChannel });
      if (Option.isSome(channelBlockedReason(nextChannel))) {
        return yield* new DesktopUpdateChannelManagedError({
          channel: nextChannel,
          policyMessage: policy.message ?? "Your administrator manages N9 updates.",
        });
      }
      // A background check holds the updater only briefly, so wait it out instead of refusing.
      const activeAction = yield* tryStartChannelChange.pipe(
        Effect.repeat({
          while: (active) => Option.isSome(active) && active.value === "check",
          schedule: Schedule.spaced(CHANNEL_CHANGE_RETRY_DELAY),
          times: CHANNEL_CHANGE_RETRIES,
        }),
      );
      if (Option.isSome(activeAction)) {
        return yield* new DesktopUpdateActionInProgressError({
          action: activeAction.value === "install-recovery" ? "install" : activeAction.value,
          requestedChannel: nextChannel,
        });
      }

      return yield* Effect.gen(function* () {
        const previousFloor = yield* Ref.getAndSet(
          releaseFloorRef,
          Option.fromNullishOr(options?.minimumVersion),
        );
        const state = yield* Ref.get(updateStateRef);
        const retained = state.downloadedVersion ?? state.availableVersion;
        // A build from another track re-checks, so retrying a track switch finds an older release.
        // So does a retained offer below the new floor, which must not install.
        if (
          nextChannel === state.channel &&
          nextChannel === desktopUpdateChannelOf(environment.appVersion) &&
          (retained === null || (yield* offerable(retained, state)))
        ) {
          return state;
        }

        yield* desktopSettings.setUpdateChannel(nextChannel).pipe(
          Effect.onError(() => Ref.set(releaseFloorRef, previousFloor)),
          Effect.mapError(
            (cause) => new DesktopUpdateChannelPersistenceError({ channel: nextChannel, cause }),
          ),
        );

        const disabledReason = yield* resolveDisabledReason;
        yield* setState(yield* baseUpdateState(nextChannel, disabledReason));

        if (Option.isSome(disabledReason) || !(yield* Ref.get(updaterConfiguredRef))) {
          return yield* Ref.get(updateStateRef);
        }

        yield* applyAutoUpdaterChannel(nextChannel);
        // Only leaving the running build's track can need an older release.
        yield* checkForUpdates(
          "channel-change",
          "held",
          nextChannel !== desktopUpdateChannelOf(environment.appVersion),
        );
        return yield* Ref.get(updateStateRef);
      }).pipe(Effect.ensuring(finishUpdateAction("channel")));
    }),
    check: Effect.fn("desktop.updates.check")(function* (
      reason: string,
      options?: { readonly allowDowngrade?: boolean },
    ) {
      yield* Effect.annotateCurrentSpan({ reason });
      if (!(yield* Ref.get(updaterConfiguredRef))) {
        return {
          checked: false,
          state: yield* Ref.get(updateStateRef),
        };
      }
      const allowDowngrade = options?.allowDowngrade === true;
      let waitedForCheck = false;
      let joinedCheck = false;
      let acquiredCheck = false;
      const checked = yield* Effect.gen(function* () {
        const admission = yield* Effect.scoped(
          admitAfterCheck(
            Effect.gen(function* () {
              if (yield* Ref.get(desktopState.quitting)) return "refused" as const;
              if (!(yield* Ref.get(updaterConfiguredRef))) return "refused" as const;
              const state = yield* Ref.get(updateStateRef);
              if (state.status === "disabled" || state.status === "downloading") {
                return "refused" as const;
              }
              const activeAction = yield* Ref.get(activeUpdateActionRef);
              if (Option.isSome(activeAction)) {
                if (activeAction.value === "check") {
                  waitedForCheck = true;
                  return "wait-for-check" as const;
                }
                return "refused" as const;
              }
              if (waitedForCheck && !allowDowngrade) {
                joinedCheck = true;
                return "admitted" as const;
              }
              return yield* Effect.uninterruptible(
                tryStartUpdateAction("check").pipe(
                  Effect.map((started) => {
                    if (started) acquiredCheck = true;
                    return started ? ("admitted" as const) : ("refused" as const);
                  }),
                ),
              );
            }),
          ),
        );
        if (admission === "refused") return false;
        if (joinedCheck) return true;
        const previousState = yield* Ref.get(updateStateRef);
        return yield* checkForUpdates(reason, "held", allowDowngrade).pipe(
          Effect.onInterrupt(() => setState(previousState)),
        );
      }).pipe(
        Effect.ensuring(
          Effect.suspend(() => (acquiredCheck ? finishUpdateAction("check") : Effect.void)),
        ),
      );
      if (checked && !(yield* Ref.get(lastCheckFailedRef))) {
        yield* Queue.offer(autoDownloadRequests, undefined);
      }
      const latestState = yield* Ref.get(updateStateRef);
      const checkError = checked ? yield* Ref.get(lastCheckErrorRef) : null;
      return {
        checked,
        state:
          checkError !== null && latestState.status !== "error"
            ? { ...latestState, errorContext: "check", message: checkError }
            : latestState,
      };
    }),
    download: Effect.gen(function* () {
      const result = yield* downloadOrJoin;
      return {
        accepted: result.accepted,
        completed: result.completed,
        state: yield* Ref.get(updateStateRef),
      };
    }).pipe(Effect.withSpan("desktop.updates.download")),
    install: installWithExpectedVersion().pipe(
      Effect.map(({ accepted, completed, state }) => ({ accepted, completed, state })),
    ),
    installPrepared: Effect.fn("DesktopUpdates.installPrepared")(function (expectedVersion) {
      return installWithExpectedVersion(expectedVersion);
    }),
  });
});

export const layer = Layer.effect(DesktopUpdates, make);
