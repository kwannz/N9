// 职责：汇总桌面更新器与发布 Feed 的版本状态，提供纯函数化的新版本判定、格式化与自动检查偏好解析。
// 边界与依赖：仅依赖 @n9tools/shared 的 semver/cliRelease 与 desktopUpdate.logic 纯函数；不读写 DOM、localStorage 或引入 React。
// 核心不变量：hasUpdate === (availableVersion !== null)；已下载的桌面版本优先保留；preview 与 0.0.0 不触发同轨新版本提醒。
import type { DesktopUpdateState } from "@n9tools/contracts";
import { cliReleaseChannelOf } from "@n9tools/shared/cliRelease";
import { compareSemverVersions, parseSemver } from "@n9tools/shared/semver";

import { m, type MessageResolver } from "../../i18n/messages";
import { getDesktopUpdateDisabledReason, getDesktopUpdateReleaseUrl } from "../desktopUpdate.logic";

export const AUTO_UPDATE_CHECK_STORAGE_KEY = "n9code:auto-update-check:v1";

export type FeedLookupStatus = "idle" | "checking" | "success" | "error";

export interface FeedReleaseCandidate {
  readonly version: string;
  readonly databaseMigration?: number | undefined;
}

export type AppVersionStatusPhase =
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "downloaded"
  | "manual"
  | "error";

export type AppVersionStatusSource = "desktop" | "feed" | "none";

export type AutomaticUpdatesMode = "desktop" | "desktop-managed" | "web-auto-check";

export interface AppVersionStatus {
  readonly currentVersion: string;
  readonly availableVersion: string | null;
  readonly source: AppVersionStatusSource;
  readonly hasUpdate: boolean;
  readonly phase: AppVersionStatusPhase;
  readonly downloadPercent: number | null;
  readonly automaticUpdatesMode: AutomaticUpdatesMode;
  readonly automaticUpdatesEnabled: boolean;
  readonly releaseUrl: string | null;
  readonly statusMessage: string | null;
}

export interface AppVersionStatusInput {
  readonly currentVersion: string;
  readonly isElectron: boolean;
  readonly desktopState: DesktopUpdateState | null;
  readonly feedRelease: FeedReleaseCandidate | null;
  readonly feedStatus: FeedLookupStatus;
  readonly feedErrorMessage?: string | null | undefined;
  readonly autoCheckEnabled: boolean;
  readonly managedDenial?: string | undefined;
  readonly resolve?: MessageResolver | undefined;
}

function stripVersionPrefix(version: string): string {
  return version
    .trim()
    .replace(/^[vV]+/u, "")
    .trim();
}

