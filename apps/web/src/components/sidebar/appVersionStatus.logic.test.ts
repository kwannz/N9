// 职责：对 appVersionStatus.logic 的纯函数规约进行单元测试与 fast-check 属性测试。
// 边界与依赖：仅导入 vite-plus/test、fast-check、合同类型及被测纯函数；无 DOM、网络或 React 依赖。
// 核心不变量：每项全称性质都附带非空 Witness 用例，确保断言不会因前提不触发而空真通过。
import type { DesktopUpdateState } from "@n9tools/contracts";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { getDesktopUpdateReleaseUrl } from "../desktopUpdate.logic";
import {
  AUTO_UPDATE_CHECK_STORAGE_KEY,
  formatVersionLabel,
  isNewerSameTrackVersion,
  readAutoUpdateCheckPreference,
  resolveAppVersionStatus,
  type FeedLookupStatus,
} from "./appVersionStatus.logic";

const baseDesktopState: DesktopUpdateState = {
  enabled: true,
  status: "up-to-date",
  channel: "latest",
  currentVersion: "0.3.5",
  hostArch: "arm64",
  appArch: "arm64",
  runningUnderArm64Translation: false,
  availableVersion: null,
  downloadedVersion: null,
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
  automaticUpdates: true,
};

const { automaticUpdates: _defaultAutomaticUpdates, ...baseDesktopStateWithoutAutomatic } =
  baseDesktopState;

const semverTupleArb = fc.tuple(
  fc.integer({ min: 0, max: 20 }),
  fc.integer({ min: 0, max: 50 }),
  fc.integer({ min: 0, max: 99 }),
);

const stableVersionArb = semverTupleArb.map(([maj, min, pat]) => `${maj}.${min}.${pat}`);
const nonZeroStableVersionArb = stableVersionArb.filter((version) => version !== "0.0.0");

const nightlyVersionArb = fc
  .tuple(
    semverTupleArb,
    fc.integer({ min: 20250101, max: 20261231 }),
    fc.integer({ min: 1, max: 500 }),
  )
  .map(([t, day, build]) => `${t[0]}.${t[1]}.${t[2]}-nightly.${day}.${build}`);

const previewVersionArb = fc
  .tuple(
    semverTupleArb,
    fc.integer({ min: 20250101, max: 20261231 }),
    fc.integer({ min: 1, max: 500 }),
  )
  .map(([t, day, build]) => `${t[0]}.${t[1]}.${t[2]}-preview.${day}.${build}`);

const feedStatusArb = fc.constantFrom<FeedLookupStatus>("idle", "checking", "success", "error");

describe("formatVersionLabel", () => {
  it("witnesses prefix normalization and blank handling", () => {
    expect(formatVersionLabel("0.3.5")).toBe("v0.3.5");
    expect(formatVersionLabel("v0.3.5")).toBe("v0.3.5");
    expect(formatVersionLabel("VV1.2.3")).toBe("v1.2.3");
    expect(formatVersionLabel("   ")).toBe("");
    expect(formatVersionLabel("vV")).toBe("");
  });

  it("property: is idempotent and prefixes a single v for non-empty core strings", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), (raw) => {
        const once = formatVersionLabel(raw);
        expect(formatVersionLabel(once)).toBe(once);
        const core = raw
          .trim()
          .replace(/^[vV]+/u, "")
          .trim();
        if (core.length === 0) {
          expect(once).toBe("");
        } else {
          expect(once).toBe(`v${core}`);
          expect(once.startsWith("v")).toBe(true);
          expect(once.startsWith("vv")).toBe(false);
          expect(once.startsWith("vV")).toBe(false);
        }
      }),
    );
  });
});

