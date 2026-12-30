import { RegistryContext } from "@effect/atom-react";
import type { DesktopBridge, DesktopUpdateState } from "@n9tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render, stubGlobal } from "../../../test/render";
import { toastManager } from "../ui/toast";
import { getDesktopUpdateReleaseHistoryUrl } from "../desktopUpdate.logic";
import { SidebarUpdatePill } from "./SidebarUpdatePill";
import type { UpdateEverythingRow } from "./updateEverything.logic";

const mocks = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    version: 0,
    isElectron: true,
    hasUpdates: false,
    rows: [] as ReadonlyArray<UpdateEverythingRow>,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    notify: () => {
      mocks.version += 1;
      for (const listener of listeners) listener();
    },
  };
});
vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  get isElectron() {
    return mocks.isElectron;
  },
}));
vi.mock("./useUpdateEverything", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useUpdateEverything: () => {
      useSyncExternalStore(mocks.subscribe, () => mocks.version);
      return {
        hasUpdates: mocks.hasUpdates,
        summary: "Update everything",
        version: null,
        providerCount: 0,
        rows: mocks.rows,
        machines: [],
        restarts: [],
      };
    },
  };
});

function nightlyUpdate(releaseNotes: DesktopUpdateState["releaseNotes"]): DesktopUpdateState {
  return {
    enabled: true,
    status: "available",
    channel: "nightly",
    currentVersion: "0.0.50-nightly.1",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: "0.0.50-nightly.2",
    downloadedVersion: null,
    releaseNotes,
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

/** The desktop end of the bridge: `push` is the main process broadcasting a state. */
function desktopUpdateBridge(initial: DesktopUpdateState | null, bridge?: Partial<DesktopBridge>) {
  const listeners = new Set<(state: DesktopUpdateState) => void>();
  return {
    bridge: {
      getUpdateState: async () => initial,
      onUpdateState: (listener: (state: DesktopUpdateState) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      ...bridge,
    },
    push: (state: DesktopUpdateState) => {
      for (const listener of listeners) listener(state);
    },
  };
}

// The update state atom subscribes once per registry, so each test gets its own.
const pill = () => (
  <RegistryContext.Provider value={AtomRegistry.make()}>
    <SidebarUpdatePill />
  </RegistryContext.Provider>
);

function setup({
  isElectron = true,
  hasUpdates = false,
  rows = [],
}: {
  isElectron?: boolean;
  hasUpdates?: boolean;
  rows?: ReadonlyArray<UpdateEverythingRow>;
} = {}) {
  mocks.isElectron = isElectron;
  mocks.hasUpdates = hasUpdates;
  mocks.rows = rows;
}

describe("SidebarUpdatePill update everything", () => {
  it("checks this app too when it has no update on offer", async () => {
    const upToDate: DesktopUpdateState = {
      ...nightlyUpdate([]),
      status: "up-to-date",
      availableVersion: null,
    };
    const checkForUpdate = vi.fn(async () => ({ checked: true, state: upToDate }));
    using _bridge = stubGlobal(
      "desktopBridge",
      desktopUpdateBridge(upToDate, { checkForUpdate }).bridge,
    );
    setup({ hasUpdates: true });
    await using screen = await render(pill());
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(checkForUpdate).toHaveBeenCalledOnce();
  });

  it("avoids an empty 0-machine table and disables Update when only skipped machines remain", async () => {
    setup({
      hasUpdates: true,
      rows: [
        {
          environmentId: null,
          label: "Remote box",
          app: null,
          skipped: "not connected",
          providers: [],
        },
      ],
    });
    await using screen = await render(pill());
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByText("Nothing to update")).toBeVisible();
    await expect.element(page.getByText("1 skipped")).toBeVisible();
    await expect.element(page.getByText("Update 0 machines?")).not.toBeInTheDocument();
    await expect.element(page.getByRole("table")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Update", exact: true })).toBeDisabled();
  });

  it("still surfaces the update button for remote or provider updates when desktop updates are disabled", async () => {
    const disabled: DesktopUpdateState = {
      ...nightlyUpdate([]),
      enabled: false,
      status: "disabled",
      availableVersion: null,
      message: "Automatic updates on Linux require the AppImage or the .deb package.",
    };
    const checkForUpdate = vi.fn(async () => ({ checked: false, state: disabled }));
    using _bridge = stubGlobal(
      "desktopBridge",
      desktopUpdateBridge(disabled, { checkForUpdate }).bridge,
    );
    setup({ isElectron: true, hasUpdates: true });
    await using screen = await render(pill());

    const button = screen.getByRole("button", { name: "Update everything" });
    await expect.element(button).toBeVisible();
    await userEvent.click(button);

    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(checkForUpdate).not.toHaveBeenCalled();
  });
});

describe("SidebarUpdatePill live state", () => {
  const idle: DesktopUpdateState = {
    ...nightlyUpdate([]),
    status: "up-to-date",
    availableVersion: null,
  };

  it("follows every state the desktop pushes without a reload", async () => {
    const { bridge, push } = desktopUpdateBridge(idle);
    using _bridge = stubGlobal("desktopBridge", bridge);
    using addToast = vi.spyOn(toastManager, "add");
    setup();
    await using screen = await render(pill());
    const button = (name: string) => screen.getByRole("button", { name });

    await expect.element(button("Check for updates")).toBeVisible();

    push({ ...idle, status: "checking" });
    await expect.element(button("Checking for updates…")).toHaveAttribute("aria-disabled", "true");

    push({ ...nightlyUpdate([]), status: "downloading", downloadPercent: 42.7 });
    await expect.element(button("Downloading update (42%)")).toHaveTextContent("42");

    push({
      ...nightlyUpdate([]),
      status: "downloaded",
      downloadedVersion: "0.0.50-nightly.2",
      downloadPercent: 100,
    });
    await expect
      .element(button("Update 0.0.50-nightly.2 downloaded. Click to restart and install."))
      .not.toHaveAttribute("aria-disabled");

    push({ ...idle, status: "error", errorContext: "check", message: "net::ERR_TIMED_OUT" });
    await expect.element(button("Update check failed: net::ERR_TIMED_OUT")).toBeVisible();
    // Nobody asked for these, so none of them interrupts with a toast.
    expect(addToast).not.toHaveBeenCalled();
  });

  it("says why a check the user asked for failed, with a way to the download page", async () => {
    const failed: DesktopUpdateState = {
      ...idle,
      status: "error",
      errorContext: "check",
      message: "YAMLException: end of the stream or a document separator is expected",
    };
    const openExternal = vi.fn(async () => true);
    const { bridge } = desktopUpdateBridge(idle, {
      checkForUpdate: async () => ({ checked: true, state: failed }),
      openExternal,
    });
    using _bridge = stubGlobal("desktopBridge", bridge);
    using addToast = vi.spyOn(toastManager, "add");
    setup();
    await using screen = await render(pill());
    await userEvent.click(screen.getByRole("button", { name: "Check for updates" }));

    await vi.waitFor(() =>
      expect(addToast).toHaveBeenCalledWith(
        expect.objectContaining({ type: "error", description: failed.message }),
      ),
    );
    const toast = addToast.mock.calls.find(([added]) => added.description === failed.message)![0];
    toast.actionProps!.onClick!({} as never);
    expect(openExternal).toHaveBeenCalledWith(getDesktopUpdateReleaseHistoryUrl());
  });

  it("opens the download page for a build that cannot replace itself", async () => {
    const manual: DesktopUpdateState = { ...nightlyUpdate([]), manualInstall: true };
    const downloadUpdate = vi.fn(async () => ({ accepted: true, completed: false, state: manual }));
    using _bridge = stubGlobal(
      "desktopBridge",
      desktopUpdateBridge(manual, { downloadUpdate }).bridge,
    );
    setup();
    await using screen = await render(pill());
    await userEvent.click(screen.getByRole("button", { name: /open the download page/ }));
    expect(downloadUpdate).toHaveBeenCalledOnce();
  });

  it("announces a new version with its notes once, until the user settles it", async () => {
    localStorage.removeItem("n9:settled-update-version");
    const manual: DesktopUpdateState = {
      ...nightlyUpdate([
        { version: "0.0.50-nightly.2", items: ["**Berserk** works with a key"], totalItems: 1 },
      ]),
      manualInstall: true,
    };
    const downloadUpdate = vi.fn(async () => ({ accepted: true, completed: false, state: manual }));
    const { bridge, push } = desktopUpdateBridge(idle, { downloadUpdate });
    using _bridge = stubGlobal("desktopBridge", bridge);
    setup();
    const card = () => page.getByRole("dialog", { name: "Update release notes" });
    {
      await using _screen = await render(pill());
      await expect.element(card()).not.toBeInTheDocument();
      push(manual);
      await expect.element(card().getByText("0.0.50-nightly.2", { exact: true })).toBeVisible();
      await expect
        .element(card().getByRole("listitem"))
        .toHaveTextContent("Berserk works with a key");
      // A click elsewhere in the app is not an answer.
      await userEvent.click(document.body);
      await expect.element(card()).toBeVisible();
      await userEvent.click(card().getByRole("button", { name: "Later" }));
      await expect.element(card()).not.toBeInTheDocument();
    }
    {
      await using _screen = await render(pill());
      push(manual);
      await expect
        .element(page.getByRole("button", { name: /open the download page/ }))
        .toBeVisible();
      await expect.element(card()).not.toBeInTheDocument();
      // Outdated agents turn the pill into Update everything, which cannot update this app.
      mocks.hasUpdates = true;
      // The feed may carry no notes; the version alone is still worth announcing.
      push({ ...manual, availableVersion: "0.0.50-nightly.3", releaseNotes: [] });
      await expect.element(card().getByText("0.0.50-nightly.3", { exact: true })).toBeVisible();
      await userEvent.click(card().getByRole("button", { name: "Open download page" }));
      expect(downloadUpdate).toHaveBeenCalledOnce();
      await expect.element(card()).not.toBeInTheDocument();
    }
  });
});
