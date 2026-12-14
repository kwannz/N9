import { createMemoryHistory } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t4tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId, type ScopedThreadRef } from "@t4tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t4tools/contracts/settings";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import type * as Context from "effect/Context";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests, getClientSettings } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useThreadRouteTarget } from "~/hooks/useThreadRouteTarget";
import { readLocalApi } from "~/localApi";
import { useProjects, useQuietThreadShells, useServerConfigs } from "~/state/entities";
import { readEnvironmentScope, readEnvironmentScopeDenied } from "~/state/session";
import { makeThreadFixture } from "../test-fixtures";
import type { Project } from "../types";
import Sidebar from "../components/Sidebar";
import { resolveSnoozePresets } from "../components/Sidebar.snooze";
import { toastManager } from "../components/ui/toast";
import { SidebarProvider } from "../components/ui/sidebar";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t4tools/shared/keybindings");
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+shift+]", command: "thread.next", when: "!previewFocus && !previewOpen" },
    { key: "mod+1", command: "thread.jump.1", when: "!previewFocus" },
    { key: "ctrl+e", command: "thread.next", when: "!terminalFocus" },
    { key: "ctrl+q", command: "thread.previous", when: "!terminalFocus" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(keybindings) };
});

const actionMocks = vi.hoisted(() => {
  const ok = () => Promise.resolve({ _tag: "Success" as const, value: undefined });
  const pinThread = vi.fn(ok);
  const settleThread = vi.fn(ok);
  const snoozeThread = vi.fn(ok);
  const archiveThread = vi.fn(ok);
  return {
    pinThread,
    settleThread,
    snoozeThread,
    archiveThread,
    actions: {
      archiveThread,
      unarchiveThread: vi.fn(ok),
      deleteThread: vi.fn(ok),
      confirmAndDeleteThread: vi.fn(ok),
      settleThread,
      unsettleThread: vi.fn(ok),
      snoozeThread,
      unsnoozeThread: vi.fn(ok),
      pinThread,
      unpinThread: vi.fn(ok),
      confirmAndUnpinThread: vi.fn(ok),
      requestThreadGroupUnpinConfirmation: vi.fn(ok),
      reorderPinnedThread: vi.fn(ok),
      reorderActiveThread: vi.fn(ok),
      markThreadUnread: vi.fn(() => {}),
      setThreadAutoSettle: vi.fn(ok),
      turnThreadIntoProject: vi.fn(ok),
    },
  };
});

vi.mock(import("../hooks/useThreadActions"), async (original) => ({
  ...(await original()),
  useThreadActions: (() => actionMocks.actions) as never,
}));
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useNowMinute", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("../state/entities", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../localApi", { spy: true });

