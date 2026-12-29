// 职责：侧栏独立的 Bots 与 Rooms 两个板块：全量列出活跃 Bot 与活跃/可折叠已归档房间，分组右侧自带 + 新建入口，行支持悬停/右键菜单。
// 边界：数据只来自已有的 bots / rooms 列表查询与外壳快照，不轮询；推导在 sidebarBotCards.logic.ts。
// 不变量：Labs 关闭或无连接环境时不渲染；列表未返回前不渲染（不闪空态）；不再截断 3 条；图标折叠时只剩 Bot 头像。
import { RoomId, type EnvironmentId, type RoomSummary } from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useLocation, useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { part, plural, T, useGT, useMessages } from "gt-react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  MessageSquareIcon,
  MessagesSquareIcon,
  MoreHorizontalIcon,
  PlusIcon,
  SettingsIcon,
  Trash2Icon,
} from "lucide-react";
import { memo, useState, type ReactNode } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { usePrimaryEnvironment } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentSnapshotAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { openBotCreateDialog } from "../rooms/botCreateDialogStore";
import { botEnvironment, roomEnvironment } from "../rooms/roomAtoms";
import { useRoomsLabsEnabled } from "../rooms/roomLabs";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useSidebarMobile } from "../ui/sidebar";
import {
  botMemberThreadIds,
  liveThreadSignature,
  parseLiveThreadSignature,
  safeDecodeURIComponent,
  sidebarArchivedRoomRows,
  sidebarBotCards,
  sidebarRoomRows,
  type SidebarBotCardModel,
  type SidebarBotStatus,
  type SidebarRoomRowModel,
} from "./sidebarBotCards.logic";

const NO_ROOMS: ReadonlyArray<RoomSummary> = [];
const BOTS_EXPANDED_STORAGE_KEY = "n9code:sidebar-bots-expanded";
const ROOMS_EXPANDED_STORAGE_KEY = "n9code:sidebar-rooms-expanded";
const ALWAYS_ALLOWED = Atom.make(true);

const STATUS_DOT: Record<SidebarBotStatus, string> = {
  attention: "bg-warning",
  working: "bg-info",
  idle: "bg-muted-foreground/40",
};

const ROW_CLASS =
  "flex w-full min-w-0 flex-1 shrink-0 cursor-pointer items-center gap-2 rounded-lg px-1.5 py-1 text-start text-sidebar-foreground outline-hidden ring-ring hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset aria-[current=page]:bg-sidebar-row-active";

function SidebarRowActionsMenu(props: {
  readonly label: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly children: ReactNode;
}) {
  return (
    <Menu open={props.open} onOpenChange={props.onOpenChange}>
      <MenuTrigger
        aria-label={props.label}
        title={props.label}
        className={cn(
          "flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-sidebar-muted-foreground outline-hidden ring-ring transition-opacity hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset group-data-[collapsible=icon]:hidden",
          props.open ? "opacity-100" : "opacity-0 group-hover/row:opacity-100",
        )}
      >
        <MoreHorizontalIcon className="size-3.5" aria-hidden />
      </MenuTrigger>
      <MenuPopup align="end">{props.children}</MenuPopup>
    </Menu>
  );
}

function SectionCreateButton(props: { readonly label: string; readonly onClick: () => void }) {
  return (
    <SharedTooltipTrigger
      label={props.label}
      render={
        <button
          type="button"
          aria-label={props.label}
          className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-sidebar-muted-foreground outline-hidden ring-ring hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset"
          onClick={props.onClick}
        />
      }
    >
      <PlusIcon className="size-3.5" aria-hidden />
    </SharedTooltipTrigger>
  );
}

