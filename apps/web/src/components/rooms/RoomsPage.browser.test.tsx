// oxlint-disable n9code/no-mock-soup-in-tests -- 以最小 hook/组件替身验证房间页的导航、状态、成员会话与环境保持。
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
  type RoomSummary,
} from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  searchListeners: new Set<() => void>(),
  navigations: [] as Array<unknown>,
  search: {} as Record<string, string | undefined>,
  params: {} as Record<string, string | undefined>,
  refresh: vi.fn(),
  links: [] as Array<unknown>,
  wakeCalls: [] as Array<{ readonly environmentId: string; readonly input: unknown }>,
  wakeFailure: null as string | null,
  wakeThreadId: null as string | null,
  snapshot: { projects: [], threads: [], archivedThreads: [] } as unknown,
  roomsQuery: {
    data: { rooms: [] } as unknown,
    error: null as string | null,
    isPending: false,
    refresh: () => {},
  },
}));

function setRoomsSearch(next: Record<string, string | undefined>) {
  state.search = next;
  for (const listener of state.searchListeners) listener();
}

vi.mock(import("@tanstack/react-router"), async (original) => {
  const actual = await original<typeof import("@tanstack/react-router")>();
  const React = await import("react");
  return {
    ...actual,
    useNavigate:
      () =>
      (options: unknown): Promise<void> => {
        state.navigations.push(options);
        return Promise.resolve();
      },
    useSearch: () =>
      React.useSyncExternalStore(
        (onChange) => {
          state.searchListeners.add(onChange);
          return () => state.searchListeners.delete(onChange);
        },
        () => state.search,
        () => state.search,
      ),
    useParams: () => state.params,
    Link: ({
      children,
      to,
      params,
      search,
      onClick,
    }: {
      readonly children?: unknown;
      readonly to?: unknown;
      readonly params?: unknown;
      readonly search?: unknown;
      readonly onClick?: (event: unknown) => void;
    }) => {
      state.links.push({ to, params, search });
      return (
        <a href="#" onClick={(event) => onClick?.(event)}>
          {children as never}
        </a>
      );
    },
  } as never;
});

vi.mock(
  import("../../state/environments"),
  () =>
    ({
      useConnectedEnvironmentIds: () => ["env:one", "env:two"],
      useEnvironments: () => ({
        environments: [
          { environmentId: "env:one", label: "One" },
          { environmentId: "env:two", label: "Two" },
        ],
      }),
      usePrimaryEnvironmentId: () => "env:one",
    }) as never,
);

vi.mock(
  import("../../state/query"),
  () =>
    ({
      useEnvironmentQuery: (atom: { readonly __key?: string } | null) => {
        if (atom?.__key === "rooms-list") return state.roomsQuery;
        return null;
      },
    }) as never,
);

vi.mock(import("./roomAtoms"), async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    roomEnvironment: {
      list: (input: unknown) => ({ __key: "rooms-list", input }),
      create: { permissionAtom: () => Atom.make(true) },
      instantiateMember: { permissionAtom: () => Atom.make(true) },
      wakeMember: {
        __key: "wakeMember",
        permissionAtom: () => Atom.make(true),
      },
    },
  } as never;
});
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((command: { readonly __key?: string }) =>
    (value: { readonly environmentId: string; readonly input: unknown }) => {
      if (command.__key === "wakeMember") {
        state.wakeCalls.push(value);
        if (state.wakeFailure !== null) {
          return Promise.resolve(AsyncResult.failure(Cause.fail(new Error(state.wakeFailure))));
        }
        if (state.wakeThreadId !== null) {
          const input = value.input as {
            readonly roomId: string;
            readonly memberId: string;
          };
          return Promise.resolve(
            AsyncResult.success({
              roomId: input.roomId,
              memberId: input.memberId,
              threadId: state.wakeThreadId,
            }),
          );
        }
      }
      return Promise.resolve(AsyncResult.success(undefined));
    }) as never,
}));
vi.mock(import("../../state/shell"), async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentSnapshotAtom: () => Atom.make(state.snapshot as never),
  } as never;
});
vi.mock(
  import("./CreateRoomDialog"),
  () =>
    ({
      CreateRoomDialog: ({
        open,
        onCreated,
      }: {
        readonly open: boolean;
        readonly onCreated: (roomId: string) => void;
      }) =>
        open ? (
          <button type="button" onClick={() => onCreated("room:new")}>
            create-room-submit
          </button>
        ) : null,
    }) as never,
);

