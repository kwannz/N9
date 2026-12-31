import { scopeThreadRef } from "@n9tools/client-runtime/environment";
import { roomMountedFolders } from "@n9tools/client-runtime/state/rooms";
import {
  MessageId,
  RoomId,
  roomProjectBinding,
  type EnvironmentId,
  type ThreadId,
} from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { part, plural, T, useGT, useMessages } from "gt-react";
import {
  PanelRightCloseIcon,
  PanelRightOpenIcon,
  PlayIcon,
  PlusIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";

import { isElectron } from "~/env";
import { requestConfirmDialog } from "../../confirmDialog";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { observeResize } from "../../lib/observeResize";
import { isElementOfAnyWindow, useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentSnapshotAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { AddMemberDialog } from "../rooms/AddMemberDialog";
import { MemberSessionView } from "../rooms/MemberSessionView";
import { botEnvironment, roomEnvironment } from "../rooms/roomAtoms";
import { useDismissedRoomProposals } from "../rooms/roomDismissedProposals";
import { useRoomsLabsEnabled } from "../rooms/roomLabs";
import { Button } from "../ui/button";
import { Menu, MenuGroupLabel, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { OrcaBotAvatar, OrcaGroupFaces } from "./OrcaBotAvatar";
import { OrcaBotChatPane } from "./OrcaBotChatPane";
import { OrcaBotSettingsPanel, OrcaGroupSettingsPanel } from "./OrcaBotSettingsPanel";
import { OrcaGroupChatPane } from "./OrcaGroupChatPane";
import { OrcaItemDetailPane } from "./OrcaItemDetailPane";
import { OrcaItemsList } from "./OrcaItemsList";
import {
  OrcaBotPanelHeader,
  OrcaGroupPanelHeader,
  OrcaItemsFilterMenu,
  type OrcaGroupHeaderMember,
} from "./OrcaPanelChrome";
import {
  WORKBENCH_ITEM_DEFAULT_STALE_DAYS,
  WORKBENCH_ITEM_NO_FILTER,
  resolveBotEffectiveAvatar,
  useLiveMinuteNow,
  workbenchItemsNeedingOwner,
  type WorkbenchItemFilter,
  type WorkbenchItemLink,
} from "./types";
import {
  activeRoomBotMembers,
  projectBotWorkbenchData,
  projectGroupWorkbenchData,
  useOrcaGroupContextLedger,
  useWorkbenchEnvironmentId,
} from "./useOrcaWorkbenchData";

const RIGHT_WIDTH_STORAGE_KEY = "n9code:orca-workbench-right-width";
const RIGHT_OPEN_STORAGE_KEY = "n9code:orca-workbench-right-open";
const WORKBENCH_RIGHT_DEFAULT_WIDTH = 340;
const WORKBENCH_RIGHT_MIN_WIDTH = 220;
const WORKBENCH_RIGHT_MAX_WIDTH = 560;
const WORKBENCH_CENTER_MIN_WIDTH = 320;
const WORKBENCH_COMPACT_BREAKPOINT = 820;
const DRAG_MOVE_THRESHOLD_PX = 2;
const ALWAYS_ALLOWED = Atom.make(true);

export function clampWorkbenchRightWidth(width: number, containerWidth?: number): number {
  const maxByContainer =
    containerWidth !== undefined && Number.isFinite(containerWidth) && containerWidth > 0
      ? Math.max(WORKBENCH_RIGHT_MIN_WIDTH, Math.floor(containerWidth - WORKBENCH_CENTER_MIN_WIDTH))
      : WORKBENCH_RIGHT_MAX_WIDTH;
  const upperBound = Math.min(WORKBENCH_RIGHT_MAX_WIDTH, maxByContainer);
  if (!Number.isFinite(width)) return Math.min(WORKBENCH_RIGHT_DEFAULT_WIDTH, upperBound);
  return Math.max(WORKBENCH_RIGHT_MIN_WIDTH, Math.min(upperBound, Math.round(width)));
}

function isEditableElement(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
  );
}

export function OrcaWorkbenchShell(props: {
  readonly title: string;
  readonly headerContent?: ReactNode;
  readonly headerActions?: ReactNode;
  readonly center: ReactNode;
  readonly rightPanel: ReactNode;
  readonly defaultRightOpen?: boolean;
  /** Opens the compact drawer immediately when landing directly on Settings or Member settings. */
  readonly initialCompactDrawerOpen?: boolean;
  readonly drawerSyncKey?: string;
}) {
  const gt = useGT();
  const ownerWindow = useOwnerWindow();
  const [rootElement, setRootElement] = useState<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState<number>(1200);
  const compact = containerWidth < WORKBENCH_COMPACT_BREAKPOINT;

  const [savedRightWidth, setSavedRightWidth] = useLocalStorage(
    RIGHT_WIDTH_STORAGE_KEY,
    WORKBENCH_RIGHT_DEFAULT_WIDTH,
    Schema.Finite,
  );
  const [rightOpen, setRightOpen] = useLocalStorage(
    RIGHT_OPEN_STORAGE_KEY,
    props.defaultRightOpen ?? true,
    Schema.Boolean,
  );
  const syncKey = `${props.drawerSyncKey ?? "default"}:${props.initialCompactDrawerOpen === true ? "open" : "closed"}`;
  const [drawerState, setDrawerState] = useState<{
    readonly key: string;
    readonly open: boolean;
  }>(() => ({
    key: syncKey,
    open: props.initialCompactDrawerOpen === true,
  }));
  const drawerOpen =
    drawerState.key === syncKey ? drawerState.open : props.initialCompactDrawerOpen === true;
  const setDrawerOpen = (next: boolean) => {
    setDrawerState({ key: syncKey, open: next });
  };

  const toggleButtonRef = useRef<HTMLButtonElement | null>(null);
  const drawerPanelRef = useRef<HTMLElement | null>(null);
  const [draggingWidth, setDraggingWidth] = useState<number | null>(null);
  const dragSessionRef = useRef<{
    readonly startX: number;
    readonly startWidth: number;
    latestWidth: number;
    moved: boolean;
  } | null>(null);

  const isResizing = draggingWidth !== null;

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- measures container width so right panel clamps to containerWidth - 320 and switches to compact drawer below 820px
  useLayoutEffect(() => {
    if (rootElement === null) return;
    const apply = (width: number) => {
      if (width <= 0) return;
      const rounded = Math.round(width);
      setContainerWidth((current) => (current === rounded ? current : rounded));
    };
    apply(rootElement.getBoundingClientRect().width);
    return observeResize(rootElement, (entries) => {
      const entry = entries[entries.length - 1];
      if (entry !== undefined) apply(entry.contentRect.width);
    });
  }, [rootElement]);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- tracks right panel horizontal drag across the owner window and persists width only when dragged
  useEffect(() => {
    if (!isResizing) return;
    const onMouseMove = (event: globalThis.MouseEvent) => {
      const session = dragSessionRef.current;
      if (session === null) return;
      const deltaX = session.startX - event.clientX;
      if (Math.abs(deltaX) >= DRAG_MOVE_THRESHOLD_PX) {
        session.moved = true;
      }
      const next = clampWorkbenchRightWidth(session.startWidth + deltaX, containerWidth);
      session.latestWidth = next;
      setDraggingWidth(next);
    };
    const onMouseUp = () => {
      const session = dragSessionRef.current;
      dragSessionRef.current = null;
      setDraggingWidth(null);
      if (session !== null && session.moved) {
        setSavedRightWidth(session.latestWidth);
      }
    };
    ownerWindow.addEventListener("mousemove", onMouseMove);
    ownerWindow.addEventListener("mouseup", onMouseUp);
    return () => {
      ownerWindow.removeEventListener("mousemove", onMouseMove);
      ownerWindow.removeEventListener("mouseup", onMouseUp);
    };
  }, [containerWidth, isResizing, ownerWindow, setSavedRightWidth]);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- focuses the compact modal drawer on open, traps Tab, handles Escape outside inputs/composing, and restores focus on close
  useEffect(() => {
    if (!compact || !drawerOpen) return;
    const panel = drawerPanelRef.current;
    if (panel === null) return;
    const doc = panel.ownerDocument;
    const previousFocus = doc.activeElement;
    panel.focus();

    const focusableElements = () => [
      ...panel.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ];

    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
      if (event.key === "Escape") {
        if (isEditableElement(event.target)) return;
        event.preventDefault();
        setDrawerState({ key: syncKey, open: false });
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = focusableElements();
      if (focusable.length === 0) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = doc.activeElement;
      if (event.shiftKey && (active === first || active === panel)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    // Register in bubble phase so inner panes (detail/settings) can consume Escape first.
    ownerWindow.addEventListener("keydown", onKeyDown);
    return () => {
      ownerWindow.removeEventListener("keydown", onKeyDown);
      if (
        previousFocus !== null &&
        isElementOfAnyWindow(previousFocus) &&
        previousFocus.isConnected &&
        "focus" in previousFocus &&
        typeof previousFocus.focus === "function"
      ) {
        previousFocus.focus();
      } else {
        toggleButtonRef.current?.focus();
      }
    };
  }, [compact, drawerOpen, ownerWindow, syncKey]);

  const effectiveWidth = clampWorkbenchRightWidth(draggingWidth ?? savedRightWidth, containerWidth);
  const panelShown = compact ? drawerOpen : rightOpen;

  const handleTogglePanel = () => {
    if (compact) {
      setDrawerOpen(!drawerOpen);
    } else {
      setRightOpen(!rightOpen);
    }
  };

  const handleResizeMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    if (event.detail >= 2) {
      event.preventDefault();
      dragSessionRef.current = null;
      setDraggingWidth(null);
      setSavedRightWidth(WORKBENCH_RIGHT_DEFAULT_WIDTH);
      return;
    }
    event.preventDefault();
    dragSessionRef.current = {
      startX: event.clientX,
      startWidth: effectiveWidth,
      latestWidth: effectiveWidth,
      moved: false,
    };
    setDraggingWidth(effectiveWidth);
  };

  return (
    <SidebarInset
      {...workspaceAreaProps("rooms", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div
        ref={setRootElement}
        data-testid="orca-workbench-shell"
        className="relative flex min-h-0 min-w-0 flex-1 flex-col"
      >
        <WorkspacePageHeader electron={isElectron} className="border-b border-border/60">
          {props.headerContent ?? (
            <h1 className="min-w-0 flex-1 truncate font-semibold text-sm text-foreground">
              {props.title}
            </h1>
          )}
          {props.headerActions === undefined ? null : (
            <div className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
              {props.headerActions}
            </div>
          )}
          <Button
            ref={toggleButtonRef}
            size="icon-sm"
            variant="ghost"
            aria-label={panelShown ? gt`Hide activity panel` : gt`Show activity panel`}
            aria-pressed={panelShown}
            onClick={handleTogglePanel}
          >
            {panelShown ? (
              <PanelRightCloseIcon aria-hidden="true" />
            ) : (
              <PanelRightOpenIcon aria-hidden="true" />
            )}
          </Button>
        </WorkspacePageHeader>

        <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
          <div
            inert={compact && drawerOpen}
            className="flex min-h-0 min-w-0 flex-1 flex-col sm:min-w-[320px]"
          >
            {props.center}
          </div>

          {!compact && rightOpen ? (
            <>
              <div
                role="separator"
                tabIndex={0}
                aria-orientation="vertical"
                aria-valuenow={effectiveWidth}
                aria-label={gt`Resize activity panel`}
                className={cn(
                  "group relative z-10 w-1.5 shrink-0 cursor-col-resize border-s border-border/70 outline-none focus-visible:bg-ring/15",
                  isResizing && "bg-ring/15",
                )}
                onMouseDown={handleResizeMouseDown}
                onKeyDown={(event) => {
                  if (event.key === "ArrowLeft") {
                    event.preventDefault();
                    setSavedRightWidth(
                      clampWorkbenchRightWidth(effectiveWidth + 16, containerWidth),
                    );
                  } else if (event.key === "ArrowRight") {
                    event.preventDefault();
                    setSavedRightWidth(
                      clampWorkbenchRightWidth(effectiveWidth - 16, containerWidth),
                    );
                  }
                }}
              />
              <aside
                data-testid="orca-workbench-right-panel"
                aria-label={gt`Activity and items`}
                className="@container flex min-h-0 shrink-0 flex-col overflow-hidden bg-background"
                style={{ width: `${effectiveWidth}px` }}
              >
                {props.rightPanel}
              </aside>
            </>
          ) : null}

          {compact && drawerOpen ? (
            <div
              className="absolute inset-0 z-30 flex justify-end bg-background/60"
              onClick={() => setDrawerOpen(false)}
            >
              <aside
                ref={drawerPanelRef}
                role="dialog"
                aria-modal="true"
                aria-label={gt`Activity and items`}
                tabIndex={-1}
                data-testid="orca-workbench-right-drawer"
                className="@container flex h-full w-[340px] max-w-[92%] flex-col overflow-hidden border-s border-border bg-background shadow-2xl outline-none"
                onClick={(event) => event.stopPropagation()}
              >
                <div className="flex shrink-0 items-center justify-end border-b border-border/60 px-2 py-1">
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Close panel`}
                    onClick={() => setDrawerOpen(false)}
                  >
                    <XIcon aria-hidden="true" />
                  </Button>
                </div>
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  {props.rightPanel}
                </div>
              </aside>
            </div>
          ) : null}
        </div>
      </div>
    </SidebarInset>
  );
}

function LabsDisabledView() {
  return (
    <SidebarInset {...workspaceAreaProps("rooms", 1)} className="h-dvh">
      <WorkspacePageHeader electron={isElectron} className="border-b" />
      <div className="mx-auto flex max-w-md flex-col items-center gap-3 p-8 text-center">
        <h1 className="font-semibold text-xl">
          <T>N9 Bots are off</T>
        </h1>
        <p className="text-muted-foreground text-sm">
          <T>Turn on N9 Bots in Labs to open N9 Bots from the command palette.</T>
        </p>
        <Button render={<Link to="/settings/labs" />}>
          <T>Open Labs</T>
        </Button>
      </div>
    </SidebarInset>
  );
}

function DisconnectedEnvironmentView(props: { readonly askedEnv: string | undefined }) {
  return (
    <SidebarInset {...workspaceAreaProps("rooms", 1)} className="h-dvh">
      <WorkspacePageHeader electron={isElectron} className="border-b" />
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
        <p className="font-medium">
          {props.askedEnv === undefined ? (
            <T>Connect an environment to use N9 Bots.</T>
          ) : (
            <T>This environment is not connected.</T>
          )}
        </p>
        <p className="max-w-sm text-muted-foreground text-sm">
          <T>Connect an environment in Settings to start using N9 Bots.</T>
        </p>
      </div>
    </SidebarInset>
  );
}

function ConnectedBotWorkbench(props: {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
  readonly initialRightView: "items" | "settings";
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const ownerWindow = useOwnerWindow();
  const now = useLiveMinuteNow();
  const { dismissed } = useDismissedRoomProposals();

  const botQuery = useEnvironmentQuery(
    botEnvironment.get({ environmentId: props.environmentId, input: { botId: props.botId } }),
  );
  const roomsQuery = useEnvironmentQuery(
    roomEnvironment.list({ environmentId: props.environmentId, input: {} }),
  );
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  // Keep global failure reporting enabled on commands without a dedicated inline error surface.
  const acceptPending = useAtomCommand(roomEnvironment.acceptPending);

  const scopeKey = `${props.environmentId}:${props.botId}:${props.initialRightView}`;
  const [panelState, setPanelState] = useState<{
    readonly scope: string;
    readonly mode: "items" | "settings";
    readonly selectedItemUid: string | null;
    readonly filter: WorkbenchItemFilter;
  }>(() => ({
    scope: scopeKey,
    mode: props.initialRightView,
    selectedItemUid: null,
    filter: WORKBENCH_ITEM_NO_FILTER,
  }));

  const current =
    panelState.scope === scopeKey
      ? panelState
      : {
          scope: scopeKey,
          mode: props.initialRightView,
          selectedItemUid: null,
          filter: WORKBENCH_ITEM_NO_FILTER,
        };

  const updatePanel = (
    patch: Partial<{
      readonly mode: "items" | "settings";
      readonly selectedItemUid: string | null;
      readonly filter: WorkbenchItemFilter;
    }>,
  ) => {
    setPanelState({
      ...current,
      ...patch,
      scope: scopeKey,
    });
  };

  const handleCloseSettings = () => {
    if (props.initialRightView === "settings") {
      void navigate({
        to: "/bots/$botId",
        params: { botId: props.botId },
        search: { env: props.environmentId },
      });
      return;
    }
    updatePanel({ mode: "items" });
  };

  const bot = botQuery.data;
  if (botQuery.error !== null && bot === null) {
    return (
      <OrcaWorkbenchShell
        title={gt`Bot`}
        center={
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
            <p role="alert" className="max-w-sm text-destructive text-sm">
              {botQuery.error}
            </p>
            <Button size="compact" variant="outline" onClick={() => botQuery.refresh()}>
              <T>Retry</T>
            </Button>
          </div>
        }
        rightPanel={null}
      />
    );
  }
  if (bot === null) {
    return (
      <OrcaWorkbenchShell
        title={gt`Bot`}
        center={
          <div className="flex min-h-0 flex-1 items-center justify-center p-8 text-center">
            <p role="status" className="text-sm text-muted-foreground">
              {botQuery.isPending ? <T>Loading Bot…</T> : <T>That Bot is not available.</T>}
            </p>
          </div>
        }
        rightPanel={null}
      />
    );
  }

  const rooms = roomsQuery.data?.rooms ?? [];
  const activeRoomCount = rooms.filter(
    (summary) =>
      summary.room.archivedAt === null &&
      summary.members.some(
        (member) =>
          member.kind === "bot" &&
          member.status !== "removed" &&
          (member.sourceBotId === bot.botId || member.botId === bot.botId),
      ),
  ).length;

  const openThread = (threadId: ThreadId) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: props.environmentId, threadId },
    });
  };

  const openRoom = (roomId: RoomId) => {
    void navigate({
      to: "/rooms/$roomId",
      params: { roomId },
      search: { env: props.environmentId },
    });
  };

  const handleOpenLink = (link: WorkbenchItemLink) => {
    if (link.kind === "thread") {
      openThread(link.ref as ThreadId);
    } else if (link.href !== undefined) {
      ownerWindow.open(link.href, "_blank", "noopener,noreferrer");
    }
  };

  const projected = projectBotWorkbenchData({
    bot,
    rooms,
    snapshot,
    dismissedProposals: dismissed,
    onOpenThread: openThread,
    onOpenRoom: openRoom,
    onApproveProposal: async (roomId, deliveryId) => {
      const result = await acceptPending({
        environmentId: props.environmentId,
        input: { roomId, deliveryId: MessageId.make(deliveryId) },
      });
      if (result._tag === "Success") {
        roomsQuery.refresh();
      }
    },
    now,
  });

  const selectedItem =
    current.selectedItemUid === null
      ? null
      : (projected.items.find((item) => item.uid === current.selectedItemUid) ?? null);

  const needsYouCount =
    projected.asks.length +
    workbenchItemsNeedingOwner(projected.items, WORKBENCH_ITEM_DEFAULT_STALE_DAYS, now);

  const botStatusLabel =
    bot.status === "deleted"
      ? gt`Deleted`
      : needsYouCount > 0 && projected.workingCount > 0
        ? gt`${{ needsYou: needsYouCount }} need you · ${{ working: projected.workingCount }} working`
        : needsYouCount > 0
          ? gt`${{ count: needsYouCount }} need you`
          : projected.workingCount > 0
            ? gt`Working`
            : gt`Idle`;

  const botHeaderContent = (
    <div className="flex min-w-0 flex-1 items-center gap-2">
      <OrcaBotAvatar
        id={bot.botId}
        name={bot.name}
        avatar={resolveBotEffectiveAvatar(bot)}
        className="size-6 shrink-0 rounded-md text-3xs"
      />
      <h1 className="min-w-0 truncate font-semibold text-sm text-foreground">{bot.name}</h1>
      <span className="shrink-0 rounded-full bg-foreground/[0.05] px-2 py-0.5 text-3xs font-medium text-muted-foreground">
        {botStatusLabel}
      </span>
    </div>
  );

  const botThread =
    bot.standaloneThreadId === null
      ? undefined
      : snapshot?.threads.find((thread) => thread.id === bot.standaloneThreadId);
  const botCwd =
    botThread?.worktreePath ??
    snapshot?.projects.find((project) => project.id === botThread?.projectId)?.workspaceRoot;
  const botPanelRef =
    bot.standaloneThreadId === null
      ? undefined
      : scopeThreadRef(props.environmentId, bot.standaloneThreadId);

  const rightPanel =
    current.mode === "settings" ? (
      <OrcaBotSettingsPanel
        environmentId={props.environmentId}
        bot={bot}
        activeRoomCount={activeRoomCount}
        onBack={handleCloseSettings}
        onSoftDeleted={() => roomsQuery.refresh()}
        onDeletedHard={() => {
          roomsQuery.refresh();
          void navigate({
            to: "/bots",
            search: { env: props.environmentId },
            replace: true,
          });
        }}
      />
    ) : selectedItem !== null ? (
      <OrcaItemDetailPane
        item={selectedItem}
        environmentId={props.environmentId}
        threadRef={botPanelRef}
        cwd={botCwd}
        panelRoot={botCwd}
        onBack={() => updatePanel({ selectedItemUid: null })}
        onOpenLink={handleOpenLink}
      />
    ) : (
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pt-2 pr-2 pb-4 pl-3.5">
        <OrcaBotPanelHeader
          needsYouCount={needsYouCount}
          filter={
            <OrcaItemsFilterMenu
              filter={current.filter}
              onFilterChange={(filter) => updatePanel({ filter })}
            />
          }
          onOpenSettings={() => updatePanel({ mode: "settings", selectedItemUid: null })}
        />
        <div className="mt-2 flex flex-col gap-3.5">
          <OrcaItemsList
            scopeKey={scopeKey}
            asks={projected.asks}
            items={projected.items}
            filter={current.filter}
            onOpenItem={(item) => updatePanel({ selectedItemUid: item.uid })}
          />
        </div>
      </div>
    );

  return (
    <OrcaWorkbenchShell
      title={bot.name}
      headerContent={botHeaderContent}
      defaultRightOpen
      initialCompactDrawerOpen={props.initialRightView === "settings"}
      drawerSyncKey={scopeKey}
      center={
        <OrcaBotChatPane
          key={`${props.environmentId}:${bot.botId}`}
          environmentId={props.environmentId}
          bot={bot}
          onDeletedHard={() => {
            roomsQuery.refresh();
            void navigate({
              to: "/bots",
              search: { env: props.environmentId },
              replace: true,
            });
          }}
        />
      }
      rightPanel={rightPanel}
    />
  );
}

function ConnectedGroupWorkbench(props: {
  readonly environmentId: EnvironmentId;
  readonly roomId: RoomId;
  readonly memberId: string | undefined;
  readonly threadId: string | undefined;
  readonly memberSettingsId: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const ownerWindow = useOwnerWindow();
  const now = useLiveMinuteNow();
  const { dismissed } = useDismissedRoomProposals();

  const summaryQuery = useEnvironmentQuery(
    roomEnvironment.get({ environmentId: props.environmentId, input: { roomId: props.roomId } }),
  );
  const botsQuery = useEnvironmentQuery(
    botEnvironment.list({ environmentId: props.environmentId, input: {} }),
  );
  const scheduledTasksQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId: props.environmentId, input: {} }),
    m,
  );
  const ledger = useOrcaGroupContextLedger(props.environmentId, props.roomId);
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));

  // Keep global failure reporting enabled on commands without a dedicated inline error surface.
  const stopRoom = useAtomCommand(roomEnvironment.stop);
  const resumeRoom = useAtomCommand(roomEnvironment.resume);
  const archiveRoom = useAtomCommand(roomEnvironment.archive);
  const unarchiveRoom = useAtomCommand(roomEnvironment.unarchive);
  const deleteRoom = useAtomCommand(roomEnvironment.delete);

  const canOperate = useAtomValue(
    roomEnvironment.postMessage.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canInstantiate = useAtomValue(
    roomEnvironment.instantiateMember.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canArchive = useAtomValue(
    roomEnvironment.archive.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canUnarchive = useAtomValue(
    roomEnvironment.unarchive.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canDelete = useAtomValue(
    roomEnvironment.delete.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );

  const initialMode: "items" | "settings" =
    props.memberSettingsId !== undefined ? "settings" : "items";
  const [addMemberOpen, setAddMemberOpen] = useState(false);
  const scopeKey = `${props.environmentId}:${props.roomId}:${props.memberSettingsId ?? ""}`;
  const [panelState, setPanelState] = useState<{
    readonly scope: string;
    readonly mode: "items" | "settings";
    readonly selectedItemUid: string | null;
    readonly filter: WorkbenchItemFilter;
  }>(() => ({
    scope: scopeKey,
    mode: initialMode,
    selectedItemUid: null,
    filter: WORKBENCH_ITEM_NO_FILTER,
  }));

  const current =
    panelState.scope === scopeKey
      ? panelState
      : {
          scope: scopeKey,
          mode: initialMode,
          selectedItemUid: null,
          filter: WORKBENCH_ITEM_NO_FILTER,
        };

  const updatePanel = (
    patch: Partial<{
      readonly mode: "items" | "settings";
      readonly selectedItemUid: string | null;
      readonly filter: WorkbenchItemFilter;
    }>,
  ) => {
    setPanelState({ ...current, ...patch, scope: scopeKey });
  };

  const handleCloseGroupSettings = () => {
    if (props.memberSettingsId !== undefined) {
      void navigate({
        to: "/rooms/$roomId",
        params: { roomId: props.roomId },
        search: { env: props.environmentId },
        replace: true,
      });
      return;
    }
    updatePanel({ mode: "items" });
  };

  const summary = summaryQuery.data;
  if (summaryQuery.error !== null && summary === null) {
    return (
      <OrcaWorkbenchShell
        title={gt`Group`}
        center={
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
            <p role="alert" className="max-w-sm text-destructive text-sm">
              {summaryQuery.error}
            </p>
            <Button size="compact" variant="outline" onClick={() => summaryQuery.refresh()}>
              <T>Retry</T>
            </Button>
          </div>
        }
        rightPanel={null}
      />
    );
  }
  if (summary === null) {
    return (
      <OrcaWorkbenchShell
        title={gt`Group`}
        center={
          <div className="flex min-h-0 flex-1 items-center justify-center p-8 text-center">
            <p role="status" className="text-sm text-muted-foreground">
              {summaryQuery.isPending ? <T>Loading group…</T> : <T>That group is not available.</T>}
            </p>
          </div>
        }
        rightPanel={null}
      />
    );
  }

  const archived = summary.room.archivedAt !== null;
  const legacyRoom = roomProjectBinding(summary.room) !== "project";
  const botById = new Map((botsQuery.data?.bots ?? []).map((bot) => [bot.botId, bot]));
  const members = activeRoomBotMembers(summary.members);

  const openThread = (threadId: ThreadId) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: props.environmentId, threadId },
    });
  };

  const handleOpenLink = (link: WorkbenchItemLink) => {
    if (link.kind === "thread") {
      openThread(link.ref as ThreadId);
    } else if (link.href !== undefined) {
      ownerWindow.open(link.href, "_blank", "noopener,noreferrer");
    }
  };

  const focusApprovalDock = () => {
    const docks = ownerWindow.document.querySelectorAll<HTMLElement>("[data-room-approval-dock]");
    const dock = [...docks].find((el) => el.dataset.roomApprovalDock === props.roomId) ?? null;
    if (dock === null) return;
    dock.scrollIntoView({ block: "nearest", behavior: "smooth" });
    dock.focus({ preventScroll: true });
  };

  const projected = projectGroupWorkbenchData({
    summary,
    ledger,
    snapshot,
    dismissedProposals: dismissed,
    onOpenThread: openThread,
    onFocusProposal: focusApprovalDock,
    now,
  });

  const headerMembers: OrcaGroupHeaderMember[] = members.map((member) => {
    const linkedBotId = member.sourceBotId ?? member.botId;
    const linkedBot = linkedBotId == null ? undefined : botById.get(linkedBotId);
    const statusLabel =
      member.health === "working"
        ? gt`Working`
        : member.health === "waiting"
          ? gt`Needs you`
          : member.health === "stalled"
            ? gt`Stalled`
            : member.health === "crashed"
              ? gt`Crashed`
              : gt`Idle`;
    return {
      memberId: member.memberId,
      botId: linkedBotId,
      id: linkedBotId ?? member.memberId,
      name: member.name,
      avatar: linkedBot === undefined ? null : resolveBotEffectiveAvatar(linkedBot),
      statusLabel,
    };
  });

  const filterMembers = members.map((member) => {
    const ownerBotId = member.sourceBotId ?? member.botId ?? member.memberId;
    const openCount = projected.items.filter(
      (item) =>
        item.ownerBotId === ownerBotId && item.status !== "done" && item.status !== "canceled",
    ).length;
    return { botId: ownerBotId, name: member.name, openCount };
  });

  const selectedItem =
    current.selectedItemUid === null
      ? null
      : (projected.items.find((item) => item.uid === current.selectedItemUid) ?? null);

  const needsYouCount =
    projected.asks.length +
    workbenchItemsNeedingOwner(projected.items, WORKBENCH_ITEM_DEFAULT_STALE_DAYS, now);

  const handleTogglePause = async () => {
    if (!canOperate || archived) return;
    if (summary.state.paused) {
      await resumeRoom({ environmentId: props.environmentId, input: { roomId: props.roomId } });
    } else {
      await stopRoom({ environmentId: props.environmentId, input: { roomId: props.roomId } });
    }
  };

  const handleToggleArchive = async () => {
    if (archived) {
      if (!canUnarchive) return;
      await unarchiveRoom({ environmentId: props.environmentId, input: { roomId: props.roomId } });
    } else {
      if (!canArchive) return;
      await archiveRoom({ environmentId: props.environmentId, input: { roomId: props.roomId } });
    }
  };

  const handleDeleteRoom = async () => {
    if (!canDelete) return;
    const activeTaskCount = (scheduledTasksQuery.data?.tasks ?? []).filter(
      (task) => task.roomId === props.roomId && task.enabled,
    ).length;
    const confirmMessage =
      activeTaskCount > 0
        ? gt`Delete ${{ name: summary.room.name }}? Its timeline and Context Hub data are removed permanently. Member threads remain as read-only archived records, and ${plural({ count: activeTaskCount }, { one: part`${{ count: activeTaskCount }} active scheduled task`, other: part`${{ count: activeTaskCount }} active scheduled tasks` })} targeting this room will be paused.`
        : gt`Delete ${{ name: summary.room.name }}? Its timeline and Context Hub data are removed permanently. Member threads remain as read-only archived records.`;
    const confirmed = await (requestConfirmDialog(
      confirmMessage,
      { variant: "destructive" },
      ownerWindow,
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    const result = await deleteRoom({
      environmentId: props.environmentId,
      input: { roomId: props.roomId },
    });
    if (result._tag === "Success") {
      void navigate({
        to: "/rooms",
        search: { env: props.environmentId },
        replace: true,
      });
    }
  };

  const handleSelectMember = (memberId: string, botId: string | null) => {
    if (botId !== null && botById.has(botId)) {
      void navigate({
        to: "/bots/$botId",
        params: { botId },
        search: { env: props.environmentId },
      });
      return;
    }
    void navigate({
      to: "/rooms/$roomId",
      params: { roomId: props.roomId },
      search: { env: props.environmentId, member: memberId },
    });
  };

  const groupStatusLabel = archived
    ? gt`Archived`
    : summary.state.paused
      ? gt`Stopped`
      : needsYouCount > 0 && projected.workingCount > 0
        ? gt`${{ needsYou: needsYouCount }} need you · ${{ working: projected.workingCount }} working`
        : needsYouCount > 0
          ? gt`${{ count: needsYouCount }} need you`
          : projected.workingCount > 0
            ? gt`${{ count: projected.workingCount }} working`
            : gt`${plural(
                { count: headerMembers.length },
                {
                  one: part`${{ count: headerMembers.length }} member`,
                  other: part`${{ count: headerMembers.length }} members`,
                },
              )}`;

  const groupHeaderContent = (
    <div className="flex min-w-0 flex-1 items-center gap-2 [-webkit-app-region:no-drag]">
      <Menu>
        <MenuTrigger
          aria-label={gt`Group members`}
          className="flex shrink-0 cursor-pointer items-center justify-center rounded-full p-0.5 outline-hidden ring-ring transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset"
        >
          <OrcaGroupFaces
            members={headerMembers}
            fallbackName={summary.room.name}
            slot={28}
            ringClassName="ring-background"
          />
        </MenuTrigger>
        <MenuPopup align="start">
          <MenuGroupLabel>
            <T>Members</T>
          </MenuGroupLabel>
          {headerMembers.length === 0 ? (
            <MenuItem disabled>
              <T>No bot members yet</T>
            </MenuItem>
          ) : (
            headerMembers.map((member) => (
              <MenuItem
                key={member.memberId}
                onClick={() => handleSelectMember(member.memberId, member.botId)}
              >
                <OrcaBotAvatar
                  id={member.id}
                  name={member.name}
                  avatar={member.avatar}
                  className="size-5 rounded-full text-3xs"
                />
                <span className="min-w-0 flex-1 truncate">{member.name}</span>
                <span className="shrink-0 text-xs text-muted-foreground">{member.statusLabel}</span>
              </MenuItem>
            ))
          )}
          {!archived && !legacyRoom ? (
            <>
              <MenuSeparator />
              <MenuItem disabled={!canInstantiate} onClick={() => setAddMemberOpen(true)}>
                <PlusIcon aria-hidden="true" />
                <T>Add member</T>
              </MenuItem>
            </>
          ) : null}
        </MenuPopup>
      </Menu>
      <h1 className="min-w-0 truncate font-semibold text-sm text-foreground">
        {summary.room.name}
      </h1>
      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-foreground/[0.05] px-2 py-0.5 text-3xs font-medium text-muted-foreground">
        {projected.workingCount > 0 && !archived && !summary.state.paused ? (
          <span className="size-1.5 rounded-full bg-agent-working" aria-hidden="true" />
        ) : null}
        {groupStatusLabel}
      </span>
    </div>
  );

  const groupHeaderActions = archived ? null : (
    <Button
      size="compact"
      variant="ghost"
      disabled={!canOperate || (summary.state.paused && legacyRoom)}
      onClick={() => void handleTogglePause()}
    >
      {summary.state.paused ? (
        <>
          <PlayIcon aria-hidden="true" />
          <T>Resume</T>
        </>
      ) : (
        <>
          <SquareIcon aria-hidden="true" />
          <T>Stop</T>
        </>
      )}
    </Button>
  );

  const roomPanelRef = scopeThreadRef(props.environmentId, summary.room.hostThreadId);
  const roomWorkspaceRoots = [
    ...new Set(
      [
        summary.room.projectId,
        ...roomMountedFolders(summary.room).map((folder) => folder.projectId),
      ]
        .map(
          (projectId) =>
            snapshot?.projects.find((project) => project.id === projectId)?.workspaceRoot,
        )
        .filter((root): root is string => Boolean(root)),
    ),
  ];
  const roomPrimaryCwd = roomWorkspaceRoots[0];

  const rightPanel =
    current.mode === "settings" ? (
      <OrcaGroupSettingsPanel
        environmentId={props.environmentId}
        summary={summary}
        highlightMemberId={props.memberSettingsId}
        canOperate={canOperate}
        canAddMember={canInstantiate}
        canArchive={archived ? canUnarchive : canArchive}
        canDelete={canDelete}
        onBack={handleCloseGroupSettings}
        onAddMember={() => setAddMemberOpen(true)}
        onOpenMember={handleSelectMember}
        onToggleArchive={() => void handleToggleArchive()}
        onDeleteRoom={() => void handleDeleteRoom()}
      />
    ) : selectedItem !== null ? (
      <OrcaItemDetailPane
        item={selectedItem}
        showOwner
        environmentId={props.environmentId}
        threadRef={roomPanelRef}
        cwd={roomPrimaryCwd}
        panelRoot={roomPrimaryCwd}
        agentDirectories={() => roomWorkspaceRoots}
        onBack={() => updatePanel({ selectedItemUid: null })}
        onOpenLink={handleOpenLink}
      />
    ) : (
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pt-2 pr-2 pb-4 pl-3.5">
        <OrcaGroupPanelHeader
          needsYouCount={needsYouCount}
          filter={
            <OrcaItemsFilterMenu
              filter={current.filter}
              onFilterChange={(filter) => updatePanel({ filter })}
              members={filterMembers}
            />
          }
          onOpenSettings={() => updatePanel({ mode: "settings", selectedItemUid: null })}
        />
        <div className="mt-2 flex flex-col gap-3.5">
          <OrcaItemsList
            scopeKey={scopeKey}
            asks={projected.asks}
            items={projected.items}
            filter={current.filter}
            showOwnerFace
            onOpenItem={(item) => updatePanel({ selectedItemUid: item.uid })}
          />
        </div>
      </div>
    );

  return (
    <>
      <OrcaWorkbenchShell
        title={summary.room.name}
        headerContent={groupHeaderContent}
        headerActions={groupHeaderActions}
        defaultRightOpen
        initialCompactDrawerOpen={props.memberSettingsId !== undefined}
        drawerSyncKey={scopeKey}
        center={
          props.memberId !== undefined ? (
            <MemberSessionView
              key={`${props.environmentId}:${props.roomId}:${props.memberId}`}
              environmentId={props.environmentId}
              roomId={props.roomId}
              memberId={props.memberId}
              initialSummary={summary}
              threadId={props.threadId}
            />
          ) : (
            <OrcaGroupChatPane
              key={`${props.environmentId}:${props.roomId}`}
              environmentId={props.environmentId}
              roomId={props.roomId}
              summary={summary}
              onOpenThread={openThread}
            />
          )
        }
        rightPanel={rightPanel}
      />
      <AddMemberDialog
        environmentId={props.environmentId}
        room={summary}
        open={addMemberOpen}
        onOpenChange={setAddMemberOpen}
      />
    </>
  );
}

export function OrcaBotWorkbenchRoutePage(props?: {
  readonly initialRightView?: "items" | "settings";
}) {
  const labsEnabled = useRoomsLabsEnabled();
  const search = useSearch({ from: "/_chat/bots" });
  const params = useParams({ strict: false });
  const botId = typeof params.botId === "string" ? params.botId : "";
  const environmentId = useWorkbenchEnvironmentId(search.env);

  if (!labsEnabled) return <LabsDisabledView />;
  if (environmentId === null) return <DisconnectedEnvironmentView askedEnv={search.env} />;

  return (
    <ConnectedBotWorkbench
      environmentId={environmentId}
      botId={botId}
      initialRightView={props?.initialRightView ?? "items"}
    />
  );
}

export function OrcaBotSettingsRoutePage() {
  return <OrcaBotWorkbenchRoutePage initialRightView="settings" />;
}

export function OrcaGroupWorkbenchRoutePage() {
  const labsEnabled = useRoomsLabsEnabled();
  const search = useSearch({ from: "/_chat/rooms" });
  const params = useParams({ from: "/_chat/rooms/$roomId" });
  const environmentId = useWorkbenchEnvironmentId(search.env);

  if (!labsEnabled) return <LabsDisabledView />;
  if (environmentId === null) return <DisconnectedEnvironmentView askedEnv={search.env} />;

  return (
    <ConnectedGroupWorkbench
      environmentId={environmentId}
      roomId={RoomId.make(params.roomId)}
      memberId={search.member}
      threadId={search.thread}
      memberSettingsId={search.memberSettings}
    />
  );
}
