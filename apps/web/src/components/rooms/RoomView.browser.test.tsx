// oxlint-disable n9code/no-mock-soup-in-tests -- 本切片要求验证组件在最小 query/command 原子替身下的布局、载荷与门控，隔离 WebSocket 运行时。
// 职责：验证 RoomView 的操作/管理权限门控、成员移除命令与待建线程占位链接。
// 边界：以最小 query/command 替身隔离 WebSocket 运行时。
import {
  BotId,
  BotTemplateId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RoomId,
  RoomMemberId,
  RoomMemberInstanceId,
  ThreadId,
  type RoomMember,
  type RoomSummary,
  type RoomTimelineItem,
} from "@n9tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

vi.mock(import("../../hooks/useCoyoteUndo"), async (original) => {
  const actual = await original<typeof import("../../hooks/useCoyoteUndo")>();
  return {
    ...actual,
    useCoyoteUndo: (onCommit: (action: unknown) => void, graceMs?: number) => {
      if (state.useRealCoyote) return actual.useCoyoteUndo(onCommit, graceMs);
      return {
        state: { status: "idle" as const, action: null, remainingMs: 0 },
        arm: (action: unknown) => {
          state.armed.push(action);
          onCommit(action);
        },
        undo: () => null,
        restore: () => {},
      };
    },
  } as never;
});

const state = vi.hoisted(() => ({
  canOperate: false,
  canManage: false,
  useRealCoyote: false,
  calls: [] as Array<{ readonly command: string; readonly value: unknown }>,
  armed: [] as Array<unknown>,
  room: null as unknown,
  members: [] as ReadonlyArray<RoomMember>,
  routeState: null as unknown,
  items: [] as ReadonlyArray<RoomTimelineItem>,
  templates: [] as ReadonlyArray<unknown>,
  scheduledTasks: [] as ReadonlyArray<unknown>,
  confirmMessages: [] as Array<string>,
  error: null as string | null,
}));

vi.mock(import("../../state/shell"), async (original) => {
  const actual = await original<typeof import("../../state/shell")>();
  return {
    ...actual,
    environmentSnapshotAtom: () =>
      Atom.make({
        projects: [
          { id: ProjectId.make("project:home"), title: "Home", workspaceRoot: "/workspace/home" },
        ],
        threads: [],
        archivedThreads: [],
      }),
  } as never;
});

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original<typeof import("../../state/server")>();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      scheduledTasksLive: () => ({ __key: "scheduled-tasks" }),
    },
  } as never;
});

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
              : kind === "templates"
                ? { templates: state.templates }
                : kind === "scheduled-tasks"
                  ? { tasks: state.scheduledTasks, timeZone: "UTC" }
                  : null;
        return {
          data,
          dataUpdatedAt: 0,
          error: state.error,
          failure: null,
          isPending: false,
          isSuccess: data !== null,
          refresh: () => {},
        };
      },
    }) as never,
);

vi.mock(import("../../hooks/useSettings"), async (original) => {
  const actual = await original<typeof import("../../hooks/useSettings")>();
  return {
    ...actual,
    useClientSettings: (selector?: (settings: { readonly timestampFormat: string }) => unknown) =>
      selector?.({ timestampFormat: "relative" }),
  } as never;
});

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
      requestConfirmDialog: async (message: string) => {
        state.confirmMessages.push(message);
        return true;
      },
    }) as never,
);

vi.mock(
  import("./roomDismissedProposals"),
  () =>
    ({
      useDismissedRoomProposals: () => ({
        dismissed: new Set<string>(),
        dismiss: () => {},
        restore: () => {},
      }),
    }) as never,
);

vi.mock(
  import("./RoomContextPanel"),
  () =>
    ({
      RoomContextPanel: (props: { readonly canEdit?: boolean; readonly compact?: boolean }) => (
        <div
          data-testid="room-context-panel"
          data-can-edit={String(props.canEdit)}
          data-compact={String(props.compact === true)}
          className={
            props.compact === true ? "w-80 max-w-full min-w-0 shrink-0" : "w-80 min-w-64 shrink-0"
          }
        />
      ),
    }) as never,
);

vi.mock(
  import("./MemberSessionView"),
  () =>
    ({
      MemberSessionView: (props: {
        readonly memberId: string;
        readonly threadId?: string | null | undefined;
        readonly onClose?: (() => void) | undefined;
      }) => (
        <div
          data-testid="drawer-member-session"
          data-member={props.memberId}
          data-thread={props.threadId ?? ""}
        >
          <button type="button" onClick={props.onClose}>
            Close drawer mock
          </button>
        </div>
      ),
    }) as never,
);