function normalizeOptionalText(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function clampDownloadPercent(percent: number | null | undefined): number | null {
  if (typeof percent !== "number" || !Number.isFinite(percent)) return null;
  return Math.max(0, Math.min(100, Math.floor(percent)));
}

export function readAutoUpdateCheckPreference(storage?: Pick<Storage, "getItem"> | null): boolean {
  if (!storage) return true;
  try {
    return storage.getItem(AUTO_UPDATE_CHECK_STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
}

export function formatVersionLabel(version: string): string {
  const core = stripVersionPrefix(version);
  return core.length === 0 ? "" : `v${core}`;
}

export function isNewerSameTrackVersion(
  candidate: string | null | undefined,
  currentVersion: string,
): boolean {
  const cleanCandidate = stripVersionPrefix(candidate ?? "");
  const cleanCurrent = stripVersionPrefix(currentVersion);
  if (cleanCandidate.length === 0 || cleanCurrent.length === 0) return false;
  if (cleanCurrent === "0.0.0") return false;
  if (parseSemver(cleanCandidate) === null || parseSemver(cleanCurrent) === null) return false;

  const currentChannel = cliReleaseChannelOf(cleanCurrent);
  if (currentChannel === "preview") return false;
  if (cliReleaseChannelOf(cleanCandidate) !== currentChannel) return false;

  return compareSemverVersions(cleanCandidate, cleanCurrent) > 0;
}

function pickNewerVersion(
  desktopVersion: string | null,
  feedVersion: string | null,
): { readonly version: string; readonly source: "desktop" | "feed" } | null {
  if (desktopVersion === null && feedVersion === null) return null;
  if (desktopVersion === null) return { version: feedVersion!, source: "feed" };
  if (feedVersion === null) return { version: desktopVersion, source: "desktop" };

  const cleanDesktop = stripVersionPrefix(desktopVersion);
  const cleanFeed = stripVersionPrefix(feedVersion);
  if (parseSemver(cleanDesktop) === null) return { version: feedVersion, source: "feed" };
  return compareSemverVersions(cleanFeed, cleanDesktop) > 0
    ? { version: feedVersion, source: "feed" }
    : { version: desktopVersion, source: "desktop" };
}

function resolveAutomaticUpdates(input: AppVersionStatusInput): {
  readonly mode: AutomaticUpdatesMode;
  readonly enabled: boolean;
} {
  const desktopState = input.isElectron ? input.desktopState : null;
  if (desktopState === null) {
    return { mode: "web-auto-check", enabled: input.autoCheckEnabled };
  }
  if (
    input.managedDenial !== undefined ||
    !desktopState.enabled ||
    desktopState.status === "disabled" ||
    desktopState.manualInstall === true ||
    desktopState.automaticUpdates === undefined
  ) {
    return { mode: "desktop-managed", enabled: false };
  }
  return { mode: "desktop", enabled: desktopState.automaticUpdates === true };
}

export function resolveAppVersionStatus(input: AppVersionStatusInput): AppVersionStatus {
  const desktopState = input.isElectron ? input.desktopState : null;
  const rawFeedVersion = normalizeOptionalText(input.feedRelease?.version);
  const feedVersion =
    rawFeedVersion !== null && isNewerSameTrackVersion(rawFeedVersion, input.currentVersion)
      ? rawFeedVersion
      : null;
  const automatic = resolveAutomaticUpdates(input);

  const buildStatus = (
    availableVersion: string | null,
    source: AppVersionStatusSource,
    phase: AppVersionStatusPhase,
    downloadPercent: number | null,
    explicitStatusMessage: string | null = null,
  ): AppVersionStatus => {
    const releaseUrl =
      availableVersion !== null
        ? getDesktopUpdateReleaseUrl(stripVersionPrefix(availableVersion))
        : null;
    const statusMessage =
      explicitStatusMessage ??
      (phase === "error"
        ? desktopState?.status === "error"
          ? normalizeOptionalText(desktopState.message)
          : normalizeOptionalText(input.feedErrorMessage)
        : automatic.mode === "desktop-managed"
          ? getDesktopUpdateDisabledReason(desktopState, input.managedDenial, input.resolve ?? m)
          : null);
    return {
      currentVersion: input.currentVersion,
      availableVersion,
      source,
      hasUpdate: availableVersion !== null,
      phase,
      downloadPercent,
      automaticUpdatesMode: automatic.mode,
      automaticUpdatesEnabled: automatic.enabled,
      releaseUrl,
      statusMessage,
    };
  };

  // 已下载的桌面构建优先展示，避免用户在重启安装前被更高的 Feed 版本遮蔽。
  const downloadedVersion =
    desktopState === null
      ? null
      : desktopState.status === "downloaded"
        ? (normalizeOptionalText(desktopState.downloadedVersion) ??
          normalizeOptionalText(desktopState.availableVersion))
        : desktopState.status === "error" &&
            (desktopState.errorContext === null || desktopState.errorContext === "install")
          ? normalizeOptionalText(desktopState.downloadedVersion)
          : null;
  if (downloadedVersion !== null) {
    return buildStatus(
      downloadedVersion,
      "desktop",
      "downloaded",
      desktopState?.status === "downloaded"
        ? clampDownloadPercent(desktopState.downloadPercent)
        : null,
      desktopState?.status === "error" ? normalizeOptionalText(desktopState.message) : null,
    );
  }

  const offersDesktopVersion =
    desktopState !== null &&
    (desktopState.status === "available" ||
      desktopState.status === "downloading" ||
      (desktopState.status === "error" &&
        (desktopState.errorContext === "download" || desktopState.errorContext === "install")));
  if (offersDesktopVersion) {
    const selected = pickNewerVersion(
      normalizeOptionalText(desktopState.availableVersion),
      feedVersion,
    );
    if (selected !== null) {
      if (selected.source === "feed") {
        return buildStatus(selected.version, "feed", "available", null);
      }
      if (desktopState.status === "downloading") {
        return buildStatus(
          selected.version,
          "desktop",
          "downloading",
          clampDownloadPercent(desktopState.downloadPercent),
        );
      }
      if (desktopState.status === "error") {
        return buildStatus(selected.version, "desktop", "error", null);
      }
      return buildStatus(
        selected.version,
        "desktop",
        desktopState.manualInstall ? "manual" : "available",
        null,
      );
    }
  }

  if (feedVersion !== null) {
    return buildStatus(feedVersion, "feed", "available", null);
  }

  if (desktopState?.status === "checking" || input.feedStatus === "checking") {
    return buildStatus(null, "none", "checking", null);
  }
  if (
    desktopState?.status === "error" ||
    (input.feedStatus === "error" &&
      desktopState?.status !== "up-to-date" &&
      desktopState?.status !== "disabled")
  ) {
    return buildStatus(null, "none", "error", null);
  }
  if (desktopState?.status === "up-to-date" || input.feedStatus === "success") {
    return buildStatus(null, "none", "up-to-date", null);
  }
  return buildStatus(null, "none", "idle", null);
}
