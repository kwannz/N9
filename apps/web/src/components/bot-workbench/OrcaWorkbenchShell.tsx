import { MessageId, RoomId, type EnvironmentId, type ThreadId } from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { part, plural, T, useGT, useMessages } from "gt-react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  PanelRightCloseIcon,
  PanelRightOpenIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  SquareIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";

import { isElectron } from "~/env";
import { requestConfirmDialog } from "../../confirmDialog";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useObservedWidth } from "../../hooks/useObservedWidth";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentSnapshotAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { AddMemberDialog } from "../rooms/AddMemberDialog";
import { MemberSessionView } from "../rooms/MemberSessionView";
import { botEnvironment, roomEnvironment } from "../rooms/roomAtoms";
import { useRoomsLabsEnabled } from "../rooms/roomLabs";
import { Button } from "../ui/button";
import { MenuItem, MenuSeparator } from "../ui/menu";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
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
const WORKBENCH_COMPACT_BREAKPOINT = 820;
const ALWAYS_ALLOWED = Atom.make(true);

function clampRightWidth(width: number): number {
  return Math.max(
    WORKBENCH_RIGHT_MIN_WIDTH,
    Math.min(WORKBENCH_RIGHT_MAX_WIDTH, Math.round(width)),
  );
}

export function OrcaWorkbenchShell(props: {
  readonly title: string;
  readonly center: ReactNode;
  readonly rightPanel: ReactNode;
  readonly defaultRightOpen?: boolean;
}) {
  const gt = useGT();
  const ownerWindow = useOwnerWindow();
  const [rootRef, compact] = useObservedWidth<HTMLDivElement>(WORKBENCH_COMPACT_BREAKPOINT);
  const [savedRightWidth, setSavedRightWidth] = useLocalStorage(
    RIGHT_WIDTH_STORAGE_KEY,
    WORKBENCH_RIGHT_DEFAULT_WIDTH,
    Schema.Number,
  );
  const [rightOpen, setRightOpen] = useLocalStorage(
    RIGHT_OPEN_STORAGE_KEY,
    props.defaultRightOpen ?? true,
    Schema.Boolean,
  );
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [draggingWidth, setDraggingWidth] = useState<number | null>(null);
  const dragSessionRef = useRef<{
    readonly startX: number;
    readonly startWidth: number;
    latestWidth: number;
  } | null>(null);

  const isResizing = draggingWidth !== null;

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- tracks right panel horizontal drag across the owner window and commits width on mouseup
  useEffect(() => {
    if (!isResizing) return;
    const onMouseMove = (event: globalThis.MouseEvent) => {
      const session = dragSessionRef.current;
      if (session === null) return;
      const next = clampRightWidth(session.startWidth + (session.startX - event.clientX));
      session.latestWidth = next;
      setDraggingWidth(next);
    };
    const onMouseUp = () => {
      const session = dragSessionRef.current;
      dragSessionRef.current = null;
      setDraggingWidth(null);
      if (session !== null) {
        setSavedRightWidth(session.latestWidth);
      }
    };
    ownerWindow.addEventListener("mousemove", onMouseMove);
    ownerWindow.addEventListener("mouseup", onMouseUp);
    return () => {
      ownerWindow.removeEventListener("mousemove", onMouseMove);
      ownerWindow.removeEventListener("mouseup", onMouseUp);
    };
  }, [isResizing, ownerWindow, setSavedRightWidth]);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- closes the compact right-panel drawer when pressing Escape
  useEffect(() => {
    if (!compact || !drawerOpen) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setDrawerOpen(false);
      }
    };
    ownerWindow.addEventListener("keydown", onKeyDown);
    return () => ownerWindow.removeEventListener("keydown", onKeyDown);
  }, [compact, drawerOpen, ownerWindow]);

  const effectiveWidth = clampRightWidth(draggingWidth ?? savedRightWidth);
  const panelShown = compact ? drawerOpen : rightOpen;

  const handleTogglePanel = () => {
    if (compact) {
      setDrawerOpen((open) => !open);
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
    };
    setDraggingWidth(effectiveWidth);
  };

  return (
    <SidebarInset
      {...workspaceAreaProps("rooms", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div
        ref={rootRef}
        data-testid="orca-workbench-shell"
        className="relative flex min-h-0 min-w-0 flex-1 flex-col"
      >
        <WorkspacePageHeader electron={isElectron} className="border-b border-border/60">
          <span className="min-w-0 flex-1 truncate font-semibold text-sm text-foreground">
            {props.title}
          </span>
          <Button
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
          <main className="flex min-h-0 min-w-0 flex-1 flex-col sm:min-w-[320px]">
            {props.center}
          </main>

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
                    setSavedRightWidth(clampRightWidth(effectiveWidth + 16));
                  } else if (event.key === "ArrowRight") {
                    event.preventDefault();
                    setSavedRightWidth(clampRightWidth(effectiveWidth - 16));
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
                role="dialog"
                aria-modal="true"
                aria-label={gt`Activity and items`}
                data-testid="orca-workbench-right-drawer"
                className="@container flex h-full w-[340px] max-w-[92%] flex-col overflow-hidden border-s border-border bg-background shadow-2xl"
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
  const botQuery = useEnvironmentQuery(
    botEnvironment.get({ environmentId: props.environmentId, input: { botId: props.botId } }),
  );
  const roomsQuery = useEnvironmentQuery(
    roomEnvironment.list({ environmentId: props.environmentId, input: {} }),
  );
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  const acceptPending = useAtomCommand(roomEnvironment.acceptPending, { reportFailure: false });
  const rotateSession = useAtomCommand(botEnvironment.rotateSession, { reportFailure: false });
  const removeBot = useAtomCommand(botEnvironment.remove, { reportFailure: false });

  const canRotate = useAtomValue(
    botEnvironment.rotateSession.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canRemove = useAtomValue(
    botEnvironment.remove.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );

  const [mountedNow] = useState(() => Date.now());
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
    onOpenThread: openThread,
    onApproveProposal: async (roomId, deliveryId) => {
      await acceptPending({
        environmentId: props.environmentId,
        input: { roomId, deliveryId: MessageId.make(deliveryId) },
      });
      roomsQuery.refresh();
    },
  });

  const selectedItem =
    current.selectedItemUid === null
      ? null
      : (projected.items.find((item) => item.uid === current.selectedItemUid) ?? null);

  const needsYouCount =
    projected.asks.length +
    workbenchItemsNeedingOwner(projected.items, WORKBENCH_ITEM_DEFAULT_STALE_DAYS, mountedNow);

  const handleSoftDelete = async () => {
    if (!canRemove) return;
    const confirmMessage =
      activeRoomCount > 0
        ? gt`Delete ${{ name: bot.name }}? Active runs will be stopped and this Bot will be removed from ${plural({ count: activeRoomCount }, { one: part`${{ count: activeRoomCount }} active room`, other: part`${{ count: activeRoomCount }} active rooms` })}. You can restore it later from the deleted Bots view.`
        : gt`Delete ${{ name: bot.name }}? Active runs will be stopped. You can restore it later from the deleted Bots view.`;
    const confirmed = await (requestConfirmDialog(
      confirmMessage,
      { variant: "destructive" },
      ownerWindow,
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    const result = await removeBot({
      environmentId: props.environmentId,
      input: { botId: bot.botId, mode: "soft", removeFromRooms: true },
    });
    if (result._tag === "Success") roomsQuery.refresh();
  };

  const rightPanel =
    current.mode === "settings" ? (
      <OrcaBotSettingsPanel
        environmentId={props.environmentId}
        bot={bot}
        activeRoomCount={activeRoomCount}
        onBack={() => updatePanel({ mode: "items" })}
        onDeletedHard={() => {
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
        onBack={() => updatePanel({ selectedItemUid: null })}
        onOpenLink={handleOpenLink}
      />
    ) : (
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pt-2 pr-2 pb-4 pl-3.5">
        <OrcaBotPanelHeader
          botId={bot.botId}
          name={bot.name}
          avatar={resolveBotEffectiveAvatar(bot)}
          needsYouCount={needsYouCount}
          workingCount={projected.workingCount}
          deleted={bot.status === "deleted"}
          filter={
            <OrcaItemsFilterMenu
              filter={current.filter}
              onFilterChange={(filter) => updatePanel({ filter })}
            />
          }
          onOpenSettings={() => updatePanel({ mode: "settings", selectedItemUid: null })}
          moreMenuItems={
            <>
              <MenuItem
                disabled={!canRotate || bot.status === "deleted"}
                onClick={() =>
                  void rotateSession({
                    environmentId: props.environmentId,
                    input: { botId: bot.botId },
                  })
                }
              >
                <RefreshCwIcon aria-hidden="true" />
                <T>Rotate session</T>
              </MenuItem>
              {bot.status !== "deleted" ? (
                <>
                  <MenuSeparator />
                  <MenuItem
                    variant="destructive"
                    disabled={!canRemove}
                    onClick={() => void handleSoftDelete()}
                  >
                    <Trash2Icon aria-hidden="true" />
                    <T>Delete bot</T>
                  </MenuItem>
                </>
              ) : null}
            </>
          }
        />
        <div className="mt-2 flex flex-col gap-3.5">
          <OrcaItemsList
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
      defaultRightOpen
      center={
        <OrcaBotChatPane
          environmentId={props.environmentId}
          bot={bot}
          onDeletedHard={() => {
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
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const ownerWindow = useOwnerWindow();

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

  const acceptPending = useAtomCommand(roomEnvironment.acceptPending, { reportFailure: false });
  const stopRoom = useAtomCommand(roomEnvironment.stop, { reportFailure: false });
  const resumeRoom = useAtomCommand(roomEnvironment.resume, { reportFailure: false });
  const archiveRoom = useAtomCommand(roomEnvironment.archive, { reportFailure: false });
  const unarchiveRoom = useAtomCommand(roomEnvironment.unarchive, { reportFailure: false });
  const deleteRoom = useAtomCommand(roomEnvironment.delete, { reportFailure: false });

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

  const [mountedNow] = useState(() => Date.now());
  const [addMemberOpen, setAddMemberOpen] = useState(false);
  const scopeKey = `${props.environmentId}:${props.roomId}`;
  const [panelState, setPanelState] = useState<{
    readonly scope: string;
    readonly mode: "items" | "settings";
    readonly selectedItemUid: string | null;
    readonly filter: WorkbenchItemFilter;
  }>(() => ({
    scope: scopeKey,
    mode: "items",
    selectedItemUid: null,
    filter: WORKBENCH_ITEM_NO_FILTER,
  }));

  const current =
    panelState.scope === scopeKey
      ? panelState
      : {
          scope: scopeKey,
          mode: "items" as const,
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

  const projected = projectGroupWorkbenchData({
    summary,
    ledger,
    snapshot,
    onOpenThread: openThread,
    onApproveProposal: async (deliveryId) => {
      await acceptPending({
        environmentId: props.environmentId,
        input: { roomId: props.roomId, deliveryId: MessageId.make(deliveryId) },
      });
      summaryQuery.refresh();
    },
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
    workbenchItemsNeedingOwner(projected.items, WORKBENCH_ITEM_DEFAULT_STALE_DAYS, mountedNow);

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

  const rightPanel =
    current.mode === "settings" ? (
      <OrcaGroupSettingsPanel
        summary={summary}
        canOperate={canOperate}
        canAddMember={canInstantiate}
        canArchive={archived ? canUnarchive : canArchive}
        canDelete={canDelete}
        onBack={() => updatePanel({ mode: "items" })}
        onAddMember={() => setAddMemberOpen(true)}
        onOpenMember={handleSelectMember}
        onTogglePause={() => void handleTogglePause()}
        onToggleArchive={() => void handleToggleArchive()}
        onDeleteRoom={() => void handleDeleteRoom()}
      />
    ) : selectedItem !== null ? (
      <OrcaItemDetailPane
        item={selectedItem}
        showOwner
        onBack={() => updatePanel({ selectedItemUid: null })}
        onOpenLink={handleOpenLink}
      />
    ) : (
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pt-2 pr-2 pb-4 pl-3.5">
        <OrcaGroupPanelHeader
          name={summary.room.name}
          members={headerMembers}
          needsYouCount={needsYouCount}
          workingCount={projected.workingCount}
          paused={summary.state.paused}
          archived={archived}
          filter={
            <OrcaItemsFilterMenu
              filter={current.filter}
              onFilterChange={(filter) => updatePanel({ filter })}
              members={filterMembers}
            />
          }
          onSelectMember={(member) => handleSelectMember(member.memberId, member.botId)}
          onOpenSettings={() => updatePanel({ mode: "settings", selectedItemUid: null })}
          moreMenuItems={
            <>
              {!archived ? (
                <MenuItem disabled={!canInstantiate} onClick={() => setAddMemberOpen(true)}>
                  <PlusIcon aria-hidden="true" />
                  <T>Add member</T>
                </MenuItem>
              ) : null}
              {!archived ? (
                <MenuItem disabled={!canOperate} onClick={() => void handleTogglePause()}>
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
                </MenuItem>
              ) : null}
              <MenuItem
                disabled={archived ? !canUnarchive : !canArchive}
                onClick={() => void handleToggleArchive()}
              >
                {archived ? (
                  <>
                    <ArchiveRestoreIcon aria-hidden="true" />
                    <T>Restore</T>
                  </>
                ) : (
                  <>
                    <ArchiveIcon aria-hidden="true" />
                    <T>Archive</T>
                  </>
                )}
              </MenuItem>
              <MenuSeparator />
              <MenuItem
                variant="destructive"
                disabled={!canDelete}
                onClick={() => void handleDeleteRoom()}
              >
                <Trash2Icon aria-hidden="true" />
                <T>Delete permanently</T>
              </MenuItem>
            </>
          }
        />
        <div className="mt-2 flex flex-col gap-3.5">
          <OrcaItemsList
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
        defaultRightOpen
        center={
          props.memberId !== undefined ? (
            <MemberSessionView
              environmentId={props.environmentId}
              roomId={props.roomId}
              memberId={props.memberId}
              initialSummary={summary}
              threadId={props.threadId}
            />
          ) : (
            <OrcaGroupChatPane
              environmentId={props.environmentId}
              roomId={props.roomId}
              summary={summary}
              onOpenThread={openThread}
              onAddMember={() => setAddMemberOpen(true)}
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
    />
  );
}
