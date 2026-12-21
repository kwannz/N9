import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@n9tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as fc from "fast-check";

import type {
  DesktopUpdateActionResult,
  DesktopUpdateCheckResult,
  DesktopUpdateState,
} from "@n9tools/contracts";
import * as Electron from "electron";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({
  webContents: { getAllWebContents: vi.fn(() => []), getFocusedWebContents: vi.fn() },
}));

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as DesktopCustomFrontend from "../app/DesktopCustomFrontend.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopApplicationMenu from "./DesktopApplicationMenu.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import { createInitialDesktopUpdateState } from "../updates/updateMachine.ts";
import * as DesktopWindow from "./DesktopWindow.ts";

const environmentInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "linux",
  processArch: "arm64",
  appVersion: "1.2.3",
  appPath: "/repo",
  isPackaged: false,
  resourcesPath: "/repo/resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerElectronApp = Layer.succeed(ElectronApp.ElectronApp, {
  metadata: Effect.die("unexpected metadata read"),
  name: Effect.succeed("N9"),
  systemLocale: Effect.succeed("en-US"),
  preferredSystemLanguages: Effect.succeed(["en-US"]),
  whenReady: Effect.void,
  requestSingleInstanceLock: Effect.succeed(true),
  quit: Effect.void,
  exit: () => Effect.void,
  relaunch: () => Effect.void,
  setPath: () => Effect.void,
  setName: () => Effect.void,
  setAboutPanelOptions: () => Effect.void,
  setAppUserModelId: () => Effect.void,
  getAppMetrics: Effect.succeed([]),
  setAsDefaultProtocolClient: () => Effect.succeed(true),
  setDesktopName: () => Effect.void,
  setDockIcon: () => Effect.void,
  appendCommandLineSwitch: () => Effect.void,
  onBeforeQuitForUpdate: () => Effect.void,
  removeCommandLineSwitch: () => Effect.void,
  on: () => Effect.void,
} satisfies ElectronApp.ElectronApp["Service"]);

interface MenuServices {
  readonly checkResult?: DesktopUpdateCheckResult;
  readonly shownMessageBox?: Deferred.Deferred<Electron.MessageBoxOptions>;
  readonly dialogResponse?: number;
  readonly onDownload?: Effect.Effect<DesktopUpdateActionResult>;
}

const layerElectronDialog = ({ shownMessageBox, dialogResponse }: MenuServices) =>
  Layer.succeed(ElectronDialog.ElectronDialog, {
    pickFolder: () => Effect.succeedNone,
    pickFiles: () => Effect.succeed([]),
    showMessageBox: (options) =>
      (shownMessageBox ? Deferred.succeed(shownMessageBox, options) : Effect.void).pipe(
        Effect.as({ response: dialogResponse ?? options.cancelId ?? 0, checkboxChecked: false }),
      ),
    showMessageBoxSync: (options) => Effect.succeed(options.cancelId ?? 0),
    showErrorBox: () => Effect.void,
  } satisfies ElectronDialog.ElectronDialog["Service"]);

const layerDesktopUpdates = ({ checkResult, onDownload }: MenuServices) =>
  Layer.succeed(DesktopUpdates.DesktopUpdates, {
    getState: Effect.die("unexpected getState"),
    isActionActive: Effect.succeed(false),
    isInstallActive: Effect.succeed(false),
    subscribe: Effect.die("unexpected subscribe"),
    emitState: Effect.void,
    disabledReason: Effect.succeedNone,
    configure: Effect.void,
    setChannel: () => Effect.die("unexpected setChannel"),
    setAutomatic: () => Effect.die("unexpected setAutomatic"),
    check: () => (checkResult ? Effect.succeed(checkResult) : Effect.die("unexpected check")),
    download: onDownload ?? Effect.die("unexpected download"),
    install: Effect.die("unexpected install"),
    installPrepared: () => Effect.die("unexpected installPrepared"),
  } satisfies DesktopUpdates.DesktopUpdates["Service"]);

