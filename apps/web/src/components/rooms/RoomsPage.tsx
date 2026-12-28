// 职责：房间模块的列表页（/rooms）与房间内容窗口（/rooms/$roomId）；?room= 旧链接在路由层重定向到内容窗口。
// 边界：环境由 `env` 查询参数钉住；房间列表数据来自 client-runtime 的 rooms state；左栏只保留房间与成员会话导航。
import {
  EnvironmentId,
  ProjectId,
  roomProjectBinding,
  type EnvironmentId as EnvironmentIdType,
  type OrchestrationV2ShellSnapshot,
  type RoomId,
  type RoomSummary,
} from "@n9tools/contracts";
import {
  partitionArchivedRooms,
  roomAttentionMemberCount,
  roomInstanceMembers,
  roomMemberSessionState,
  type RoomInstanceMember,
  type RoomMemberWorkStatus,
} from "@n9tools/client-runtime/state/rooms";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ChevronRightIcon,
  MoreHorizontalIcon,
  PanelLeftIcon,
  PlusIcon,
  SettingsIcon,
  Trash2Icon,
  UserMinusIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { isElectron } from "~/env";
import { requestConfirmDialog } from "../../confirmDialog";
import { ROOMS_SIDEBAR_COMPACT_MAX_WIDTH, useObservedWidth } from "../../hooks/useObservedWidth";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { environmentSnapshotAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { AddMemberDialog } from "./AddMemberDialog";
import { CreateRoomDialog } from "./CreateRoomDialog";
import { MemberSessionView } from "./MemberSessionView";
import { RoomView } from "./RoomView";
import { roomEnvironment } from "./roomAtoms";
import { useRoomsLabsEnabled } from "./roomLabs";
import { WakeMemberButton } from "./WakeMemberButton";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SidebarInset } from "../ui/sidebar";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { WorkspacePageHeader } from "../WorkspacePageHeader";

export interface RoomsSearch {
  readonly env?: string | undefined;
  readonly room?: string | undefined;
  readonly member?: string | undefined;
  /** Thread (folder thread) the member session should open first. */
  readonly thread?: string | undefined;
  /** Member whose settings editor the room page should focus. */
  readonly memberSettings?: string | undefined;
  /** Set to open the new-room dialog, e.g. from the command palette. */
  readonly new?: string | undefined;
  /** The home folder the new-room dialog offers first. */
  readonly project?: string | undefined;
}

const EXPANDED_ROOMS_STORAGE_PREFIX = "n9:rooms:expanded:v1:";
const ALWAYS_ALLOWED = Atom.make(true);

function readExpandedRooms(environmentId: string): ReadonlySet<string> {
  try {
    const raw = window.localStorage.getItem(`${EXPANDED_ROOMS_STORAGE_PREFIX}${environmentId}`);
    if (raw === null) return new Set();
    const parsed: unknown = JSON.parse(raw);
    return new Set(
      Array.isArray(parsed)
        ? parsed.filter((value): value is string => typeof value === "string")
        : [],
    );
  } catch {
    return new Set();
  }
}

function writeExpandedRooms(environmentId: string, rooms: ReadonlySet<string>): void {
  try {
    window.localStorage.setItem(
      `${EXPANDED_ROOMS_STORAGE_PREFIX}${environmentId}`,
      JSON.stringify([...rooms]),
    );
  } catch {}
}

function workStatusLabel(status: RoomMemberWorkStatus, gt: ReturnType<typeof useGT>): string {
  switch (status) {
    case "not_started":
      return gt`Not started`;
    case "needs_attention":
      return gt`Needs attention`;
    case "working":
      return gt`Working`;
    case "stalled":
      return gt`Stalled`;
    case "failed":
      return gt`Failed`;
    case "completed":
      return gt`Completed`;
    case "idle":
      return gt`Idle`;
  }
}

const STATUS_DOT: Record<RoomMemberWorkStatus, string> = {
  not_started: "bg-muted-foreground/40",
  needs_attention: "bg-warning",
  working: "bg-info",
  stalled: "bg-warning",
  failed: "bg-destructive",
  completed: "bg-success",
  idle: "bg-muted-foreground/40",
};