vi.mock(import("./roomLabs"), () => ({ useRoomsLabsEnabled: () => true }) as never);
vi.mock(import("./AddMemberDialog"), () => ({ AddMemberDialog: () => null }) as never);
vi.mock(
  import("./RoomView"),
  () =>
    ({
      RoomView: (props: {
        readonly roomId: string;
        readonly openContextForMemberId?: string | null | undefined;
      }) => (
        <div
          data-testid="room-view"
          data-room={props.roomId}
          data-context-member={props.openContextForMemberId ?? ""}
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
      }) => (
        <div data-testid="member-session" data-thread={props.threadId ?? ""}>
          {props.memberId}
        </div>
      ),
    }) as never,
);
vi.mock(
  import("../WorkspacePageHeader"),
  () =>
    ({
      WorkspacePageHeader: ({ children }: { readonly children?: unknown }) => (
        <header>{children as never}</header>
      ),
    }) as never,
);
vi.mock(
  import("../ui/sidebar"),
  () =>
    ({
      SidebarInset: ({
        children,
        ...rest
      }: {
        readonly children?: unknown;
        readonly [key: string]: unknown;
      }) => <div {...rest}>{children as never}</div>,
    }) as never,
);

import "~/index.css";
import { render } from "../../../test/render";
import { Route } from "../../routes/_chat.rooms";
import { RoomsPage } from "./RoomsPage";

const environmentId = EnvironmentId.make("env:two");
const otherEnvironmentId = EnvironmentId.make("env:one");

function makeMember(
  roomId: RoomId,
  name: string,
  options: {
    readonly memberId?: string;
    readonly threadId?: string;
    readonly health?: RoomMember["health"];
  } = {},
): RoomMember {
  return {
    roomId,
    memberId: RoomMemberId.make(options.memberId ?? `rmi:${name.toLowerCase()}`),
    kind: "bot",
    botId: BotId.make(`tpl:${name.toLowerCase()}`),
    instanceId: RoomMemberInstanceId.make(options.memberId ?? `rmi:${name.toLowerCase()}`),
    templateId: BotTemplateId.make(`tpl:${name.toLowerCase()}`),
    pinnedVersion: 1,
    status: "active",
    folderAccess: { kind: "all_mounted" },
    threadId: ThreadId.make(options.threadId ?? `thread:${name.toLowerCase()}`),
    threads: [],
    name,
    joinedAt: "2026-01-01T00:00:00.000Z",
    ...(options.health === undefined ? {} : { health: options.health }),
  } as unknown as RoomMember;
}

function makeHuman(roomId: RoomId): RoomMember {
  return {
    roomId,
    memberId: RoomMemberId.make("human:room"),
    kind: "human",
    botId: null,
    threadId: ThreadId.make("thread:host"),
    threads: [],
    name: "You",
    joinedAt: "2026-01-01T00:00:00.000Z",
  } as unknown as RoomMember;
}