vi.mock(
  import("./RoomComposer"),
  () =>
    ({
      RoomComposer: (props: { readonly canPost?: boolean; readonly legacy?: boolean }) => (
        <div
          data-testid="room-composer"
          data-can-post={String(props.canPost)}
          data-legacy={String(props.legacy === true)}
        />
      ),
    }) as never,
);

vi.mock(
  import("../../state/managedPolicy"),
  () => ({ useManagedPolicy: () => undefined }) as never,
);
vi.mock(
  import("./roomAtoms"),
  () =>
    ({
      roomEnvironment: {
        get: () => ({ __key: "get" }),
        instantiateMember: { permissionAtom: () => Atom.make(state.canManage) },
        timeline: () => ({ __key: "timeline" }),
        stop: { __key: "stop" },
        resume: { __key: "resume" },
        archive: { __key: "archive", permissionAtom: () => Atom.make(state.canManage) },
        unarchive: { __key: "unarchive", permissionAtom: () => Atom.make(state.canManage) },
        delete: { __key: "delete", permissionAtom: () => Atom.make(state.canManage) },
        acceptPending: { __key: "acceptPending" },
        updateOrchestration: {
          __key: "updateOrchestration",
          permissionAtom: () => Atom.make(state.canManage),
        },
        postMessage: { permissionAtom: () => Atom.make(state.canOperate) },
        removeMemberInstance: {
          __key: "removeMemberInstance",
          permissionAtom: () => Atom.make(state.canManage),
        },
        list: () => ({ __key: "list" }),
      },
      botTemplateEnvironment: {
        list: () => ({ __key: "templates" }),
      },
      fetchTimelineIncrement: { __key: "timelineIncrement" },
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
          return Promise.resolve(AsyncResult.success(undefined));
        },
    }) as never,
);

import "~/index.css";
import { render, stubGlobal } from "../../../test/render";
import { RoomView } from "./RoomView";

const environmentId = EnvironmentId.make("env");
const home = ProjectId.make("project:home");
const roomId = RoomId.make("room:1");

function makeMember(threadId: string, overrides: Partial<RoomMember> = {}): RoomMember {
  return {
    roomId,
    memberId: RoomMemberId.make("rmi:red"),
    kind: "bot",
    botId: BotId.make("tpl:reviewer"),
    instanceId: RoomMemberInstanceId.make("rmi:red"),
    templateId: BotTemplateId.make("tpl:reviewer"),
    pinnedVersion: 1,
    status: "active",
    folderAccess: { kind: "all_mounted" },
    threadId: ThreadId.make(threadId),
    threads: [],
    name: "red",
    joinedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  } as RoomMember;
}

function makeSummary(archivedAt: string | null = null): RoomSummary {
  return {
    room: {
      id: roomId,
      name: "Room",
      projectId: home,
      folders: [home],
      hostThreadId: ThreadId.make("thread:host"),
      replyPolicy: "mentions",
      handoffLimit: 8,
      epoch: 0,
      paused: false,
      archivedAt,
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
    },
    members: [],
    state: {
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
    },
  } as unknown as RoomSummary;
}

function configure(
  summary: RoomSummary,
  members: ReadonlyArray<RoomMember>,
  items: ReadonlyArray<RoomTimelineItem> = [],
) {
  state.room = summary.room;
  state.members = members;
  state.routeState = summary.state;
  state.items = items;
  state.error = null;
}

function makeMessage(threadId: string, text = "hello"): RoomTimelineItem {
  return {
    type: "message",
    order: 1,
    eventSequence: 1,
    messageId: MessageId.make("message:1"),
    threadId: ThreadId.make(threadId),
    role: "assistant",
    author: {
      kind: "bot",
      instanceId: RoomMemberInstanceId.make("rmi:red"),
      templateId: BotTemplateId.make("tpl:reviewer"),
      name: "red",
    },
    text,
    createdAt: "2026-01-01T00:00:00.000Z",
  } as unknown as RoomTimelineItem;
}