const layerDesktopWindow = (selectedAction: Deferred.Deferred<string>) =>
  Layer.succeed(DesktopWindow.DesktopWindow, {
    createMain: Effect.die("unexpected createMain"),
    ensureMain: Effect.die("unexpected ensureMain"),
    revealOrCreateMain: Effect.die("unexpected revealOrCreateMain"),
    activate: Effect.void,
    createMainIfBackendReady: Effect.void,
    showConnectingSplash: Effect.void,
    handleBackendReady: () => Effect.void,
    handleBackendNotReady: Effect.void,
    flushMainWindowBounds: Effect.void,
    prepareCaptureReveal: Effect.void,
    dispatchMenuAction: (action) => Deferred.succeed(selectedAction, action).pipe(Effect.asVoid),
    dispatchSnapShotEvent: () => Effect.void,
    allowThreadPopout: () => Effect.void,
    revealThreadPopout: () => Effect.void,
    threadPopout: () => Effect.succeedNone,
    zoomMain: (direction) =>
      Deferred.succeed(selectedAction, `zoom-${direction}`).pipe(Effect.asVoid),
    runMainContentsCommand: (command) =>
      Deferred.succeed(selectedAction, `main-${command}`).pipe(Effect.asVoid),
    syncAppearance: Effect.void,
  } satisfies DesktopWindow.DesktopWindow["Service"]);

const layerElectronMenu = (
  applicationMenuTemplate: Deferred.Deferred<readonly Electron.MenuItemConstructorOptions[]>,
  platform: NodeJS.Platform,
) =>
  Layer.effect(
    ElectronMenu.ElectronMenu,
    ElectronMenu.make.pipe(
      Effect.map((menu) => ({
        ...menu,
        setApplicationMenu: (template: readonly Electron.MenuItemConstructorOptions[]) =>
          Deferred.succeed(applicationMenuTemplate, template).pipe(Effect.asVoid),
      })),
    ),
  ).pipe(Layer.provide(Layer.succeed(HostProcess.Platform, platform)));

const configureMenu = (
  selectedAction: Deferred.Deferred<string>,
  applicationMenuTemplate: Deferred.Deferred<readonly Electron.MenuItemConstructorOptions[]>,
  environment: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  services: MenuServices = {},
) =>
  Effect.gen(function* () {
    const menu = yield* DesktopApplicationMenu.DesktopApplicationMenu;
    yield* menu.configure;
  }).pipe(
    Effect.provide(
      DesktopApplicationMenu.layer.pipe(
        Layer.provideMerge(
          layerElectronMenu(
            applicationMenuTemplate,
            environment.platform ?? environmentInput.platform,
          ),
        ),
        Layer.provideMerge(DesktopCustomFrontend.layer),
        Layer.provideMerge(layerDesktopWindow(selectedAction)),
        Layer.provideMerge(DesktopAppSettings.layerTest()),
        Layer.provideMerge(ElectronShell.layer),
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(
          ElectronWindow.layer.pipe(
            Layer.provide(
              Layer.succeed(
                HostProcess.Platform,
                environment.platform ?? environmentInput.platform,
              ),
            ),
          ),
        ),
        Layer.provideMerge(layerDesktopUpdates(services)),
        Layer.provideMerge(layerElectronDialog(services)),
        Layer.provideMerge(layerElectronApp),
        Layer.provideMerge(
          DesktopEnvironment.layer({ ...environmentInput, ...environment }).pipe(
            Layer.provide(Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({}))),
          ),
        ),
      ),
    ),
  );

const checkForUpdatesFromMacMenu = (
  state: Partial<DesktopUpdateState>,
  checked = true,
  options: {
    readonly dialogResponse?: number;
    readonly onDownload?: Effect.Effect<DesktopUpdateActionResult>;
  } = {},
) =>
  Effect.gen(function* () {
    const applicationMenuTemplate =
      yield* Deferred.make<readonly Electron.MenuItemConstructorOptions[]>();
    const shownMessageBox = yield* Deferred.make<Electron.MessageBoxOptions>();
    yield* configureMenu(
      yield* Deferred.make<string>(),
      applicationMenuTemplate,
      { platform: "darwin" },
      {
        checkResult: {
          checked,
          state: {
            ...createInitialDesktopUpdateState(
              "0.1.5",
              { hostArch: "arm64", appArch: "arm64", runningUnderArm64Translation: false },
              "latest",
            ),
            enabled: true,
            ...state,
          },
        },
        shownMessageBox,
        ...(options.dialogResponse === undefined ? {} : { dialogResponse: options.dialogResponse }),
        ...(options.onDownload === undefined ? {} : { onDownload: options.onDownload }),
      },
    );

    const appMenu = (yield* Deferred.await(applicationMenuTemplate))[0];
    if (!Array.isArray(appMenu?.submenu)) {
      throw new Error("Expected the macOS app menu submenu to be an array.");
    }
    const checkForUpdates = appMenu.submenu.find((item) => item.label === "Check for Updates...");
    if (typeof checkForUpdates?.click !== "function") {
      throw new Error("Expected Check for Updates... menu item to have a click handler.");
    }

    // Every stub completes synchronously, so the menu action has finished when click returns.
    checkForUpdates.click(
      {} as Electron.MenuItem,
      {} as Electron.BrowserWindow,
      {} as KeyboardEvent,
    );
    const dialog = yield* Deferred.poll(shownMessageBox);
    if (Option.isNone(dialog)) {
      throw new Error("Check for Updates... finished without showing any dialog.");
    }
    return yield* dialog.value;
  });