it("keeps custom thread shortcuts working after the composer takes focus", async () => {
  const first = threadWithHistory("thread-a", 1);
  const second = threadWithHistory("thread-b", 1);
  const third = threadWithHistory("thread-c", 1);
  const threads = [first, second, third];
  using _environment = installFakeEnvironment(threads);
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const path = (id: string) => `/${ENVIRONMENT_ID}/${id}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [path(first.id)] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const composer = page.getByTestId("composer-editor");
  await userEvent.click(composer);
  await userEvent.keyboard("{Control>}e{/Control}");
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(path(second.id)));
  await userEvent.click(composer);
  await userEvent.keyboard("{Control>}e{/Control}");
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(path(third.id)));
  await userEvent.click(composer);
  await userEvent.keyboard("{Control>}q{/Control}");
  await vi.waitFor(() => expect(router.history.location.pathname).toBe(path(second.id)));

  const input = document.createElement("input");
  document.body.append(input);
  using _input = { [Symbol.dispose]: () => input.remove() };
  for (const attribute of ["data-keybinding-capture", "data-terminal-owner"]) {
    input.setAttribute(attribute, attribute === "data-terminal-owner" ? "drawer" : "");
    input.focus();
    await userEvent.keyboard("{Control>}e{/Control}");
    expect(router.history.location.pathname).toBe(path(second.id));
    input.removeAttribute(attribute);
  }

  // A focused widget that claims a thread jump (the SSH host suggestions) keeps it.
  input.addEventListener("keydown", (event) => event.stopPropagation());
  input.focus();
  await userEvent.keyboard("{Meta>}1{/Meta}");
  expect(router.history.location.pathname).toBe(path(second.id));
});

describe("sidebar triage optimistic actions", () => {
  it("dispatches pin, settle, snooze, and archive and reports failed rollbacks", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, confirmThreadArchive: true });
    const activeProject: Project = {
      id: ProjectId.make("active"),
      environmentId: EnvironmentId.make("local"),
      title: "active",
      workspaceRoot: "/projects/active",
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      scripts: [],
    };
    const thread = makeThreadFixture({
      environmentId: activeProject.environmentId,
      id: ThreadId.make("triage-thread"),
      projectId: activeProject.id,
      title: "Triage thread",
    });
    const routeThreadRef: ScopedThreadRef = scopeThreadRef(thread.environmentId, thread.id);
    const threadKey = scopedThreadKey(routeThreadRef);
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    } as never);
    const previousConfigs = vi.mocked(useServerConfigs).getMockImplementation();
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [thread.environmentId, { keybindings: [], environment: { capabilities: {} } } as never],
      ]),
    );
    stack.defer(() => {
      if (previousConfigs) vi.mocked(useServerConfigs).mockImplementation(previousConfigs);
      else vi.mocked(useServerConfigs).mockReset();
    });
    const previousReadScope = vi.mocked(readEnvironmentScope).getMockImplementation();
    const previousReadDenied = vi.mocked(readEnvironmentScopeDenied).getMockImplementation();
    vi.mocked(readEnvironmentScope).mockReturnValue(true);
    vi.mocked(readEnvironmentScopeDenied).mockReturnValue(false);
    stack.defer(() => {
      if (previousReadScope) vi.mocked(readEnvironmentScope).mockImplementation(previousReadScope);
      else vi.mocked(readEnvironmentScope).mockReset();
      if (previousReadDenied)
        vi.mocked(readEnvironmentScopeDenied).mockImplementation(previousReadDenied);
      else vi.mocked(readEnvironmentScopeDenied).mockReset();
    });
    const previousLocalApi = vi.mocked(readLocalApi).getMockImplementation();
    let nextAction: string | null = null;
    vi.mocked(readLocalApi).mockReturnValue({
      contextMenu: { show: async () => nextAction },
      dialogs: { confirm: async () => true },
    } as never);
    stack.defer(() => {
      if (previousLocalApi) vi.mocked(readLocalApi).mockImplementation(previousLocalApi);
      else vi.mocked(readLocalApi).mockReset();
    });
    const toastAdd = vi.spyOn(toastManager, "add").mockReturnValue("toast" as never);
    stack.defer(() => toastAdd.mockRestore());
    stack.defer(() => {
      actionMocks.pinThread.mockReset();
      actionMocks.settleThread.mockReset();
      actionMocks.snoozeThread.mockReset();
      actionMocks.archiveThread.mockReset();
    });
    actionMocks.pinThread.mockResolvedValue(AsyncResult.success(undefined) as never);
    actionMocks.settleThread.mockResolvedValue(
      AsyncResult.failure(Cause.fail(new Error("Offline settle failed."))) as never,
    );
    actionMocks.snoozeThread.mockResolvedValue(
      AsyncResult.failure(Cause.fail(new Error("Offline snooze failed."))) as never,
    );
    actionMocks.archiveThread.mockResolvedValue(
      AsyncResult.failure(Cause.fail(new Error("Archive failed."))) as never,
    );

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/triage-thread" },
    );
    await expect.element(page.getByText("Triage thread").first()).toBeInTheDocument();
    const openMenu = async (action: string) => {
      nextAction = action;
      const row = screen.container.querySelector<HTMLElement>(`[data-sidebar-row="${threadKey}"]`)!;
      expect(row).not.toBeNull();
      await act(() => {
        row.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 10,
            clientY: 10,
          }),
        );
      });
    };

    await openMenu("pin");
    await vi.waitFor(() => expect(actionMocks.pinThread).toHaveBeenCalledWith(routeThreadRef));

    await openMenu("settle");
    await vi.waitFor(() => expect(actionMocks.settleThread).toHaveBeenCalledWith(routeThreadRef));
    await vi.waitFor(() =>
      expect(toastAdd).toHaveBeenCalledWith(
        expect.objectContaining({ type: "error", title: "Failed to settle thread" }),
      ),
    );

    const snoozePreset = resolveSnoozePresets(new Date(0), "locale", thread.environmentId)[0]!;
    await openMenu(`snooze:${snoozePreset.id}`);
    await vi.waitFor(() =>
      expect(actionMocks.snoozeThread).toHaveBeenCalledWith(routeThreadRef, expect.any(String)),
    );
    await vi.waitFor(() =>
      expect(toastAdd).toHaveBeenCalledWith(
        expect.objectContaining({ type: "error", title: "Failed to snooze thread" }),
      ),
    );

    await openMenu("archive");
    await vi.waitFor(() =>
      expect(actionMocks.archiveThread).toHaveBeenCalledWith(routeThreadRef, expect.any(Object)),
    );
    await vi.waitFor(() =>
      expect(toastAdd).toHaveBeenCalledWith(
        expect.objectContaining({ type: "error", title: "Failed to archive thread" }),
      ),
    );
  });
});
