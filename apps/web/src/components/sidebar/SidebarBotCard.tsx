// 职责：侧栏 N9 标志下方的 Bot 卡片：头像首字母、名称、状态点、活跃任务数与 SOUL.md 首行简介，点击打开该 Bot 所在房间。
// 边界：数据只来自已有的 rooms RPC 查询（bots / list）与外壳快照，不轮询、不读文件；推导在 sidebarBotCards.logic.ts。
// 不变量：Labs 关闭或无连接环境时不渲染；Bot 列表未返回前不渲染（不闪空态）；状态点静态无动画；
// 图标折叠（data-collapsible=icon）时只剩头像，名称与简介靠 tooltip。
import type { EnvironmentId, RoomSummary } from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { PlusIcon } from "lucide-react";
import { memo } from "react";

import { cn } from "../../lib/utils";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { environmentSnapshotAtom } from "../../state/shell";
import { roomEnvironment } from "../rooms/roomAtoms";
import { useRoomsLabsEnabled } from "../rooms/roomLabs";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useSidebarMobile } from "../ui/sidebar";
import {
  botMemberThreadIds,
  liveThreadSignature,
  parseLiveThreadSignature,
  sidebarBotCards,
  type SidebarBotCardModel,
  type SidebarBotStatus,
} from "./sidebarBotCards.logic";

/** The sidebar shows this many bots; the rest are one click away on the N9 Bots page. */
const SIDEBAR_BOT_CARD_LIMIT = 3;
const NO_ROOMS: ReadonlyArray<RoomSummary> = [];

const STATUS_DOT: Record<SidebarBotStatus, string> = {
  attention: "bg-warning",
  working: "bg-success",
  idle: "bg-muted-foreground/40",
};

export function SidebarBotCardView(props: {
  readonly cards: ReadonlyArray<SidebarBotCardModel>;
  readonly onOpen: (card: SidebarBotCardModel) => void;
  readonly onOpenAll: () => void;
}) {
  const gt = useGT();
  const statusLabel = (status: SidebarBotStatus) =>
    status === "attention" ? gt`Needs you` : status === "working" ? gt`Working` : gt`Idle`;

  if (props.cards.length === 0) {
    return (
      <div
        data-testid="sidebar-bot-card-empty"
        className="mx-2 flex items-center gap-2 rounded-lg p-2 ring-1 ring-foreground/[0.08] ring-inset group-data-[collapsible=icon]:hidden"
      >
        <span className="min-w-0 flex-1 truncate text-muted-foreground text-xs">
          <T>No bots yet</T>
        </span>
        <Button type="button" size="xs" variant="ghost" onClick={props.onOpenAll}>
          <PlusIcon />
          <T>Add bot</T>
        </Button>
      </div>
    );
  }

  const shown = props.cards.slice(0, SIDEBAR_BOT_CARD_LIMIT);
  const hidden = props.cards.length - shown.length;
  return (
    <div data-testid="sidebar-bot-card" className="mx-2 flex flex-col gap-0.5">
      {shown.map((card) => {
        const status = statusLabel(card.status);
        const tooltip = (
          <span className="flex max-w-64 flex-col">
            <span className="font-medium">
              {card.name} · {status}
            </span>
            {card.description.length > 0 ? <span>{card.description}</span> : null}
          </span>
        );
        return (
          <SharedTooltipTrigger
            key={card.botId}
            side="right"
            label={tooltip}
            render={
              <button
                type="button"
                aria-label={gt`Open ${{ name: card.name }}`}
                data-bot-status={card.status}
                className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg p-1.5 text-start outline-hidden ring-ring hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset"
                onClick={() => props.onOpen(card)}
              />
            }
          >
            <span className="relative flex size-8 shrink-0 items-center justify-center rounded-md bg-primary/10 font-semibold text-primary text-sm">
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
                <span className="shrink-0 text-muted-foreground text-xs">{status}</span>
                {card.activeCount > 0 ? (
                  <span
                    className="ml-auto shrink-0 rounded-full bg-muted px-1.5 text-3xs text-muted-foreground tabular-nums"
                    aria-label={gt`${{ count: card.activeCount }} active`}
                  >
                    {card.activeCount}
                  </span>
                ) : null}
              </span>
              {card.description.length > 0 ? (
                <span className="truncate text-muted-foreground text-xs">{card.description}</span>
              ) : null}
            </span>
          </SharedTooltipTrigger>
        );
      })}
      {hidden > 0 ? (
        <button
          type="button"
          className="cursor-pointer rounded-md px-1.5 py-0.5 text-start text-muted-foreground text-xs hover:bg-accent group-data-[collapsible=icon]:hidden"
          onClick={props.onOpenAll}
        >
          <T>
            All bots (+<Var>{hidden}</Var>)
          </T>
        </button>
      ) : null}
    </div>
  );
}

function ConnectedSidebarBotCard({ environmentId }: { environmentId: EnvironmentId }) {
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const botsQuery = useEnvironmentQuery(roomEnvironment.bots({ environmentId, input: {} }));
  const listQuery = useEnvironmentQuery(roomEnvironment.list({ environmentId, input: {} }));
  const rooms = listQuery.data?.rooms ?? NO_ROOMS;
  const watched = botMemberThreadIds(rooms);
  // A string signature: the sidebar re-renders only when a bot thread's work state changes.
  const signature = useAtomValue(environmentSnapshotAtom(environmentId), (snapshot) =>
    liveThreadSignature(snapshot, watched),
  );
  const bots = botsQuery.data?.bots;
  const cards =
    bots === undefined
      ? null
      : sidebarBotCards({ bots, rooms, live: parseLiveThreadSignature(signature) });
  if (cards === null) return null;

  const go = (room: string | null) => {
    if (isMobile) setOpenMobile(false);
    void navigate({
      to: "/rooms",
      search: { env: environmentId as string, ...(room === null ? {} : { room }) },
    });
  };
  return (
    <SidebarBotCardView
      cards={cards}
      onOpen={(card) => go(card.roomId)}
      onOpenAll={() => go(null)}
    />
  );
}

export const SidebarBotCard = memo(function SidebarBotCard() {
  const labsEnabled = useRoomsLabsEnabled();
  const environmentId = usePrimaryEnvironmentId();
  if (!labsEnabled || environmentId === null) return null;
  return <ConnectedSidebarBotCard environmentId={environmentId} />;
});
