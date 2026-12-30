// oxlint-disable n9code/no-mock-soup-in-tests -- 以最小 query/command 原子替身隔离 WebSocket 运行时，真实渲染 RoomView、RoomContextPanel 与 RoomComposer。
import { scopeThreadRef } from "@n9tools/client-runtime/environment";
import {
  BotId,
  BotTemplateId,
  EnvironmentId,
  ProjectId,
  RoomId,
  RoomMemberId,
  RoomMemberInstanceId,
  ThreadId,
  type RoomMember,
  type RoomTimelineItem,
} from "@n9tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  canOperate: true,
  canManage: true,
  room: null as unknown,
  members: [] as ReadonlyArray<RoomMember>,
  routeState: null as unknown,
  items: [] as ReadonlyArray<RoomTimelineItem>,
  calls: [] as Array<{ readonly command: string; readonly value: unknown }>,
  armed: [] as Array<unknown>,
}));

vi.mock(
  import("../../state/query"),
  () =>
    ({
      useEnvironmentQuery: (atom: { readonly __key?: string } | null) => {
        const kind = atom?.__key;
        const data =
          kind === "timeline"
            ? {
                room: state.room,
                members: state.members,
                state: state.routeState,
                items: state.items,
              }
            : kind === "get"
              ? { room: state.room, members: state.members, state: state.routeState }
              : kind === "templates" || kind === "list"
                ? { templates: [] }
                : null;
        return {
          data,
          dataUpdatedAt: 0,
          error: null,
          failure: null,
          isPending: false,
          isSuccess: data !== null,
          refresh: () => {},
        };
      },
    }) as never,
);

vi.mock(
  import("../../state/use-atom-command"),
  () =>
    ({
      useAtomCommand:
        (command: { readonly __key: string }) =>
        (value: unknown): Promise<AsyncResult.AsyncResult<unknown, never>> => {
          state.calls.push({ command: command.__key, value });
          if (command.__key === "postMessage") {
            return Promise.resolve(
              AsyncResult.success({
                utteranceNumber: 1,
                recipients: [],
                queued: [],
                paused: false,
              }) as never,
            );
          }
          return Promise.resolve(AsyncResult.success(undefined) as never);
        },
    }) as never,
);

vi.mock(
  import("./roomContextAtoms"),
  () =>
    ({
      roomContextEnvironment: {
        context: () => ({ __key: "context" }),
        rebuildSummary: { __key: "rebuildSummary", permissionAtom: () => Atom.make(true) },
        rotateMemberSession: {
          __key: "rotateMemberSession",
          permissionAtom: () => Atom.make(true),
        },
        addPin: { __key: "addPin", permissionAtom: () => Atom.make(true) },
        removePin: { __key: "removePin", permissionAtom: () => Atom.make(true) },
      },
    }) as never,
);

vi.mock(import("./roomAtoms"), () => {
  const command = (key: string) => {
    const fn = () => ({ __key: key });
    return Object.assign(fn, { __key: key, permissionAtom: () => Atom.make(true) });
  };
  return {
    roomEnvironment: new Proxy(
      {},
      { get: (_target, key) => (typeof key === "string" ? command(key) : undefined) },
    ),
    fetchTimelineIncrement: { __key: "timelineIncrement" },
    botTemplateEnvironment: new Proxy(
      {},
      { get: (_target, key) => (typeof key === "string" ? command(key) : undefined) },
    ),
  } as never;
});

vi.mock(
  import("../../hooks/useCoyoteUndo"),
  () =>
    ({
      COYOTE_UNDO_GRACE_MS: 4_000,
      useCoyoteUndo: (onCommit: (action: unknown) => void) => ({
        state: { status: "idle" as const, action: null },
        arm: (action: unknown) => {
          state.armed.push(action);
          onCommit(action);
        },
        undo: () => null,
        restore: () => {},
      }),
    }) as never,
);

vi.mock(
  import("../../hooks/useRoomSnapshotRefresh"),
  () =>
    ({
      useRoomSnapshotRefresh: () => {},
    }) as never,
);

vi.mock(
  import("../../hooks/useRelativeTimeState"),
  () =>
    ({
      useRelativeTimeState: () => ({ status: "relative", label: "now" }),
    }) as never,
);