describe("isNewerSameTrackVersion", () => {
  it("witnesses valid upgrades, downgrades, cross-track, preview, and 0.0.0 guards", () => {
    expect(isNewerSameTrackVersion("0.3.6", "0.3.5")).toBe(true);
    expect(isNewerSameTrackVersion("v0.3.6", "0.3.5")).toBe(true);
    expect(isNewerSameTrackVersion("0.3.5", "0.3.5")).toBe(false);
    expect(isNewerSameTrackVersion("0.3.4", "0.3.5")).toBe(false);
    expect(isNewerSameTrackVersion("0.3.5-nightly.20261222.2", "0.3.5-nightly.20261222.1")).toBe(
      true,
    );
    expect(isNewerSameTrackVersion("0.4.0", "0.3.5-nightly.20261222.1")).toBe(false);
    expect(isNewerSameTrackVersion("0.4.0-nightly.20261222.1", "0.3.5")).toBe(false);
    expect(isNewerSameTrackVersion("0.3.5-preview.20261222.2", "0.3.5-preview.20261222.1")).toBe(
      false,
    );
    expect(isNewerSameTrackVersion("0.3.5", "0.0.0")).toBe(false);
    expect(isNewerSameTrackVersion("not-a-semver", "0.3.5")).toBe(false);
    expect(isNewerSameTrackVersion(null, "0.3.5")).toBe(false);
  });

  it("property: is irreflexive and rejects cross-track, preview, and 0.0.0", () => {
    const anyVersionArb = fc.oneof(stableVersionArb, nightlyVersionArb, previewVersionArb);
    fc.assert(
      fc.property(anyVersionArb, (version) => {
        expect(isNewerSameTrackVersion(version, version)).toBe(false);
        expect(isNewerSameTrackVersion(`v${version}`, version)).toBe(false);
      }),
    );
    fc.assert(
      fc.property(nonZeroStableVersionArb, nightlyVersionArb, (stable, nightly) => {
        expect(isNewerSameTrackVersion(stable, nightly)).toBe(false);
        expect(isNewerSameTrackVersion(nightly, stable)).toBe(false);
      }),
    );
    fc.assert(
      fc.property(previewVersionArb, anyVersionArb, (preview, candidate) => {
        expect(isNewerSameTrackVersion(candidate, preview)).toBe(false);
        expect(isNewerSameTrackVersion(candidate, "0.0.0")).toBe(false);
      }),
    );
  });
});

describe("readAutoUpdateCheckPreference", () => {
  it("witnesses default-on behavior across missing, corrupt, throwing, and explicit false storage", () => {
    expect(readAutoUpdateCheckPreference(null)).toBe(true);
    expect(readAutoUpdateCheckPreference(undefined)).toBe(true);
    expect(readAutoUpdateCheckPreference({ getItem: () => null })).toBe(true);
    expect(readAutoUpdateCheckPreference({ getItem: () => "corrupt" })).toBe(true);
    expect(readAutoUpdateCheckPreference({ getItem: () => "true" })).toBe(true);
    expect(
      readAutoUpdateCheckPreference({
        getItem: () => {
          throw new Error("storage blocked");
        },
      }),
    ).toBe(true);
    expect(
      readAutoUpdateCheckPreference({
        getItem: (key) => (key === AUTO_UPDATE_CHECK_STORAGE_KEY ? "false" : null),
      }),
    ).toBe(false);
  });

  it("property: returns false if and only if storage explicitly holds 'false'", () => {
    fc.assert(
      fc.property(fc.option(fc.string({ maxLength: 32 }), { nil: null }), (stored) => {
        const result = readAutoUpdateCheckPreference({
          getItem: (key) => (key === AUTO_UPDATE_CHECK_STORAGE_KEY ? stored : null),
        });
        expect(result).toBe(stored !== "false");
      }),
    );
  });
});