export function SidebarBotCardView(props: {
  readonly cards: ReadonlyArray<SidebarBotCardModel>;
  readonly rooms: ReadonlyArray<SidebarRoomRowModel>;
  readonly archivedRooms?: ReadonlyArray<SidebarRoomRowModel> | undefined;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly roomsExpanded?: boolean | undefined;
  readonly onToggleRooms?: (() => void) | undefined;
  readonly activeId?: string | null;
  readonly onAddBot?: (() => void) | null | undefined;
  readonly onNewRoom?: (() => void) | null | undefined;
  readonly onOpen: (card: SidebarBotCardModel) => void;
  readonly onOpenSettings?: ((card: SidebarBotCardModel) => void) | undefined;
  readonly onDeleteBot?: ((card: SidebarBotCardModel) => void) | undefined;
  readonly canDeleteBot?: boolean | undefined;
  readonly onOpenAll?: (() => void) | undefined;
  readonly onOpenRoom: (room: SidebarRoomRowModel) => void;
  readonly onArchiveRoom?: ((room: SidebarRoomRowModel) => void) | undefined;
  readonly canArchiveRoom?: boolean | undefined;
  readonly onUnarchiveRoom?: ((room: SidebarRoomRowModel) => void) | undefined;
  readonly canUnarchiveRoom?: boolean | undefined;
  readonly onDeleteRoom?: ((room: SidebarRoomRowModel) => void) | undefined;
  readonly canDeleteRoom?: boolean | undefined;
  readonly botsFailed?: boolean;
  readonly roomsFailed?: boolean;
}) {
  const gt = useGT();
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);
  const [archivedOpenOverride, setArchivedOpenOverride] = useState<boolean | null>(null);
  const archivedRooms = props.archivedRooms ?? [];
  const roomsExpanded = props.roomsExpanded ?? props.expanded;
  const toggleRooms = props.onToggleRooms ?? props.onToggle;
  const hasActiveArchivedRoom = archivedRooms.some((room) => room.roomId === props.activeId);
  const archivedOpen = archivedOpenOverride ?? hasActiveArchivedRoom;

  const statusLabel = (status: SidebarBotStatus) =>
    status === "attention" ? gt`Needs you` : status === "working" ? gt`Working` : gt`Idle`;
  const botsAttention = props.cards.some((row) => row.status === "attention");
  const roomsAttention = props.rooms.some((row) => row.status === "attention");
  const hasBotMenu = props.onOpenSettings !== undefined || props.onDeleteBot !== undefined;
  const hasRoomMenu =
    props.onArchiveRoom !== undefined ||
    props.onUnarchiveRoom !== undefined ||
    props.onDeleteRoom !== undefined;

  const renderRoomRow = (room: SidebarRoomRowModel) => {
    const menuKey = `room:${room.roomId}`;
    return (
      <div
        key={room.roomId}
        className="group/row flex min-w-0 items-center gap-0.5"
        onContextMenu={(event) => {
          if (!hasRoomMenu) return;
          event.preventDefault();
          setOpenMenuKey(menuKey);
        }}
      >
        <button
          type="button"
          aria-label={gt`Open room ${{ name: room.name }}`}
          aria-current={props.activeId === room.roomId ? "page" : undefined}
          data-room-status={room.status}
          data-room-archived={room.archived ? "true" : undefined}
          className={ROW_CLASS}
          onClick={() => props.onOpenRoom(room)}
        >
          <span className="flex h-5 w-7 shrink-0 items-center justify-center">
            <MessagesSquareIcon className="size-4 text-(--sidebar-icon-color)" aria-hidden />
          </span>
          <span className="min-w-0 flex-1 truncate text-sm">{room.name}</span>
          {room.archived ? (
            <span className="shrink-0 text-sidebar-muted-foreground text-xs">
              <T>Archived</T>
            </span>
          ) : room.status === "idle" && !room.paused ? null : (
            <span
              className={cn(
                "shrink-0 text-xs",
                room.status === "attention"
                  ? "font-medium text-warning-foreground"
                  : "text-sidebar-muted-foreground",
              )}
            >
              {room.status !== "idle" ? statusLabel(room.status) : <T>Stopped</T>}
            </span>
          )}
        </button>
        {hasRoomMenu ? (
          <SidebarRowActionsMenu
            label={gt`More actions for ${{ name: room.name }}`}
            open={openMenuKey === menuKey}
            onOpenChange={(open) => setOpenMenuKey(open ? menuKey : null)}
          >
            <MenuItem onClick={() => props.onOpenRoom(room)}>
              <MessagesSquareIcon aria-hidden />
              <T>Open room</T>
            </MenuItem>
            {room.archived ? (
              props.onUnarchiveRoom === undefined ? null : (
                <MenuItem
                  disabled={props.canUnarchiveRoom === false}
                  onClick={() => props.onUnarchiveRoom?.(room)}
                >
                  <ArchiveRestoreIcon aria-hidden />
                  <T context="verb, bring an archived room back">Restore</T>
                </MenuItem>
              )
            ) : props.onArchiveRoom === undefined ? null : (
              <MenuItem
                disabled={props.canArchiveRoom === false}
                onClick={() => props.onArchiveRoom?.(room)}
              >
                <ArchiveIcon aria-hidden />
                <T>Archive</T>
              </MenuItem>
            )}
            {props.onDeleteRoom === undefined ? null : (
              <>
                <MenuSeparator />
                <MenuItem
                  variant="destructive"
                  disabled={props.canDeleteRoom === false}
                  onClick={() => props.onDeleteRoom?.(room)}
                >
                  <Trash2Icon aria-hidden />
                  <T>Delete permanently</T>
                </MenuItem>
              </>
            )}
          </SidebarRowActionsMenu>
        ) : null}
      </div>
    );
  };

  return (
    <div
      data-testid="sidebar-bot-card"
      className="relative z-10 mx-2 mt-1 flex max-h-[46dvh] shrink-0 flex-col gap-1 overflow-y-auto pb-1"
    >
      <section
        aria-label={gt`Bots`}
        data-testid="sidebar-bots-section"
        className="flex shrink-0 flex-col"
      >
        <div className="flex shrink-0 items-center gap-0.5 group-data-[collapsible=icon]:hidden">
          <div className="min-w-0 flex-1">
            <CollapsibleSectionHeader
              expanded={props.expanded}
              tone="emphasized"
              accessory={
                !props.expanded && botsAttention ? (
                  <span className="shrink-0 text-warning-foreground">{gt`Needs you`}</span>
                ) : (
                  <span className="shrink-0 text-sidebar-muted-foreground tabular-nums">
                    {props.cards.length}
                  </span>
                )
              }
              onClick={props.onToggle}
            >
              <T>Bots</T>
            </CollapsibleSectionHeader>
          </div>
          {props.onOpenAll === undefined ? null : (
            <SharedTooltipTrigger
              label={gt`All bots`}
              render={
                <button
                  type="button"
                  aria-label={gt`All bots`}
                  className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-sidebar-muted-foreground outline-hidden ring-ring hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset"
                  onClick={props.onOpenAll}
                />
              }
            >
              <SettingsIcon className="size-3.5" aria-hidden />
            </SharedTooltipTrigger>
          )}
          {props.onAddBot == null ? null : (
            <SectionCreateButton label={gt`New Bot`} onClick={props.onAddBot} />
          )}
        </div>
        <div
          className={cn(
            "flex flex-col gap-0.5",
            !props.expanded && "hidden group-data-[collapsible=icon]:flex",
          )}
        >
          {props.cards.map((card) => {
            const status = statusLabel(card.status);
            const menuKey = `bot:${card.botId}`;
            return (
              <div
                key={card.botId}
                className="group/row flex min-w-0 items-center gap-0.5"
                onContextMenu={(event) => {
                  if (!hasBotMenu) return;
                  event.preventDefault();
                  setOpenMenuKey(menuKey);
                }}
              >
                <SharedTooltipTrigger
                  side="right"
                  label={
                    <span className="flex max-w-64 flex-col">
                      <span className="font-medium">
                        {card.name} · {status}
                      </span>
                      {card.description.length > 0 ? <span>{card.description}</span> : null}
                    </span>
                  }
                  render={
                    <button
                      type="button"
                      aria-label={gt`Open ${{ name: card.name }}`}
                      aria-current={props.activeId === card.botId ? "page" : undefined}
                      data-bot-status={card.status}
                      className={ROW_CLASS}
                      onClick={() => props.onOpen(card)}
                    />
                  }
                >
                  <span className="relative flex size-7 shrink-0 items-center justify-center rounded-md bg-primary/10 font-semibold text-primary text-sm">
                    {card.initial}
                    <span
                      aria-hidden="true"
                      className={cn(
                        "absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-sidebar",
                        STATUS_DOT[card.status],
                      )}
                    />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col group-data-[collapsible=icon]:hidden">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate font-medium text-sm" data-testid="sidebar-bot-name">
                        {card.name}
                      </span>
                      <span className="shrink-0 text-sidebar-muted-foreground text-xs">
                        {status}
                      </span>
                      {card.activeCount > 0 ? (
                        <span
                          className="ml-auto shrink-0 rounded-full bg-sidebar-control-surface px-1.5 text-2xs text-sidebar-foreground tabular-nums"
                          aria-label={gt`${{ count: card.activeCount }} active`}
                        >
                          {card.activeCount}
                        </span>
                      ) : null}
                    </span>
                    {card.description.length > 0 ? (
                      <span className="truncate text-sidebar-muted-foreground text-xs">
                        {card.description}
                      </span>
                    ) : null}
                  </span>
                </SharedTooltipTrigger>
                {hasBotMenu ? (
                  <SidebarRowActionsMenu
                    label={gt`More actions for ${{ name: card.name }}`}
                    open={openMenuKey === menuKey}
                    onOpenChange={(open) => setOpenMenuKey(open ? menuKey : null)}
                  >
                    <MenuItem onClick={() => props.onOpen(card)}>
                      <MessageSquareIcon aria-hidden />
                      <T>Open conversation</T>
                    </MenuItem>
                    {props.onOpenSettings === undefined ? null : (
                      <MenuItem onClick={() => props.onOpenSettings?.(card)}>
                        <SettingsIcon aria-hidden />
                        <T>Bot settings</T>
                      </MenuItem>
                    )}
                    {props.onDeleteBot === undefined ? null : (
                      <>
                        <MenuSeparator />
                        <MenuItem
                          variant="destructive"
                          disabled={props.canDeleteBot === false}
                          onClick={() => props.onDeleteBot?.(card)}
                        >
                          <Trash2Icon aria-hidden />
                          <T>Delete</T>
                        </MenuItem>
                      </>
                    )}
                  </SidebarRowActionsMenu>
                ) : null}
              </div>
            );
          })}
          {props.cards.length === 0 ? (
            <p className="px-1.5 py-1 text-sidebar-muted-foreground text-xs group-data-[collapsible=icon]:hidden">
              {props.botsFailed === true ? <T>Could not load bots</T> : <T>No bots yet</T>}
            </p>
          ) : null}
        </div>
      </section>

      <section
        aria-label={gt`Rooms`}
        data-testid="sidebar-rooms-section"
        className="flex shrink-0 flex-col group-data-[collapsible=icon]:hidden"
      >
        <div className="flex shrink-0 items-center gap-0.5">
          <div className="min-w-0 flex-1">
            <CollapsibleSectionHeader
              expanded={roomsExpanded}
              tone="emphasized"
              accessory={
                !roomsExpanded && roomsAttention ? (
                  <span className="shrink-0 text-warning-foreground">{gt`Needs you`}</span>
                ) : (
                  <span className="shrink-0 text-sidebar-muted-foreground tabular-nums">
                    {props.rooms.length}
                  </span>
                )
              }
              onClick={toggleRooms}
            >
              <T>Rooms</T>
            </CollapsibleSectionHeader>
          </div>
          {props.onNewRoom == null ? null : (
            <SectionCreateButton label={gt`New room`} onClick={props.onNewRoom} />
          )}
        </div>
        {roomsExpanded ? (
          <div className="flex flex-col gap-0.5">
            {props.rooms.map(renderRoomRow)}
            {props.rooms.length === 0 && archivedRooms.length === 0 ? (
              <p className="px-1.5 py-1 text-sidebar-muted-foreground text-xs">
                {props.roomsFailed === true ? <T>Could not load rooms</T> : <T>No rooms yet.</T>}
              </p>
            ) : null}
            {archivedRooms.length === 0 ? null : (
              <div className="mt-0.5 flex flex-col gap-0.5">
                <CollapsibleSectionHeader
                  expanded={archivedOpen}
                  tone="muted"
                  accessory={
                    <span className="shrink-0 text-sidebar-muted-foreground tabular-nums">
                      {archivedRooms.length}
                    </span>
                  }
                  onClick={() => setArchivedOpenOverride(!archivedOpen)}
                >
                  <T context="list section of archived rooms">Archived</T>
                </CollapsibleSectionHeader>
                {archivedOpen ? archivedRooms.map(renderRoomRow) : null}
              </div>
            )}
          </div>
        ) : null}
      </section>
    </div>
  );
}