const pressPasteAsText = (
  template: readonly Electron.MenuItemConstructorOptions[],
): ((focused: object) => void) => {
  const editMenu = template.find((item) => item.label === "Edit");
  if (!Array.isArray(editMenu?.submenu)) {
    throw new Error("Expected Edit menu submenu to be an array.");
  }
  const pasteAsTextItem = editMenu.submenu.find((item) => item.label === "Paste as Text");
  assert.equal(pasteAsTextItem?.accelerator, "CmdOrCtrl+Shift+V");
  const click = pasteAsTextItem?.click;
  if (typeof click !== "function") {
    throw new Error("Expected Paste as Text menu item to have a click handler.");
  }
  return (focused) => {
    using _focused = vi
      .spyOn(Electron.webContents, "getFocusedWebContents")
      .mockReturnValue(focused as Electron.WebContents);
    click({} as Electron.MenuItem, undefined, {
      triggeredByAccelerator: true,
    } as unknown as KeyboardEvent);
  };
};

describe("DesktopApplicationMenu", () => {
  it.effect.each(["linux"] as const)(
    "leaves the %s accelerator to Chromium instead of injecting a paste",
    (platform) =>
      Effect.gen(function* () {
        const selectedAction = yield* Deferred.make<string>();
        const applicationMenuTemplate =
          yield* Deferred.make<readonly Electron.MenuItemConstructorOptions[]>();

        yield* configureMenu(selectedAction, applicationMenuTemplate, { platform });

        const focused = { isDestroyed: () => false, pasteAndMatchStyle: vi.fn() };
        pressPasteAsText(yield* Deferred.await(applicationMenuTemplate))(focused);
        assert.equal(focused.pasteAndMatchStyle.mock.calls.length, 0);
        assert.isFalse(yield* Deferred.isDone(selectedAction));
      }),
  );

  it.effect("pastes natively and synchronously for the macOS accelerator", () =>
    Effect.gen(function* () {
      const selectedAction = yield* Deferred.make<string>();
      const applicationMenuTemplate =
        yield* Deferred.make<readonly Electron.MenuItemConstructorOptions[]>();

      yield* configureMenu(selectedAction, applicationMenuTemplate, { platform: "darwin" });
      const press = pressPasteAsText(yield* Deferred.await(applicationMenuTemplate));

      const host = { isDestroyed: () => false, pasteAndMatchStyle: vi.fn() };
      press(host);
      assert.equal(host.pasteAndMatchStyle.mock.calls.length, 1);

      // Electron reports a mounted preview guest as focused while the host's composer has focus.
      const guest = {
        isDestroyed: () => false,
        pasteAndMatchStyle: vi.fn(),
        hostWebContents: host,
      };
      press(guest);
      assert.equal(host.pasteAndMatchStyle.mock.calls.length, 2);
      assert.equal(guest.pasteAndMatchStyle.mock.calls.length, 0);
      assert.isFalse(yield* Deferred.isDone(selectedAction));
    }),
  );

  it.effect("registers macOS command-plus once and routes it through main-window zoom", () =>
    Effect.gen(function* () {
      const selectedAction = yield* Deferred.make<string>();
      const applicationMenuTemplate =
        yield* Deferred.make<readonly Electron.MenuItemConstructorOptions[]>();

      yield* configureMenu(selectedAction, applicationMenuTemplate, { platform: "darwin" });

      const template = yield* Deferred.await(applicationMenuTemplate);
      const viewMenu = template.find((item) => item.label === "View");
      assert.isDefined(viewMenu);
      if (!Array.isArray(viewMenu.submenu)) {
        throw new Error("Expected View menu submenu to be an array.");
      }

      assert.isUndefined(
        viewMenu.submenu.find((item) =>
          ["zoom", "reload", "devtools"].some((role) => item.role?.toLowerCase().includes(role)),
        ),
      );

      const shiftedEqual = viewMenu.submenu.filter(
        (item) => item.accelerator === "CmdOrCtrl+Shift+=",
      );
      assert.lengthOf(shiftedEqual, 1);
      assert.lengthOf(
        viewMenu.submenu.filter((item) => item.accelerator === "CmdOrCtrl+numadd"),
        1,
      );
      const zoomIn = shiftedEqual[0];
      assert.isDefined(zoomIn);
      assert.isFalse(zoomIn.visible);
      if (typeof zoomIn.click !== "function") {
        throw new Error("Expected Zoom In menu item to have a click handler.");
      }

      zoomIn.click({} as Electron.MenuItem, {} as Electron.BrowserWindow, {} as KeyboardEvent);
      assert.equal(yield* Deferred.await(selectedAction), "zoom-in");
    }),
  );

  it.effect("never binds Cmd/Ctrl+W to closing the window", () =>
    Effect.gen(function* () {
      for (const platform of ["darwin", "linux", "win32"] as const) {
        const applicationMenuTemplate =
          yield* Deferred.make<readonly Electron.MenuItemConstructorOptions[]>();
        yield* configureMenu(yield* Deferred.make<string>(), applicationMenuTemplate, {
          platform,
        });

        const items: Electron.MenuItemConstructorOptions[] = [];
        const collect = (template: readonly Electron.MenuItemConstructorOptions[]) => {
          for (const item of template) {
            items.push(item);
            if (Array.isArray(item.submenu)) collect(item.submenu);
          }
        };
        collect(yield* Deferred.await(applicationMenuTemplate));

        assert.isUndefined(
          items.find((item) => item.role === "close"),
          platform,
        );
        // Electron's default windowMenu submenu includes a close role.
        assert.isUndefined(
          items.find((item) => item.role === "windowMenu" && item.submenu === undefined),
          platform,
        );
        const closeTools = items.find((item) => item.accelerator === "CmdOrCtrl+W");
        assert.equal(closeTools?.label, "Close Developer Tools", platform);
        assert.isFunction(closeTools?.click);
        const appContents = {
          isDestroyed: () => false,
          isDevToolsFocused: () => false,
          closeDevTools: vi.fn(),
        };
        const inspectedContents = {
          ...appContents,
          isDevToolsFocused: () => true,
          closeDevTools: vi.fn(),
        };
        using allContents = vi
          .spyOn(Electron.webContents, "getAllWebContents")
          .mockReturnValue([
            appContents as unknown as Electron.WebContents,
            inspectedContents as unknown as Electron.WebContents,
          ]);
        closeTools?.click?.({} as Electron.MenuItem, undefined, {} as KeyboardEvent);
        assert.equal(inspectedContents.closeDevTools.mock.calls.length, 1);
        assert.equal(appContents.closeDevTools.mock.calls.length, 0);

        allContents.mockReturnValue([appContents as unknown as Electron.WebContents]);
        closeTools?.click?.({} as Electron.MenuItem, undefined, {} as KeyboardEvent);
        assert.equal(appContents.closeDevTools.mock.calls.length, 0);
      }
    }),
  );
  it.effect("tells the user which update the menu check found", () =>
    Effect.gen(function* () {
      const dialog = yield* checkForUpdatesFromMacMenu({
        status: "available",
        availableVersion: "0.1.7",
      });
      assert.include(`${dialog.title ?? ""} ${dialog.message} ${dialog.detail ?? ""}`, "0.1.7");
    }),
  );

  it.effect("surfaces a manual re-check error alongside an existing available offer", () =>
    Effect.gen(function* () {
      const errorMessage =
        "Error [ERR_UPDATER_INVALID_UPDATE_INFO]: Could not parse update manifest latest.yml.";
      const dialog = yield* checkForUpdatesFromMacMenu({
        status: "available",
        availableVersion: "0.1.7",
        errorContext: "check",
        message: errorMessage,
      });
      assert.include(`${dialog.title ?? ""} ${dialog.message} ${dialog.detail ?? ""}`, "0.1.7");
      assert.include(dialog.detail ?? "", errorMessage);
    }),
  );

  it.effect("surfaces a check error alongside an already downloaded update", () =>
    Effect.gen(function* () {
      const errorMessage =
        "Error [ERR_UPDATER_INVALID_UPDATE_INFO]: Could not parse update manifest latest.yml.";
      const dialog = yield* checkForUpdatesFromMacMenu({
        status: "downloaded",
        availableVersion: "0.1.7",
        downloadedVersion: "0.1.7",
        errorContext: "check",
        message: errorMessage,
      });
      assert.include(`${dialog.title ?? ""} ${dialog.message}`, "0.1.7");
      assert.include(dialog.detail ?? "", errorMessage);
    }),
  );

  it.effect("warns instead of claiming up to date when the update check did not run", () =>
    Effect.gen(function* () {
      for (const status of ["up-to-date", "idle", "disabled"] as const) {
        const dialog = yield* checkForUpdatesFromMacMenu({ status, message: null }, false);
        assert.equal(dialog.type, "warning", status);
        assert.equal(dialog.title, "Update check failed", status);
        assert.notInclude(dialog.title ?? "", "up to date", status);
      }
      const downloading = yield* checkForUpdatesFromMacMenu(
        { status: "downloading", availableVersion: "0.1.7" },
        false,
      );
      assert.equal(downloading.type, "info");
      assert.equal(downloading.title, "Update downloading");
    }),
  );

  it.effect(
    "shows feedback instead of silent no-op when menu check still sees checking status",
    () =>
      Effect.gen(function* () {
        const dialog = yield* checkForUpdatesFromMacMenu({
          status: "checking",
          message: null,
        });
        assert.isString(dialog.message);
        assert.isAbove(dialog.message.length, 0);
      }),
  );

  it.effect(
    "explains manual installation and triggers download page when manualInstall is true",
    () =>
      Effect.gen(function* () {
        let downloadCalls = 0;
        const errorMessage =
          "Error [ERR_UPDATER_INVALID_UPDATE_INFO]: Could not parse update manifest latest-mac.yml.";
        const baseState = {
          ...createInitialDesktopUpdateState(
            "0.1.5",
            { hostArch: "arm64", appArch: "arm64", runningUnderArm64Translation: false },
            "latest",
          ),
          status: "available" as const,
          availableVersion: "0.3.4",
          manualInstall: true as const,
          errorContext: "check" as const,
          message: errorMessage,
        };
        const dialog = yield* checkForUpdatesFromMacMenu(baseState, true, {
          dialogResponse: 0,
          onDownload: Effect.sync(() => {
            downloadCalls += 1;
            return { accepted: true, completed: false, state: baseState };
          }),
        });
        assert.equal(dialog.buttons?.[0], "Open Download Page");
        assert.equal(dialog.buttons?.[1], "Later");
        assert.include(
          dialog.detail ?? "",
          "This copy of N9 can't replace itself automatically, so open the download page to install the new build manually.",
        );
        assert.include(dialog.detail ?? "", errorMessage);
        assert.equal(downloadCalls, 1);
      }),
  );

  it.effect("property: every reachable post-check status displays a menu dialog", () =>
    Effect.forEach(
      fc.sample(
        fc.tuple(
          fc.constantFrom(
            "up-to-date" as const,
            "available" as const,
            "downloading" as const,
            "downloaded" as const,
            "error" as const,
            "checking" as const,
          ),
          fc.option(fc.string({ minLength: 1, maxLength: 40 }), { nil: null }),
          fc.constantFrom(null, "check" as const, "download" as const, "install" as const),
          fc.boolean(),
        ),
        { numRuns: 30 },
      ),
      ([status, message, errorContext, manualInstall]) =>
        Effect.gen(function* () {
          const dialog = yield* checkForUpdatesFromMacMenu({
            status,
            availableVersion: "0.1.7",
            downloadedVersion: status === "downloaded" ? "0.1.7" : null,
            message,
            errorContext,
            ...(manualInstall ? { manualInstall: true as const } : {}),
          });
          assert.isAbove(
            dialog.message.length,
            0,
            JSON.stringify({ status, message, errorContext, manualInstall }),
          );
          if (status === "available") {
            assert.equal(dialog.buttons?.[0], manualInstall ? "Open Download Page" : "Download");
          }
        }),
    ),
  );
});