describe("resolveAppVersionStatus", () => {
  it("witnesses Web feed discovery, Desktop fallbacks, downloaded precedence, and managed locks", () => {
    const webUpdate = resolveAppVersionStatus({
      currentVersion: "0.3.5",
      isElectron: false,
      desktopState: null,
      feedRelease: { version: "0.3.7" },
      feedStatus: "success",
      autoCheckEnabled: true,
    });
    expect(webUpdate).toMatchObject({
      currentVersion: "0.3.5",
      availableVersion: "0.3.7",
      source: "feed",
      hasUpdate: true,
      phase: "available",
      automaticUpdatesMode: "web-auto-check",
      automaticUpdatesEnabled: true,
    });
    expect(webUpdate.releaseUrl).toBe(getDesktopUpdateReleaseUrl("0.3.7"));

    const downloadedWins = resolveAppVersionStatus({
      currentVersion: "0.3.5",
      isElectron: true,
      desktopState: {
        ...baseDesktopState,
        status: "downloaded",
        availableVersion: "0.3.6",
        downloadedVersion: "0.3.6",
        downloadPercent: 100,
      },
      feedRelease: { version: "0.3.9" },
      feedStatus: "success",
      autoCheckEnabled: true,
    });
    expect(downloadedWins).toMatchObject({
      availableVersion: "0.3.6",
      source: "desktop",
      phase: "downloaded",
      hasUpdate: true,
      downloadPercent: 100,
    });

    const disabledFallback = resolveAppVersionStatus({
      currentVersion: "0.3.5",
      isElectron: true,
      desktopState: {
        ...baseDesktopStateWithoutAutomatic,
        enabled: false,
        status: "disabled",
        message: "Package-managed build.",
      },
      feedRelease: { version: "0.3.8" },
      feedStatus: "success",
      autoCheckEnabled: true,
    });
    expect(disabledFallback).toMatchObject({
      availableVersion: "0.3.8",
      source: "feed",
      phase: "available",
      automaticUpdatesMode: "desktop-managed",
      automaticUpdatesEnabled: false,
      statusMessage: "Package-managed build.",
    });

    const checkErrorFallback = resolveAppVersionStatus({
      currentVersion: "0.3.5",
      isElectron: true,
      desktopState: {
        ...baseDesktopState,
        status: "error",
        errorContext: "check",
        message: "timeout",
      },
      feedRelease: { version: "0.3.6" },
      feedStatus: "success",
      autoCheckEnabled: true,
    });
    expect(checkErrorFallback).toMatchObject({
      availableVersion: "0.3.6",
      source: "feed",
      phase: "available",
      hasUpdate: true,
    });

    const downloadingClamped = resolveAppVersionStatus({
      currentVersion: "0.3.5",
      isElectron: true,
      desktopState: {
        ...baseDesktopState,
        status: "downloading",
        availableVersion: "0.3.6",
        downloadPercent: 142.8,
      },
      feedRelease: null,
      feedStatus: "idle",
      autoCheckEnabled: true,
    });
    expect(downloadingClamped).toMatchObject({
      availableVersion: "0.3.6",
      source: "desktop",
      phase: "downloading",
      downloadPercent: 100,
    });
  });

  it("property: preserves hasUpdate, releaseUrl, downloaded precedence, and feed fallback invariants", () => {
    const desktopStatusArb = fc.constantFrom<DesktopUpdateState["status"]>(
      "disabled",
      "idle",
      "checking",
      "up-to-date",
      "available",
      "downloading",
      "downloaded",
      "error",
    );
    const errorContextArb = fc.constantFrom<DesktopUpdateState["errorContext"]>(
      null,
      "check",
      "download",
      "install",
    );

    fc.assert(
      fc.property(
        fc.boolean(),
        fc.boolean(),
        desktopStatusArb,
        errorContextArb,
        fc.option(fc.integer({ min: 6, max: 12 }), { nil: null }),
        fc.option(fc.integer({ min: 1, max: 12 }), { nil: null }),
        feedStatusArb,
        fc.boolean(),
        (
          isElectron,
          hasDesktopState,
          desktopStatus,
          errorContext,
          desktopPatch,
          feedPatch,
          feedStatus,
          autoCheckEnabled,
        ) => {
          const desktopVersion = desktopPatch === null ? null : `0.3.${desktopPatch}`;
          const desktopState: DesktopUpdateState | null = hasDesktopState
            ? {
                ...baseDesktopStateWithoutAutomatic,
                enabled: desktopStatus !== "disabled",
                status: desktopStatus,
                errorContext,
                availableVersion:
                  desktopStatus === "available" ||
                  desktopStatus === "downloading" ||
                  desktopStatus === "downloaded" ||
                  desktopStatus === "error"
                    ? desktopVersion
                    : null,
                downloadedVersion: desktopStatus === "downloaded" ? desktopVersion : null,
                ...(desktopStatus === "disabled" ? {} : { automaticUpdates: autoCheckEnabled }),
              }
            : null;
          const feedVersion = feedPatch === null ? null : `0.3.${feedPatch}`;
          const status = resolveAppVersionStatus({
            currentVersion: "0.3.5",
            isElectron,
            desktopState,
            feedRelease: feedVersion === null ? null : { version: feedVersion },
            feedStatus,
            autoCheckEnabled,
          });

          expect(status.hasUpdate).toBe(status.availableVersion !== null);
          expect(status.releaseUrl !== null).toBe(status.hasUpdate);
          if (status.automaticUpdatesMode === "desktop-managed") {
            expect(status.automaticUpdatesEnabled).toBe(false);
          }

          if (
            isElectron &&
            desktopState !== null &&
            desktopState.status === "downloaded" &&
            desktopState.downloadedVersion !== null
          ) {
            expect(status.availableVersion).toBe(desktopState.downloadedVersion);
            expect(status.source).toBe("desktop");
            expect(status.phase).toBe("downloaded");
          }

          const feedIsNewer = feedVersion !== null && isNewerSameTrackVersion(feedVersion, "0.3.5");
          if (
            feedIsNewer &&
            (!isElectron ||
              desktopState === null ||
              desktopState.status === "up-to-date" ||
              desktopState.status === "disabled" ||
              (desktopState.status === "error" && desktopState.errorContext === "check"))
          ) {
            expect(status.availableVersion).toBe(feedVersion);
            expect(status.source).toBe("feed");
            expect(status.hasUpdate).toBe(true);
          }

          if (
            isElectron &&
            desktopState !== null &&
            desktopState.status === "available" &&
            desktopState.availableVersion !== null &&
            feedVersion !== null &&
            feedPatch !== null &&
            desktopPatch !== null &&
            feedPatch > desktopPatch
          ) {
            expect(status.availableVersion).toBe(feedVersion);
            expect(status.source).toBe("feed");
          }
        },
      ),
    );
  });
});