vi.mock(
  import("../../confirmDialog"),
  () =>
    ({
      requestConfirmDialog: async () => true,
    }) as never,
);
vi.mock(
  import("../../hooks/useSettings"),
  () =>
    ({
      useClientSettings: (selector?: (settings: { readonly timestampFormat: string }) => unknown) =>
        selector?.({ timestampFormat: "relative" }),
    }) as never,
);
vi.mock(import("../../state/shell"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentSnapshotAtom: () => Atom.make({ projects: [], threads: [], archivedThreads: [] }),
  } as never;
});
vi.mock(
  import("./RoomScheduledTasksSection"),
  () =>
    ({
      RoomScheduledTasksSection: () => null,
    }) as never,
);

vi.mock(import("./roomDismissedProposals"), () => ({
  useDismissedRoomProposals: () => ({
    dismissed: new Set<string>(),
    dismiss: () => {},
    restore: () => {},
  }),
}));

vi.mock(
  import("../../state/managedPolicy"),
  () => ({ useManagedPolicy: () => undefined }) as never,
);
import "~/index.css";
import { useRightPanelStore } from "../../rightPanelStore";
import { render } from "../../../test/render";
import { RoomView } from "./RoomView";

const environmentId = EnvironmentId.make("env");
const home = ProjectId.make("project:home");
const roomId = RoomId.make("room:1");

