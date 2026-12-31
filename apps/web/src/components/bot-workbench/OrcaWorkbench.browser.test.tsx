import "~/index.css";

import { scopeThreadRef } from "@n9tools/client-runtime/environment";
import {
  AuthFilesystemReadScope,
  BotId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RoomId,
  RoomMemberId,
  RoomMemberInstanceId,
  ThreadId,
  type RoomSummary,
  type RoomTimelineItem,
} from "@n9tools/contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { AsyncResult, Atom } from "effect/reactivity";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { useRightPanelStore } from "../../rightPanelStore";
import { environmentPresentations, environmentSummaries } from "../../state/presentation";
import { projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { render } from "../../../test/render";
import { WorkspaceModeSwitcher } from "../chat/WorkspaceModeSwitcher";
import { botEnvironment, roomEnvironment } from "../rooms/roomAtoms";
import { roomContextEnvironment } from "../rooms/roomContextAtoms";
import { SidebarChromeFooter } from "../sidebar/SidebarChrome";
import { SidebarProvider } from "../ui/sidebar";
import { OrcaGroupChatPane } from "./OrcaGroupChatPane";
import { OrcaGroupSettingsPanel } from "./OrcaBotSettingsPanel";
import { OrcaBotsSidebarSectionView } from "./OrcaBotsSidebarSection";
import { OrcaItemDetailPane } from "./OrcaItemDetailPane";
import { OrcaItemsList } from "./OrcaItemsList";
import { OrcaGroupWorkbenchRoutePage, OrcaWorkbenchShell } from "./OrcaWorkbenchShell";
import {
  WORKBENCH_ITEM_NO_FILTER,
  type WorkbenchItem,
  type WorkbenchNeedAsk,
  type WorkbenchSidebarRowModel,
} from "./types";

const NOW = Date.UTC(2026, 6, 10, 12, 0, 0);

function makeItem(number: number, overrides: Partial<WorkbenchItem> = {}): WorkbenchItem {
  return {
    uid: `item:${number}`,
    number,
    ownerBotId: "bot:alpha",
    ownerName: "Alpha",
    roomId: null,
    title: `Task ${number}`,
    description: `Description for task ${number}`,
    doneMeans: null,
    status: "working",
    chatTitle: "Alpha",
    chatKind: "home",
    question: null,
    wait: null,
    closeNote: null,
    snoozedUntil: null,
    links: [],
    lastEventId: `ev:${number}`,
    othersLastEventId: `ev:${number}`,
    lastActivityAt: NOW - number * 60_000,
    createdAt: NOW - number * 120_000,
    updatedAt: NOW - number * 60_000,
    closedAt: null,
    source: "work_ledger",
    ...overrides,
  };
}

function SidebarHarness(props: {
  readonly rows: readonly WorkbenchSidebarRowModel[];
  readonly botsFailed?: boolean;
  readonly onOpenRow: (row: WorkbenchSidebarRowModel) => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "bots" | "groups" | "attention">("all");
  return (
    <OrcaBotsSidebarSectionView
      rows={props.rows}
      expanded={expanded}
      onToggleExpanded={() => setExpanded((value) => !value)}
      activeKey="bot:alpha"
      searchOpen={searchOpen}
      searchQuery={searchQuery}
      onSearchOpenChange={setSearchOpen}
      onSearchQueryChange={setSearchQuery}
      filter={filter}
      onFilterChange={setFilter}
      botsFailed={props.botsFailed}
      onOpenRow={props.onOpenRow}
      now={NOW}
    />
  );
}

function ItemsDetailHarness(props: {
  readonly asks: readonly WorkbenchNeedAsk[];
  readonly items: readonly WorkbenchItem[];
}) {
  const [selected, setSelected] = useState<WorkbenchItem | null>(null);
  if (selected !== null) {
    return <OrcaItemDetailPane item={selected} onBack={() => setSelected(null)} now={NOW} />;
  }
  return (
    <OrcaItemsList
      asks={props.asks}
      items={props.items}
      filter={WORKBENCH_ITEM_NO_FILTER}
      onOpenItem={setSelected}
      now={NOW}
    />
  );
}

describe("Orca bot-workbench UI", () => {
  it("renders mixed Bots and Groups, resets search on collapse, and surfaces single-side query errors", async () => {
    const onOpenRow = vi.fn();
    const rows: WorkbenchSidebarRowModel[] = [
      {
        key: "bot:alpha",
        kind: "bot",
        id: "alpha",
        name: "Alpha Reviewer",
        avatar: null,
        status: "attention",
        needsYouCount: 1,
        unread: true,
        previewLine: "Waiting for approval",
        ageAt: NOW - 120_000,
      },
      {
        key: "group:room1",
        kind: "group",
        id: "room1",
        name: "Release Crew",
        avatar: null,
        memberAvatars: [
          { id: "alpha", name: "Alpha Reviewer", avatar: null },
          { id: "beta", name: "Beta Builder", avatar: null },
        ],
        status: "working",
        needsYouCount: 0,
        unread: false,
        previewLine: "Running integration suite",
        ageAt: NOW - 300_000,
      },
    ];

    await using screen = await render(<SidebarHarness rows={rows} onOpenRow={onOpenRow} />);

    await expect.element(screen.getByText("Alpha Reviewer")).toBeVisible();
    await expect.element(screen.getByText("Release Crew")).toBeVisible();
    await expect.element(screen.getByTestId("orca-group-faces")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Search bots and groups" }));
    await userEvent.type(screen.getByRole("searchbox"), "Release");

    await expect.element(screen.getByText("Release Crew")).toBeVisible();
    await expect.element(screen.getByText("Alpha Reviewer")).not.toBeInTheDocument();

    // Collapsing Bots clears inline search so the search toggle stays synced.
    await userEvent.click(screen.getByRole("button", { name: /Bots/ }));
    await expect.element(screen.getByRole("searchbox")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Bots/ }));
    await expect.element(screen.getByText("Alpha Reviewer")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Open group Release Crew" }));
    expect(onOpenRow).toHaveBeenCalledWith(rows[1]);

    // Single-side botsFailed surfaces an error alert instead of "No bots or groups yet".
    await using errScreen = await render(
      <SidebarHarness rows={[]} botsFailed onOpenRow={onOpenRow} />,
    );
    await expect.element(errScreen.getByRole("alert")).toHaveTextContent("Could not load bots");
  });

  it("does not approve proposals on title click, supports Show more/less, and returns from detail on Escape", async () => {
    const onApprove = vi.fn();
    const asks: WorkbenchNeedAsk[] = [
      {
        key: "proposal:1",
        kind: "proposal",
        botId: "bot:alpha",
        roomId: null,
        title: "Beta → Alpha",
        detail: "Deploy release?",
        primaryAction: { actionKind: "approve", onRun: onApprove },
      },
    ];
    const items: WorkbenchItem[] = [
      makeItem(1, { status: "working", title: "Build step 1" }),
      makeItem(2, { status: "working", title: "Build step 2" }),
      makeItem(3, { status: "working", title: "Build step 3" }),
      makeItem(4, { status: "working", title: "Build step 4" }),
      makeItem(5, { status: "working", title: "Build step 5" }),
      makeItem(6, { status: "working", title: "Build step 6" }),
    ];

    await using screen = await render(<ItemsDetailHarness asks={asks} items={items} />);

    // Clicking the proposal title previews without triggering approval.
    await userEvent.click(screen.getByText("Beta → Alpha"));
    expect(onApprove).not.toHaveBeenCalled();

    // Explicit Approve button triggers approval.
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(onApprove).toHaveBeenCalledTimes(1);

    await expect.element(screen.getByText("Build step 5")).toBeVisible();
    await expect.element(screen.getByText("Build step 6")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Show 1 more" }));
    await expect.element(screen.getByText("Build step 6")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Show less" }));
    await expect.element(screen.getByText("Build step 6")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Show 1 more" }));
    await userEvent.click(screen.getByText("Build step 6"));
    await expect.element(screen.getByTestId("orca-item-detail-pane")).toBeVisible();
    await expect.element(screen.getByText("Description for task 6")).toBeVisible();

    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByTestId("orca-items-list")).toBeVisible();
  });

  it("renders ChatRightPanel tabs, opens file preview tabs, toggles panel, and respects compact sheet & zero-folder gates", async () => {
    useRightPanelStore.setState({ byThreadKey: {} });
    const panelRef = scopeThreadRef(EnvironmentId.make("env-wb"), ThreadId.make("room-host:r1"));
    const container = document.createElement("div");
    container.style.width = "1200px";
    container.style.height = "700px";
    document.body.append(container);
    await using screen = await render(
      <SidebarProvider>
        <OrcaWorkbenchShell
          title="Alpha Reviewer"
          panelRef={panelRef}
          filesAvailable={false}
          diffAvailable={false}
          terminalAvailable={false}
          terminalDisabledReason="Bind this room to a project folder to open a terminal"
          center={<div>Center chat stream</div>}
          rightPanel={<div>Right activity panel</div>}
          defaultRightOpen
        />
      </SidebarProvider>,
      { container },
    );

    await expect.element(screen.getByText("Center chat stream")).toBeVisible();
    await expect.element(screen.getByText("Right activity panel")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Toggle terminal drawer" }))
      .toBeDisabled();

    // Opening a file link adds a File Preview tab alongside Items and switches to it.
    // Even without a workspaceRoot, RightPanelSurfaceContent passes a non-empty parent cwd to projects.readFile.
    const readFileRequests: Array<{ readonly cwd: string; readonly relativePath: string }> = [];
    const sessionAtom = Atom.make(
      AsyncResult.success({
        authenticated: true,
        role: "owner" as const,
        scopes: [AuthFilesystemReadScope],
      }),
    );
    const sessionSpy = vi
      .spyOn(environmentSession, "sessionStateAtom")
      .mockReturnValue(sessionAtom as never);
    const readFileSpy = vi.spyOn(projectEnvironment, "readFile").mockImplementation(((request: {
      readonly input: { readonly cwd: string; readonly relativePath: string };
    }) => {
      readFileRequests.push(request.input);
      return Atom.make(
        AsyncResult.success({
          relativePath: request.input.relativePath,
          contents: "# Host Preview Ready\nHello from parent cwd",
          truncated: false,
          sizeBytes: 42,
        }),
      );
    }) as never);
    try {
      useRightPanelStore.getState().openFile(panelRef, "/work/report.md", 12);
      await expect
        .element(screen.getByRole("button", { name: "report.md", exact: true }))
        .toBeVisible();
      await expect
        .poll(() => readFileRequests.some((req) => req.relativePath === "/work/report.md"))
        .toBe(true);
      expect(readFileRequests.find((req) => req.relativePath === "/work/report.md")).toEqual({
        cwd: "/work",
        relativePath: "/work/report.md",
      });
      await expect.element(screen.getByText(/Hello from parent cwd/)).toBeVisible();

      // Unsafe SMB/UNC paths are blocked before issuing any projects.readFile request.
      const countBeforeSmb = readFileRequests.length;
      useRightPanelStore.getState().openFile(panelRef, "\\\\evil\\share\\secret.txt");
      await expect
        .element(screen.getByRole("button", { name: "secret.txt", exact: true }))
        .toBeVisible();
      expect(readFileRequests.length).toBe(countBeforeSmb);

      await userEvent.click(screen.getByRole("button", { name: "Items", exact: true }));
      await expect.element(screen.getByText("Right activity panel")).toBeVisible();
    } finally {
      readFileSpy.mockRestore();
      sessionSpy.mockRestore();
    }

    // Right panel toggle closes and reopens the panel.
    await userEvent.click(screen.getByRole("button", { name: "Toggle right panel" }));
    await expect.element(screen.getByText("Right activity panel")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Toggle right panel" }));
    await expect.element(screen.getByText("Right activity panel")).toBeVisible();
    container.remove();

    // Compact width (<820px) with initialCompactDrawerOpen opens the sheet panel cleanly.
    const compactRef = scopeThreadRef(
      EnvironmentId.make("env-wb"),
      ThreadId.make("room-host:compact"),
    );
    const compactContainer = document.createElement("div");
    compactContainer.style.width = "600px";
    compactContainer.style.height = "700px";
    document.body.append(compactContainer);
    await using _compactScreen = await render(
      <SidebarProvider>
        <OrcaWorkbenchShell
          title="Alpha Reviewer"
          panelRef={compactRef}
          center={<div>Compact center</div>}
          rightPanel={<input aria-label="Settings input" />}
          initialCompactDrawerOpen
          drawerSyncKey="bot:alpha:settings"
        />
      </SidebarProvider>,
      { container: compactContainer },
    );

    // RightPanelSheet mounts in a portal on document.body, so query via page.
    await expect.element(page.getByRole("textbox", { name: "Settings input" })).toBeVisible();
    compactContainer.remove();
  });

  it("ignores Escape inside editable inputs in OrcaGroupSettingsPanel", async () => {
    const onBack = vi.fn();
    const roomId = RoomId.make("room:1");
    const summary: RoomSummary = {
      room: {
        id: roomId,
        name: "Core",
        projectId: ProjectId.make("proj:1"),
        folders: [ProjectId.make("proj:1")],
        hostThreadId: ThreadId.make("thread:host"),
        replyPolicy: "mentions",
        handoffLimit: 8,
        epoch: 1,
        paused: false,
        archivedAt: null,
        createdAt: "2026-07-10T09:00:00.000Z",
        updatedAt: "2026-07-10T11:45:00.000Z",
      },
      members: [
        {
          roomId,
          memberId: RoomMemberId.make("mem:alpha"),
          kind: "bot",
          botId: BotId.make("bot:alpha"),
          sourceBotId: BotId.make("bot:alpha"),
          threadId: ThreadId.make("thread:alpha"),
          threads: [],
          name: "Alpha",
          health: "waiting",
          joinedAt: "2026-07-10T09:00:00.000Z",
        },
      ],
      state: {
        roomId,
        epoch: 1,
        lastSequence: 1,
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
    };

    await using screen = await render(
      <div>
        <input aria-label="External composer" />
        <OrcaGroupSettingsPanel
          summary={summary}
          canOperate
          canAddMember
          canArchive
          canDelete
          onBack={onBack}
          onAddMember={() => {}}
          onOpenMember={() => {}}
          onToggleArchive={() => {}}
          onDeleteRoom={() => {}}
        />
      </div>,
    );

    // Health enum "waiting" is translated to "Needs you" rather than leaked raw.
    await expect.element(screen.getByText("Needs you")).toBeVisible();

    await userEvent.click(screen.getByRole("textbox", { name: "External composer" }));
    await userEvent.keyboard("{Escape}");
    expect(onBack).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("keeps sidebar footer utility entries permanent without Back or N9 Bots and removes AgentBot mode", async () => {
    await using footerScreen = await render(
      <SidebarProvider>
        <SidebarChromeFooter />
      </SidebarProvider>,
      { router: "/rooms/room-1" },
    );

    await expect.element(footerScreen.getByRole("button", { name: "Settings" })).toBeVisible();
    await expect.element(footerScreen.getByRole("button", { name: "Usage" })).toBeVisible();
    expect(footerScreen.getByRole("button", { name: "Back" }).elements()).toHaveLength(0);
    expect(footerScreen.getByRole("button", { name: "N9 Bots" }).elements()).toHaveLength(0);

    const modeContainer = document.createElement("div");
    modeContainer.className = "@container/mode-header";
    modeContainer.style.width = "1000px";
    document.body.append(modeContainer);
    await using modeScreen = await render(<WorkspaceModeSwitcher mode="coding" />, {
      container: modeContainer,
    });
    await expect.element(modeScreen.getByRole("button", { name: "Coding" })).toBeVisible();
    await expect.element(modeScreen.getByRole("button", { name: "Canvas" })).toBeVisible();
    expect(modeScreen.getByRole("button", { name: "AgentBot (ANC)" }).elements()).toHaveLength(0);
    modeContainer.remove();
  });

  it("allows collapsing an initially highlighted member in OrcaGroupSettingsPanel and disables right panel toggle on empty loading shells", async () => {
    const envId = EnvironmentId.make("env-settings");
    const roomId = RoomId.make("room:highlight");
    const memberId = RoomMemberId.make("mem:alpha");
    const summary: RoomSummary = {
      room: {
        id: roomId,
        name: "Highlight Room",
        projectId: ProjectId.make("proj:1"),
        folders: [ProjectId.make("proj:1")],
        hostThreadId: ThreadId.make("thread:host"),
        replyPolicy: "mentions",
        handoffLimit: 8,
        epoch: 1,
        paused: false,
        archivedAt: null,
        createdAt: "2026-07-10T09:00:00.000Z",
        updatedAt: "2026-07-10T11:45:00.000Z",
      },
      members: [
        {
          roomId,
          memberId,
          kind: "bot",
          botId: BotId.make("bot:alpha"),
          sourceBotId: BotId.make("bot:alpha"),
          instanceId: RoomMemberInstanceId.make("rmi:alpha"),
          status: "active",
          threadId: ThreadId.make("thread:alpha"),
          threads: [],
          name: "Alpha",
          health: "idle",
          joinedAt: "2026-07-10T09:00:00.000Z",
        },
      ],
      state: {
        roomId,
        epoch: 1,
        lastSequence: 1,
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
    };

    await using settingsScreen = await render(
      <OrcaGroupSettingsPanel
        environmentId={envId}
        summary={summary}
        highlightMemberId={memberId}
        canOperate
        canAddMember
        canArchive
        canDelete
        onBack={() => {}}
        onAddMember={() => {}}
        onOpenMember={() => {}}
        onToggleArchive={() => {}}
        onDeleteRoom={() => {}}
      />,
    );

    const memberToggle = settingsScreen.getByRole("button", { name: "Alpha" });
    await expect.element(memberToggle).toHaveAttribute("aria-expanded", "true");
    await userEvent.click(memberToggle);
    await expect.element(memberToggle).toHaveAttribute("aria-expanded", "false");

    await using loadingShell = await render(
      <SidebarProvider>
        <OrcaWorkbenchShell
          title="Bot"
          defaultRightOpen={false}
          center={<div>Loading Bot…</div>}
          rightPanel={null}
        />
      </SidebarProvider>,
    );
    await expect
      .element(loadingShell.getByRole("button", { name: "Toggle right panel" }))
      .toBeDisabled();
  });

  it("renders /rooms/$roomId and opens both Group members and Filter items menus without Base UI MenuGroupContext errors", async () => {
    useRightPanelStore.setState({ byThreadKey: {} });
    const envId = EnvironmentId.make("env-room-menu");
    const roomId = RoomId.make("room:83ded117-d4fc-4d1b-8fa2-d995ff40783a");
    const memberId = RoomMemberId.make("mem:alpha");
    const botId = BotId.make("bot:alpha");
    const summary: RoomSummary = {
      room: {
        id: roomId,
        name: "Release Room",
        projectId: ProjectId.make("proj:1"),
        folders: [ProjectId.make("proj:1")],
        hostThreadId: ThreadId.make("thread:host"),
        replyPolicy: "mentions",
        handoffLimit: 8,
        epoch: 1,
        paused: false,
        archivedAt: null,
        createdAt: "2026-07-10T09:00:00.000Z",
        updatedAt: "2026-07-10T11:45:00.000Z",
      },
      members: [
        {
          roomId,
          memberId,
          kind: "bot",
          botId,
          sourceBotId: botId,
          instanceId: RoomMemberInstanceId.make("rmi:alpha"),
          status: "active",
          threadId: ThreadId.make("thread:alpha"),
          threads: [],
          name: "Alpha",
          health: "idle",
          joinedAt: "2026-07-10T09:00:00.000Z",
        },
      ],
      state: {
        roomId,
        epoch: 1,
        lastSequence: 1,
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
    };

    const originalConnected = environmentSummaries.connectedEnvironmentIdsAtom;
    const originalPresentations = environmentPresentations.presentationsAtom;
    const connectedAtom = Atom.make([envId]);
    const presentationsAtom = Atom.make(
      new Map([
        [
          envId,
          {
            entry: { target: { label: "Local" }, pinned: false },
          },
        ],
      ]),
    );
    Reflect.set(environmentSummaries, "connectedEnvironmentIdsAtom", connectedAtom);
    Reflect.set(environmentPresentations, "presentationsAtom", presentationsAtom);

    using _roomGet = vi
      .spyOn(roomEnvironment, "get")
      .mockReturnValue(Atom.make(AsyncResult.success(summary)) as never);
    using _roomTimeline = vi.spyOn(roomEnvironment, "timeline").mockReturnValue(
      Atom.make(
        AsyncResult.success({
          room: summary.room,
          members: summary.members,
          state: summary.state,
          items: [],
        }),
      ) as never,
    );
    using _botsList = vi
      .spyOn(botEnvironment, "list")
      .mockReturnValue(Atom.make(AsyncResult.success({ bots: [] })) as never);
    using _roomContext = vi.spyOn(roomContextEnvironment, "context").mockReturnValue(
      Atom.make(
        AsyncResult.success({
          roomId,
          summary: null,
          pins: { roomId, items: [], limit: 20 },
          ledger: { roomId, items: [] },
          rotations: [],
        }),
      ) as never,
    );
    using _scheduledTasks = vi
      .spyOn(serverEnvironment, "scheduledTasksLive")
      .mockReturnValue(Atom.make(AsyncResult.success({ tasks: [] })) as never);

    const rootRoute = createRootRoute({ component: () => <Outlet /> });
    const chatRoute = createRoute({
      getParentRoute: () => rootRoute,
      id: "/_chat",
      component: () => (
        <SidebarProvider>
          <Outlet />
        </SidebarProvider>
      ),
    });
    const roomsRoute = createRoute({
      getParentRoute: () => chatRoute,
      path: "/rooms",
      validateSearch: () => ({}),
      component: () => <Outlet />,
    });
    const roomDetailRoute = createRoute({
      getParentRoute: () => roomsRoute,
      path: "/$roomId",
      component: OrcaGroupWorkbenchRoutePage,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([
        chatRoute.addChildren([roomsRoute.addChildren([roomDetailRoute])]),
      ]),
      history: createMemoryHistory({
        initialEntries: [`/rooms/${encodeURIComponent(roomId)}`],
      }),
      disableGlobalCatchBoundary: true,
    });

    const container = document.createElement("div");
    container.style.width = "1200px";
    container.style.height = "700px";
    document.body.append(container);

    try {
      // Supplies a /_chat/rooms/$roomId route tree so OrcaGroupWorkbenchRoutePage reads params and search.
      await using screen = await render(<RouterProvider router={router} />, {
        container,
        router: false,
      });

      await expect.element(screen.getByRole("heading", { name: "Release Room" })).toBeVisible();

      // Opening the header Group members menu must render MenuGroupLabel inside MenuGroup.
      await userEvent.click(screen.getByRole("button", { name: "Group members" }));
      await expect.element(page.getByText("Members", { exact: true })).toBeVisible();
      await expect.element(page.getByRole("menuitem", { name: /Alpha/ })).toBeVisible();
      await userEvent.keyboard("{Escape}");

      // Opening the right panel Filter items menu with members must also wrap MenuGroupLabel in MenuGroup.
      await userEvent.click(screen.getByRole("button", { name: "Filter items" }));
      await expect.element(page.getByText("Members", { exact: true })).toBeVisible();
      await expect.element(page.getByRole("menuitemcheckbox", { name: /Alpha/ })).toBeVisible();
    } finally {
      Reflect.set(environmentSummaries, "connectedEnvironmentIdsAtom", originalConnected);
      Reflect.set(environmentPresentations, "presentationsAtom", originalPresentations);
    }
  });

  it("separates consecutive member replies clearly, groups same-member bursts, and keeps post strips restrained", async () => {
    const envId = EnvironmentId.make("env-room-readability");
    const roomId = RoomId.make("room:readability");
    const alphaBotId = BotId.make("bot:alpha");
    const betaBotId = BotId.make("bot:beta");
    const alphaInstanceId = RoomMemberInstanceId.make("rmi:alpha");
    const betaInstanceId = RoomMemberInstanceId.make("rmi:beta");
    const hostThreadId = ThreadId.make("thread:host");
    const alphaThreadId = ThreadId.make("thread:alpha");
    const betaThreadId = ThreadId.make("thread:beta");

    const summary: RoomSummary = {
      room: {
        id: roomId,
        name: "Readability Room",
        projectId: ProjectId.make("proj:1"),
        folders: [ProjectId.make("proj:1")],
        hostThreadId,
        replyPolicy: "mentions",
        handoffLimit: 8,
        epoch: 1,
        paused: false,
        archivedAt: null,
        createdAt: "2026-07-10T09:00:00.000Z",
        updatedAt: "2026-07-10T11:45:00.000Z",
      },
      members: [
        {
          roomId,
          memberId: RoomMemberId.make("mem:host"),
          kind: "human",
          botId: null,
          threadId: hostThreadId,
          threads: [],
          name: "Owner",
          joinedAt: "2026-07-10T09:00:00.000Z",
        },
        {
          roomId,
          memberId: RoomMemberId.make("mem:alpha"),
          kind: "bot",
          botId: alphaBotId,
          sourceBotId: alphaBotId,
          instanceId: alphaInstanceId,
          status: "active",
          threadId: alphaThreadId,
          threads: [],
          name: "Alpha Reviewer",
          health: "idle",
          joinedAt: "2026-07-10T09:00:00.000Z",
        },
        {
          roomId,
          memberId: RoomMemberId.make("mem:beta"),
          kind: "bot",
          botId: betaBotId,
          sourceBotId: betaBotId,
          instanceId: betaInstanceId,
          status: "active",
          threadId: betaThreadId,
          threads: [],
          name: "Beta Builder",
          health: "idle",
          joinedAt: "2026-07-10T09:00:00.000Z",
        },
      ],
      state: {
        roomId,
        epoch: 1,
        lastSequence: 7,
        humanUtteranceCount: 2,
        handoffCount: 0,
        handoffLimit: 8,
        paused: false,
        stopReason: null,
        watermarks: {},
        pending: [],
        openAsks: [],
        humanUtterances: [],
      },
    };

    const items: readonly RoomTimelineItem[] = [
      {
        type: "message",
        order: 1,
        eventSequence: 1,
        messageId: MessageId.make("m:human-1"),
        threadId: hostThreadId,
        role: "user",
        author: { kind: "human", name: "Owner" },
        text: "Please check build and docs.",
        createdAt: "2026-07-10T11:50:00.000Z",
        utteranceNumber: 1,
      },
      {
        type: "message",
        order: 2,
        eventSequence: 2,
        messageId: MessageId.make("m:alpha-1"),
        threadId: alphaThreadId,
        role: "assistant",
        author: { kind: "bot", botId: alphaBotId, name: "Alpha Reviewer" },
        text: "Alpha first analysis paragraph.",
        createdAt: "2026-07-10T11:51:00.000Z",
      },
      {
        type: "message",
        order: 3,
        eventSequence: 3,
        messageId: MessageId.make("m:alpha-2"),
        threadId: alphaThreadId,
        role: "assistant",
        author: { kind: "bot", botId: alphaBotId, name: "Alpha Reviewer" },
        text: "Alpha follow-up detail in the same turn.",
        createdAt: "2026-07-10T11:52:00.000Z",
      },
      {
        type: "message",
        order: 4,
        eventSequence: 4,
        messageId: MessageId.make("m:beta-1"),
        threadId: betaThreadId,
        role: "assistant",
        author: { kind: "bot", botId: betaBotId, name: "Beta Builder" },
        text: "Beta independent review reply.",
        createdAt: "2026-07-10T11:53:00.000Z",
      },
      {
        type: "message",
        order: 5,
        eventSequence: 5,
        messageId: MessageId.make("m:human-2"),
        threadId: hostThreadId,
        role: "user",
        author: { kind: "human", name: "Owner" },
        text: "Thanks, post a quick status once green.",
        createdAt: "2026-07-10T11:54:00.000Z",
        utteranceNumber: 2,
      },
      {
        type: "post",
        order: 6,
        eventSequence: 6,
        messageId: MessageId.make("p:beta-1"),
        author: { kind: "bot", botId: betaBotId, name: "Beta Builder" },
        text: "Build pipeline passed",
        createdAt: "2026-07-10T11:55:00.000Z",
      },
    ];

    using _timeline = vi.spyOn(roomEnvironment, "timeline").mockReturnValue(
      Atom.make(
        AsyncResult.success({
          room: summary.room,
          members: summary.members,
          state: summary.state,
          items,
        }),
      ) as never,
    );

    const container = document.createElement("div");
    container.style.width = "900px";
    container.style.height = "800px";
    container.style.display = "flex";
    document.body.append(container);

    try {
      await using screen = await render(
        <OrcaGroupChatPane
          environmentId={envId}
          roomId={roomId}
          summary={summary}
          onOpenThread={() => {}}
        />,
        { container },
      );

      await expect.element(screen.getByText("Alpha first analysis paragraph.")).toBeVisible();
      await expect
        .element(screen.getByText("Alpha follow-up detail in the same turn."))
        .toBeVisible();
      await expect.element(screen.getByText("Beta independent review reply.")).toBeVisible();
      await expect.element(screen.getByText("Build pipeline passed")).toBeVisible();

      const botTurns = container.querySelectorAll<HTMLElement>(
        '[data-testid="orca-group-bot-turn"]',
      );
      expect(botTurns).toHaveLength(2);
      const alphaTurn = botTurns[0]!;
      const betaTurn = botTurns[1]!;

      // Same-member consecutive messages are grouped into one turn with a single header and continuation block.
      expect(alphaTurn.dataset.turnMessageCount).toBe("2");
      expect(betaTurn.dataset.turnMessageCount).toBe("1");
      expect(alphaTurn.querySelectorAll('[data-testid="orca-group-bot-turn-header"]')).toHaveLength(
        1,
      );
      const alphaMessages = alphaTurn.querySelectorAll<HTMLElement>(
        '[data-testid="orca-group-bot-message"]',
      );
      expect(alphaMessages).toHaveLength(2);
      expect(alphaMessages[0]!.dataset.groupContinuation).toBeUndefined();
      expect(alphaMessages[1]!.dataset.groupContinuation).toBe("true");

      // Different-member turns have >= 32px vertical separation, clearly larger than intra-turn continuation spacing.
      const alphaRect = alphaTurn.getBoundingClientRect();
      const betaRect = betaTurn.getBoundingClientRect();
      const interMemberGap = betaRect.top - alphaRect.bottom;
      expect(interMemberGap).toBeGreaterThanOrEqual(32);

      const continuationGap =
        alphaMessages[1]!.getBoundingClientRect().top -
        alphaMessages[0]!.getBoundingClientRect().bottom;
      expect(continuationGap).toBeGreaterThanOrEqual(10);
      expect(continuationGap).toBeLessThan(interMemberGap);

      // Human round following a bot turn has even wider vertical breathing room than bot-to-bot turns.
      const ownerMessages = container.querySelectorAll<HTMLElement>(
        '[data-testid="orca-group-owner-message"]',
      );
      expect(ownerMessages).toHaveLength(2);
      const botToHumanGap = ownerMessages[1]!.getBoundingClientRect().top - betaRect.bottom;
      expect(botToHumanGap).toBeGreaterThanOrEqual(36);
      expect(botToHumanGap).toBeGreaterThan(interMemberGap);

      // Member header has top divider + subtle tinted surface; body aligns past avatar with a vertical rail.
      const betaHeader = betaTurn.querySelector<HTMLElement>(
        '[data-testid="orca-group-bot-turn-header"]',
      )!;
      const betaBody = betaTurn.querySelector<HTMLElement>(
        '[data-testid="orca-group-bot-turn-body"]',
      )!;
      const betaRail = betaTurn.querySelector<HTMLElement>(
        '[data-testid="orca-group-bot-turn-rail"]',
      )!;
      const headerStyle = getComputedStyle(betaHeader);
      const bodyStyle = getComputedStyle(betaBody);
      expect(Number.parseFloat(headerStyle.borderTopWidth)).toBeGreaterThanOrEqual(1);
      expect(headerStyle.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
      expect(Number.parseFloat(bodyStyle.paddingLeft)).toBeGreaterThanOrEqual(40);
      expect(betaRail.getBoundingClientRect().height).toBeGreaterThan(0);

      // Status post strip stays compact and restrained relative to turn gaps.
      const postEl = container.querySelector<HTMLElement>(
        '[data-testid="orca-group-status-post"]',
      )!;
      const humanToPostGap =
        postEl.getBoundingClientRect().top - ownerMessages[1]!.getBoundingClientRect().bottom;
      expect(humanToPostGap).toBeLessThan(interMemberGap);
    } finally {
      container.remove();
    }
  });
});
