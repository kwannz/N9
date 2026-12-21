// 职责：Web 端桌面更新状态到按钮/提示/发布链接的纯展示逻辑。
// 边界：只读 DesktopUpdateState 与构建期仓库/Feed 配置；不构成 RPC，不写状态。
// 不变量：版本与链接始终经过合法性校验；未配置仓库时回退到共享受信 Generic Feed 地址。
import { desktopTrackMismatchText } from "@n9tools/client-runtime/state/server";
import type {
  DesktopBridge,
  DesktopUpdateActionResult,
  DesktopUpdateCheckResult,
  DesktopUpdateState,
} from "@n9tools/contracts";
import {
  DEFAULT_RELEASE_FEED_URL,
  desktopUpdateChannelOf,
  releaseDownloadPageUrl,
} from "@n9tools/shared/cliRelease";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../i18n/messages";
import { channelSwitchLabel } from "./sidebar/updateEverything.logic";

/** `manual` opens the download page: this build cannot replace itself. */
export type DesktopUpdateButtonAction = "download" | "install" | "manual" | "none";

const GITHUB_REPOSITORY_SEGMENT = /^[A-Za-z0-9._-]+$/u;

function isValidRepositorySegment(value: string | undefined): value is string {
  return (
    value !== undefined && value !== "." && value !== ".." && GITHUB_REPOSITORY_SEGMENT.test(value)
  );
}

function releaseLinks(repository: string | undefined): {
  readonly history: string;
  readonly version: (version: string) => string;
} {
  const configuredRepository = repository?.trim() ?? "";
  const [owner, name, ...extra] = configuredRepository.split("/");
  if (isValidRepositorySegment(owner) && isValidRepositorySegment(name) && extra.length === 0) {
    const releases = `https://github.com/${configuredRepository}/releases`;
    return {
      history: releases,
      version: (version) => `${releases}/tag/v${encodeURIComponent(version)}`,
    };
  }
  return {
    history: DEFAULT_RELEASE_FEED_URL,
    version: (version) => releaseDownloadPageUrl(version),
  };
}

/** The download RPC can beat the updater's downloadedVersion event; fall back to the requested version. */
export function getDesktopUpdateDownloadedVersion(state: DesktopUpdateState): string | null {
  return state.downloadedVersion ?? state.availableVersion;
}

export function getDesktopUpdateReleaseUrl(
  version: string | null,
  repository: string | undefined = import.meta.env.N9CODE_DESKTOP_UPDATE_REPOSITORY,
): string | null {
  const normalizedVersion = version?.trim();
  if (!normalizedVersion) return null;
  return releaseLinks(repository).version(normalizedVersion);
}

export function getDesktopUpdateReleaseHistoryUrl(
  repository: string | undefined = import.meta.env.N9CODE_DESKTOP_UPDATE_REPOSITORY,
): string {
  return releaseLinks(repository).history;
}

export function resolveDesktopUpdateButtonAction(
  state: DesktopUpdateState,
): DesktopUpdateButtonAction {
  if (
    state.downloadedVersion &&
    (state.status === "downloaded" ||
      (state.status === "error" &&
        (state.errorContext === null || state.errorContext === "install")))
  ) {
    return "install";
  }
  if (state.status === "available") {
    return state.manualInstall ? "manual" : "download";
  }
  if (state.status === "error") {
    if (state.errorContext === "download" && state.availableVersion) {
      return "download";
    }
  }
  return "none";
}

export function shouldShowArm64IntelBuildWarning(state: DesktopUpdateState | null): boolean {
  return state?.hostArch === "arm64" && state.appArch === "x64";
}

/** Whether the last thing the updater did for the update on screen went wrong. */
export function isDesktopUpdateFailed(state: DesktopUpdateState | null): boolean {
  if (state === null || !state.enabled) return false;
  if (state.status === "error") return true;
  return (
    isDesktopUpdateOffered(state) &&
    (state.errorContext !== null ||
      state.notAppliedVersion === getDesktopUpdateDownloadedVersion(state))
  );
}

function isDesktopUpdateOffered(state: DesktopUpdateState): boolean {
  return state.status === "available" || state.status === "downloaded";
}

export function isDesktopUpdateButtonDisabled(state: DesktopUpdateState | null): boolean {
  return state?.status === "downloading";
}