function MemberNavItem(props: {
  readonly environmentId: EnvironmentIdType;
  readonly roomId: RoomId;
  readonly room: RoomSummary["room"];
  readonly paused: boolean;
  readonly pending: RoomSummary["state"]["pending"];
  readonly member: RoomInstanceMember;
  readonly selected: boolean;
  readonly snapshot: OrchestrationV2ShellSnapshot | null;
  readonly canRemoveMember: boolean;
  readonly onRemoveMember: (roomId: RoomId, member: RoomInstanceMember) => void;
  readonly onNavigate?: (() => void) | undefined;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const [menuOpen, setMenuOpen] = useState(false);
  const state = roomMemberSessionState(props.member, props.snapshot);
  const label = workStatusLabel(state.status, gt);
  const canRemove =
    props.canRemoveMember &&
    props.room.archivedAt === null &&
    roomProjectBinding(props.room) === "project";
  return (
    <div
      data-selected={props.selected ? "true" : undefined}
      className="group/member flex items-center gap-1 rounded-md pe-1 hover:bg-accent data-[selected=true]:bg-accent"
      onContextMenu={(event) => {
        event.preventDefault();
        setMenuOpen(true);
      }}
    >
      <Link
        to="/rooms/$roomId"
        params={{ roomId: props.roomId }}
        search={{ env: props.environmentId, member: props.member.memberId }}
        onClick={props.onNavigate}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-start"
      >
        <span className="flex size-5 shrink-0 items-center justify-center rounded bg-primary/10 font-medium text-3xs text-primary">
          {props.member.name.slice(0, 1).toUpperCase()}
        </span>
        <span className="min-w-0 flex-1 truncate text-sm">{props.member.name}</span>
        <span
          role="img"
          aria-label={label}
          className={cn("size-1.5 shrink-0 rounded-full", STATUS_DOT[state.status])}
        />
        <span className="shrink-0 text-3xs text-muted-foreground">{label}</span>
      </Link>
      <WakeMemberButton
        environmentId={props.environmentId}
        roomId={props.roomId}
        room={props.room}
        paused={props.paused}
        pending={props.pending}
        member={props.member}
        sessionStatus={state.status}
        size="compact"
        variant="ghost"
        showHint
        onWoken={(threadId) => {
          props.onNavigate?.();
          void navigate({
            to: "/rooms/$roomId",
            params: { roomId: props.roomId },
            search: {
              env: props.environmentId,
              member: props.member.memberId,
              ...(threadId === null ? {} : { thread: threadId }),
            },
          });
        }}
      />
      <Menu open={menuOpen} onOpenChange={setMenuOpen}>
        <MenuTrigger
          aria-label={gt`More actions for ${{ name: props.member.name }}`}
          title={gt`More actions for ${{ name: props.member.name }}`}
          className={cn(
            "flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-hidden ring-ring transition-opacity hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset",
            menuOpen ? "opacity-100" : "opacity-0 group-hover/member:opacity-100",
          )}
        >
          <MoreHorizontalIcon className="size-3.5" aria-hidden />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuItem
            onClick={() => {
              props.onNavigate?.();
              void navigate({
                to: "/rooms/$roomId",
                params: { roomId: props.roomId },
                search: { env: props.environmentId, memberSettings: props.member.memberId },
              });
            }}
          >
            <SettingsIcon aria-hidden />
            <T>Member settings</T>
          </MenuItem>
          {(props.member.sourceBotId ?? null) === null ? null : (
            <MenuItem
              onClick={() => {
                props.onNavigate?.();
                void navigate({
                  to: "/bots/$botId/settings",
                  params: { botId: props.member.sourceBotId! },
                  search: { env: props.environmentId },
                });
              }}
            >
              <SettingsIcon aria-hidden />
              <T>Bot settings</T>
            </MenuItem>
          )}
          <MenuSeparator />
          <MenuItem
            variant="destructive"
            disabled={!canRemove}
            onClick={() => props.onRemoveMember(props.roomId, props.member)}
          >
            <UserMinusIcon aria-hidden />
            <T>Remove from room</T>
          </MenuItem>
        </MenuPopup>
      </Menu>
    </div>
  );
}

function RoomNavItem(props: {
  readonly environmentId: EnvironmentIdType;
  readonly summary: RoomSummary;
  readonly selectedRoomId: string | undefined;
  readonly selectedMemberId: string | null;
  readonly expanded: boolean;
  readonly onToggle: (roomId: string) => void;
  readonly snapshot: OrchestrationV2ShellSnapshot | null;
  readonly canAddMember: boolean;
  readonly canArchiveRoom: boolean;
  readonly canUnarchiveRoom: boolean;
  readonly canDeleteRoom: boolean;
  readonly canRemoveMember: boolean;
  readonly onAddMember: (roomId: string) => void;
  readonly onArchiveRoom: (summary: RoomSummary) => void;
  readonly onUnarchiveRoom: (summary: RoomSummary) => void;
  readonly onDeleteRoom: (summary: RoomSummary) => void;
  readonly onRemoveMember: (roomId: RoomId, member: RoomInstanceMember) => void;
  readonly onNavigate?: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const [menuOpen, setMenuOpen] = useState(false);
  const { summary } = props;
  const botMembers = roomInstanceMembers(summary.members);
  const attention = roomAttentionMemberCount(summary.members, props.snapshot);
  const rowSelected = summary.room.id === props.selectedRoomId;
  const isArchived = summary.room.archivedAt !== null;
  const membersId = `room-members-${summary.room.id}`;
  return (
    <div className="flex flex-col">
      <div
        className={cn(
          "group/room flex items-start gap-0.5 rounded-md px-1 py-1 hover:bg-accent",
          rowSelected && "bg-accent/60",
        )}
        data-selected={rowSelected ? "true" : undefined}
        onContextMenu={(event) => {
          event.preventDefault();
          setMenuOpen(true);
        }}
      >
        <button
          type="button"
          aria-expanded={props.expanded}
          aria-controls={membersId}
          aria-label={
            props.expanded
              ? gt`Collapse ${{ name: summary.room.name }}`
              : gt`Expand ${{ name: summary.room.name }}`
          }
          className="mt-0.5 shrink-0 cursor-pointer rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
          onClick={() => props.onToggle(summary.room.id)}
        >
          <ChevronRightIcon className={cn("size-3.5", props.expanded && "rotate-90")} aria-hidden />
        </button>
        <Link
          to="/rooms/$roomId"
          params={{ roomId: summary.room.id }}
          search={{ env: props.environmentId }}
          onClick={props.onNavigate}
          className="flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 px-2 py-1.5 text-start hover:bg-accent"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate font-medium text-sm">{summary.room.name}</span>
            {summary.room.archivedAt === null && summary.state.paused ? (
              <span className="shrink-0 rounded-full bg-muted px-1.5 text-3xs text-muted-foreground">
                <T>Stopped</T>
              </span>
            ) : null}
          </span>
          <span className="truncate text-muted-foreground text-xs">
            {botMembers.length} ·{" "}
            {summary.room.replyPolicy === "mentions" ? <T>mentions</T> : <T>all</T>}
          </span>
        </Link>
        {attention > 0 ? (
          <span
            className="mt-1 shrink-0 rounded-full bg-warning/15 px-1.5 text-3xs text-warning-foreground tabular-nums"
            aria-label={m(msg`${{ count: attention }} need attention`)}
          >
            {attention}
          </span>
        ) : null}
        <Menu open={menuOpen} onOpenChange={setMenuOpen}>
          <MenuTrigger
            aria-label={gt`More actions for ${{ name: summary.room.name }}`}
            title={gt`More actions for ${{ name: summary.room.name }}`}
            className={cn(
              "mt-1 flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-hidden ring-ring transition-opacity hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset",
              menuOpen ? "opacity-100" : "opacity-0 group-hover/room:opacity-100",
            )}
          >
            <MoreHorizontalIcon className="size-3.5" aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end">
            {isArchived ? (
              <MenuItem
                disabled={!props.canUnarchiveRoom}
                onClick={() => props.onUnarchiveRoom(summary)}
              >
                <ArchiveRestoreIcon aria-hidden />
                <T context="verb, bring an archived room back">Restore</T>
              </MenuItem>
            ) : (
              <MenuItem
                disabled={!props.canArchiveRoom}
                onClick={() => props.onArchiveRoom(summary)}
              >
                <ArchiveIcon aria-hidden />
                <T>Archive</T>
              </MenuItem>
            )}
            <MenuSeparator />
            <MenuItem
              variant="destructive"
              disabled={!props.canDeleteRoom}
              onClick={() => props.onDeleteRoom(summary)}
            >
              <Trash2Icon aria-hidden />
              <T>Delete permanently</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>
      {props.expanded ? (
        <div
          id={membersId}
          className="ms-4 flex flex-col gap-0.5 border-s border-border/60 ps-1.5 pb-1"
        >
          {botMembers.length === 0 ? (
            <div className="flex items-center justify-between gap-1 px-2 py-1 text-muted-foreground text-xs">
              <span>
                <T>No members yet.</T>
              </span>
              {props.canAddMember &&
              summary.room.archivedAt === null &&
              roomProjectBinding(summary.room) === "project" ? (
                <button
                  type="button"
                  className="cursor-pointer text-primary hover:underline"
                  onClick={() => props.onAddMember(summary.room.id)}
                >
                  <T>Add member</T>
                </button>
              ) : null}
            </div>
          ) : (
            botMembers.map((member) => (
              <MemberNavItem
                key={member.memberId}
                environmentId={props.environmentId}
                roomId={summary.room.id}
                room={summary.room}
                paused={summary.state.paused}
                pending={summary.state.pending}
                member={member}
                selected={rowSelected && props.selectedMemberId === member.memberId}
                snapshot={props.snapshot}
                canRemoveMember={props.canRemoveMember}
                onRemoveMember={props.onRemoveMember}
                onNavigate={props.onNavigate}
              />
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}

function RoomsSidebar(props: {
  readonly environmentId: EnvironmentIdType;
  readonly rooms: ReadonlyArray<RoomSummary>;
  readonly activeRooms: ReadonlyArray<RoomSummary>;
  readonly archivedRooms: ReadonlyArray<RoomSummary>;
  readonly selectedRoomId: string | undefined;
  readonly selectedMemberId: string | null;
  readonly snapshot: OrchestrationV2ShellSnapshot | null;
  readonly listError: string | null;
  readonly listPending: boolean;
  readonly canCreateRoom: boolean;
  readonly canAddMember: boolean;
  readonly canArchiveRoom: boolean;
  readonly canUnarchiveRoom: boolean;
  readonly canDeleteRoom: boolean;
  readonly canRemoveMember: boolean;
  readonly archivedOpen: boolean;
  readonly onToggleArchived: () => void;
  readonly onCreateRoom: () => void;
  readonly onAddMember: (roomId: string) => void;
  readonly onArchiveRoom: (summary: RoomSummary) => void;
  readonly onUnarchiveRoom: (summary: RoomSummary) => void;
  readonly onDeleteRoom: (summary: RoomSummary) => void;
  readonly onRemoveMember: (roomId: RoomId, member: RoomInstanceMember) => void;
  readonly onNavigate?: (() => void) | undefined;
  readonly wide: boolean;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => {
    const stored = readExpandedRooms(props.environmentId);
    if (props.selectedRoomId !== undefined && !stored.has(props.selectedRoomId)) {
      return new Set([...stored, props.selectedRoomId]);
    }
    return stored;
  });
  const selectionKey = `${props.selectedRoomId ?? ""}:${props.selectedMemberId ?? ""}`;
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- expands the route-selected room and re-expands on same-room member selection
  useEffect(() => {
    const roomId = props.selectedRoomId;
    if (roomId === undefined || selectionKey.length === 0) return;
    // oxlint-disable-next-line react/set-state-in-effect -- route selection opens that room's member list
    setExpanded((current) => {
      if (current.has(roomId)) return current;
      return new Set([...current, roomId]);
    });
  }, [props.selectedRoomId, selectionKey]);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- persists the expanded room set for this environment in localStorage
  useEffect(() => {
    writeExpandedRooms(props.environmentId, expanded);
  }, [props.environmentId, expanded]);
  const showArchived = props.archivedOpen;
  const toggleRoom = (roomId: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(roomId)) next.delete(roomId);
      else next.add(roomId);
      return next;
    });
  return (
    <aside
      aria-label={gt`Rooms`}
      className={cn(
        "flex min-h-0 shrink-0 flex-col border-e border-border/60 bg-background",
        props.wide ? "w-64" : "h-full w-64 max-w-[85%] shadow-2xl",
      )}
    >
      <div className="flex items-center gap-1.5 border-b border-border/60 px-3 py-2">
        <span className="min-w-0 flex-1 truncate whitespace-nowrap font-medium text-sm">
          <T>Rooms</T>
        </span>
        <Button
          type="button"
          size="compact"
          variant="outline"
          disabled={!props.canCreateRoom}
          onClick={props.onCreateRoom}
        >
          <PlusIcon aria-hidden />
          <T>New room</T>
        </Button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto p-2">
        {props.listError !== null ? (
          <p role="alert" className="p-2 text-destructive text-sm">
            {props.listError}
          </p>
        ) : props.listPending ? (
          <p className="p-2 text-muted-foreground text-sm">
            <T>Loading N9 Bots rooms…</T>
          </p>
        ) : props.rooms.length === 0 ? (
          <p className="p-2 text-muted-foreground text-sm">
            <T>No rooms yet.</T>
          </p>
        ) : (
          <>
            {props.activeRooms.map((summary) => (
              <RoomNavItem
                key={summary.room.id}
                environmentId={props.environmentId}
                summary={summary}
                selectedRoomId={props.selectedRoomId}
                selectedMemberId={props.selectedMemberId}
                expanded={expanded.has(summary.room.id)}
                onToggle={toggleRoom}
                snapshot={props.snapshot}
                canAddMember={props.canAddMember}
                canArchiveRoom={props.canArchiveRoom}
                canUnarchiveRoom={props.canUnarchiveRoom}
                canDeleteRoom={props.canDeleteRoom}
                canRemoveMember={props.canRemoveMember}
                onAddMember={props.onAddMember}
                onArchiveRoom={props.onArchiveRoom}
                onUnarchiveRoom={props.onUnarchiveRoom}
                onDeleteRoom={props.onDeleteRoom}
                onRemoveMember={props.onRemoveMember}
                onNavigate={props.onNavigate}
              />
            ))}
            {props.archivedRooms.length === 0 ? null : (
              <div className="mt-2 flex flex-col gap-1">
                <CollapsibleSectionHeader
                  variant="panel"
                  expanded={showArchived}
                  accessory={
                    <span className="text-muted-foreground tabular-nums">
                      {props.archivedRooms.length}
                    </span>
                  }
                  onClick={props.onToggleArchived}
                >
                  <T context="list section of archived rooms">Archived</T>
                </CollapsibleSectionHeader>
                {showArchived
                  ? props.archivedRooms.map((summary) => (
                      <RoomNavItem
                        key={summary.room.id}
                        environmentId={props.environmentId}
                        summary={summary}
                        selectedRoomId={props.selectedRoomId}
                        selectedMemberId={props.selectedMemberId}
                        expanded={expanded.has(summary.room.id)}
                        onToggle={toggleRoom}
                        snapshot={props.snapshot}
                        canAddMember={props.canAddMember}
                        canArchiveRoom={props.canArchiveRoom}
                        canUnarchiveRoom={props.canUnarchiveRoom}
                        canDeleteRoom={props.canDeleteRoom}
                        canRemoveMember={props.canRemoveMember}
                        onAddMember={props.onAddMember}
                        onArchiveRoom={props.onArchiveRoom}
                        onUnarchiveRoom={props.onUnarchiveRoom}
                        onDeleteRoom={props.onDeleteRoom}
                        onRemoveMember={props.onRemoveMember}
                        onNavigate={props.onNavigate}
                      />
                    ))
                  : null}
              </div>
            )}
          </>
        )}
      </div>
    </aside>
  );
}

function ConnectedRooms(props: {
  readonly environmentId: EnvironmentIdType;
  readonly search: RoomsSearch;
  readonly routeRoomId: string | undefined;
  readonly sidebarCompact: boolean;
  readonly sidebarOpen: boolean;
  readonly setSidebarOpen: (open: boolean) => void;
  readonly showListWhenEmpty?: boolean | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const view = useOwnerWindow();
  const [creatingRoomState, setCreatingRoomState] = useState(false);
  const creatingRoom = creatingRoomState || props.search.new !== undefined;
  const [addingMemberTo, setAddingMemberTo] = useState<string | null>(null);
  const [archivedOverride, setArchivedOverride] = useState<{
    readonly roomId: string | null;
    readonly open: boolean;
  } | null>(null);
  const listQuery = useEnvironmentQuery(
    roomEnvironment.list({ environmentId: props.environmentId, input: {} }),
  );
  const scheduledTasksQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId: props.environmentId, input: {} }),
    m,
  );
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  const canCreateRoom = useAtomValue(roomEnvironment.create.permissionAtom(props.environmentId));
  const canAddMember = useAtomValue(
    roomEnvironment.instantiateMember.permissionAtom(props.environmentId),
  );
  const canArchiveRoom = useAtomValue(
    roomEnvironment.archive?.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canUnarchiveRoom = useAtomValue(
    roomEnvironment.unarchive?.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canDeleteRoom = useAtomValue(
    roomEnvironment.delete?.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canRemoveMember = useAtomValue(
    roomEnvironment.removeMemberInstance?.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const archiveRoomCommand = useAtomCommand(roomEnvironment.archive, { reportFailure: false });
  const unarchiveRoomCommand = useAtomCommand(roomEnvironment.unarchive, { reportFailure: false });
  const deleteRoomCommand = useAtomCommand(roomEnvironment.delete, { reportFailure: false });
  const removeMemberCommand = useAtomCommand(roomEnvironment.removeMemberInstance, {
    reportFailure: false,
  });
  // A refresh keeps the list it has: replacing the room would drop its open panel and drafts.
  const listLoading = listQuery.isPending && listQuery.data === null;
  const rooms = listQuery.data?.rooms ?? [];
  const { active: activeRooms, archived: archivedRooms } = partitionArchivedRooms(rooms);
  const selectedRoom =
    props.routeRoomId === undefined
      ? null
      : (rooms.find((summary) => summary.room.id === props.routeRoomId) ?? null);
  const selectedMemberId = props.search.member ?? null;
  const selectedMember =
    selectedRoom === null || selectedMemberId === null
      ? null
      : (roomInstanceMembers(selectedRoom.members).find(
          (member) => member.memberId === selectedMemberId,
        ) ?? null);
  const memberSettingsId = props.search.memberSettings ?? null;
  const memberSettingsMember =
    selectedRoom === null || memberSettingsId === null
      ? null
      : (roomInstanceMembers(selectedRoom.members).find(
          (member) => member.memberId === memberSettingsId,
        ) ?? null);
  const selectedArchivedRoomId =
    selectedRoom?.room.archivedAt != null ? selectedRoom.room.id : null;
  const showArchived =
    archivedOverride !== null && archivedOverride.roomId === selectedArchivedRoomId
      ? archivedOverride.open
      : selectedArchivedRoomId !== null;
  const addingMemberRoom =
    addingMemberTo === null
      ? null
      : (rooms.find((summary) => summary.room.id === addingMemberTo) ?? null);
  const handleArchiveRoom = (summary: RoomSummary) => {
    if (!canArchiveRoom) return;
    void archiveRoomCommand({
      environmentId: props.environmentId,
      input: { roomId: summary.room.id },
    });
  };
  const handleUnarchiveRoom = (summary: RoomSummary) => {
    if (!canUnarchiveRoom) return;
    void unarchiveRoomCommand({
      environmentId: props.environmentId,
      input: { roomId: summary.room.id },
    });
  };
  const handleDeleteRoom = async (summary: RoomSummary) => {
    if (!canDeleteRoom) return;
    const activeTaskCount = (scheduledTasksQuery?.data?.tasks ?? []).filter(
      (task) => task.roomId === summary.room.id && task.enabled,
    ).length;
    const confirmMessage =
      activeTaskCount > 0
        ? gt`Delete ${{ name: summary.room.name }}? Its timeline and Context Hub data are removed permanently. Member threads remain as read-only archived records, and ${plural({ count: activeTaskCount }, { one: part`${{ count: activeTaskCount }} active scheduled task`, other: part`${{ count: activeTaskCount }} active scheduled tasks` })} targeting this room will be paused.`
        : gt`Delete ${{ name: summary.room.name }}? Its timeline and Context Hub data are removed permanently. Member threads remain as read-only archived records.`;
    const confirmed = await (requestConfirmDialog(
      confirmMessage,
      { variant: "destructive" },
      view,
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    const result = await deleteRoomCommand({
      environmentId: props.environmentId,
      input: { roomId: summary.room.id },
    });
    if (result._tag === "Success" && props.routeRoomId === summary.room.id) {
      void navigate({ to: "/rooms", search: { env: props.environmentId }, replace: true });
    }
  };
  const handleRemoveMember = async (roomId: RoomId, member: RoomInstanceMember) => {
    if (!canRemoveMember) return;
    const confirmed = await (requestConfirmDialog(
      gt`Remove ${{ name: member.name }} from this room? Its past messages remain in the room timeline.`,
      { variant: "destructive" },
      view,
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    const result = await removeMemberCommand({
      environmentId: props.environmentId,
      input: { roomId, instanceId: member.instanceId },
    });
    if (
      result._tag === "Success" &&
      props.routeRoomId === roomId &&
      selectedMemberId === member.memberId
    ) {
      void navigate({
        to: "/rooms/$roomId",
        params: { roomId },
        search: { env: props.environmentId },
        replace: true,
      });
    }
  };
  const sidebarProps = {
    environmentId: props.environmentId,
    rooms,
    activeRooms,
    archivedRooms,
    selectedRoomId: props.routeRoomId,
    selectedMemberId,
    snapshot,
    listError: listQuery.error,
    listPending: listLoading,
    canCreateRoom,
    canAddMember,
    canArchiveRoom,
    canUnarchiveRoom,
    canDeleteRoom,
    canRemoveMember,
    archivedOpen: showArchived,
    onToggleArchived: () =>
      setArchivedOverride({
        roomId: selectedArchivedRoomId,
        open: !showArchived,
      }),
    onCreateRoom: () => setCreatingRoomState(true),
    onAddMember: (roomId: string) => setAddingMemberTo(roomId),
    onArchiveRoom: handleArchiveRoom,
    onUnarchiveRoom: handleUnarchiveRoom,
    onDeleteRoom: (summary: RoomSummary) => void handleDeleteRoom(summary),
    onRemoveMember: (roomId: RoomId, member: RoomInstanceMember) =>
      void handleRemoveMember(roomId, member),
    onNavigate: () => props.setSidebarOpen(false),
  };
  const main =
    listQuery.error !== null ? (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
        <p role="alert" className="text-destructive text-sm">
          {listQuery.error}
        </p>
        <Button size="compact" variant="outline" onClick={() => listQuery.refresh()}>
          <T>Retry</T>
        </Button>
      </div>
    ) : listLoading ? (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
        <p role="status" className="text-muted-foreground text-sm">
          <T>Loading N9 Bots rooms…</T>
        </p>
      </div>
    ) : props.routeRoomId !== undefined && selectedRoom === null ? (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
        <p className="font-medium">
          <T>That N9 Bots room is not available.</T>
        </p>
        <p className="max-w-sm text-muted-foreground text-sm">
          <T>Pick another room from the list or create a new one.</T>
        </p>
      </div>
    ) : selectedRoom === null ? (
      props.sidebarCompact && props.showListWhenEmpty === true ? (
        <RoomsSidebar {...sidebarProps} wide={false} />
      ) : (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
          {rooms.length === 0 ? (
            <>
              <p className="font-medium">
                <T>No N9 Bots rooms yet.</T>
              </p>
              <p className="max-w-sm text-muted-foreground text-sm">
                <T>Or create one and invite N9 Bots to work together.</T>
              </p>
            </>
          ) : (
            <>
              <p className="font-medium">
                <T>Pick an N9 Bots room</T>
              </p>
              <p className="max-w-sm text-muted-foreground text-sm">
                <T>Or create one and invite N9 Bots to work together.</T>
              </p>
            </>
          )}
        </div>
      )
    ) : memberSettingsId !== null && memberSettingsMember !== null && selectedMemberId === null ? (
      <RoomView
        key={`${selectedRoom.room.id}:settings:${memberSettingsId}`}
        environmentId={props.environmentId}
        roomId={selectedRoom.room.id}
        onAddMember={() => setAddingMemberTo(selectedRoom.room.id)}
        onDeleted={() =>
          void navigate({ to: "/rooms", search: { env: props.environmentId }, replace: true })
        }
        openContextForMemberId={memberSettingsId}
      />
    ) : selectedMemberId !== null ? (
      selectedMember === null ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
          <p className="font-medium">
            <T>That member is not in this room.</T>
          </p>
          <Button
            size="compact"
            variant="outline"
            render={
              <Link
                to="/rooms/$roomId"
                params={{ roomId: selectedRoom.room.id }}
                search={{ env: props.environmentId }}
              />
            }
          >
            <T>Back to room</T>
          </Button>
        </div>
      ) : (
        <MemberSessionView
          key={`${props.environmentId}:${selectedRoom.room.id}:${selectedMember.memberId}`}
          environmentId={props.environmentId}
          roomId={selectedRoom.room.id}
          memberId={selectedMember.memberId}
          initialSummary={selectedRoom}
          threadId={props.search.thread ?? null}
        />
      )
    ) : (
      <RoomView
        key={selectedRoom.room.id}
        environmentId={props.environmentId}
        roomId={selectedRoom.room.id}
        onAddMember={() => setAddingMemberTo(selectedRoom.room.id)}
        onDeleted={() =>
          void navigate({ to: "/rooms", search: { env: props.environmentId }, replace: true })
        }
      />
    );
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1">
      {props.sidebarCompact ? null : <RoomsSidebar {...sidebarProps} wide />}
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">{main}</main>
      {props.sidebarCompact && props.sidebarOpen ? (
        <div
          data-rooms-sidebar-overlay=""
          className="absolute inset-0 z-30 flex bg-background/40"
          onClick={() => props.setSidebarOpen(false)}
        >
          <div
            className="flex h-full min-w-0 max-w-[85%] shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <RoomsSidebar {...sidebarProps} wide={false} />
          </div>
        </div>
      ) : null}
      <CreateRoomDialog
        environmentId={props.environmentId}
        open={creatingRoom}
        defaultProjectId={
          props.search.project === undefined ? null : ProjectId.make(props.search.project)
        }
        onOpenChange={(open) => {
          setCreatingRoomState(open);
          if (!open && props.search.new !== undefined) {
            if (props.routeRoomId !== undefined) {
              void navigate({
                to: "/rooms/$roomId",
                params: { roomId: props.routeRoomId },
                search: { env: props.environmentId },
              });
            } else {
              void navigate({ to: "/rooms", search: { env: props.environmentId } });
            }
          }
        }}
        onCreated={(roomId) => {
          setCreatingRoomState(false);
          void navigate({
            to: "/rooms/$roomId",
            params: { roomId },
            search: { env: props.environmentId },
          });
        }}
      />
      {addingMemberRoom === null ? null : (
        <AddMemberDialog
          key={`add-member:${props.environmentId}:${addingMemberRoom.room.id}`}
          environmentId={props.environmentId}
          room={addingMemberRoom}
          open={addingMemberTo !== null}
          onOpenChange={(open) => {
            if (!open) setAddingMemberTo(null);
          }}
        />
      )}
    </div>
  );
}

function RoomsSurface(props: { readonly roomId?: string | undefined }) {
  const gt = useGT();
  const navigate = useNavigate();
  const labsEnabled = useRoomsLabsEnabled();
  const search = useSearch({ from: "/_chat/rooms" });
  const params = useParams({ strict: false });
  const routeRoomId =
    props.roomId ?? (typeof params.roomId === "string" ? params.roomId : undefined);
  const [layoutRef, sidebarCompact] = useObservedWidth<HTMLDivElement>(
    ROOMS_SIDEBAR_COMPACT_MAX_WIDTH,
  );
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const connectedIds = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();

  const connected = environments.filter((environment) =>
    connectedIds.includes(environment.environmentId),
  );
  const asked = search.env === undefined ? null : EnvironmentId.make(search.env);
  const environmentId: EnvironmentIdType | null =
    asked !== null
      ? (connected.find((environment) => environment.environmentId === asked)?.environmentId ??
        null)
      : (connected.find((environment) => environment.environmentId === primaryEnvironmentId)
          ?.environmentId ??
        connected[0]?.environmentId ??
        null);
  const environmentLabel =
    environmentId === null
      ? null
      : (connected.find((environment) => environment.environmentId === environmentId)?.label ??
        environmentId);

  if (!labsEnabled) {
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
  return (
    <SidebarInset
      {...workspaceAreaProps("rooms", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div ref={layoutRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          {sidebarCompact && environmentId !== null ? (
            <Button
              type="button"
              size="compact"
              variant="ghost"
              aria-label={gt`Rooms`}
              aria-expanded={sidebarOpen}
              onClick={() => setSidebarOpen((open) => !open)}
            >
              <PanelLeftIcon aria-hidden />
            </Button>
          ) : null}
          <h1 className="min-w-0 flex-1 truncate font-semibold">
            <T>N9 Bots</T>
          </h1>
          {connected.length > 1 && environmentId !== null ? (
            <Select
              value={environmentId}
              onValueChange={(value) => {
                if (typeof value === "string") {
                  void navigate({
                    to: "/rooms",
                    search: { env: EnvironmentId.make(value) },
                    replace: true,
                  });
                }
              }}
            >
              <SelectTrigger size="sm" className="w-auto max-w-72" aria-label={gt`Environment`}>
                <SelectValue>{environmentLabel ?? environmentId}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {connected.map((environment) => (
                  <SelectItem key={environment.environmentId} value={environment.environmentId}>
                    {environment.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : environmentLabel === null ? null : (
            <span className="truncate text-muted-foreground text-xs">{environmentLabel}</span>
          )}
        </WorkspacePageHeader>
        {environmentId === null ? (
          <div className="flex min-h-0 min-w-0 flex-1">
            <aside
              aria-label={gt`Rooms`}
              className="flex min-h-0 w-64 shrink-0 flex-col border-e border-border/60"
            >
              <div className="border-b border-border/60 px-3 py-2 font-medium text-sm">
                <T>Rooms</T>
              </div>
              <p className="p-2 text-muted-foreground text-sm">
                {asked === null ? (
                  <T>Connect an environment to use N9 Bots.</T>
                ) : (
                  <T>This environment is not connected.</T>
                )}
              </p>
            </aside>
            <div className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
              <p className="font-medium">
                {asked === null ? (
                  <T>Connect an environment to use N9 Bots.</T>
                ) : (
                  <T>This environment is not connected.</T>
                )}
              </p>
              <p className="max-w-sm text-muted-foreground text-sm">
                <T>Connect an environment in Settings to start using N9 Bots.</T>
              </p>
            </div>
          </div>
        ) : (
          <ConnectedRooms
            key={environmentId}
            environmentId={environmentId}
            search={search}
            routeRoomId={routeRoomId}
            sidebarCompact={sidebarCompact}
            sidebarOpen={sidebarOpen}
            setSidebarOpen={setSidebarOpen}
          />
        )}
      </div>
    </SidebarInset>
  );
}

export function RoomsPage() {
  return <RoomsSurface />;
}

export function RoomContentPage() {
  const { roomId } = useParams({ from: "/_chat/rooms/$roomId" });
  return <RoomsSurface roomId={roomId} />;
}

/** Embedded Rooms workspace bridged from WorkspaceModeHost's AgentBot mode without nested SidebarInset. */
export function EmbeddedRoomsPage(props: {
  readonly environmentId: EnvironmentIdType;
  readonly projectId: ProjectId | null;
  readonly selectedRoomId?: string | undefined;
}) {
  const gt = useGT();
  const labsEnabled = useRoomsLabsEnabled();
  const [layoutRef, sidebarCompact] = useObservedWidth<HTMLDivElement>(
    ROOMS_SIDEBAR_COMPACT_MAX_WIDTH,
  );
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const connectedIds = useConnectedEnvironmentIds();
  const isConnected = connectedIds.includes(props.environmentId);

  if (!labsEnabled) {
    return (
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
    );
  }
  return (
    <div ref={layoutRef} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {isConnected && sidebarCompact ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-border/60 px-3 py-1.5">
          <Button
            type="button"
            size="compact"
            variant="ghost"
            aria-label={gt`Rooms`}
            aria-expanded={sidebarOpen}
            onClick={() => setSidebarOpen((open) => !open)}
          >
            <PanelLeftIcon aria-hidden />
            <span>
              <T>Rooms</T>
            </span>
          </Button>
        </div>
      ) : null}
      {!isConnected ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
          <p className="font-medium">
            <T>This environment is not connected.</T>
          </p>
          <p className="max-w-sm text-muted-foreground text-sm">
            <T>Connect an environment in Settings to start using N9 Bots.</T>
          </p>
        </div>
      ) : (
        <ConnectedRooms
          key={props.environmentId}
          environmentId={props.environmentId}
          search={{
            env: props.environmentId,
            ...(props.projectId === null ? {} : { project: props.projectId }),
          }}
          routeRoomId={props.selectedRoomId}
          sidebarCompact={sidebarCompact}
          sidebarOpen={sidebarOpen}
          setSidebarOpen={setSidebarOpen}
          showListWhenEmpty
        />
      )}
    </div>
  );
}
