// 职责：侧栏的 Bots / 房间板块：可折叠标题，先列 Bot（状态、任务数、简介），再列房间，点击进入会话或房间。
// 边界：数据只来自已有的 bots / rooms 列表查询与外壳快照，不轮询；推导在 sidebarBotCards.logic.ts；新建入口在功能卡片。
// 不变量：Labs 关闭或无连接环境时不渲染；列表未返回前不渲染（不闪空态）；板块限高并自行滚动，不挤掉项目列表；
// 图标折叠（data-collapsible=icon）时只剩 Bot 头像，名称与简介靠 tooltip。
import type { EnvironmentId, RoomSummary } from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { T, useGT, Var } from "gt-react";
import { MessagesSquareIcon } from "lucide-react";
import { memo, type ReactNode } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { cn } from "../../lib/utils";
import { usePrimaryEnvironment } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { environmentSnapshotAtom } from "../../state/shell";
import { botEnvironment, roomEnvironment } from "../rooms/roomAtoms";
import { useRoomsLabsEnabled } from "../rooms/roomLabs";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useSidebarMobile } from "../ui/sidebar";
import {
  botMemberThreadIds,
  liveThreadSignature,
  parseLiveThreadSignature,
  rowsWithActive,
  safeDecodeURIComponent,
  sidebarBotCards,
  sidebarRoomRows,
  type SidebarBotCardModel,
  type SidebarBotStatus,
  type SidebarRoomRowModel,
} from "./sidebarBotCards.logic";

/** The section shows this many bots and this many rooms; the rest are one click away. */
const SIDEBAR_SECTION_ROW_LIMIT = 3;
const NO_ROOMS: ReadonlyArray<RoomSummary> = [];
const EXPANDED_STORAGE_KEY = "n9code:sidebar-bots-expanded";

const STATUS_DOT: Record<SidebarBotStatus, string> = {
  attention: "bg-warning",
  working: "bg-info",
  idle: "bg-muted-foreground/40",
};

function MoreLink(props: { readonly onClick: () => void; readonly children: ReactNode }) {
  return (
    <button
      type="button"
      className="cursor-pointer rounded-md px-1.5 py-1 text-start font-medium text-sidebar-muted-foreground text-xs outline-hidden ring-ring hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset group-data-[collapsible=icon]:hidden"
      onClick={props.onClick}
    >
      {props.children}
    </button>
  );
}

const ROW_CLASS =
  "flex w-full min-w-0 shrink-0 cursor-pointer items-center gap-2 rounded-lg px-1.5 py-1 text-start text-sidebar-foreground outline-hidden ring-ring hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset aria-[current=page]:bg-sidebar-row-active";

