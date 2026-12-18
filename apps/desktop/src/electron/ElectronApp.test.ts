import { assert, describe, it } from "@effect/vitest";
import { beforeEach, vi } from "vite-plus/test";

const { getSystemLocaleMock, getUserDefaultMock } = vi.hoisted(() => ({
  getSystemLocaleMock: vi.fn(() => "en-GB"),
  getUserDefaultMock: vi.fn((_key: string) => false),
}));

vi.mock("electron", () => ({
  app: {
    getSystemLocale: getSystemLocaleMock,
  },
  systemPreferences: {
    getUserDefault: getUserDefaultMock,
  },
}));

import * as ElectronApp from "./ElectronApp.ts";

describe("ElectronApp", () => {
  beforeEach(() => {
    getSystemLocaleMock.mockReset();
    getUserDefaultMock.mockReset();
  });

  it("keeps the macOS region override and hour cycle in the locale tag", () => {
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en_GB"), "en-GB");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en-US@rg=nlzzzz", "h12"), "en-NL-u-hc-h12");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en_US@rg=nlzzzz"), "en-NL");
    assert.strictEqual(ElectronApp.toSystemLocaleTag("en-GB", "h23"), "en-GB-u-hc-h23");
  });

  it("reports the app's own version, not Electron's, when run unpackaged from dist-electron", () => {
    // Measured: `electron dist-electron/main.cjs` gives getAppPath() = dist-electron and getVersion() = "45.7.0".
    assert.strictEqual(
      ElectronApp.resolveAppVersion({
        reported: "45.7.0",
        isPackaged: false,
        parentPackageVersion: "0.3.0",
      }),
      "0.3.0",
    );
    assert.strictEqual(
      ElectronApp.resolveAppVersion({
        reported: "0.3.2",
        isPackaged: true,
        parentPackageVersion: "0.3.0",
      }),
      "0.3.2",
    );
    assert.strictEqual(
      ElectronApp.resolveAppVersion({
        reported: "45.7.0",
        isPackaged: false,
        parentPackageVersion: undefined,
      }),
      "45.7.0",
    );
  });
});