export function getArm64IntelBuildWarningDescription(
  state: DesktopUpdateState,
  resolve: MessageResolver = m,
): string {
  if (!shouldShowArm64IntelBuildWarning(state)) {
    return resolve(msg("This install is using the correct architecture."));
  }

  const action = resolveDesktopUpdateButtonAction(state);
  if (action === "download") {
    return resolve(
      msg(
        "This Mac has Apple Silicon, but N9 is still running the Intel build under Rosetta. Download the available update to switch to the native Apple Silicon build.",
      ),
    );
  }
  if (action === "install") {
    return resolve(
      msg(
        "This Mac has Apple Silicon, but N9 is still running the Intel build under Rosetta. Restart to install the downloaded Apple Silicon build.",
      ),
    );
  }
  return resolve(
    msg(
      "This Mac has Apple Silicon, but N9 is still running the Intel build under Rosetta. The next app update will replace it with the native Apple Silicon build.",
    ),
  );
}

export function getDesktopUpdateButtonTooltip(
  state: DesktopUpdateState,
  resolve: MessageResolver = m,
): string {
  if (state.manualInstall && state.status === "available" && state.availableVersion !== null) {
    return resolve(
      msg`Update ${{ version: state.availableVersion }} is available. This copy of N9 can't replace itself, so click to open the download page.`,
    );
  }
  if (
    state.notAppliedVersion !== undefined &&
    isDesktopUpdateOffered(state) &&
    getDesktopUpdateDownloadedVersion(state) === state.notAppliedVersion
  ) {
    return resolve(
      msg`Update ${{ version: state.notAppliedVersion }} did not apply. Click to retry.`,
    );
  }
  if (
    (state.status === "available" || state.status === "error") &&
    state.errorContext === "download" &&
    state.availableVersion
  ) {
    return resolve(
      msg`Download failed for ${{ version: state.availableVersion }}. Click to retry.`,
    );
  }
  if (state.status === "available") {
    return state.availableVersion === null
      ? resolve(msg("Update available ready to download"))
      : resolve(msg`Update ${{ version: state.availableVersion }} ready to download`);
  }
  if (state.status === "downloading") {
    return typeof state.downloadPercent === "number"
      ? resolve(msg`Downloading update (${{ percent: Math.floor(state.downloadPercent) }}%)`)
      : resolve(msg("Downloading update"));
  }
  if (state.status === "downloaded") {
    if (state.errorContext === "install" && state.downloadedVersion) {
      return resolve(
        msg`Install failed for ${{ version: state.downloadedVersion }}. Click to retry.`,
      );
    }
    const version = state.downloadedVersion ?? state.availableVersion;
    return version === null
      ? resolve(msg("Update ready downloaded. Click to restart and install."))
      : resolve(msg`Update ${{ version }} downloaded. Click to restart and install.`);
  }
  if (state.status === "error") {
    if (state.errorContext === "install" && state.downloadedVersion) {
      return resolve(
        msg`Install failed for ${{ version: state.downloadedVersion }}. Click to retry.`,
      );
    }
    if (state.downloadedVersion) {
      return resolve(
        msg`Update ${{ version: state.downloadedVersion }} downloaded. Click to restart and install.`,
      );
    }
    if (state.trackMismatch !== undefined) {
      return resolve(
        desktopTrackMismatchText({
          buildChannel: state.trackMismatch.buildChannel,
          savedChannel: state.channel,
        }),
      );
    }
    return state.message ?? resolve(msg("Update failed"));
  }
  const disabledReason = getDesktopUpdateDisabledReason(state, undefined, resolve);
  if (disabledReason) {
    return disabledReason;
  }
  // The updater discards every release of the other track, so "up to date" would be false here.
  const buildChannel = desktopUpdateChannelOf(state.currentVersion);
  if (state.status === "up-to-date" && buildChannel !== state.channel) {
    return resolve(
      msg`This ${{ build: channelSwitchLabel(buildChannel, resolve) }} build ignores ${{ track: channelSwitchLabel(state.channel, resolve) }} releases. Review the update track in Settings to finish the switch.`,
    );
  }
  return resolve(msg("Up to date"));
}

/** The hover card prints the version on its own line, so the plain titles leave it out. */
export function getDesktopUpdateCardTitle(
  state: DesktopUpdateState,
  resolve: MessageResolver = m,
): string {
  if (
    !state.manualInstall &&
    state.errorContext === null &&
    state.notAppliedVersion !== getDesktopUpdateDownloadedVersion(state)
  ) {
    if (state.status === "available") return resolve(msg("Update ready to download"));
    if (state.status === "downloaded") return resolve(msg("Update ready to install"));
  }
  return getDesktopUpdateButtonTooltip(state, resolve);
}

