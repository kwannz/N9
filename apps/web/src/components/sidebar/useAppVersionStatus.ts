// 职责：管理版本检查偏好（默认开启）、按需 Feed 订阅以及桌面/Web 统一的版本状态与操作钩子。
// 边界与依赖：复用 desktopUpdateStateAtom、npmReleaseAtom（内置 60s stale / 5m 轮询）与主环境会话状态；后台检查失败静默降级。
// 核心不变量：preview 与 0.0.0 不查询 Feed；健康 Electron 不常驻挂载 npmReleaseAtom；autoCheckUpdatesAtom 缺省或存储异常时默认 true。
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { managedUpdatesDenial } from "@n9tools/client-runtime/contract-labels";
import { thrownErrorMessage } from "@n9tools/client-runtime/errors";
import type {
  AuthSessionState,
  EnvironmentId,
  ExecutionEnvironmentPlatformOs,
  ManagedPolicySummary,
  ServerInstallation,
  ServerSelfUpdateCapability,
} from "@n9tools/contracts";
import { cliReleaseChannelOf, desktopUpdateChannelOf } from "@n9tools/shared/cliRelease";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, useMessages } from "gt-react";
import { useContext, useState } from "react";

import { APP_VERSION } from "../../branding";
import { isElectron } from "../../env";
import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useDesktopUpdateState } from "../../state/desktopUpdate";
import { type EnvironmentPresentation, usePrimaryEnvironment } from "../../state/environments";
import { usePrimaryManagedPolicy } from "../../state/managedPolicy";
import { npmReleaseAtom, npmReleaseFailureMessage } from "../../state/npmRelease";
import { environmentSession } from "../../state/session";
import { resolveServerSelfUpdateCapability, supportsDesktopAppUpdate } from "../../versionSkew";
import { canUpdateServer } from "../ServerUpdateAction";
import { canCheckForUpdate } from "../desktopUpdate.logic";
import { checkForDesktopUpdate } from "../desktopUpdate.toast";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  AUTO_UPDATE_CHECK_STORAGE_KEY,
  readAutoUpdateCheckPreference,
  resolveAppVersionStatus,
  type AppVersionStatus,
  type FeedLookupStatus,
  type FeedReleaseCandidate,
} from "./appVersionStatus.logic";

const EMPTY_FEED_ATOM = Atom.make<AsyncResult.AsyncResult<FeedReleaseCandidate | null, unknown>>(
  AsyncResult.initial(),
).pipe(Atom.withLabel("app-version:empty-feed"));

const EMPTY_SESSION_STATE_ATOM = Atom.make<AsyncResult.AsyncResult<AuthSessionState, unknown>>(
  AsyncResult.initial(),
).pipe(Atom.withLabel("app-version:empty-session"));

const autoCheckListeners = new Set<() => void>();

function getSafeLocalStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

const autoCheckUpdatesAtom = Atom.make<boolean>((get) => {
  const refresh = () => {
    get.refreshSelf();
  };
  autoCheckListeners.add(refresh);
  const handleStorage = (event: StorageEvent) => {
    if (event.key === AUTO_UPDATE_CHECK_STORAGE_KEY || event.key === null) {
      get.refreshSelf();
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", handleStorage);
  }
  get.addFinalizer(() => {
    autoCheckListeners.delete(refresh);
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", handleStorage);
    }
  });
  return readAutoUpdateCheckPreference(getSafeLocalStorage());
}).pipe(Atom.withLabel("app-version:auto-check-updates"));

function setAutoCheckUpdatesEnabled(enabled: boolean): void {
  const storage = getSafeLocalStorage();
  if (storage !== null) {
    try {
      storage.setItem(AUTO_UPDATE_CHECK_STORAGE_KEY, enabled ? "true" : "false");
    } catch {
      // 存储不可用或配额满时仍通知内存订阅者刷新视图。
    }
  }
  for (const listener of Array.from(autoCheckListeners)) {
    listener();
  }
}

function useAutoCheckUpdatesPreference(): boolean {
  return useAtomValue(autoCheckUpdatesAtom);
}

export interface PrimaryServerUpdateTarget {
  readonly environmentId: EnvironmentId;
  readonly serverLabel: string;
  readonly selfUpdate: ServerSelfUpdateCapability | null;
  readonly installation?: ServerInstallation | undefined;
  readonly os?: ExecutionEnvironmentPlatformOs | undefined;
  readonly desktopAppUpdate: boolean;
  readonly targetVersion: string;
  readonly canMaintain: boolean;
}

export interface AppVersionStatusController {
  readonly status: AppVersionStatus;
  readonly isChecking: boolean;
  readonly checkNow: () => Promise<void>;
  readonly toggleAutomaticUpdates: (enabled: boolean) => Promise<void>;
  readonly primaryServerTarget: PrimaryServerUpdateTarget | null;
}

export interface AppVersionStatusCoreInput {
  readonly currentVersion?: string;
  readonly isElectron?: boolean;
  readonly feedAtom?: Atom.Atom<AsyncResult.AsyncResult<FeedReleaseCandidate | null, unknown>>;
  readonly primaryEnvironment?: EnvironmentPresentation | null;
  readonly managedPolicy?: ManagedPolicySummary | undefined;
  readonly canMaintainPrimary?: boolean;
}