describe("RoomView permissions", () => {
  it("keeps provider actions enabled for a manager without orchestration:operate", async () => {
    state.canOperate = false;
    state.canManage = true;
    state.calls = [];
    state.armed = [];
    configure(makeSummary(), [makeMember("thread:red")]);
    await using screen = await render(
      <RoomView
        environmentId={environmentId}
        roomId={roomId}
        onAddMember={() => {}}
        onDeleted={() => {}}
        compact
      />,
    );
    expect(screen).toBeDefined();
    await expect.element(page.getByRole("button", { name: "Add member" })).toBeEnabled();
    await expect.element(page.getByRole("button", { name: "More room actions" })).toBeEnabled();
    await expect.element(page.getByRole("button", { name: "Stop" })).toBeDisabled();
    const removeButton = page.getByRole("button", { name: "Remove member" });
    await expect.element(removeButton).toBeEnabled();
    await userEvent.click(removeButton);
    await expect
      .poll(() => state.calls.find((call) => call.command === "removeMemberInstance")?.value)
      .toEqual({
        environmentId,
        input: { roomId, instanceId: "rmi:red" },
      });
    await userEvent.click(page.getByRole("button", { name: "Context" }));
    await expect
      .element(page.getByTestId("room-context-panel"))
      .toHaveAttribute("data-can-edit", "true");
  });

  it("disables provider actions for an operator without providers:manage", async () => {
    state.canOperate = true;
    state.canManage = false;
    state.calls = [];
    state.armed = [];
    configure(makeSummary(), [makeMember("thread:red")]);
    await using screen = await render(
      <RoomView
        environmentId={environmentId}
        roomId={roomId}
        onAddMember={() => {}}
        onDeleted={() => {}}
      />,
    );
    expect(screen).toBeDefined();
    await expect.element(page.getByRole("button", { name: "Add member" })).toBeDisabled();
    await expect.element(page.getByRole("button", { name: "More room actions" })).toBeDisabled();
    await expect.element(page.getByRole("button", { name: "Stop" })).toBeEnabled();
    expect(page.getByRole("button", { name: "Remove member" }).elements()).toHaveLength(0);
    expect(page.getByTestId("room-composer")).toHaveAttribute("data-can-post", "true");
  });

  it("keeps restore and delete available for an archived room", async () => {
    state.canOperate = false;
    state.canManage = true;
    state.calls = [];
    configure(makeSummary("2026-01-02T00:00:00.000Z"), [makeMember("thread:red")]);
    await using screen = await render(
      <RoomView
        environmentId={environmentId}
        roomId={roomId}
        onAddMember={() => {}}
        onDeleted={() => {}}
      />,
    );
    expect(screen).toBeDefined();
    await expect.element(page.getByRole("button", { name: "Restore" })).toBeEnabled();
    await expect.element(page.getByRole("button", { name: "Delete" })).toBeEnabled();
    await userEvent.click(page.getByRole("button", { name: "Context" }));
    await expect
      .element(page.getByTestId("room-context-panel"))
      .toHaveAttribute("data-can-edit", "false");
  });

  it("never renders pending placeholder thread links as navigable", async () => {
    state.canOperate = true;
    state.canManage = true;
    configure(
      makeSummary(),
      [
        makeMember("pending:rmi:red", {
          instanceId: RoomMemberInstanceId.make("rmi:red"),
          threads: [{ projectId: home, threadId: ThreadId.make("pending:rmi:red") }],
        }),
      ],
      [makeMessage("pending:rmi:red")],
    );
    await using screen = await render(
      <RoomView
        environmentId={environmentId}
        roomId={roomId}
        onAddMember={() => {}}
        onDeleted={() => {}}
        compact
      />,
    );
    expect(screen).toBeDefined();
    await expect.element(page.getByText("hello")).toBeVisible();
    expect(page.getByRole("button", { name: "Open member thread" }).elements()).toHaveLength(0);
    expect(page.getByRole("button", { name: "Open thread" }).elements()).toHaveLength(0);
  });

  it("opens the right-side member session drawer in place without navigating away", async () => {
    state.canOperate = true;
    state.canManage = true;
    configure(makeSummary(), [makeMember("thread:red")], [makeMessage("thread:red")]);
    await using screen = await render(
      <RoomView
        environmentId={environmentId}
        roomId={roomId}
        onAddMember={() => {}}
        onDeleted={() => {}}
      />,
    );
    expect(screen).toBeDefined();
    expect(page.getByRole("button", { name: "Open member thread" }).elements()).not.toHaveLength(0);
    const sessionButton = page.getByRole("button", { name: "Session" });
    expect(sessionButton.elements()).not.toHaveLength(0);
    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
    await userEvent.click(sessionButton);
    await expect.element(page.getByTestId("room-member-session-drawer")).toBeVisible();
    await expect
      .element(page.getByTestId("drawer-member-session"))
      .toHaveAttribute("data-member", "rmi:red");
    await expect
      .element(page.getByTestId("drawer-member-session"))
      .toHaveAttribute("data-thread", "thread:red");
    expect(navigate).not.toHaveBeenCalled();
    await userEvent.keyboard("{Escape}");
    expect(page.getByTestId("room-member-session-drawer").elements()).toHaveLength(0);
  });

  it("renders WeChat-style left/right bubbles, @mention badges, collapsible run trace, and always-visible active roster strip", async () => {
    state.canOperate = true;
    state.canManage = true;
    const humanMessage = {
      type: "message",
      order: 1,
      eventSequence: 1,
      messageId: MessageId.make("message:human-1"),
      threadId: ThreadId.make("thread:host"),
      role: "user",
      author: { kind: "human", name: "You" },
      text: "Hey @red please check `RoomView.tsx`",
      createdAt: "2026-06-01T10:00:00.000Z",
    } as RoomTimelineItem;
    const botReply = {
      ...makeMessage("thread:red", "Checked **RoomView** and notified @everyone."),
      order: 2,
      eventSequence: 2,
      messageId: MessageId.make("message:bot-1"),
      createdAt: "2026-06-01T10:01:00.000Z",
      runSummary: {
        runId: "run:1",
        durationMs: 6_000,
        toolCallCount: 2,
        thinkingDurationMs: 2_000,
        modifiedFiles: ["apps/web/src/components/rooms/RoomView.tsx"],
      },
    } as RoomTimelineItem;
    configure(makeSummary(), [makeMember("thread:red")], [humanMessage, botReply]);
    await using screen = await render(
      <RoomView
        environmentId={environmentId}
        roomId={roomId}
        onAddMember={() => {}}
        onDeleted={() => {}}
      />,
    );
    expect(screen.container.querySelector('ul[aria-label="Room members"]')).not.toBeNull();
    expect(
      screen.container
        .querySelector('[data-room-message-id="message:human-1"]')
        ?.getAttribute("data-message-side"),
    ).toBe("right");
    expect(
      screen.container
        .querySelector('[data-room-message-id="message:bot-1"]')
        ?.getAttribute("data-message-side"),
    ).toBe("left");
    expect(screen.container.querySelector('[data-room-mention="red"]')).not.toBeNull();
    expect(screen.container.querySelector('[data-room-mention="everyone"]')).not.toBeNull();
    await expect.element(page.getByTestId("room-run-trace")).toBeVisible();
    expect(page.getByTestId("room-run-trace").element().textContent).toContain("Thought for 2s");
    expect(page.getByTestId("room-run-trace").element().textContent).toContain("2 tool calls");
    expect(page.getByTestId("room-run-trace").element().textContent).toContain("1 file modified");
  });

  it("reads router metadata from roomOrchestration", async () => {
    const base = makeSummary();
    const summary = {
      ...base,
      room: {
        ...base.room,
        replyPolicy: "all",
        orchestration: { mode: "router", replyPolicy: "mentions", handoffLimit: 8 },
      },
    } as RoomSummary;
    configure(summary, [makeMember("thread:red")]);
    await using screen = await render(
      <RoomView
        environmentId={environmentId}
        roomId={roomId}
        onAddMember={() => {}}
        onDeleted={() => {}}
      />,
    );
    expect(screen).toBeDefined();
    await expect.element(page.getByText(/Only @-mentioned bots reply/)).toBeVisible();
    expect(page.getByText(/Every bot member replies/).elements()).toHaveLength(0);
  });

  it("hides update available for Bot members sourced from a Bot entity", async () => {
    state.canOperate = true;
    state.canManage = true;
    state.templates = [
      { templateId: BotTemplateId.make("tpl:reviewer"), headVersion: 2, status: "active" },
    ];
    configure(makeSummary(), [
      makeMember("thread:scout", {
        memberId: RoomMemberId.make("rmi:scout"),
        botId: BotId.make("bot:scout"),
        sourceBotId: BotId.make("bot:scout"),
        name: "scout",
      }),
      makeMember("thread:plain", {
        memberId: RoomMemberId.make("rmi:plain"),
        botId: BotId.make("tpl:reviewer"),
        sourceBotId: null,
        name: "plain",
      }),
    ]);
    await using screen = await render(
      <RoomView
        environmentId={environmentId}
        roomId={roomId}
        onAddMember={() => {}}
        onDeleted={() => {}}
        compact
      />,
    );
    expect(screen).toBeDefined();
    const items = [...screen.container.querySelectorAll("li")];
    const scoutItem = items.find((item) => item.textContent?.includes("scout"));
    const plainItem = items.find((item) => item.textContent?.includes("plain"));
    expect(scoutItem?.textContent).not.toContain("Update available");
    expect(plainItem?.textContent).toContain("Update available");
    state.templates = [];
  });

  it("never renders synthetic room host threads as navigable", async () => {
    state.canOperate = true;
    state.canManage = true;
    const synthetic = ThreadId.make(`room-host:${roomId}`);
    const base = makeSummary();
    const zeroSummary = {
      ...base,
      room: {
        ...base.room,
        hostThreadId: synthetic,
        hasHostThread: false,
        isZeroFolder: true,
        folders: [],
        mountedFolders: [],
        projectId: ProjectId.make("__chat__"),
      },
    } as RoomSummary;
    const human = {
      roomId,
      memberId: RoomMemberId.make("human:room"),
      kind: "human",
      botId: null,
      threadId: synthetic,
      threads: [],
      name: "You",
      joinedAt: "2026-01-01T00:00:00.000Z",
    } as RoomMember;
    const humanMessage = {
      type: "message",
      order: 1,
      eventSequence: 1,
      messageId: MessageId.make("message:human"),
      threadId: synthetic,
      role: "user",
      author: { kind: "human", name: "You" },
      text: "zero folder message",
      createdAt: "2026-01-01T00:00:00.000Z",
      openable: false,
    } as RoomTimelineItem;
    configure(zeroSummary, [human], [humanMessage]);
    await using screen = await render(
      <RoomView
        environmentId={environmentId}
        roomId={roomId}
        onAddMember={() => {}}
        onDeleted={() => {}}
      />,
    );
    expect(screen).toBeDefined();
    await expect.element(page.getByText("zero folder message")).toBeVisible();
    expect(page.getByRole("button", { name: "Open thread" }).elements()).toHaveLength(0);
    expect(page.getByRole("button", { name: "Open member thread" }).elements()).toHaveLength(0);
  });

  it("disables legacy room writes and makes the legacy badge open the binding context", async () => {
    state.canOperate = true;
    state.canManage = true;
    const synthetic = ThreadId.make(`room-host:${roomId}`);
    const base = makeSummary();
    const legacySummary = {
      ...base,
      room: {
        ...base.room,
        hostThreadId: synthetic,
        hasHostThread: false,
        isZeroFolder: true,
        folders: [],
        mountedFolders: [],
        projectId: ProjectId.make("__chat__"),
        projectBinding: "legacy",
      },
    } as RoomSummary;
    configure(legacySummary, [makeMember("thread:red")]);
    await using _screen = await render(
      <RoomView
        environmentId={environmentId}
        roomId={roomId}
        onAddMember={() => {}}
        onDeleted={() => {}}
      />,
    );
    expect(page.getByRole("button", { name: "Add member" }).elements()).toHaveLength(0);
    expect(page.getByRole("button", { name: "Remove member" }).elements()).toHaveLength(0);
    await expect
      .element(page.getByTestId("room-composer"))
      .toHaveAttribute("data-can-post", "false");
    await expect.element(page.getByTestId("room-composer")).toHaveAttribute("data-legacy", "true");
    const badge = page.getByRole("button", { name: "Legacy room · bind to a project" });
    await expect.element(badge).toBeVisible();
    expect(page.getByTestId("room-context-panel").elements()).toHaveLength(0);
    await userEvent.click(badge);
    await expect.element(page.getByTestId("room-context-panel")).toBeVisible();
  });

  it("overlays room context at 1024x700 without shrinking the room column", async () => {
    state.canOperate = true;
    state.canManage = true;
    const previous = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1024, 700);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(previous.width, previous.height),
    };
    const base = makeSummary();
    const summary = {
      ...base,
      room: { ...base.room, name: "N9-Test" },
    } as RoomSummary;
    const members = Array.from({ length: 9 }, (_, index) =>
      makeMember(`thread:member-${index}`, {
        memberId: RoomMemberId.make(`rmi:member-${index}`),
        instanceId: RoomMemberInstanceId.make(`rmi:member-${index}`),
        name: `Member ${index} with a longer name`,
      }),
    );
    configure(summary, members);
    const container = document.createElement("div");
    container.style.width = "496px";
    container.style.height = "658px";
    await using screen = await render(
      <RoomView
        environmentId={environmentId}
        roomId={roomId}
        onAddMember={() => {}}
        onDeleted={() => {}}
      />,
      { container },
    );
    expect(screen).toBeDefined();
    const title = page.getByRole("heading", { name: "N9-Test" }).element() as HTMLElement;
    expect(title.scrollWidth).toBeLessThanOrEqual(title.clientWidth + 1);
    expect(title.getBoundingClientRect().width).toBeGreaterThan(40);
    expect(screen.container.querySelector('ul[aria-label="Room members"]')).not.toBeNull();
    const composer = page.getByTestId("room-composer").element();
    const widthBefore = composer.getBoundingClientRect().width;
    expect(widthBefore).toBeGreaterThan(400);
    for (const label of ["Folders", "Context", "Add member", "Stop", "More room actions"]) {
      await expect
        .element(page.getByRole("button", { name: label }))
        .toHaveAttribute("title", label);
    }
    await userEvent.click(page.getByRole("button", { name: "Context" }));
    const panel = page.getByTestId("room-context-panel");
    await expect.element(panel).toBeVisible();
    expect(panel).toHaveAttribute("data-compact", "true");
    expect(panel.element().closest("[data-room-context-overlay]")?.className).toContain("absolute");
    const widthAfter = composer.getBoundingClientRect().width;
    expect(Math.abs(widthAfter - widthBefore)).toBeLessThanOrEqual(1);
    expect(widthAfter).toBeGreaterThan(400);
  });

  it("keeps the room compact at 1132x822 with context overlaid", async () => {
    state.canOperate = true;
    state.canManage = true;
    const previous = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1132, 822);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(previous.width, previous.height),
    };
    const base = makeSummary();
    const summary = {
      ...base,
      room: { ...base.room, name: "N9-Test" },
    } as RoomSummary;
    const members = Array.from({ length: 9 }, (_, index) =>
      makeMember(`thread:member-${index}`, {
        memberId: RoomMemberId.make(`rmi:member-${index}`),
        instanceId: RoomMemberInstanceId.make(`rmi:member-${index}`),
        name: `Member ${index} with a longer name`,
      }),
    );
    configure(summary, members);
    const container = document.createElement("div");
    container.style.width = "604px";
    container.style.height = "780px";
    await using screen = await render(
      <RoomView
        environmentId={environmentId}
        roomId={roomId}
        onAddMember={() => {}}
        onDeleted={() => {}}
      />,
      { container },
    );
    expect(screen).toBeDefined();
    const title = page.getByRole("heading", { name: "N9-Test" }).element() as HTMLElement;
    expect(title.scrollWidth).toBeLessThanOrEqual(title.clientWidth + 1);
    expect(screen.container.querySelector('ul[aria-label="Room members"]')).not.toBeNull();
    const composer = page.getByTestId("room-composer").element();
    const widthBefore = composer.getBoundingClientRect().width;
    await userEvent.click(page.getByRole("button", { name: "Context" }));
    const panel = page.getByTestId("room-context-panel");
    await expect.element(panel).toBeVisible();
    expect(panel).toHaveAttribute("data-compact", "true");
    const widthAfter = composer.getBoundingClientRect().width;
    expect(Math.abs(widthAfter - widthBefore)).toBeLessThanOrEqual(1);
    expect(widthAfter).toBeGreaterThan(500);
  });

  it("keeps room context beside the room at 1440x900", async () => {
    state.canOperate = true;
    state.canManage = true;
    const previous = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1440, 900);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(previous.width, previous.height),
    };
    configure(makeSummary(), [makeMember("thread:red")]);
    await using screen = await render(
      <RoomView
        environmentId={environmentId}
        roomId={roomId}
        onAddMember={() => {}}
        onDeleted={() => {}}
      />,
    );
    expect(screen).toBeDefined();
    const composer = page.getByTestId("room-composer").element();
    const widthBefore = composer.getBoundingClientRect().width;
    await userEvent.click(page.getByRole("button", { name: "Context" }));
    const panel = page.getByTestId("room-context-panel");
    await expect.element(panel).toBeVisible();
    expect(panel).toHaveAttribute("data-compact", "false");
    expect(panel.element().parentElement?.className).not.toContain("absolute");
    const widthAfter = composer.getBoundingClientRect().width;
    expect(widthBefore - widthAfter).toBeGreaterThan(200);
  });

  it("stays compact at 1280 and 1312 with sidebars and keeps titles on icon buttons", async () => {
    state.canOperate = true;
    state.canManage = true;
    configure(makeSummary(), [makeMember("thread:red")]);
    for (const width of [768, 800]) {
      const container = document.createElement("div");
      container.style.width = `${width}px`;
      container.style.height = "700px";
      {
        await using current = await render(
          <RoomView
            environmentId={environmentId}
            roomId={roomId}
            onAddMember={() => {}}
            onDeleted={() => {}}
          />,
          { container },
        );
        const panel = page.getByTestId("room-context-panel");
        await userEvent.click(page.getByRole("button", { name: "Context" }));
        await expect.element(panel).toHaveAttribute("data-compact", "true");
        expect(current.container.querySelector("[data-room-context-overlay]")).not.toBeNull();
      }
    }
  });

  it("keeps context inline at 1440 when the sidebars leave 928px for the room", async () => {
    state.canOperate = true;
    state.canManage = true;
    configure(makeSummary(), [makeMember("thread:red")]);
    const previous = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1440, 900);
    const container = document.createElement("div");
    container.style.width = "928px";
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
    await userEvent.click(page.getByRole("button", { name: "Context" }));
    const panel = page.getByTestId("room-context-panel");
    await expect.element(panel).toHaveAttribute("data-compact", "false");
    expect(panel.element().parentElement?.className).not.toContain("absolute");
    await page.viewport(previous.width, previous.height);
  });

  it("measures a wide room container after a cold query load", async () => {
    state.canOperate = true;
    state.canManage = true;
    state.room = null;
    state.members = [];
    state.routeState = null;
    state.items = [];
    state.error = null;
    const container = document.createElement("div");
    container.style.width = "1000px";
    container.style.height = "700px";
    await using screen = await render(
      <RoomView
        environmentId={environmentId}
        roomId={roomId}
        onAddMember={() => {}}
        onDeleted={() => {}}
      />,
      { container },
    );
    expect(screen).toBeDefined();
    await expect.element(page.getByText("Loading the room…")).toBeVisible();
    configure(makeSummary(), [makeMember("thread:red")]);
    await screen.rerender(
      <RoomView
        environmentId={environmentId}
        roomId={roomId}
        onAddMember={() => {}}
        onDeleted={() => {}}
      />,
    );
    await userEvent.click(page.getByRole("button", { name: "Context" }));
    const panel = page.getByTestId("room-context-panel");
    await expect.element(panel).toBeVisible();
    expect(panel).toHaveAttribute("data-compact", "false");
    expect(panel.element().parentElement?.className).not.toContain("absolute");
  });

  it("re-measures after an error clears and the room mounts again", async () => {
    state.canOperate = true;
    state.canManage = true;
    state.room = null;
    state.members = [];
    state.routeState = null;
    state.items = [];
    state.error = "Room failed to load.";
    const container = document.createElement("div");
    container.style.width = "1000px";
    container.style.height = "700px";
    await using screen = await render(
      <RoomView
        environmentId={environmentId}
        roomId={roomId}
        onAddMember={() => {}}
        onDeleted={() => {}}
      />,
      { container },
    );
    expect(screen).toBeDefined();
    await expect.element(page.getByText("Room failed to load.")).toBeVisible();
    configure(makeSummary(), [makeMember("thread:red")]);
    await screen.rerender(
      <RoomView
        environmentId={environmentId}
        roomId={roomId}
        onAddMember={() => {}}
        onDeleted={() => {}}
      />,
    );
    await userEvent.click(page.getByRole("button", { name: "Context" }));
    const panel = page.getByTestId("room-context-panel");
    await expect.element(panel).toBeVisible();
    expect(panel).toHaveAttribute("data-compact", "false");
    expect(panel.element().parentElement?.className).not.toContain("absolute");
  });

  it("measures synchronously when ResizeObserver is unavailable", async () => {
    using _resizeObserver = stubGlobal("ResizeObserver", undefined);
    state.canOperate = true;
    state.canManage = true;
    state.room = null;
    state.members = [];
    state.routeState = null;
    state.items = [];
    state.error = null;
    const container = document.createElement("div");
    container.style.width = "1000px";
    container.style.height = "700px";
    await using screen = await render(
      <RoomView
        environmentId={environmentId}
        roomId={roomId}
        onAddMember={() => {}}
        onDeleted={() => {}}
      />,
      { container },
    );
    expect(screen).toBeDefined();
    configure(makeSummary(), [makeMember("thread:red")]);
    await screen.rerender(
      <RoomView
        environmentId={environmentId}
        roomId={roomId}
        onAddMember={() => {}}
        onDeleted={() => {}}
      />,
    );
    await userEvent.click(page.getByRole("button", { name: "Context" }));
    const panel = page.getByTestId("room-context-panel");
    await expect.element(panel).toBeVisible();
    expect(panel).toHaveAttribute("data-compact", "false");
    expect(panel.element().parentElement?.className).not.toContain("absolute");
  });

  it("commits Stop when a member is removed within the 4s grace window", async () => {
    state.canOperate = true;
    state.canManage = true;
    state.useRealCoyote = true;
    state.calls = [];
    state.armed = [];
    configure(makeSummary(), [makeMember("thread:red")]);
    try {
      await using _screen = await render(
        <RoomView
          environmentId={environmentId}
          roomId={roomId}
          onAddMember={() => {}}
          onDeleted={() => {}}
          compact
        />,
      );
      await userEvent.click(page.getByRole("button", { name: "Stop" }));
      await expect
        .element(page.getByText("Stopping the room. Undo keeps it running."))
        .toBeVisible();
      expect(state.calls.filter((call) => call.command === "stop")).toHaveLength(0);

      await userEvent.click(page.getByRole("button", { name: "Remove member" }));
      await expect.poll(() => state.calls.filter((call) => call.command === "stop").length).toBe(1);
      expect(state.calls.filter((call) => call.command === "removeMemberInstance")).toHaveLength(0);
      await expect.element(page.getByText("red will leave the room.")).toBeVisible();

      await userEvent.click(page.getByRole("button", { name: "Undo" }));
      expect(state.calls.filter((call) => call.command === "removeMemberInstance")).toHaveLength(0);
      await expect.element(page.getByRole("button", { name: "Remove member" })).toBeVisible();
    } finally {
      state.useRealCoyote = false;
    }
  });

  it("allows deleting an active room from the More menu with honest archive/scheduled-task confirmation copy", async () => {
    state.canOperate = true;
    state.canManage = true;
    state.calls = [];
    state.confirmMessages = [];
    state.scheduledTasks = [{ id: "task:1", roomId, enabled: true }];
    configure(makeSummary(), [makeMember("thread:red")]);
    const onDeleted = vi.fn();
    await using _screen = await render(
      <RoomView
        environmentId={environmentId}
        roomId={roomId}
        onAddMember={() => {}}
        onDeleted={onDeleted}
      />,
    );
    await userEvent.click(page.getByRole("button", { name: "More room actions" }));
    await expect.element(page.getByRole("menuitem", { name: "Archive" })).toBeVisible();
    await userEvent.click(page.getByRole("menuitem", { name: "Delete permanently" }));
    expect(state.confirmMessages).toHaveLength(1);
    expect(state.confirmMessages[0]).toContain("read-only archived records");
    expect(state.confirmMessages[0]).toContain("1 active scheduled task");
    expect(state.calls.some((call) => call.command === "delete")).toBe(true);
    expect(onDeleted).toHaveBeenCalledTimes(1);
    state.scheduledTasks = [];
  });

  it("opens the unified right drawer on File preview when clicking a modified file chip and supports switching tabs and collaboration mode", async () => {
    state.canOperate = true;
    state.canManage = true;
    state.calls = [];
    const summary = makeSummary();
    const red = makeMember("thread:red");
    configure(
      summary,
      [red],
      [
        {
          type: "message",
          messageId: MessageId.make("msg:bot:files"),
          threadId: red.threadId,
          order: 1,
          eventSequence: 1,
          role: "assistant",
          author: { kind: "bot", botId: red.botId!, name: "red" },
          text: "Updated the room drawer.",
          createdAt: "2026-01-01T00:00:01.000Z",
          runSummary: {
            runId: "run:1",
            toolCallCount: 2,
            modifiedFiles: ["apps/web/src/components/rooms/RoomView.tsx"],
          },
        },
      ],
    );
    await using _screen = await render(
      <RoomView
        environmentId={environmentId}
        roomId={roomId}
        onAddMember={() => {}}
        onDeleted={() => {}}
      />,
    );
    const chip = page.getByTestId("room-modified-file-chip");
    await expect.element(chip).toBeVisible();
    await userEvent.click(chip);
    const drawer = page.getByTestId("room-right-drawer");
    await expect.element(drawer).toBeVisible();
    expect(drawer).toHaveAttribute("data-active-tab", "file");

    await userEvent.click(page.getByRole("tab", { name: /Members/ }));
    expect(drawer).toHaveAttribute("data-active-tab", "members");
    await expect.element(page.getByTestId("room-drawer-members-tab")).toBeVisible();

    // P2-1: opening MemberSessionDrawer mutually closes RoomRightDrawer and renders on z-40.
    await userEvent.click(
      page.getByTestId("room-drawer-members-tab").getByRole("button", { name: "Session" }),
    );
    const sessionDrawer = page.getByTestId("room-member-session-drawer");
    await expect.element(sessionDrawer).toBeVisible();
    expect(sessionDrawer.element().parentElement?.className).toContain("z-40");
    await expect.element(drawer).not.toBeInTheDocument();

    await userEvent.keyboard("{Escape}");
    await expect.element(sessionDrawer).not.toBeInTheDocument();

    await userEvent.click(page.getByRole("button", { name: "Collaboration mode" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Coordinator-led" }));
    await expect
      .poll(() => state.calls.some((call) => call.command === "updateOrchestration"))
      .toBe(true);
  });
});
