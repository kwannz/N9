import { RoomId, type EnvironmentId } from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useLocation, useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { part, plural, T, useGT, useMessages } from "gt-react";
import {
  ArchiveIcon,
  BotIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ListFilterIcon,
  MessageSquareIcon,
  MessagesSquareIcon,
  MoreHorizontalIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { lazy, memo, Suspense, useRef, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { usePrimaryEnvironment } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { openBotCreateDialog } from "../rooms/botCreateDialogStore";
import { botEnvironment, roomEnvironment } from "../rooms/roomAtoms";
import { useRoomsLabsEnabled } from "../rooms/roomLabs";
import { safeDecodeURIComponent } from "../sidebar/sidebarBotCards.logic";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "../ui/preview-card";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useSidebarMobile } from "../ui/sidebar";
import { OrcaBotAvatar, OrcaGroupFaces } from "./OrcaBotAvatar";
import { OrcaBotsSidebarSplit } from "./OrcaBotsSidebarSplit";
import {
  formatShortRelativeAge,
  useLiveMinuteNow,
  type WorkbenchSidebarRowModel,
  type WorkbenchSidebarRowStatus,
} from "./types";
import { useOrcaSidebarData } from "./useOrcaWorkbenchData";

const LazyCreateRoomDialog = lazy(() =>
  import("../rooms/CreateRoomDialog").then((module) => ({
    default: module.CreateRoomDialog,
  })),
);

const EXPANDED_STORAGE_KEY = "n9code:orca-sidebar-bots-expanded";
const ALWAYS_ALLOWED = Atom.make(true);

type SidebarRowFilter = "all" | "bots" | "groups" | "attention";

function statusCornerClass(status: WorkbenchSidebarRowStatus): string | null {
  if (status === "attention") return "bg-agent-question";
  if (status === "paused") return "bg-muted-foreground/50";
  return null;
}

function statusBadgeLabel(status: WorkbenchSidebarRowStatus, gt: ReturnType<typeof useGT>): string {
  if (status === "attention") return gt`Needs you`;
  if (status === "working") return gt`Working`;
  if (status === "paused") return gt`Stopped`;
  return gt`Idle`;
}

function OrcaBotsSidebarRowView(props: {
  readonly row: WorkbenchSidebarRowModel;
  readonly isActive: boolean;
  readonly now: number;
  readonly menuOpen: boolean;
  readonly onMenuOpenChange: (open: boolean) => void;
  readonly onOpen: (row: WorkbenchSidebarRowModel) => void;
  readonly onOpenSettings?: ((row: WorkbenchSidebarRowModel) => void) | undefined;
  readonly onArchiveGroup?: ((row: WorkbenchSidebarRowModel) => void) | undefined;
  readonly onDelete?: ((row: WorkbenchSidebarRowModel) => void) | undefined;
  readonly canArchive?: boolean | undefined;
  readonly canDelete?: boolean | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const { row } = props;
  const age = formatShortRelativeAge(row.ageAt, props.now, m);
  const cornerClass = statusCornerClass(row.status);
  const statusText = statusBadgeLabel(row.status, gt);

  return (
    <div
      data-testid={`orca-sidebar-row-${row.key}`}
      data-bot-status={row.status}
      className={cn(
        "group/bot-row relative flex min-w-0 items-center rounded-lg py-1.25 pr-1 pl-1.25 transition-colors",
        props.isActive
          ? "bg-sidebar-row-active text-sidebar-foreground"
          : "text-sidebar-foreground hover:bg-sidebar-row-hover",
        row.status === "paused" && "opacity-65",
      )}
      onContextMenu={(event) => {
        if (event.currentTarget.closest('[data-collapsible="icon"]') !== null) return;
        event.preventDefault();
        props.onMenuOpenChange(true);
      }}
    >
      <PreviewCard>
        <PreviewCardTrigger
          render={
            <button
              type="button"
              aria-label={
                row.kind === "bot"
                  ? gt`Open ${{ name: row.name }}`
                  : gt`Open group ${{ name: row.name }}`
              }
              aria-current={props.isActive ? "page" : undefined}
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md text-start outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              onClick={() => props.onOpen(row)}
            />
          }
        >
          <span className="relative flex shrink-0">
            {row.kind === "group" ? (
              <OrcaGroupFaces
                members={row.memberAvatars ?? []}
                fallbackName={row.name}
                slot={32}
                ringClassName="ring-sidebar"
              />
            ) : (
              <OrcaBotAvatar id={row.id} name={row.name} avatar={row.avatar} />
            )}
            {cornerClass === null ? null : (
              <span
                aria-hidden="true"
                className={cn(
                  "absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-sidebar",
                  cornerClass,
                )}
              />
            )}
          </span>
          <span className="flex min-w-0 flex-1 flex-col group-data-[collapsible=icon]:hidden">
            <span className="flex min-w-0 items-center gap-1.5">
              <span
                data-testid="sidebar-bot-name"
                className={cn(
                  "min-w-0 flex-1 truncate text-sm leading-5",
                  row.unread
                    ? "font-semibold text-sidebar-foreground"
                    : "font-medium text-sidebar-foreground/85",
                )}
              >
                {row.name}
              </span>
              {row.status === "working" ? (
                <span
                  aria-label={gt`Working`}
                  className="size-2 shrink-0 rounded-full bg-agent-working"
                />
              ) : null}
              {age === null ? null : (
                <span className="shrink-0 text-3xs leading-none text-sidebar-muted-foreground tabular-nums">
                  {age}
                </span>
              )}
            </span>
            <span className="truncate text-xs leading-4 text-sidebar-muted-foreground">
              {row.previewLine.length > 0 ? row.previewLine : statusText}
            </span>
          </span>
        </PreviewCardTrigger>
        <PreviewCardPopup side="right" align="start" sideOffset={8} className="w-64">
          <div className="p-3">
            <div className="flex items-start gap-2.5">
              {row.kind === "group" ? (
                <OrcaGroupFaces
                  members={row.memberAvatars ?? []}
                  fallbackName={row.name}
                  slot={32}
                  ringClassName="ring-popover"
                />
              ) : (
                <OrcaBotAvatar id={row.id} name={row.name} avatar={row.avatar} />
              )}
              <div className="min-w-0 flex-1">
                <p className="truncate font-semibold text-sm">{row.name}</p>
                <p className="text-xs text-muted-foreground">
                  {row.kind === "group" ? <T>Group</T> : <T>Bot</T>}
                  {" · "}
                  {statusText}
                  {row.needsYouCount > 0 ? ` (${row.needsYouCount})` : ""}
                </p>
              </div>
            </div>
            {row.previewLine.length > 0 ? (
              <p className="mt-2 line-clamp-3 text-xs text-muted-foreground">{row.previewLine}</p>
            ) : null}
          </div>
        </PreviewCardPopup>
      </PreviewCard>

      <Menu open={props.menuOpen} onOpenChange={props.onMenuOpenChange}>
        <MenuTrigger
          aria-label={gt`More actions for ${{ name: row.name }}`}
          title={gt`More actions for ${{ name: row.name }}`}
          className={cn(
            "ml-0.5 flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-sidebar-muted-foreground outline-hidden ring-ring transition-opacity hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset group-data-[collapsible=icon]:hidden",
            props.menuOpen ? "opacity-100" : "opacity-0 group-hover/bot-row:opacity-100",
          )}
        >
          <MoreHorizontalIcon className="size-3.5" aria-hidden="true" />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuItem onClick={() => props.onOpen(row)}>
            {row.kind === "group" ? (
              <>
                <MessagesSquareIcon aria-hidden="true" />
                <T>Open group</T>
              </>
            ) : (
              <>
                <MessageSquareIcon aria-hidden="true" />
                <T>Open conversation</T>
              </>
            )}
          </MenuItem>
          {row.kind === "bot" && props.onOpenSettings !== undefined ? (
            <MenuItem onClick={() => props.onOpenSettings?.(row)}>
              <SettingsIcon aria-hidden="true" />
              <T>Bot settings</T>
            </MenuItem>
          ) : null}
          {row.kind === "group" && props.onArchiveGroup !== undefined ? (
            <MenuItem
              disabled={props.canArchive === false}
              onClick={() => props.onArchiveGroup?.(row)}
            >
              <ArchiveIcon aria-hidden="true" />
              <T>Archive</T>
            </MenuItem>
          ) : null}
          {props.onDelete !== undefined ? (
            <>
              <MenuSeparator />
              <MenuItem
                variant="destructive"
                disabled={props.canDelete === false}
                onClick={() => props.onDelete?.(row)}
              >
                <Trash2Icon aria-hidden="true" />
                {row.kind === "group" ? <T>Delete permanently</T> : <T>Delete</T>}
              </MenuItem>
            </>
          ) : null}
        </MenuPopup>
      </Menu>
    </div>
  );
}

export function OrcaBotsSidebarSectionView(props: {
  readonly rows: readonly WorkbenchSidebarRowModel[];
  readonly expanded: boolean;
  readonly onToggleExpanded: () => void;
  readonly activeKey: string | null;
  readonly searchQuery: string;
  readonly searchOpen: boolean;
  readonly onSearchOpenChange: (open: boolean) => void;
  readonly onSearchQueryChange: (query: string) => void;
  readonly filter: SidebarRowFilter;
  readonly onFilterChange: (filter: SidebarRowFilter) => void;
  readonly onOpenRow: (row: WorkbenchSidebarRowModel) => void;
  readonly onOpenBotSettings?: ((row: WorkbenchSidebarRowModel) => void) | undefined;
  readonly onArchiveGroup?: ((row: WorkbenchSidebarRowModel) => void) | undefined;
  readonly onDeleteRow?: ((row: WorkbenchSidebarRowModel) => void) | undefined;
  readonly onCreateBot?: (() => void) | undefined;
  readonly onCreateGroup?: (() => void) | undefined;
  readonly onOpenAllBots?: (() => void) | undefined;
  readonly onOpenAllRooms?: (() => void) | undefined;
  readonly canCreateBot?: boolean | undefined;
  readonly canCreateGroup?: boolean | undefined;
  readonly canArchiveGroup?: boolean | undefined;
  readonly canDeleteBot?: boolean | undefined;
  readonly canDeleteGroup?: boolean | undefined;
  readonly botsFailed?: boolean | undefined;
  readonly roomsFailed?: boolean | undefined;
  readonly failed?: boolean | undefined;
  readonly now?: number | undefined;
}) {
  const gt = useGT();
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);
  const now = useLiveMinuteNow(props.now);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const normalizedQuery = props.searchQuery.trim().toLowerCase();

  const filteredRows = props.rows.filter((row) => {
    if (props.filter === "bots" && row.kind !== "bot") return false;
    if (props.filter === "groups" && row.kind !== "group") return false;
    if (props.filter === "attention" && row.status !== "attention") return false;
    if (normalizedQuery.length === 0) return true;
    return (
      row.name.toLowerCase().includes(normalizedQuery) ||
      row.previewLine.toLowerCase().includes(normalizedQuery)
    );
  });

  const attentionCount = props.rows.reduce((sum, row) => sum + row.needsYouCount, 0);
  const hasFilter = props.filter !== "all";
  const anyFailed =
    props.failed === true || props.botsFailed === true || props.roomsFailed === true;
  const searchVisible = props.expanded && props.searchOpen;

  return (
    <section
      aria-label={gt`Bots`}
      data-testid="orca-bots-sidebar-section"
      className="mx-2 mt-1 flex min-h-0 flex-1 flex-col"
    >
      <div className="flex h-7 shrink-0 items-center gap-1 px-1 group-data-[collapsible=icon]:hidden">
        <button
          type="button"
          aria-expanded={props.expanded}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-sm py-0.5 text-start outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={() => {
            if (props.expanded && props.searchOpen) {
              props.onSearchOpenChange(false);
              props.onSearchQueryChange("");
            }
            props.onToggleExpanded();
          }}
        >
          <span className="truncate font-semibold text-xs text-sidebar-muted-foreground select-none">
            <T>Bots</T>
          </span>
          {!props.expanded && props.rows.length > 0 ? (
            <span className="shrink-0 text-xs text-sidebar-muted-foreground tabular-nums">
              {props.rows.length}
            </span>
          ) : null}
          {!props.expanded && attentionCount > 0 ? (
            <span
              aria-label={gt`${{ count: attentionCount }} need you`}
              className="size-1.5 shrink-0 rounded-full bg-agent-question"
            />
          ) : null}
          {props.expanded ? (
            <ChevronDownIcon
              className="size-3 shrink-0 text-sidebar-muted-foreground"
              aria-hidden="true"
            />
          ) : (
            <ChevronRightIcon
              className="size-3 shrink-0 text-sidebar-muted-foreground"
              aria-hidden="true"
            />
          )}
        </button>

        <div className="flex shrink-0 items-center gap-0.5">
          <SharedTooltipTrigger
            label={gt`Search bots and groups`}
            render={
              <Button
                variant={searchVisible ? "secondary" : "ghost"}
                size="icon-xs"
                aria-label={gt`Search bots and groups`}
                aria-pressed={searchVisible}
                onClick={() => {
                  const next = !searchVisible;
                  props.onSearchOpenChange(next);
                  if (!next) {
                    props.onSearchQueryChange("");
                  } else if (!props.expanded) {
                    props.onToggleExpanded();
                  }
                }}
              />
            }
          >
            <SearchIcon aria-hidden="true" />
          </SharedTooltipTrigger>

          <Menu>
            <SharedTooltipTrigger
              label={gt`Filter bots`}
              render={
                <MenuTrigger
                  render={
                    <Button
                      variant={hasFilter ? "secondary" : "ghost"}
                      size="icon-xs"
                      aria-label={gt`Filter bots`}
                    />
                  }
                />
              }
            >
              <ListFilterIcon aria-hidden="true" />
            </SharedTooltipTrigger>
            <MenuPopup align="end">
              <MenuCheckboxItem
                checked={props.filter === "all"}
                onCheckedChange={() => props.onFilterChange("all")}
              >
                <T>All</T>
              </MenuCheckboxItem>
              <MenuCheckboxItem
                checked={props.filter === "bots"}
                onCheckedChange={() => props.onFilterChange("bots")}
              >
                <T>Bots only</T>
              </MenuCheckboxItem>
              <MenuCheckboxItem
                checked={props.filter === "groups"}
                onCheckedChange={() => props.onFilterChange("groups")}
              >
                <T>Groups only</T>
              </MenuCheckboxItem>
              <MenuCheckboxItem
                checked={props.filter === "attention"}
                onCheckedChange={() => props.onFilterChange("attention")}
              >
                <T>Needs you only</T>
              </MenuCheckboxItem>
              {props.onOpenAllBots !== undefined || props.onOpenAllRooms !== undefined ? (
                <>
                  <MenuSeparator />
                  {props.onOpenAllBots !== undefined ? (
                    <MenuItem onClick={props.onOpenAllBots}>
                      <BotIcon aria-hidden="true" />
                      <T>All bots</T>
                    </MenuItem>
                  ) : null}
                  {props.onOpenAllRooms !== undefined ? (
                    <MenuItem onClick={props.onOpenAllRooms}>
                      <MessagesSquareIcon aria-hidden="true" />
                      <T>All rooms</T>
                    </MenuItem>
                  ) : null}
                </>
              ) : null}
            </MenuPopup>
          </Menu>

          {props.onCreateBot !== undefined || props.onCreateGroup !== undefined ? (
            <Menu>
              <SharedTooltipTrigger
                label={gt`New bot or group`}
                render={
                  <MenuTrigger
                    render={
                      <Button variant="ghost" size="icon-xs" aria-label={gt`New bot or group`} />
                    }
                  />
                }
              >
                <PlusIcon aria-hidden="true" />
              </SharedTooltipTrigger>
              <MenuPopup align="end">
                {props.onCreateBot !== undefined ? (
                  <MenuItem disabled={props.canCreateBot === false} onClick={props.onCreateBot}>
                    <BotIcon aria-hidden="true" />
                    <T>New bot</T>
                  </MenuItem>
                ) : null}
                {props.onCreateGroup !== undefined ? (
                  <MenuItem disabled={props.canCreateGroup === false} onClick={props.onCreateGroup}>
                    <MessagesSquareIcon aria-hidden="true" />
                    <T>New group</T>
                  </MenuItem>
                ) : null}
              </MenuPopup>
            </Menu>
          ) : null}
        </div>
      </div>

      {searchVisible ? (
        <div
          data-bot-sidebar-search={filteredRows.length <= 1 ? "single-row" : "multiple-rows"}
          className="mb-1 flex shrink-0 items-center gap-1 px-1 group-data-[collapsible=icon]:hidden"
        >
          <Input
            ref={searchInputRef}
            size="compact"
            type="search"
            value={props.searchQuery}
            placeholder={gt`Filter bots and groups…`}
            aria-label={gt`Filter bots and groups`}
            autoFocus
            className="min-w-0 flex-1"
            onChange={(event) => props.onSearchQueryChange(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                props.onSearchQueryChange("");
                props.onSearchOpenChange(false);
              }
            }}
          />
          {props.searchQuery.length > 0 ? (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={gt`Clear search`}
              onClick={() => props.onSearchQueryChange("")}
            >
              <XIcon aria-hidden="true" />
            </Button>
          ) : null}
        </div>
      ) : null}

      <div
        className={cn(
          "flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto",
          !props.expanded && "hidden group-data-[collapsible=icon]:flex",
        )}
      >
        {anyFailed && filteredRows.length > 0 ? (
          <p
            role="alert"
            className="px-2 py-1 text-xs text-destructive group-data-[collapsible=icon]:hidden"
          >
            {props.botsFailed === true && props.roomsFailed !== true ? (
              <T>Could not load bots</T>
            ) : props.roomsFailed === true && props.botsFailed !== true ? (
              <T>Could not load groups</T>
            ) : (
              <T>Could not load bots or groups</T>
            )}
          </p>
        ) : null}
        {filteredRows.map((row) => (
          <OrcaBotsSidebarRowView
            key={row.key}
            row={row}
            isActive={props.activeKey === row.key}
            now={now}
            menuOpen={openMenuKey === row.key}
            onMenuOpenChange={(open) => setOpenMenuKey(open ? row.key : null)}
            onOpen={props.onOpenRow}
            onOpenSettings={row.kind === "bot" ? props.onOpenBotSettings : undefined}
            onArchiveGroup={row.kind === "group" ? props.onArchiveGroup : undefined}
            onDelete={props.onDeleteRow}
            canArchive={props.canArchiveGroup}
            canDelete={row.kind === "group" ? props.canDeleteGroup : props.canDeleteBot}
          />
        ))}
        {filteredRows.length === 0 ? (
          <p
            role={anyFailed ? "alert" : undefined}
            className={cn(
              "px-2 py-1.5 text-xs group-data-[collapsible=icon]:hidden",
              anyFailed ? "text-destructive" : "text-sidebar-muted-foreground",
            )}
          >
            {anyFailed ? (
              props.botsFailed === true && props.roomsFailed !== true ? (
                <T>Could not load bots</T>
              ) : props.roomsFailed === true && props.botsFailed !== true ? (
                <T>Could not load groups</T>
              ) : (
                <T>Could not load bots or groups</T>
              )
            ) : normalizedQuery.length > 0 || hasFilter ? (
              <T>No matching bots or groups</T>
            ) : (
              <T>No bots or groups yet</T>
            )}
          </p>
        ) : null}
      </div>
    </section>
  );
}