export function getDesktopUpdateInstallConfirmationMessage(
  state: Pick<DesktopUpdateState, "availableVersion" | "downloadedVersion">,
  resolve: MessageResolver = m,
): string {
  const version = state.downloadedVersion ?? state.availableVersion;
  return version
    ? resolve(
        msg`Install update ${{ version }} and restart N9?

Any running tasks will be interrupted. Make sure you're ready before continuing.`,
      )
    : resolve(
        msg(
          "Install update and restart N9?\n\nAny running tasks will be interrupted. Make sure you're ready before continuing.",
        ),
      );
}

export function getDesktopUpdateActionError(result: DesktopUpdateActionResult): string | null {
  if (!result.accepted || result.completed) return null;
  if (typeof result.state.message !== "string") return null;
  const message = result.state.message.trim();
  return message.length > 0 ? message : null;
}

/** Why a check the user asked for found out nothing, or `null` when it ran. */
export function getDesktopUpdateCheckError(
  result: DesktopUpdateCheckResult,
  managedDenial?: string,
  resolve: MessageResolver = m,
): string | null {
  const { checked, state } = result;
  if (!checked) {
    if (state.status === "checking" || state.status === "downloading") {
      return managedDenial ?? null;
    }
    return (
      managedDenial ??
      state.message ??
      resolve(msg("Automatic updates are not available in this build."))
    );
  }
  if (state.status === "error") return getDesktopUpdateButtonTooltip(state, resolve);
  if (state.status === "available" && state.errorContext === "check" && state.message) {
    const message = state.message.trim();
    return message.length > 0 ? message : null;
  }
  return null;
}

/**
 * macOS can refuse the restart after installUpdate resolves; the desktop then reports it as a
 * later state with errorContext "install". Success quits the app, so this never resolves then.
 */
export async function installDesktopUpdate(
  bridge: Pick<DesktopBridge, "installUpdate" | "onUpdateState">,
  expectedVersion?: string,
): Promise<DesktopUpdateActionResult> {
  let awaitingFailure = false;
  let reportFailure: (state: DesktopUpdateState) => void = () => {};
  const failure = new Promise<DesktopUpdateState>((resolve) => {
    reportFailure = resolve;
  });
  const unsubscribe = bridge.onUpdateState((state) => {
    if (awaitingFailure && state.errorContext === "install") reportFailure(state);
  });
  try {
    const result = await bridge.installUpdate(expectedVersion);
    if (!result.accepted || result.completed || getDesktopUpdateActionError(result) !== null) {
      return result;
    }
    awaitingFailure = true;
    return { ...result, state: await failure };
  } finally {
    unsubscribe();
  }
}

export function shouldToastDesktopUpdateActionResult(result: DesktopUpdateActionResult): boolean {
  return getDesktopUpdateActionError(result) !== null;
}

export function canCheckForUpdate(state: DesktopUpdateState | null): boolean {
  if (!state || !state.enabled) return false;
  return (
    state.status !== "checking" && state.status !== "downloading" && state.status !== "disabled"
  );
}

/** `managedDenial` is this machine's policy refusing updates (`managedUpdatesDenial`); it wins. */
export function getDesktopUpdateDisabledReason(
  state: Pick<DesktopUpdateState, "enabled" | "status" | "message"> | null,
  managedDenial?: string,
  resolve: MessageResolver = m,
): string | null {
  if (managedDenial !== undefined) return managedDenial;
  if (!state || (state.enabled && state.status !== "disabled")) return null;
  return (
    state.message?.trim() || resolve(msg("Automatic updates are not available in this build."))
  );
}

export function getDesktopUpdateIdleTooltip(
  state: DesktopUpdateState | null,
  managedDenial?: string,
  resolve: MessageResolver = m,
) {
  const disabledReason = getDesktopUpdateDisabledReason(state, managedDenial, resolve);
  if (disabledReason) {
    return { title: resolve(msg("Updates unavailable")), detail: disabledReason };
  }
  // A failed check leaves no offer to show, so the idle button says why.
  return state?.status === "error"
    ? {
        title: resolve(msg("Update check failed")),
        detail: getDesktopUpdateButtonTooltip(state, resolve),
      }
    : { title: resolve(msg("Check for updates")), detail: null };
}