function makeSummary(
  roomId: RoomId,
  name: string,
  options: {
    readonly archivedAt?: string | null;
    readonly members?: ReadonlyArray<RoomMember>;
    readonly legacy?: boolean;
  } = {},
): RoomSummary {
  const projectId =
    options.legacy === true ? ProjectId.make("__chat__") : ProjectId.make("project:test");
  return {
    room: {
      id: roomId,
      name,
      projectId,
      folders: options.legacy === true ? [] : [projectId],
      hostThreadId: options.legacy === true ? null : ThreadId.make("thread:host"),
      isZeroFolder: options.legacy === true,
      projectBinding: options.legacy === true ? "legacy" : "project",
      replyPolicy: "mentions",
      handoffLimit: 8,
      epoch: 0,
      paused: false,
      archivedAt: options.archivedAt ?? null,
      mountedFolders:
        options.legacy === true
          ? []
          : [
              {
                projectId,
                access: "read-write",
                mountedAt: "2026-01-01T00:00:00.000Z",
                sortOrder: 0,
              },
            ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    members: options.members ?? [],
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

function resetExpandedStorage() {
  localStorage.removeItem("n9:rooms:expanded:v1:env:two");
  localStorage.removeItem("n9:rooms:expanded:v1:env:one");
}

describe("RoomsPage", () => {
  it("navigates to the new room while keeping the environment and workspace area", async () => {
    resetExpandedStorage();
    await page.viewport(1280, 900);
    state.search = { env: environmentId };
    state.params = {};
    state.navigations = [];
    state.links = [];
    state.snapshot = { projects: [], threads: [], archivedThreads: [] };
    state.roomsQuery = { data: { rooms: [] }, error: null, isPending: false, refresh: () => {} };
    await using screen = await render(<RoomsPage />);
    expect(page.getByRole("button", { name: "Create Bot" }).elements()).toHaveLength(0);
    expect(state.links.some((entry) => (entry as { to?: unknown }).to === "/bot-templates")).toBe(
      false,
    );
    await userEvent.click(page.getByRole("button", { name: "New room" }));
    await userEvent.click(page.getByRole("button", { name: "create-room-submit" }));
    expect(state.navigations).toEqual([
      { to: "/rooms/$roomId", params: { roomId: "room:new" }, search: { env: environmentId } },
    ]);
    expect(
      screen.container
        .querySelector('[data-workspace-area="rooms"]')
        ?.getAttribute("data-workspace-order"),
    ).toBe("1");
  });

  it("auto-expands the current room and toggles member entries with localStorage", async () => {
    resetExpandedStorage();
    await page.viewport(1280, 900);
    const roomA = makeSummary(RoomId.make("room:a"), "Alpha", {
      members: [makeHuman(RoomId.make("room:a")), makeMember(RoomId.make("room:a"), "Scout")],
    });
    const roomB = makeSummary(RoomId.make("room:b"), "Beta", {
      members: [makeHuman(RoomId.make("room:b")), makeMember(RoomId.make("room:b"), "Quill")],
    });
    state.search = { env: environmentId };
    state.params = { roomId: "room:a" };
    state.navigations = [];
    state.links = [];
    state.roomsQuery = {
      data: { rooms: [roomA, roomB] },
      error: null,
      isPending: false,
      refresh: () => {},
    };
    await using screen = await render(<RoomsPage />);
    const aside = screen.container.querySelector('aside[aria-label="Rooms"]');
    expect(aside).not.toBeNull();
    expect(screen.container.querySelector('button[aria-label="Expand Beta"]')).not.toBeNull();
    expect(page.getByText("Scout")).toBeVisible();
    expect(page.getByText("Quill")).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Expand Beta" }));
    expect(page.getByText("Quill")).toBeVisible();
    expect(localStorage.getItem("n9:rooms:expanded:v1:env:two")).toContain("room:b");
    await userEvent.click(page.getByRole("link", { name: /Scout/ }));
    expect(state.links).toContainEqual({
      to: "/rooms/$roomId",
      params: { roomId: "room:a" },
      search: { env: environmentId, member: "rmi:scout" },
    });
  });

  it("shows empty membership and attention counts in room rows", async () => {
    resetExpandedStorage();
    await page.viewport(1280, 900);
    const roomEmpty = makeSummary(RoomId.make("room:empty"), "Empty", {
      members: [makeHuman(RoomId.make("room:empty"))],
    });
    const roomAttention = makeSummary(RoomId.make("room:attn"), "Attention", {
      members: [
        makeHuman(RoomId.make("room:attn")),
        makeMember(RoomId.make("room:attn"), "Scout", { health: "waiting" }),
        makeMember(RoomId.make("room:attn"), "Quill", { memberId: "rmi:quill" }),
      ],
    });
    state.search = { env: environmentId };
    state.params = {};
    state.navigations = [];
    state.links = [];
    state.roomsQuery = {
      data: { rooms: [roomEmpty, roomAttention] },
      error: null,
      isPending: false,
      refresh: () => {},
    };
    await using screen = await render(<RoomsPage />);
    await userEvent.click(page.getByRole("button", { name: "Expand Empty" }));
    await expect.element(page.getByText("No members yet.")).toBeVisible();
    expect(screen.container.querySelector('[aria-label="1 need attention"]')).not.toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Expand Attention" }));
    await expect.element(page.getByText("Quill")).toBeVisible();
    await expect.element(page.getByText("Scout")).toBeVisible();
  });

  it("keeps archived rooms collapsed until opened or selected", async () => {
    resetExpandedStorage();
    await page.viewport(1280, 900);
    const roomArchived = makeSummary(RoomId.make("room:archived"), "Archived Room", {
      archivedAt: "2026-01-02T00:00:00.000Z",
    });
    state.search = { env: environmentId };
    state.params = {};
    state.navigations = [];
    state.links = [];
    state.roomsQuery = {
      data: { rooms: [roomArchived] },
      error: null,
      isPending: false,
      refresh: () => {},
    };
    await using _screen = await render(<RoomsPage />);
    expect(page.getByRole("button", { name: /^Archived/ })).toBeVisible();
    expect(page.getByText("Archived Room")).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: /^Archived/ }));
    await expect.element(page.getByText("Archived Room")).toBeVisible();
  });

  it("renders member session pages and rejects missing members", async () => {
    resetExpandedStorage();
    await page.viewport(1280, 900);
    const roomA = makeSummary(RoomId.make("room:a"), "Alpha", {
      members: [makeHuman(RoomId.make("room:a")), makeMember(RoomId.make("room:a"), "Scout")],
    });
    state.search = { env: environmentId, member: "rmi:scout", thread: "thread:scout" };
    state.params = { roomId: "room:a" };
    state.navigations = [];
    state.links = [];
    state.roomsQuery = {
      data: { rooms: [roomA] },
      error: null,
      isPending: false,
      refresh: () => {},
    };
    await using _screen = await render(<RoomsPage />);
    await expect.element(page.getByTestId("member-session")).toHaveTextContent("rmi:scout");
    await expect
      .element(page.getByTestId("member-session"))
      .toHaveAttribute("data-thread", "thread:scout");
  });

  it("shows the missing member state without a draft page", async () => {
    resetExpandedStorage();
    await page.viewport(1280, 900);
    const roomA = makeSummary(RoomId.make("room:a"), "Alpha", {
      members: [makeHuman(RoomId.make("room:a")), makeMember(RoomId.make("room:a"), "Scout")],
    });
    state.search = { env: environmentId, member: "rmi:gone" };
    state.params = { roomId: "room:a" };
    state.navigations = [];
    state.links = [];
    state.roomsQuery = {
      data: { rooms: [roomA] },
      error: null,
      isPending: false,
      refresh: () => {},
    };
    await using _screen = await render(<RoomsPage />);
    expect(page.getByText("That member is not in this room.")).toBeVisible();
    expect(page.getByTestId("member-session").elements()).toHaveLength(0);
  });

  it("opens member settings focused on the member editor", async () => {
    resetExpandedStorage();
    await page.viewport(1280, 900);
    const roomA = makeSummary(RoomId.make("room:a"), "Alpha", {
      members: [makeHuman(RoomId.make("room:a")), makeMember(RoomId.make("room:a"), "Scout")],
    });
    state.search = { env: environmentId, memberSettings: "rmi:scout" };
    state.params = { roomId: "room:a" };
    state.navigations = [];
    state.links = [];
    state.roomsQuery = {
      data: { rooms: [roomA] },
      error: null,
      isPending: false,
      refresh: () => {},
    };
    await using _screen = await render(<RoomsPage />);
    await expect
      .element(page.getByTestId("room-view"))
      .toHaveAttribute("data-context-member", "rmi:scout");
  });
  it("shows the loading state for the room content window", async () => {
    resetExpandedStorage();
    await page.viewport(1280, 900);
    state.search = { env: environmentId };
    state.params = { roomId: "room:one" };
    state.snapshot = { projects: [], threads: [], archivedThreads: [] };
    state.roomsQuery = { data: null, error: null, isPending: true, refresh: () => {} };
    await using _screen = await render(<RoomsPage />);
    await expect.element(page.getByRole("status")).toHaveTextContent("Loading N9 Bots rooms…");
  });

  it("shows the error and Retry action for the room content window", async () => {
    resetExpandedStorage();
    await page.viewport(1280, 900);
    state.refresh.mockClear();
    state.search = { env: environmentId };
    state.params = { roomId: "room:one" };
    state.snapshot = { projects: [], threads: [], archivedThreads: [] };
    state.roomsQuery = {
      data: null,
      error: "Room request failed",
      isPending: false,
      refresh: state.refresh,
    };
    await using _screen = await render(<RoomsPage />);
    await expect.element(page.getByRole("button", { name: "Retry" })).toBeVisible();
    expect(page.getByText("Room request failed").elements().length).toBeGreaterThanOrEqual(1);
    await userEvent.click(page.getByRole("button", { name: "Retry" }));
    expect(state.refresh).toHaveBeenCalled();
  });

  it("clears the selected room when switching environment", async () => {
    resetExpandedStorage();
    await page.viewport(1280, 900);
    state.search = { env: environmentId };
    state.params = { roomId: "room:one" };
    state.snapshot = { projects: [], threads: [], archivedThreads: [] };
    state.roomsQuery = { data: { rooms: [] }, error: null, isPending: false, refresh: () => {} };
    state.navigations = [];
    await using _screen = await render(<RoomsPage />);
    await userEvent.click(page.getByRole("combobox", { name: "Environment" }));
    await userEvent.click(page.getByRole("option", { name: "One" }));
    expect(state.navigations).toEqual([
      { to: "/rooms", search: { env: otherEnvironmentId }, replace: true },
    ]);
  });

  it("redirects legacy ?room= and ?bot= links to their routes", () => {
    const options = Route.options as unknown as {
      readonly beforeLoad?: (input: {
        readonly location: { readonly searchStr: string };
      }) => unknown;
    };
    let caught: unknown;
    try {
      options.beforeLoad?.({ location: { searchStr: "room=room%3Aone&env=env%3Atwo" } });
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({
      options: {
        to: "/rooms/$roomId",
        params: { roomId: "room:one" },
        search: { env: "env:two" },
        replace: true,
      },
    });
    let caughtBot: unknown;
    try {
      options.beforeLoad?.({ location: { searchStr: "bot=bot%3Ascout&env=env%3Atwo" } });
    } catch (error) {
      caughtBot = error;
    }
    expect(caughtBot).toMatchObject({
      options: {
        to: "/bots/$botId",
        params: { botId: "bot:scout" },
        search: { env: "env:two" },
        replace: true,
      },
    });
  });

  it("turns the room sidebar into an overlay drawer in narrow layouts", async () => {
    resetExpandedStorage();
    await page.viewport(1280, 900);
    const roomA = makeSummary(RoomId.make("room:a"), "Alpha", {
      members: [makeHuman(RoomId.make("room:a")), makeMember(RoomId.make("room:a"), "Scout")],
    });
    state.search = { env: environmentId };
    state.params = {};
    state.navigations = [];
    state.links = [];
    state.roomsQuery = {
      data: { rooms: [roomA] },
      error: null,
      isPending: false,
      refresh: () => {},
    };
    const previous = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1024, 700);
    const container = document.createElement("div");
    container.style.width = "720px";
    container.style.height = "650px";
    await using screen = await render(<RoomsPage />, { container });
    await expect.element(page.getByRole("button", { name: "Rooms" })).toBeVisible();
    expect(screen.container.querySelector('aside[aria-label="Rooms"]')).toBeNull();
    const toggle = page.getByRole("button", { name: "Rooms" });
    await userEvent.click(toggle);
    await vi.waitFor(() => {
      expect(screen.container.querySelector("[data-rooms-sidebar-overlay]")).not.toBeNull();
    });
    expect(screen.container.querySelector('aside[aria-label="Rooms"]')).not.toBeNull();
    await userEvent.click(page.getByRole("link", { name: /Alpha/ }));
    await vi.waitFor(() => {
      expect(screen.container.querySelector("[data-rooms-sidebar-overlay]")).toBeNull();
    });
    await page.viewport(previous.width, previous.height);
  });

  it("auto-expands an archived selected room and toggles the Archived header", async () => {
    resetExpandedStorage();
    await page.viewport(1280, 900);
    const archivedRoomId = RoomId.make("room:archived");
    const roomArchived = makeSummary(archivedRoomId, "Archived Room", {
      archivedAt: "2026-01-02T00:00:00.000Z",
      members: [makeHuman(archivedRoomId), makeMember(archivedRoomId, "Scout")],
    });
    state.search = { env: environmentId };
    state.params = { roomId: "room:archived" };
    state.navigations = [];
    state.links = [];
    state.roomsQuery = {
      data: { rooms: [roomArchived] },
      error: null,
      isPending: false,
      refresh: () => {},
    };
    await using _screen = await render(<RoomsPage />);
    expect(page.getByText("Archived Room")).toBeVisible();
    const archivedHeader = page.getByRole("button", { name: /^Archived/ });
    await expect.element(archivedHeader).toHaveAttribute("aria-expanded", "true");
    await userEvent.click(archivedHeader);
    expect(page.getByText("Archived Room")).not.toBeInTheDocument();
    await userEvent.click(archivedHeader);
    await expect.element(page.getByText("Archived Room")).toBeVisible();
  });

  it("re-expands the current room when another member of that room is selected", async () => {
    resetExpandedStorage();
    await page.viewport(1280, 900);
    const roomId = RoomId.make("room:a");
    const room = makeSummary(roomId, "Alpha", {
      members: [
        makeHuman(roomId),
        makeMember(roomId, "Scout"),
        makeMember(roomId, "Quill", { memberId: "rmi:quill" }),
      ],
    });
    state.search = { env: environmentId };
    state.params = { roomId: "room:a" };
    state.navigations = [];
    state.links = [];
    state.roomsQuery = {
      data: { rooms: [room] },
      error: null,
      isPending: false,
      refresh: () => {},
    };
    await using _screen = await render(<RoomsPage />);
    await expect.element(page.getByText("Scout")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Collapse Alpha" }));
    expect(page.getByText("Scout")).not.toBeInTheDocument();
    setRoomsSearch({ env: environmentId, member: "rmi:quill" });
    await expect.element(page.getByText("Quill")).toBeVisible();
  });

  it("hides Add member for an empty legacy room in the sidebar", async () => {
    resetExpandedStorage();
    await page.viewport(1280, 900);
    const legacy = makeSummary(RoomId.make("room:legacy"), "Legacy Room", { legacy: true });
    const bound = makeSummary(RoomId.make("room:bound"), "Bound Room");
    state.search = { env: environmentId };
    state.params = {};
    state.navigations = [];
    state.links = [];
    state.roomsQuery = {
      data: { rooms: [legacy, bound] },
      error: null,
      isPending: false,
      refresh: () => {},
    };
    await using _screen = await render(<RoomsPage />);
    await userEvent.click(page.getByRole("button", { name: "Expand Legacy Room" }));
    await userEvent.click(page.getByRole("button", { name: "Expand Bound Room" }));
    const addButtons = page.getByRole("button", { name: "Add member" });
    expect(addButtons.elements()).toHaveLength(1);
  });

  it("wakes a member from the expanded sidebar row", async () => {
    resetExpandedStorage();
    await page.viewport(1280, 900);
    const roomId = RoomId.make("room:a");
    const room = makeSummary(roomId, "Alpha", {
      members: [makeHuman(roomId), makeMember(roomId, "Scout")],
    });
    state.search = { env: environmentId };
    state.params = { roomId: "room:a" };
    state.navigations = [];
    state.links = [];
    state.wakeCalls = [];
    state.roomsQuery = {
      data: { rooms: [room] },
      error: null,
      isPending: false,
      refresh: () => {},
    };
    await using _screen = await render(<RoomsPage />);
    await expect.element(page.getByText("Scout")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Wake" }));
    await expect
      .poll(() => state.wakeCalls)
      .toEqual([
        {
          environmentId,
          input: { roomId, memberId: "rmi:scout", commandId: expect.any(String) },
        },
      ]);
    await expect
      .poll(() => state.navigations)
      .toEqual([
        {
          to: "/rooms/$roomId",
          params: { roomId },
          search: { env: environmentId, member: "rmi:scout" },
        },
      ]);
  });
  it("shows a visible disabled reason for a busy sidebar member", async () => {
    resetExpandedStorage();
    await page.viewport(1280, 900);
    const roomId = RoomId.make("room:a");
    const room = makeSummary(roomId, "Alpha", {
      members: [makeHuman(roomId), makeMember(roomId, "Scout", { health: "working" })],
    });
    state.search = { env: environmentId };
    state.params = { roomId: "room:a" };
    state.roomsQuery = {
      data: { rooms: [room] },
      error: null,
      isPending: false,
      refresh: () => {},
    };
    state.wakeFailure = null;
    state.wakeThreadId = null;
    await using _screen = await render(<RoomsPage />);
    await expect.element(page.getByText("Scout")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Wake" })).toBeDisabled();
    await expect
      .element(
        page.getByText("This member is already running. Wait for it to finish before waking it."),
      )
      .toBeVisible();
  });

  it("navigates to the returned threadId after a sidebar wake", async () => {
    resetExpandedStorage();
    await page.viewport(1280, 900);
    const roomId = RoomId.make("room:a");
    const room = makeSummary(roomId, "Alpha", {
      members: [makeHuman(roomId), makeMember(roomId, "Scout")],
    });
    state.search = { env: environmentId };
    state.params = { roomId: "room:a" };
    state.navigations = [];
    state.links = [];
    state.wakeCalls = [];
    state.wakeFailure = null;
    state.wakeThreadId = "thread:new";
    state.roomsQuery = {
      data: { rooms: [room] },
      error: null,
      isPending: false,
      refresh: () => {},
    };
    await using _screen = await render(<RoomsPage />);
    await expect.element(page.getByText("Scout")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Wake" }));
    await expect
      .poll(() => state.wakeCalls)
      .toEqual([
        {
          environmentId,
          input: { roomId, memberId: "rmi:scout", commandId: expect.any(String) },
        },
      ]);
    await expect
      .poll(() => state.navigations)
      .toEqual([
        {
          to: "/rooms/$roomId",
          params: { roomId },
          search: { env: environmentId, member: "rmi:scout", thread: "thread:new" },
        },
      ]);
  });

  it("shows wake failure feedback inline in the sidebar", async () => {
    resetExpandedStorage();
    await page.viewport(1280, 900);
    const roomId = RoomId.make("room:a");
    const room = makeSummary(roomId, "Alpha", {
      members: [makeHuman(roomId), makeMember(roomId, "Scout")],
    });
    state.search = { env: environmentId };
    state.params = { roomId: "room:a" };
    state.navigations = [];
    state.links = [];
    state.wakeCalls = [];
    state.wakeThreadId = null;
    state.wakeFailure = "This member is already running. Wait for it to finish before waking it.";
    state.roomsQuery = {
      data: { rooms: [room] },
      error: null,
      isPending: false,
      refresh: () => {},
    };
    await using _screen = await render(<RoomsPage />);
    await expect.element(page.getByText("Scout")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Wake" }));
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("This member is already running. Wait for it to finish before waking it.");
  });
});