function ConnectedSidebarBotCard({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const view = useOwnerWindow();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const activeId = useLocation({
    select: (location) => /^\/(?:bots|rooms)\/([^/]+)/u.exec(location.pathname)?.[1] ?? null,
  });
  const [botsExpanded, setBotsExpanded] = useLocalStorage(
    BOTS_EXPANDED_STORAGE_KEY,
    true,
    Schema.Boolean,
  );
  const [roomsExpanded, setRoomsExpanded] = useLocalStorage(
    ROOMS_EXPANDED_STORAGE_KEY,
    true,
    Schema.Boolean,
  );
  const botsQuery = useEnvironmentQuery(botEnvironment.list({ environmentId, input: {} }));
  const listQuery = useEnvironmentQuery(roomEnvironment.list({ environmentId, input: {} }));
  const scheduledTasksQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
    m,
  );
  const removeBot = useAtomCommand(botEnvironment.remove);
  const archiveRoom = useAtomCommand(roomEnvironment.archive);
  const unarchiveRoom = useAtomCommand(roomEnvironment.unarchive);
  const deleteRoom = useAtomCommand(roomEnvironment.delete);
  const canCreateBot = useAtomValue(
    botEnvironment.create?.permissionAtom?.(environmentId) ?? ALWAYS_ALLOWED,
  );
  const canCreateRoom = useAtomValue(
    roomEnvironment.create?.permissionAtom?.(environmentId) ?? ALWAYS_ALLOWED,
  );
  const canDeleteBot = useAtomValue(
    botEnvironment.remove?.permissionAtom?.(environmentId) ?? ALWAYS_ALLOWED,
  );
  const canArchiveRoom = useAtomValue(
    roomEnvironment.archive?.permissionAtom?.(environmentId) ?? ALWAYS_ALLOWED,
  );
  const canUnarchiveRoom = useAtomValue(
    roomEnvironment.unarchive?.permissionAtom?.(environmentId) ?? ALWAYS_ALLOWED,
  );
  const canDeleteRoom = useAtomValue(
    roomEnvironment.delete?.permissionAtom?.(environmentId) ?? ALWAYS_ALLOWED,
  );
  const rooms = listQuery.data?.rooms ?? NO_ROOMS;
  const bots = botsQuery.data?.bots ?? [];
  const watched = botMemberThreadIds(rooms, bots);
  // A string signature: the sidebar re-renders only when a bot thread's work state changes.
  const signature = useAtomValue(environmentSnapshotAtom(environmentId), (snapshot) =>
    liveThreadSignature(snapshot, watched),
  );
  const botsSettled = botsQuery.data !== null || botsQuery.error !== null;
  const roomsSettled = listQuery.data !== null || listQuery.error !== null;
  if (!botsSettled || !roomsSettled) return null;
  const live = parseLiveThreadSignature(signature);
  const decodedActiveId = activeId === null ? null : safeDecodeURIComponent(activeId);

  const leave = () => {
    if (isMobile) setOpenMobile(false);
  };
  const search = { env: environmentId };

  const handleDeleteBot = async (card: SidebarBotCardModel) => {
    if (!canDeleteBot) return;
    const activeRoomCount = rooms.filter(
      (summary) =>
        summary.room.archivedAt === null &&
        summary.members.some(
          (member) =>
            member.kind === "bot" &&
            member.status !== "removed" &&
            (member.sourceBotId === card.botId || member.botId === card.botId),
        ),
    ).length;
    const confirmMessage =
      activeRoomCount > 0
        ? gt`Delete ${{ name: card.name }}? Active runs will be stopped and this Bot will be removed from ${plural({ count: activeRoomCount }, { one: part`${{ count: activeRoomCount }} active room`, other: part`${{ count: activeRoomCount }} active rooms` })}. You can restore it later from the deleted Bots view.`
        : gt`Delete ${{ name: card.name }}? Active runs will be stopped. You can restore it later from the deleted Bots view.`;
    const confirmed = await (requestConfirmDialog(
      confirmMessage,
      { variant: "destructive" },
      view,
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    const result = await removeBot({
      environmentId,
      input: { botId: card.botId, mode: "soft", removeFromRooms: true },
    });
    if (result._tag === "Success") {
      listQuery.refresh();
      if (decodedActiveId === card.botId) {
        void navigate({ to: "/bots", search, replace: true });
      }
    }
  };

  const handleArchiveRoom = async (room: SidebarRoomRowModel) => {
    if (!canArchiveRoom) return;
    await archiveRoom({
      environmentId,
      input: { roomId: RoomId.make(room.roomId) },
    });
  };

  const handleUnarchiveRoom = async (room: SidebarRoomRowModel) => {
    if (!canUnarchiveRoom) return;
    await unarchiveRoom({
      environmentId,
      input: { roomId: RoomId.make(room.roomId) },
    });
  };

  const handleDeleteRoom = async (room: SidebarRoomRowModel) => {
    if (!canDeleteRoom) return;
    const activeTaskCount = (scheduledTasksQuery?.data?.tasks ?? []).filter(
      (task) => task.roomId === room.roomId && task.enabled,
    ).length;
    const confirmMessage =
      activeTaskCount > 0
        ? gt`Delete ${{ name: room.name }}? Its timeline and Context Hub data are removed permanently. Member threads remain as read-only archived records, and ${plural({ count: activeTaskCount }, { one: part`${{ count: activeTaskCount }} active scheduled task`, other: part`${{ count: activeTaskCount }} active scheduled tasks` })} targeting this room will be paused.`
        : gt`Delete ${{ name: room.name }}? Its timeline and Context Hub data are removed permanently. Member threads remain as read-only archived records.`;
    const confirmed = await (requestConfirmDialog(
      confirmMessage,
      { variant: "destructive" },
      view,
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    const result = await deleteRoom({
      environmentId,
      input: { roomId: RoomId.make(room.roomId) },
    });
    if (result._tag === "Success" && decodedActiveId === room.roomId) {
      void navigate({ to: "/rooms", search, replace: true });
    }
  };

  return (
    <SidebarBotCardView
      cards={sidebarBotCards({ bots, rooms, live })}
      rooms={sidebarRoomRows({ rooms, live })}
      archivedRooms={sidebarArchivedRoomRows(rooms)}
      botsFailed={botsQuery.error !== null}
      roomsFailed={listQuery.error !== null}
      expanded={botsExpanded}
      onToggle={() => setBotsExpanded(!botsExpanded)}
      roomsExpanded={roomsExpanded}
      onToggleRooms={() => setRoomsExpanded(!roomsExpanded)}
      activeId={decodedActiveId}
      onAddBot={
        canCreateBot
          ? () => {
              leave();
              openBotCreateDialog(environmentId);
            }
          : null
      }
      onNewRoom={
        canCreateRoom
          ? () => {
              leave();
              void navigate({ to: "/rooms", search: { env: environmentId, new: "1" } });
            }
          : null
      }
      onOpen={(card) => {
        leave();
        void navigate({ to: "/bots/$botId", params: { botId: card.botId }, search });
      }}
      onOpenSettings={(card) => {
        leave();
        void navigate({ to: "/bots/$botId/settings", params: { botId: card.botId }, search });
      }}
      onDeleteBot={(card) => void handleDeleteBot(card)}
      canDeleteBot={canDeleteBot}
      onOpenAll={() => {
        leave();
        void navigate({ to: "/bots", search });
      }}
      onOpenRoom={(room) => {
        leave();
        void navigate({ to: "/rooms/$roomId", params: { roomId: room.roomId }, search });
      }}
      onArchiveRoom={(room) => void handleArchiveRoom(room)}
      canArchiveRoom={canArchiveRoom}
      onUnarchiveRoom={(room) => void handleUnarchiveRoom(room)}
      canUnarchiveRoom={canUnarchiveRoom}
      onDeleteRoom={(room) => void handleDeleteRoom(room)}
      canDeleteRoom={canDeleteRoom}
    />
  );
}

export const SidebarBotCard = memo(function SidebarBotCard() {
  const labsEnabled = useRoomsLabsEnabled();
  const primaryEnvironment = usePrimaryEnvironment();
  if (!labsEnabled || primaryEnvironment === null) return null;
  return <ConnectedSidebarBotCard environmentId={primaryEnvironment.environmentId} />;
});