export function SidebarBotCardView(props: {
  readonly cards: ReadonlyArray<SidebarBotCardModel>;
  readonly rooms: ReadonlyArray<SidebarRoomRowModel>;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly activeId?: string | null;
  readonly onOpen: (card: SidebarBotCardModel) => void;
  readonly onOpenAll: () => void;
  readonly onOpenRoom: (room: SidebarRoomRowModel) => void;
  readonly onOpenAllRooms: () => void;
  readonly botsFailed?: boolean;
  readonly roomsFailed?: boolean;
}) {
  const gt = useGT();
  const statusLabel = (status: SidebarBotStatus) =>
    status === "attention" ? gt`Needs you` : status === "working" ? gt`Working` : gt`Idle`;
  const bots = rowsWithActive(
    props.cards,
    SIDEBAR_SECTION_ROW_LIMIT,
    (card) => card.botId === props.activeId,
  );
  const hiddenBots = props.cards.length - bots.length;
  const rooms = rowsWithActive(
    props.rooms,
    SIDEBAR_SECTION_ROW_LIMIT,
    (room) => room.roomId === props.activeId,
  );
  const hiddenRooms = props.rooms.length - rooms.length;
  const attention = [...props.cards, ...props.rooms].some((row) => row.status === "attention");
  return (
    <section
      aria-label={gt`Bots and rooms`}
      data-testid="sidebar-bot-card"
      className="relative z-10 mx-2 mt-1 flex max-h-[40dvh] shrink-0 flex-col"
    >
      <div className="shrink-0 group-data-[collapsible=icon]:hidden">
        <CollapsibleSectionHeader
          expanded={props.expanded}
          tone="emphasized"
          accessory={
            !props.expanded && attention ? (
              <span className="shrink-0 text-warning-foreground">{gt`Needs you`}</span>
            ) : undefined
          }
          onClick={props.onToggle}
        >
          <T>Bots and rooms</T>
        </CollapsibleSectionHeader>
      </div>
      <div
        className={cn(
          "flex min-h-0 flex-col gap-0.5 overflow-y-auto pb-1",
          !props.expanded && "hidden group-data-[collapsible=icon]:flex",
        )}
      >
        {bots.map((card) => {
          const status = statusLabel(card.status);
          return (
            <SharedTooltipTrigger
              key={card.botId}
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
                  <span className="shrink-0 text-sidebar-muted-foreground text-xs">{status}</span>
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
          );
        })}
        {props.cards.length === 0 ? (
          <p className="px-1.5 py-1 text-sidebar-muted-foreground text-xs group-data-[collapsible=icon]:hidden">
            {props.botsFailed === true ? <T>Could not load bots</T> : <T>No bots yet</T>}
          </p>
        ) : (
          <MoreLink onClick={props.onOpenAll}>
            {hiddenBots > 0 ? (
              <T>
                All bots (+<Var>{hiddenBots}</Var>)
              </T>
            ) : (
              <T>All bots</T>
            )}
          </MoreLink>
        )}
        <div className="flex flex-col gap-0.5 group-data-[collapsible=icon]:hidden">
          {rooms.map((room) => (
            <button
              key={room.roomId}
              type="button"
              aria-label={gt`Open room ${{ name: room.name }}`}
              aria-current={props.activeId === room.roomId ? "page" : undefined}
              data-room-status={room.status}
              className={ROW_CLASS}
              onClick={() => props.onOpenRoom(room)}
            >
              <span className="flex h-5 w-7 shrink-0 items-center justify-center">
                <MessagesSquareIcon className="size-4 text-(--sidebar-icon-color)" aria-hidden />
              </span>
              <span className="min-w-0 flex-1 truncate text-sm">{room.name}</span>
              {room.status === "idle" && !room.paused ? null : (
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
          ))}
          {props.rooms.length === 0 ? (
            <p className="px-1.5 py-1 text-sidebar-muted-foreground text-xs">
              {props.roomsFailed === true ? <T>Could not load rooms</T> : <T>No rooms yet.</T>}
            </p>
          ) : (
            <MoreLink onClick={props.onOpenAllRooms}>
              {hiddenRooms > 0 ? (
                <T>
                  All rooms (+<Var>{hiddenRooms}</Var>)
                </T>
              ) : (
                <T>All rooms</T>
              )}
            </MoreLink>
          )}
        </div>
      </div>
    </section>
  );
}

function ConnectedSidebarBotCard({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const activeId = useLocation({
    select: (location) => /^\/(?:bots|rooms)\/([^/]+)/u.exec(location.pathname)?.[1] ?? null,
  });
  const [expanded, setExpanded] = useLocalStorage(EXPANDED_STORAGE_KEY, true, Schema.Boolean);
  const botsQuery = useEnvironmentQuery(botEnvironment.list({ environmentId, input: {} }));
  const listQuery = useEnvironmentQuery(roomEnvironment.list({ environmentId, input: {} }));
  const rooms = listQuery.data?.rooms ?? NO_ROOMS;
  const watched = botMemberThreadIds(rooms);
  // A string signature: the sidebar re-renders only when a bot thread's work state changes.
  const signature = useAtomValue(environmentSnapshotAtom(environmentId), (snapshot) =>
    liveThreadSignature(snapshot, watched),
  );
  const botsSettled = botsQuery.data !== null || botsQuery.error !== null;
  const roomsSettled = listQuery.data !== null || listQuery.error !== null;
  if (!botsSettled || !roomsSettled) return null;
  const live = parseLiveThreadSignature(signature);

  const leave = () => {
    if (isMobile) setOpenMobile(false);
  };
  const search = { env: environmentId };
  return (
    <SidebarBotCardView
      cards={sidebarBotCards({ bots: botsQuery.data?.bots ?? [], rooms, live })}
      rooms={sidebarRoomRows({ rooms, live })}
      botsFailed={botsQuery.error !== null}
      roomsFailed={listQuery.error !== null}
      expanded={expanded}
      onToggle={() => setExpanded(!expanded)}
      activeId={activeId === null ? null : safeDecodeURIComponent(activeId)}
      onOpen={(card) => {
        leave();
        void navigate({ to: "/bots/$botId", params: { botId: card.botId }, search });
      }}
      onOpenAll={() => {
        leave();
        void navigate({ to: "/bots", search });
      }}
      onOpenRoom={(room) => {
        leave();
        void navigate({ to: "/rooms/$roomId", params: { roomId: room.roomId }, search });
      }}
      onOpenAllRooms={() => {
        leave();
        void navigate({ to: "/rooms", search });
      }}
    />
  );
}

export const SidebarBotCard = memo(function SidebarBotCard() {
  const labsEnabled = useRoomsLabsEnabled();
  const primaryEnvironment = usePrimaryEnvironment();
  if (!labsEnabled || primaryEnvironment === null) return null;
  return <ConnectedSidebarBotCard environmentId={primaryEnvironment.environmentId} />;
});
