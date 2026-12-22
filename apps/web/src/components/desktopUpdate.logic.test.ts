import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import type { DesktopUpdateState } from "@n9tools/contracts";

import { DEFAULT_RELEASE_FEED_URL } from "@n9tools/shared/cliRelease";

import {
  getDesktopUpdateButtonTooltip,
  getDesktopUpdateActionError,
  getDesktopUpdateCheckError,
  getDesktopUpdateReleaseHistoryUrl,
  getDesktopUpdateReleaseUrl,
  installDesktopUpdate,
  resolveDesktopUpdateButtonAction,
} from "./desktopUpdate.logic";

const baseState: DesktopUpdateState = {
  enabled: true,
  status: "idle",
  channel: "latest",
  currentVersion: "1.0.0",
  hostArch: "x64",
  appArch: "x64",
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
};

describe("desktop update button state", () => {
  it("keeps retry action available after a download error", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "error",
      availableVersion: "1.1.0",
      message: "network timeout",
      errorContext: "download",
      canRetry: true,
    };
    expect(resolveDesktopUpdateButtonAction(state)).toBe("download");
    expect(getDesktopUpdateButtonTooltip(state)).toContain("Click to retry");
  });

  it("reports an install the desktop refuses after accepting it", async () => {
    const downloaded: DesktopUpdateState = {
      ...baseState,
      status: "downloaded",
      availableVersion: "1.1.0",
      downloadedVersion: "1.1.0",
    };
    const failed: DesktopUpdateState = {
      ...downloaded,
      message: "OSStatus error -60006.",
      errorContext: "install",
      canRetry: true,
    };
    const listeners = new Set<(state: DesktopUpdateState) => void>();
    const emit = (state: DesktopUpdateState) => listeners.forEach((listener) => listener(state));
    const install = installDesktopUpdate({
      onUpdateState: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      installUpdate: async () => {
        // A retry's pre-install check can restore the previous failure before the restart starts.
        emit(failed);
        return { accepted: true, completed: false, state: downloaded };
      },
    });
    let settled = false;
    void install.then(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    emit(failed);
    const result = await install;
    expect(getDesktopUpdateActionError(result)).toBe("OSStatus error -60006.");
    expect(listeners.size).toBe(0);
  });

  it("falls back to the fork's GitHub releases when no repository is configured", () => {
    expect(getDesktopUpdateReleaseHistoryUrl("")).toBe(DEFAULT_RELEASE_FEED_URL);
    expect(getDesktopUpdateReleaseUrl("1.2.3", "")).toBe(
      "https://github.com/kwannz/N9/releases/tag/v1.2.3",
    );
    expect(getDesktopUpdateReleaseHistoryUrl("pingdotgg/n9code")).toBe(
      "https://github.com/pingdotgg/n9code/releases",
    );
    expect(getDesktopUpdateReleaseUrl("1.2.3", "pingdotgg/n9code")).toBe(
      "https://github.com/pingdotgg/n9code/releases/tag/v1.2.3",
    );
    expect(getDesktopUpdateReleaseHistoryUrl("../bad")).toBe(DEFAULT_RELEASE_FEED_URL);
  });

  it("prefers a newly available release over a stale downloaded version", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "available",
      availableVersion: "1.2.0",
      downloadedVersion: "1.1.0",
    };
    expect(resolveDesktopUpdateButtonAction(state)).toBe("download");
  });

  it("does not report updates unavailable when a check is skipped during checking or downloading", () => {
    expect(
      getDesktopUpdateCheckError({
        checked: false,
        state: { ...baseState, status: "checking", message: null },
      }),
    ).toBeNull();
    expect(
      getDesktopUpdateCheckError({
        checked: false,
        state: { ...baseState, status: "downloading", message: null },
      }),
    ).toBeNull();
  });

  it("surfaces a check error attached to an available or downloaded update", () => {
    for (const status of ["available", "downloaded"] as const) {
      expect(
        getDesktopUpdateCheckError({
          checked: true,
          state: {
            ...baseState,
            status,
            availableVersion: "1.2.0",
            downloadedVersion: status === "downloaded" ? "1.2.0" : null,
            errorContext: "check",
            message: "Error [ERR_UPDATER_INVALID_UPDATE_INFO]: bad manifest",
          },
        }),
      ).toBe("Error [ERR_UPDATER_INVALID_UPDATE_INFO]: bad manifest");
    }
  });

  it("property: getDesktopUpdateCheckError obeys status, checked, managedDenial, and errorContext invariants", () => {
    const statusArb = fc.constantFrom<DesktopUpdateState["status"]>(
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
    const messageArb = fc.option(fc.string({ maxLength: 80 }), { nil: null });
    const managedDenialArb = fc.option(fc.string({ minLength: 1, maxLength: 60 }), {
      nil: undefined,
    });

    fc.assert(
      fc.property(
        fc.boolean(),
        statusArb,
        errorContextArb,
        messageArb,
        managedDenialArb,
        (checked, status, errorContext, message, managedDenial) => {
          const state: DesktopUpdateState = {
            ...baseState,
            status,
            errorContext,
            message,
            availableVersion: status === "available" ? "1.2.0" : null,
          };
          const result = getDesktopUpdateCheckError({ checked, state }, managedDenial);

          if (!checked) {
            if (managedDenial !== undefined) {
              expect(result).toBe(managedDenial);
            } else if (status === "checking" || status === "downloading") {
              expect(result).toBeNull();
            } else if (message !== null) {
              expect(result).toBe(message);
            } else {
              expect(result).toBe("Automatic updates are not available in this build.");
            }
            return;
          }

          if (status === "error") {
            expect(result).toBe(getDesktopUpdateButtonTooltip(state));
          } else if (errorContext === "check" && message !== null && message.trim().length > 0) {
            expect(result).toBe(message.trim());
          } else {
            expect(result).toBeNull();
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});