function ConnectedOrcaBotsSidebar(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const ownerWindow = useOwnerWindow();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const [expanded, setExpanded] = useLocalStorage(EXPANDED_STORAGE_KEY, true, Schema.Boolean);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [filter, setFilter] = useState<SidebarRowFilter>("all");
  const [createGroupOpen, setCreateGroupOpen] = useState(false);

  const activeRoute = useLocation({
    select: (location) => {
      const botMatch = /^\/bots\/([^/]+)/u.exec(location.pathname);
      if (botMatch !== null) return `bot:${safeDecodeURIComponent(botMatch[1]!)}`;
      const roomMatch = /^\/rooms\/([^/]+)/u.exec(location.pathname);
      if (roomMatch !== null) return `group:${safeDecodeURIComponent(roomMatch[1]!)}`;
      return null;
    },
  });

  const { rooms, rows, settled, botsFailed, roomsFailed, refreshRooms } = useOrcaSidebarData(
    props.environmentId,
  );
  const scheduledTasksQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId: props.environmentId, input: {} }),
    m,
  );
  const removeBot = useAtomCommand(botEnvironment.remove);
  const archiveRoom = useAtomCommand(roomEnvironment.archive);
  const deleteRoom = useAtomCommand(roomEnvironment.delete);

  const canCreateBot = useAtomValue(botEnvironment.create.permissionAtom(props.environmentId));
  const canCreateGroup = useAtomValue(roomEnvironment.create.permissionAtom(props.environmentId));
  const canDeleteBot = useAtomValue(
    botEnvironment.remove?.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canArchiveGroup = useAtomValue(
    roomEnvironment.archive?.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canDeleteGroup = useAtomValue(
    roomEnvironment.delete?.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );

  if (!settled) return null;

  const leaveMobileSidebar = () => {
    if (isMobile) setOpenMobile(false);
  };
  const search = { env: props.environmentId };

  const handleDeleteRow = async (row: WorkbenchSidebarRowModel) => {
    if (row.kind === "bot") {
      if (!canDeleteBot) return;
      const activeRoomCount = rooms.filter(
        (summary) =>
          summary.room.archivedAt === null &&
          summary.members.some(
            (member) =>
              member.kind === "bot" &&
              member.status !== "removed" &&
              (member.sourceBotId === row.id || member.botId === row.id),
          ),
      ).length;
      const confirmMessage =
        activeRoomCount > 0
          ? gt`Delete ${{ name: row.name }}? Active runs will be stopped and this Bot will be removed from ${plural({ count: activeRoomCount }, { one: part`${{ count: activeRoomCount }} active room`, other: part`${{ count: activeRoomCount }} active rooms` })}. You can restore it later from the deleted Bots view.`
          : gt`Delete ${{ name: row.name }}? Active runs will be stopped. You can restore it later from the deleted Bots view.`;
      const confirmed = await (requestConfirmDialog(
        confirmMessage,
        { variant: "destructive" },
        ownerWindow,
      ) ?? Promise.resolve(false));
      if (!confirmed) return;
      const result = await removeBot({
        environmentId: props.environmentId,
        input: { botId: row.id, mode: "soft", removeFromRooms: true },
      });
      if (result._tag === "Success") {
        refreshRooms();
        if (activeRoute === row.key) {
          void navigate({ to: "/bots", search, replace: true });
        }
      }
      return;
    }

    if (!canDeleteGroup) return;
    const activeTaskCount = (scheduledTasksQuery.data?.tasks ?? []).filter(
      (task) => task.roomId === row.id && task.enabled,
    ).length;
    const confirmMessage =
      activeTaskCount > 0
        ? gt`Delete ${{ name: row.name }}? Its timeline and Context Hub data are removed permanently. Member threads remain as read-only archived records, and ${plural({ count: activeTaskCount }, { one: part`${{ count: activeTaskCount }} active scheduled task`, other: part`${{ count: activeTaskCount }} active scheduled tasks` })} targeting this room will be paused.`
        : gt`Delete ${{ name: row.name }}? Its timeline and Context Hub data are removed permanently. Member threads remain as read-only archived records.`;
    const confirmed = await (requestConfirmDialog(
      confirmMessage,
      { variant: "destructive" },
      ownerWindow,
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    const result = await deleteRoom({
      environmentId: props.environmentId,
      input: { roomId: RoomId.make(row.id) },
    });
    if (result._tag === "Success" && activeRoute === row.key) {
      void navigate({ to: "/rooms", search, replace: true });
    }
  };

  const handleArchiveGroup = async (row: WorkbenchSidebarRowModel) => {
    if (!canArchiveGroup) return;
    await archiveRoom({
      environmentId: props.environmentId,
      input: { roomId: RoomId.make(row.id) },
    });
  };

  return (
    <>
      <OrcaBotsSidebarSplit collapsed={!expanded} searchActive={expanded && searchOpen}>
        <OrcaBotsSidebarSectionView
          rows={rows}
          expanded={expanded}
          onToggleExpanded={() => setExpanded(!expanded)}
          activeKey={activeRoute}
          searchQuery={searchQuery}
          searchOpen={searchOpen}
          onSearchOpenChange={setSearchOpen}
          onSearchQueryChange={setSearchQuery}
          filter={filter}
          onFilterChange={setFilter}
          botsFailed={botsFailed}
          roomsFailed={roomsFailed}
          canCreateBot={canCreateBot}
          canCreateGroup={canCreateGroup}
          canArchiveGroup={canArchiveGroup}
          canDeleteBot={canDeleteBot}
          canDeleteGroup={canDeleteGroup}
          onCreateBot={() => openBotCreateDialog(props.environmentId)}
          onCreateGroup={() => setCreateGroupOpen(true)}
          onOpenAllBots={() => {
            leaveMobileSidebar();
            void navigate({ to: "/bots", search });
          }}
          onOpenAllRooms={() => {
            leaveMobileSidebar();
            void navigate({ to: "/rooms", search });
          }}
          onOpenRow={(row) => {
            leaveMobileSidebar();
            if (row.kind === "bot") {
              void navigate({ to: "/bots/$botId", params: { botId: row.id }, search });
            } else {
              void navigate({ to: "/rooms/$roomId", params: { roomId: row.id }, search });
            }
          }}
          onOpenBotSettings={(row) => {
            leaveMobileSidebar();
            void navigate({ to: "/bots/$botId/settings", params: { botId: row.id }, search });
          }}
          onArchiveGroup={(row) => void handleArchiveGroup(row)}
          onDeleteRow={(row) => void handleDeleteRow(row)}
        />
      </OrcaBotsSidebarSplit>
      {createGroupOpen ? (
        <Suspense fallback={null}>
          <LazyCreateRoomDialog
            environmentId={props.environmentId}
            open
            onOpenChange={setCreateGroupOpen}
            onCreated={(roomId) => {
              setCreateGroupOpen(false);
              leaveMobileSidebar();
              void navigate({ to: "/rooms/$roomId", params: { roomId }, search });
            }}
          />
        </Suspense>
      ) : null}
    </>
  );
}

export const OrcaBotsSidebarSlot = memo(function OrcaBotsSidebarSlot() {
  const labsEnabled = useRoomsLabsEnabled();
  const primaryEnvironment = usePrimaryEnvironment();
  if (!labsEnabled || primaryEnvironment === null) return null;
  return <ConnectedOrcaBotsSidebar environmentId={primaryEnvironment.environmentId} />;
});