export function useAppVersionStatusCore(
  input: AppVersionStatusCoreInput = {},
): AppVersionStatusController {
  const registry = useContext(RegistryContext) ?? appAtomRegistry;
  const messages = useMessages();
  const desktopState = useDesktopUpdateState();
  const autoCheckEnabled = useAutoCheckUpdatesPreference();
  const [manuallyChecked, setManuallyChecked] = useState(false);
  const [manualCheckInFlight, setManualCheckInFlight] = useState(false);

  const effectiveVersion = input.currentVersion ?? APP_VERSION;
  const effectiveIsElectron = input.isElectron ?? isElectron;
  const channel = desktopUpdateChannelOf(effectiveVersion);
  const canCheckFeed =
    effectiveVersion !== "0.0.0" && cliReleaseChannelOf(effectiveVersion) !== "preview";
  const desktopNeedsFeedFallback =
    desktopState !== null &&
    (!desktopState.enabled ||
      desktopState.status === "disabled" ||
      (desktopState.status === "error" && desktopState.errorContext === "check"));
  const shouldQueryFeed =
    canCheckFeed &&
    (effectiveIsElectron
      ? manuallyChecked || desktopNeedsFeedFallback
      : autoCheckEnabled || manuallyChecked);
  const activeFeedAtom = input.feedAtom ?? npmReleaseAtom(channel);
  const feedResult = useAtomValue(shouldQueryFeed ? activeFeedAtom : EMPTY_FEED_ATOM);

  const feedStatus: FeedLookupStatus = !shouldQueryFeed
    ? "idle"
    : feedResult.waiting || feedResult._tag === "Initial"
      ? "checking"
      : AsyncResult.isFailure(feedResult)
        ? "error"
        : "success";
  const feedRelease =
    shouldQueryFeed && AsyncResult.isSuccess(feedResult) ? feedResult.value : null;
  const feedErrorMessage =
    shouldQueryFeed && AsyncResult.isFailure(feedResult)
      ? npmReleaseFailureMessage(feedResult.cause, messages)
      : null;

  const managedDenial = effectiveIsElectron
    ? managedUpdatesDenial(input.managedPolicy, messages)
    : undefined;
  const status = resolveAppVersionStatus({
    currentVersion: effectiveVersion,
    isElectron: effectiveIsElectron,
    desktopState,
    feedRelease,
    feedStatus,
    feedErrorMessage,
    autoCheckEnabled,
    managedDenial,
    resolve: messages,
  });

  const primaryEnvironment = input.primaryEnvironment ?? null;
  const primaryServerTarget: PrimaryServerUpdateTarget | null =
    primaryEnvironment !== null &&
    primaryEnvironment.connection.phase === "connected" &&
    status.availableVersion !== null
      ? {
          environmentId: primaryEnvironment.environmentId,
          serverLabel: primaryEnvironment.label,
          selfUpdate: resolveServerSelfUpdateCapability(primaryEnvironment.serverConfig),
          installation:
            primaryEnvironment.serverConfig?.environment.capabilities.serverInstallation,
          os: primaryEnvironment.serverConfig?.environment.platform.os,
          desktopAppUpdate: supportsDesktopAppUpdate(primaryEnvironment.serverConfig),
          targetVersion: status.availableVersion.trim().replace(/^[vV]+/u, ""),
          canMaintain: input.canMaintainPrimary === true,
        }
      : null;

  const checkNow = async (): Promise<void> => {
    if (manualCheckInFlight) return;
    setManualCheckInFlight(true);
    setManuallyChecked(true);
    if (canCheckFeed) {
      registry.refresh(activeFeedAtom);
    }
    const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
    if (effectiveIsElectron && bridge && canCheckForUpdate(desktopState)) {
      await checkForDesktopUpdate(bridge, managedDenial).catch(() => undefined);
    }
    setManualCheckInFlight(false);
  };

  const toggleAutomaticUpdates = async (enabled: boolean): Promise<void> => {
    if (status.automaticUpdatesMode === "desktop-managed") {
      return;
    }
    const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
    if (status.automaticUpdatesMode === "desktop" && bridge) {
      await bridge.setAutomaticUpdates(enabled).catch((error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not change automatic updates")),
            description: thrownErrorMessage(error, m) ?? m(msg("An unexpected error occurred.")),
          }),
        );
      });
      return;
    }
    setAutoCheckUpdatesEnabled(enabled);
  };

  return {
    status,
    isChecking: manualCheckInFlight || status.phase === "checking",
    checkNow,
    toggleAutomaticUpdates,
    primaryServerTarget,
  };
}

export function useAppVersionStatus(): AppVersionStatusController {
  const primaryEnvironment = usePrimaryEnvironment();
  const primaryPolicy = usePrimaryManagedPolicy();
  const canMaintainPrimary = useAtomValue(
    primaryEnvironment === null
      ? EMPTY_SESSION_STATE_ATOM
      : environmentSession.sessionStateAtom(primaryEnvironment.environmentId),
    canUpdateServer,
  );
  return useAppVersionStatusCore({
    primaryEnvironment,
    managedPolicy: primaryPolicy,
    canMaintainPrimary,
  });
}