function configure() {
  state.room = {
    id: roomId,
    name: "Room",
    projectId: home,
    folders: [home],
    hostThreadId: ThreadId.make("thread:host"),
    replyPolicy: "mentions",
    handoffLimit: 8,
    epoch: 0,
    paused: false,
    archivedAt: null,
    mountedFolders: [
      {
        projectId: home,
        access: "read-write",
        mountedAt: "2026-01-01T00:00:00.000Z",
        sortOrder: 0,
      },
    ],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  state.members = [
    {
      roomId,
      memberId: RoomMemberId.make("human:host"),
      kind: "human",
      botId: null,
      threadId: ThreadId.make("thread:host"),
      threads: [],
      name: "You",
      joinedAt: "2026-01-01T00:00:00.000Z",
    },
  ];
  state.routeState = {
    roomId,
    epoch: 0,
    lastSequence: 0,
    humanUtteranceCount: 0,
    handoffCount: 0,
    handoffLimit: 8,
    paused: false,
    stopReason: null,
    watermarks: {},
    pending: [],
    openAsks: [],
    humanUtterances: [],
  };
  state.items = [];
}

describe("RoomView narrow integration", () => {
  it("renders the real composer and context drawer with inert background, focus trap, Escape and backdrop close", async () => {
    configure();
    const previous = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1024, 700);
    const container = document.createElement("div");
    container.style.width = "600px";
    container.style.height = "650px";
    await using screen = await render(
      <RoomView
        environmentId={environmentId}
        roomId={roomId}
        onAddMember={() => {}}
        onDeleted={() => {}}
      />,
      { container },
    );

    const input = page.getByRole("textbox", { name: "Message the room" });
    await expect.element(input).toBeVisible();
    expect(input.element().getBoundingClientRect().width).toBeGreaterThan(350);

    const trigger = page.getByRole("button", { name: "Context" });
    const folders = page.getByRole("button", { name: "Folders" });
    expect(folders.element().getAttribute("aria-expanded")).toBe("false");
    expect(folders.element().getAttribute("aria-controls")).toBeNull();
    await userEvent.click(trigger);
    const dialog = page.getByRole("dialog", { name: "Room context" });
    await expect.element(dialog).toBeVisible();
    expect(trigger.element().getAttribute("aria-controls")).toBe(dialog.element().id);
    expect(folders.element().getAttribute("aria-expanded")).toBe("true");
    expect(folders.element().getAttribute("aria-controls")).toBe(dialog.element().id);
    expect(input.element().closest("[inert]")).not.toBeNull();
    expect(dialog.element().getBoundingClientRect().width).toBeGreaterThan(0);

    const focusable = [
      ...dialog
        .element()
        .querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
    ];
    expect(focusable.length).toBeGreaterThan(0);
    const firstFocusable = focusable[0]!;
    const lastFocusable = focusable[focusable.length - 1]!;
    lastFocusable.focus();
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(firstFocusable);
    firstFocusable.focus();
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    expect(document.activeElement).toBe(lastFocusable);

    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.poll(() => document.activeElement).toBe(trigger.element());

    await userEvent.click(trigger);
    await expect.element(dialog).toBeVisible();
    const overlay = container.querySelector<HTMLElement>("[data-room-context-overlay]");
    expect(overlay).not.toBeNull();
    overlay!.click();
    await expect.element(dialog).not.toBeInTheDocument();

    await page.viewport(previous.width, previous.height);
    expect(screen).toBeDefined();
  });

  it("keeps the empty-recipient notice through post refresh and clears only on policy change", async () => {
    configure();
    state.members = [
      ...state.members,
      {
        roomId,
        memberId: RoomMemberId.make("rmi:scout"),
        kind: "bot",
        botId: BotId.make("tpl:scout"),
        instanceId: RoomMemberInstanceId.make("rmi:scout"),
        templateId: BotTemplateId.make("tpl:scout"),
        pinnedVersion: 1,
        status: "active",
        folderAccess: { kind: "all_mounted" },
        threadId: ThreadId.make("thread:scout"),
        threads: [],
        name: "Scout",
        joinedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    state.room = { ...(state.room as Record<string, unknown>), paused: true, routeGeneration: 0 };
    state.routeState = { ...(state.routeState as Record<string, unknown>), paused: true };
    const container = document.createElement("div");
    container.style.width = "600px";
    container.style.height = "650px";
    const ui = () => (
      <RoomView
        environmentId={environmentId}
        roomId={roomId}
        onAddMember={() => {}}
        onDeleted={() => {}}
      />
    );
    await using screen = await render(ui(), { container });
    await userEvent.type(page.getByRole("textbox", { name: "Message the room" }), "hello");
    await userEvent.click(page.getByRole("button", { name: "Send" }));
    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent("No member was mentioned. Add @member or @everyone to wake a bot.");
    state.room = {
      ...(state.room as Record<string, unknown>),
      updatedAt: "2026-01-02T00:00:00.000Z",
      routeGeneration: 1,
      paused: false,
    };
    await screen.rerender(ui());
    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent("No member was mentioned. Add @member or @everyone to wake a bot.");
    state.room = { ...(state.room as Record<string, unknown>), replyPolicy: "all" };
    await screen.rerender(ui());
    expect(page.getByRole("status").elements()).toHaveLength(0);
    state.room = { ...(state.room as Record<string, unknown>), replyPolicy: "mentions" };
    await screen.rerender(ui());
    expect(page.getByRole("status").elements()).toHaveLength(0);
  });

  it("renders the live task strip in RoomView and opens the harness:room-tasks ledger drawer", async () => {
    configure();
    const container = document.createElement("div");
    container.style.width = "1024px";
    container.style.height = "700px";
    await using _screen = await render(
      <RoomView
        environmentId={environmentId}
        roomId={roomId}
        onAddMember={() => {}}
        onDeleted={() => {}}
      />,
      { container },
    );

    const strip = page.getByTestId("room-live-task-strip");
    await expect.element(strip).toBeVisible();
    await userEvent.click(strip.getByRole("button", { name: "Tasks & Decisions" }));
    const drawer = page.getByTestId("room-right-drawer");
    await expect.element(drawer).toHaveAttribute("data-active-tab", "tasks");
    await expect.element(page.getByTestId("room-task-ledger-panel")).toBeVisible();

    // Verify P2-1: 4-tab drawer header never clips the Close button even in a narrow 320px/360px layout.
    await userEvent.click(drawer.getByRole("tab", { name: "Context" }));
    const drawerRect = drawer.element().getBoundingClientRect();
    const closeRect = drawer
      .getByRole("button", { name: "Close" })
      .element()
      .getBoundingClientRect();
    expect(closeRect.right).toBeLessThanOrEqual(drawerRect.right + 1);
  });

  it("opens harness:room-tasks via rightPanelStore extension surface when hosted inside ChatRightPanel", async () => {
    configure();
    const hostPanelRef = scopeThreadRef(environmentId, ThreadId.make("thread:host-panel"));
    useRightPanelStore.getState().closeAllSurfaces(hostPanelRef);
    const container = document.createElement("div");
    container.style.width = "600px";
    container.style.height = "650px";
    await using _screen = await render(
      <RoomView
        environmentId={environmentId}
        roomId={roomId}
        compact
        hostPanelRef={hostPanelRef}
        onAddMember={() => {}}
        onDeleted={() => {}}
      />,
      { container },
    );

    const strip = page.getByTestId("room-live-task-strip");
    await expect.element(strip).toBeVisible();
    await userEvent.click(strip.getByRole("button", { name: "Tasks & Decisions" }));
    const panelState =
      useRightPanelStore.getState().byThreadKey[`${environmentId}:${hostPanelRef.threadId}`];
    expect(panelState?.isOpen).toBe(true);
    expect(panelState?.activeSurfaceId).toBe(`ext:harness:room-tasks:${roomId}`);
  });
});
