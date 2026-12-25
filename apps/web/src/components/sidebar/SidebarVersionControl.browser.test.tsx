// 职责：验证 SidebarVersionControlView 与真实 useAppVersionStatusCore 在 Web/Desktop 下的徽章、Popover 字段与开关持久化。
// 边界与依赖：零 vi.mock 与生命周期钩子；通过独立 AtomRegistry、stubGlobal 与 Disposable 存储清理隔离用例。
// 核心不变量：每个用例使用独立注册表并在退出时清理 AUTO_UPDATE_CHECK_STORAGE_KEY，保证默认开启与状态切换互不污染。
import { RegistryContext } from "@effect/atom-react";
import type { DesktopBridge, DesktopUpdateState } from "@n9tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render, stubGlobal } from "../../../test/render";
import { AUTO_UPDATE_CHECK_STORAGE_KEY, type FeedReleaseCandidate } from "./appVersionStatus.logic";
import { SidebarVersionControlView } from "./SidebarVersionControl";
import { useAppVersionStatusCore } from "./useAppVersionStatus";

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

function createDesktopBridge(initial: DesktopUpdateState | null, extra?: Partial<DesktopBridge>) {
  const listeners = new Set<(state: DesktopUpdateState) => void>();
  return {
    getUpdateState: async () => initial,
    onUpdateState: (listener: (state: DesktopUpdateState) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setAutomaticUpdates: async (enabled: boolean) => {
      const next = { ...(initial ?? baseDesktopState), automaticUpdates: enabled };
      for (const listener of listeners) listener(next);
      return next;
    },
    ...extra,
  };
}

function cleanAutoCheckPreference() {
  window.localStorage.removeItem(AUTO_UPDATE_CHECK_STORAGE_KEY);
  return {
    [Symbol.dispose]() {
      window.localStorage.removeItem(AUTO_UPDATE_CHECK_STORAGE_KEY);
    },
  };
}

function createDisposableRegistry() {
  const registry = AtomRegistry.make();
  return {
    registry,
    [Symbol.dispose]() {
      registry.dispose();
    },
  };
}

function VersionControlHarness({
  isElectron,
  feedAtom,
}: {
  readonly isElectron: boolean;
  readonly feedAtom: Atom.Atom<AsyncResult.AsyncResult<FeedReleaseCandidate | null, unknown>>;
}) {
  const controller = useAppVersionStatusCore({
    currentVersion: "0.3.5",
    isElectron,
    feedAtom,
  });
  return <SidebarVersionControlView controller={controller} />;
}

describe("SidebarVersionControl", () => {
  it("shows v0.3.5 when up to date and defaults automatic update checks to on on Web", async () => {
    using _storage = cleanAutoCheckPreference();
    using env = createDisposableRegistry();
    const feedAtom = Atom.make(AsyncResult.success<FeedReleaseCandidate | null>(null));
    await using screen = await render(
      <RegistryContext.Provider value={env.registry}>
        <VersionControlHarness isElectron={false} feedAtom={feedAtom} />
      </RegistryContext.Provider>,
    );
    const versionBadge = screen.getByTestId("sidebar-version-tag");
    await expect.element(versionBadge).toHaveTextContent("v0.3.5");
    await expect.element(screen.getByTestId("sidebar-new-version-tag")).not.toBeInTheDocument();

    await userEvent.click(versionBadge);
    await expect.element(page.getByText("Current version")).toBeVisible();
    await expect.element(page.getByText("New version")).toBeVisible();
    await expect
      .element(page.getByTestId("version-popover-new-version"))
      .toHaveTextContent("Up to date");
    await expect
      .element(page.getByRole("switch", { name: "Automatic update checks" }))
      .toHaveAttribute("aria-checked", "true");
  });

  it("shows sidebar-new-version-tag and exact new version from desktopBridge", async () => {
    using _storage = cleanAutoCheckPreference();
    using env = createDisposableRegistry();
    const feedAtom = Atom.make(AsyncResult.success<FeedReleaseCandidate | null>(null));
    const available: DesktopUpdateState = {
      ...baseDesktopState,
      status: "available",
      availableVersion: "0.3.6",
    };
    using _bridge = stubGlobal("desktopBridge", createDesktopBridge(available));
    await using screen = await render(
      <RegistryContext.Provider value={env.registry}>
        <VersionControlHarness isElectron={true} feedAtom={feedAtom} />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByTestId("sidebar-version-tag")).toHaveTextContent("v0.3.5");
    await expect
      .element(screen.getByTestId("sidebar-new-version-tag"))
      .toHaveTextContent("↗ v0.3.6");
    // Both sit on the sidebar artwork, so neither may let it show through.
    for (const tag of ["sidebar-version-tag", "sidebar-new-version-tag"]) {
      const { backgroundColor } = getComputedStyle(screen.getByTestId(tag).element());
      expect(backgroundColor, tag).not.toMatch(/\/|rgba|transparent/);
    }

    await userEvent.click(screen.getByTestId("sidebar-version-tag"));
    await expect
      .element(page.getByTestId("version-popover-new-version"))
      .toHaveTextContent("v0.3.6Available");
  });

  it("shows sidebar-new-version-tag from feed when desktopBridge is absent", async () => {
    using _storage = cleanAutoCheckPreference();
    using env = createDisposableRegistry();
    const feedAtom = Atom.make(
      AsyncResult.success<FeedReleaseCandidate | null>({ version: "0.3.7", databaseMigration: 12 }),
    );
    await using screen = await render(
      <RegistryContext.Provider value={env.registry}>
        <VersionControlHarness isElectron={false} feedAtom={feedAtom} />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByTestId("sidebar-version-tag")).toHaveTextContent("v0.3.5");
    await expect
      .element(screen.getByTestId("sidebar-new-version-tag"))
      .toHaveTextContent("↗ v0.3.7");

    await userEvent.click(screen.getByTestId("sidebar-version-tag"));
    await expect
      .element(page.getByTestId("version-popover-new-version"))
      .toHaveTextContent("v0.3.7Available");
  });

  it("persists Web automatic update checks toggle changes to localStorage", async () => {
    using _storage = cleanAutoCheckPreference();
    using env = createDisposableRegistry();
    const feedAtom = Atom.make(AsyncResult.success<FeedReleaseCandidate | null>(null));
    await using screen = await render(
      <RegistryContext.Provider value={env.registry}>
        <VersionControlHarness isElectron={false} feedAtom={feedAtom} />
      </RegistryContext.Provider>,
    );
    await userEvent.click(screen.getByTestId("sidebar-version-tag"));

    const toggle = page.getByRole("switch", { name: "Automatic update checks" });
    await expect.element(toggle).toHaveAttribute("aria-checked", "true");

    await userEvent.click(toggle);
    await expect.element(toggle).toHaveAttribute("aria-checked", "false");
    expect(window.localStorage.getItem(AUTO_UPDATE_CHECK_STORAGE_KEY)).toBe("false");

    await userEvent.click(toggle);
    await expect.element(toggle).toHaveAttribute("aria-checked", "true");
    expect(window.localStorage.getItem(AUTO_UPDATE_CHECK_STORAGE_KEY)).toBe("true");
  });
});
