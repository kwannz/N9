// 职责：AgentBot 模式下的侧栏项目树：与编程模式同一批项目、本地分组与折叠状态，展开后列出该项目的群聊与 Bot 私聊。
// 边界：数据只来自已有的 rooms 查询与外壳快照，不轮询；选中后写回当前线程（或 /rooms 地址），聊天由 AgentBotWorkspaceView 显示。
// 不变量：只为展开的项目挂载查询，同一环境共用一份；群聊在前，聊过的 Bot 次之；每个项目先列固定几行，其余点开再看。
import { EnvironmentId, type ContextMenuSource, type ScopedThreadRef } from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { AtSignIcon, HashIcon, PlusIcon, type LucideIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { attachSidebarTree } from "../../lib/sidebarTree";
import { cn } from "../../lib/utils";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { textDirection } from "../../textDirection";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { environmentSnapshotAtom } from "../../state/shell";
import { resolveProjectExpanded, useUiStateStore } from "../../uiStateStore";
import {
  selectThreadBots,
  useThreadProjectId,
  useThreadWorkspace,
  type BotSelection,
} from "../chat/workspaceModeStore";
import { projectRooms, shownRoom } from "../rooms/agentBot.logic";
import { CreateRoomDialog } from "../rooms/CreateRoomDialog";
import { ManageBotsDialog } from "../rooms/ManageBotsDialog";
import { roomEnvironment } from "../rooms/roomAtoms";
import { roomsSearchOf, roomsSelection } from "../rooms/RoomsPage";
import { sidebarFolderExpansionKeys } from "../Sidebar.logic";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { useSidebarMobile } from "../ui/sidebar";
import {
  botMemberThreadIds,
  liveThreadSignature,
  parseLiveThreadSignature,
  sidebarBotCards,
  type SidebarBotStatus,
} from "./sidebarBotCards.logic";
import { SidebarProjectFolderHeader, sidebarFolderRowId } from "./SidebarProjectFolderHeader";
import { sidebarSectionRowId } from "./SidebarSectionBar";
import { SidebarSectionGroupHeading, sidebarSectionGroupRowId } from "./SidebarSectionGroupHeading";
import {
  arrangeByGroup,
  projectGroupMemberKeys,
  type SidebarLocalGroup,
} from "./sidebarSections.logic";
import { useSidebarSections } from "./useSidebarSections";

const PREVIEW_ROWS = 6;

const STATUS_DOT: Record<SidebarBotStatus, string> = {
  attention: "bg-warning",
  working: "bg-info",
  idle: "bg-muted-foreground/40",
};

type ProjectMember = SidebarProjectSnapshot["memberProjects"][number];

export function SidebarBotProjects(props: {
  /** The thread the workspace is open over; null on /rooms, where the address holds the pick. */
  readonly threadRef: ScopedThreadRef | null;
  readonly projects: ReadonlyArray<SidebarProjectSnapshot>;
  /** The Projects section bar, the same one the thread list draws. */
  readonly sectionBar: ReactNode;
  /** Drawn when there is no project at all. */
  readonly emptyState: ReactNode;
  readonly onEditGroup: (group: SidebarLocalGroup) => void;
  readonly onContextMenu: (
    group: SidebarProjectSnapshot,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const { threadRef } = props;
  const gt = useGT();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const { sections, ...actions } = useSidebarSections("threads");
  const expandedById = useUiStateStore((store) => store.projectExpandedById);
  const setProjectExpanded = useUiStateStore((store) => store.setProjectExpanded);
  const [dialog, setDialog] = useState<{
    readonly kind: "room" | "manage";
    readonly member: ProjectMember;
  } | null>(null);
  const threadProjectId = useThreadProjectId(threadRef);
  const stored = useThreadWorkspace(threadRef).selection;
  const search = useLocation({
    select: (location) => (location.pathname === "/rooms" ? location.search : null),
  });
  const selection =
    threadRef !== null || search?.env === undefined
      ? stored
      : roomsSelection(search, EnvironmentId.make(search.env));

  const open = (next: BotSelection) => {
    if (isMobile) setOpenMobile(false);
    if (threadRef !== null) selectThreadBots(threadRef, next);
    else void navigate({ to: "/rooms", search: roomsSearchOf(next) });
  };
  const collapsed = sections.collapsed.includes("projects");
  const arranged = arrangeByGroup(
    collapsed ? [] : props.projects,
    sections.projectGroups,
    projectGroupMemberKeys,
    () => false,
  );
  const folder = (group: SidebarProjectSnapshot, parentRow: string, first: boolean) => {
    const keys = sidebarFolderExpansionKeys(group);
    const expanded = resolveProjectExpanded(expandedById, keys);
    const indented = parentRow !== sidebarSectionRowId("projects");
    const [member] = group.memberProjects;
    return [
      <SidebarProjectFolderHeader
        key={`folder:${group.projectKey}`}
        group={group}
        collapsed={!expanded}
        hiddenThreads={[]}
        navigationParent={parentRow}
        indented={indented}
        first={first}
        onToggle={() => setProjectExpanded(keys, !expanded)}
        onContextMenu={props.onContextMenu}
        action={
          member === undefined ? undefined : (
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    data-sidebar-action-for={sidebarFolderRowId(group.projectKey)}
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`New room or manage bots in ${{ project: group.displayName }}`}
                  />
                }
              >
                <PlusIcon aria-hidden />
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuItem onClick={() => setDialog({ kind: "room", member })}>
                  <T>New room</T>
                </MenuItem>
                <MenuItem onClick={() => setDialog({ kind: "manage", member })}>
                  <T>Manage bots</T>
                </MenuItem>
              </MenuPopup>
            </Menu>
          )
        }
      />,
      ...(expanded
        ? group.memberProjects.map((project) => (
            <ProjectBotRows
              key={project.physicalProjectKey}
              project={project}
              showEnvironment={group.memberProjects.length > 1}
              parentRow={sidebarFolderRowId(group.projectKey)}
              indented={indented}
              selection={selection}
              isThreadProject={
                project.id === threadProjectId && project.environmentId === threadRef?.environmentId
              }
              onOpen={open}
            />
          ))
        : []),
    ];
  };

  return (
    <>
      <ul ref={attachSidebarTree} aria-label={gt`Rooms and bots`} className="flex flex-col gap-px">
        {props.sectionBar}
        {props.projects.length === 0 && !collapsed ? (
          <li className="flex list-none flex-col items-center gap-2 px-2 py-3 text-center text-xs text-sidebar-muted-foreground">
            {props.emptyState}
          </li>
        ) : null}
        {arranged.groups.flatMap(({ group, items }) =>
          items.length === 0
            ? []
            : [
                <SidebarSectionGroupHeading
                  key={`group:${group.id}`}
                  section="projects"
                  group={group}
                  count={items.length}
                  onToggle={() => actions.toggleGroup("projects", group.id)}
                  onEdit={() => props.onEditGroup(group)}
                  onUngroup={() => actions.ungroup("projects", group.id)}
                />,
                ...(group.collapsed
                  ? []
                  : items.flatMap((item, index) =>
                      folder(item, sidebarSectionGroupRowId("projects", group.id), index === 0),
                    )),
              ],
        )}
        {arranged.rest.flatMap((item, index) =>
          folder(item, sidebarSectionRowId("projects"), index === 0),
        )}
      </ul>
      {dialog === null ? null : dialog.kind === "room" ? (
        <CreateRoomDialog
          environmentId={dialog.member.environmentId}
          defaultProjectId={dialog.member.id}
          open
          onOpenChange={() => setDialog(null)}
          onCreated={(roomId) => {
            setDialog(null);
            open({ kind: "room", environmentId: dialog.member.environmentId, roomId });
          }}
        />
      ) : (
        <ManageBotsDialog
          environmentId={dialog.member.environmentId}
          projectId={dialog.member.id}
          open
          onOpenChange={() => setDialog(null)}
        />
      )}
    </>
  );
}

function ProjectBotRows(props: {
  readonly project: ProjectMember;
  /** The folder spans machines, so each machine's rows say which one they are on. */
  readonly showEnvironment: boolean;
  readonly parentRow: string;
  readonly indented: boolean;
  readonly selection: BotSelection | null;
  /** The project of the open thread, whose first room shows while nothing is picked. */
  readonly isThreadProject: boolean;
  readonly onOpen: (selection: BotSelection) => void;
}) {
  const { project, selection, parentRow } = props;
  const { environmentId, id: projectId } = project;
  const connected = useConnectedEnvironmentIds().includes(environmentId);
  const listQuery = useEnvironmentQuery(
    connected ? roomEnvironment.list({ environmentId, input: {} }) : null,
  );
  const botsQuery = useEnvironmentQuery(
    connected ? roomEnvironment.bots({ environmentId, input: {} }) : null,
  );
  const [showAll, setShowAll] = useState(false);
  const allRooms = listQuery.data?.rooms ?? [];
  const { groups, directByBot, archivedCount } = projectRooms(allRooms, projectId);
  const live = [...groups, ...directByBot.values()];
  const watched = botMemberThreadIds(live);
  // A string signature: these rows re-render only when a bot thread's work state changes.
  const states = parseLiveThreadSignature(
    useAtomValue(environmentSnapshotAtom(environmentId), (snapshot) =>
      liveThreadSignature(snapshot, watched),
    ),
  );
  const caption = `${props.indented ? "ps-12" : "ps-9"} pe-2 py-1 text-xs text-sidebar-muted-foreground`;
  if (!connected || listQuery.error !== null || botsQuery.error !== null) {
    return (
      <li className={cn("list-none", caption)}>
        {connected ? (
          <T>Could not load rooms and bots</T>
        ) : (
          <T>
            <Var>{project.environmentLabel ?? environmentId}</Var> is offline
          </T>
        )}
      </li>
    );
  }
  const bots = botsQuery.data?.bots;
  if (listQuery.data === null || bots === undefined) return null;

  const shown =
    selection?.environmentId === environmentId || (selection === null && props.isThreadProject)
      ? shownRoom(allRooms, selection, projectId)
      : null;
  const rows = [
    ...groups.map((summary) => {
      const threads = [...botMemberThreadIds([summary])].map((id) => states.get(id));
      const proposals = summary.state.pending.some(
        (entry) => entry.status === "proposal" && entry.epoch === summary.state.epoch,
      );
      const status: SidebarBotStatus =
        proposals || threads.includes("attention")
          ? "attention"
          : threads.includes("working")
            ? "working"
            : "idle";
      return {
        key: `room:${summary.room.id}`,
        name: summary.room.name,
        Icon: HashIcon,
        status,
        isShown: shown === summary,
        target: { kind: "room", environmentId, roomId: summary.room.id } as const,
      };
    }),
    ...sidebarBotCards({ bots, rooms: [...directByBot.values()], live: states })
      .toSorted((a, b) => Number(directByBot.has(b.botId)) - Number(directByBot.has(a.botId)))
      .map((bot) => {
        const direct = directByBot.get(bot.botId);
        return {
          key: `bot:${bot.botId}`,
          name: bot.name,
          Icon: AtSignIcon,
          status: bot.status,
          isShown:
            direct === undefined
              ? selection?.kind === "bot" &&
                selection.environmentId === environmentId &&
                selection.projectId === projectId &&
                selection.botId === bot.botId
              : shown === direct,
          target: { kind: "bot", environmentId, projectId, botId: bot.botId } as const,
        };
      }),
  ];
  const visible = showAll
    ? rows
    : rows.filter(
        (row, index) => index < PREVIEW_ROWS || row.isShown || row.status === "attention",
      );
  const hiddenCount = rows.length - visible.length;
  return (
    <>
      {props.showEnvironment ? (
        <li className={cn("list-none truncate", caption)}>
          {project.environmentLabel ?? environmentId}
        </li>
      ) : null}
      {rows.length === 0 ? (
        <li className={cn("list-none", caption)}>
          <T>No rooms or bots yet</T>
        </li>
      ) : null}
      {visible.map((row) => (
        <SidebarBotProjectRow
          key={row.key}
          rowId={`${parentRow}:${environmentId}:${row.key}`}
          parentRow={parentRow}
          indented={props.indented}
          name={row.name}
          Icon={row.Icon}
          status={row.status}
          isShown={row.isShown}
          onOpen={() => props.onOpen(row.target)}
        />
      ))}
      {hiddenCount > 0 || showAll ? (
        <li className="list-none">
          <button
            type="button"
            data-sidebar-row={`${parentRow}:${environmentId}:more`}
            data-sidebar-parent={parentRow}
            onClick={() => setShowAll(!showAll)}
            className={cn(
              "w-full cursor-pointer text-start hover:text-sidebar-foreground",
              caption,
            )}
          >
            {showAll ? (
              <T>Show less</T>
            ) : (
              <T>
                Show <Var>{hiddenCount}</Var> more
              </T>
            )}
          </button>
        </li>
      ) : null}
      {archivedCount > 0 ? (
        <li className="list-none">
          <Link
            to="/rooms"
            search={{ env: environmentId }}
            data-sidebar-row={`${parentRow}:${environmentId}:archived`}
            data-sidebar-parent={parentRow}
            className={cn("block hover:text-sidebar-foreground", caption)}
          >
            <T>
              Archived rooms (<Var>{archivedCount}</Var>)
            </T>
          </Link>
        </li>
      ) : null}
    </>
  );
}

function SidebarBotProjectRow(props: {
  readonly rowId: string;
  readonly parentRow: string;
  readonly indented: boolean;
  readonly name: string;
  readonly Icon: LucideIcon;
  readonly status: SidebarBotStatus;
  readonly isShown: boolean;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const { Icon, name, status } = props;
  const statusLabel =
    status === "attention" ? gt`Needs you` : status === "working" ? gt`Working` : gt`Idle`;
  return (
    <li className={cn("list-none [content-visibility:auto]", props.indented && "ps-3")}>
      <button
        type="button"
        aria-current={props.isShown ? "page" : undefined}
        data-sidebar-row={props.rowId}
        data-sidebar-parent={props.parentRow}
        onClick={props.onOpen}
        className={cn(
          "flex h-8 w-full min-w-0 cursor-pointer items-center gap-2 rounded-(--control-radius) ps-9 pe-2.5 text-start text-sm text-sidebar-foreground outline-hidden ring-ring hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset",
          props.isShown && "bg-sidebar-row-active",
        )}
      >
        <Icon aria-hidden className="size-3.5 shrink-0 text-sidebar-muted-foreground" />
        <span className="min-w-0 flex-1 truncate" dir={textDirection(name)}>
          {name}
        </span>
        <span
          role="img"
          aria-label={statusLabel}
          className={cn("size-2 shrink-0 rounded-full", STATUS_DOT[status])}
        />
      </button>
    </li>
  );
}
