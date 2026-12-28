// 职责：侧栏 Bots 分区：标题栏与 + 菜单、本地分组、Bot 行（头像、名称、状态、活跃任务数、简介），点击打开该 Bot 所在房间。
// 边界：数据只来自已有的 rooms RPC 查询与外壳快照，不轮询、不读文件；推导在 sidebarBotCards.logic.ts，本地状态在 useSidebarSections.ts。
// 不变量：Labs 关闭、无连接环境或 Bot 列表未返回时不渲染；图标折叠时只剩头像；状态点静态无动画；data-sidebar-art 说明哪一行压在
// 天空图上，index.css 据此裁切，因此标题 2rem、分组标题 2rem、Bot 行 3rem、空态 4rem 的高度不可单独改动。
import type { EnvironmentId, RoomSummary } from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { memo, useEffect, useState } from "react";

import { useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { attachSidebarTree } from "../../lib/sidebarTree";
import { cn } from "../../lib/utils";
import { usePrimaryEnvironment } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { environmentSnapshotAtom } from "../../state/shell";
import {
  resolveSidebarStageBackdropVariant,
  useEnvironmentStageLabel,
} from "../SidebarStageBackdrop";
import {
  buildGithubDiagnosticsIssueUrl,
  installRecentRuntimeErrorCapture,
  type GithubIssueUploadResponse,
} from "../githubIssueReport";
import { reportGithubIssueWithPreview } from "../../githubReportPreview";
import { CreateBotDialog } from "../rooms/CreateBotDialog";
import { roomEnvironment } from "../rooms/roomAtoms";
import { useRoomsLabsEnabled } from "../rooms/roomLabs";
import { MenuCheckboxItem, MenuItem, MenuSeparator } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useSidebarMobile } from "../ui/sidebar";
import { SidebarBotsEmpty } from "./SidebarBotsEmpty";
import { SidebarGroupDialog } from "./SidebarGroupDialog";
import { SidebarSectionBar, sidebarSectionRowId } from "./SidebarSectionBar";
import { SidebarSectionGroupHeading, sidebarSectionGroupRowId } from "./SidebarSectionGroupHeading";
import { SidebarSortMenu } from "./SidebarSortMenu";
import {
  arrangeSidebarBots,
  botMemberThreadIds,
  liveThreadSignature,
  parseLiveThreadSignature,
  sidebarBotCards,
  type SidebarBotCardModel,
  type SidebarBotStatus,
} from "./sidebarBotCards.logic";
import type { SidebarLocalGroup } from "./sidebarSections.logic";
import { useSidebarSections } from "./useSidebarSections";

const NO_ROOMS: ReadonlyArray<RoomSummary> = [];

const STATUS_DOT: Record<SidebarBotStatus, string> = {
  attention: "bg-warning",
  working: "bg-success",
  idle: "bg-muted-foreground/40",
};

function SidebarBotRow(props: {
  readonly card: SidebarBotCardModel;
  readonly parent: string;
  readonly indented?: boolean;
  readonly isOpen: boolean;
  readonly onBackdrop: boolean;
  readonly onOpen: (card: SidebarBotCardModel) => void;
}) {
  const gt = useGT();
  const { card, isOpen, onBackdrop } = props;
  const status =
    card.status === "attention"
      ? gt`Needs you`
      : card.status === "working"
        ? gt`Working`
        : gt`Idle`;
  const secondary = onBackdrop ? "text-white/90" : "text-sidebar-muted-foreground";
  return (
    <li className={cn("list-none", props.indented && "ps-3 group-data-[collapsible=icon]:ps-0")}>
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
            aria-label={
              card.activeCount > 0
                ? gt`Open ${{ name: card.name }}, ${{ status }}, ${{ count: card.activeCount }} active`
                : gt`Open ${{ name: card.name }}, ${{ status }}`
            }
            aria-description={card.description || undefined}
            aria-current={isOpen ? "page" : undefined}
            data-bot-status={card.status}
            data-sidebar-row={`bot:${card.botId}`}
            data-sidebar-parent={props.parent}
            className={cn(
              "flex h-12 w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-1.5 text-start outline-hidden focus-visible:ring-2 focus-visible:ring-inset",
              onBackdrop
                ? "text-white hover:bg-white/10 focus-visible:ring-white"
                : "text-sidebar-foreground ring-ring hover:bg-sidebar-row-hover",
              isOpen && (onBackdrop ? "bg-white/10" : "bg-sidebar-row-active"),
            )}
            onClick={() => props.onOpen(card)}
          />
        }
      >
        <span
          className={cn(
            "relative flex size-8 shrink-0 items-center justify-center rounded-md font-semibold text-sm",
            onBackdrop ? "bg-white/8 text-white" : "bg-primary/10 text-primary",
          )}
        >
          {card.initial}
          <span
            aria-hidden="true"
            className={cn(
              "absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2",
              onBackdrop ? "ring-black/70" : "ring-sidebar",
              onBackdrop && card.status === "idle" ? "bg-white/70" : STATUS_DOT[card.status],
            )}
          />
        </span>
        <span className="flex min-w-0 flex-1 flex-col group-data-[collapsible=icon]:hidden">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate font-medium text-sm" data-testid="sidebar-bot-name">
              {card.name}
            </span>
            <span className={cn("shrink-0 text-xs", secondary)}>{status}</span>
            {card.activeCount > 0 ? (
              <span
                className={cn(
                  "ml-auto shrink-0 rounded-full px-1.5 text-3xs tabular-nums",
                  onBackdrop ? "bg-white/8 text-white" : "bg-muted text-sidebar-foreground",
                )}
              >
                {card.activeCount}
              </span>
            ) : null}
          </span>
          {card.description.length > 0 ? (
            <span className={cn("truncate text-xs", secondary)}>{card.description}</span>
          ) : null}
        </span>
      </SharedTooltipTrigger>
    </li>
  );
}

/** Marks a row that stands for hidden bots, one of which waits on the person. */
function hiddenAttention(
  hidden: ReadonlyArray<SidebarBotCardModel>,
  label: string,
  onBackdrop: boolean,
) {
  if (!hidden.some((card) => card.status === "attention")) return undefined;
  return (
    <span
      role="img"
      aria-label={label}
      className={cn(
        "size-2 shrink-0 rounded-full bg-warning",
        onBackdrop && "ring-2 ring-black/70",
      )}
    />
  );
}

export function SidebarBotCardView(props: {
  readonly cards: ReadonlyArray<SidebarBotCardModel>;
  readonly onOpen: (card: SidebarBotCardModel) => void;
  readonly onOpenAll: () => void;
  /** Leave out when this person may not create bots. */
  readonly onNewBot?: (() => void) | undefined;
  /** The room on screen; its bots stay listed while their group or the section is collapsed. */
  readonly openRoomId?: string | null;
  readonly buildReportUrl?: () => string;
  readonly onUploadReport?: () => Promise<GithubIssueUploadResponse>;
  readonly loadError?: string | null;
  readonly onBackdrop?: boolean;
}) {
  const gt = useGT();
  const { cards, onOpen, openRoomId = null, onBackdrop = false } = props;
  const { sections, ...actions } = useSidebarSections("bots");
  const [groupDialog, setGroupDialog] = useState<SidebarLocalGroup | "new" | null>(null);
  const collapsed = sections.collapsed.includes("bots");
  const list = arrangeSidebarBots({ cards, sections, openRoomId });
  const sectionRow = sidebarSectionRowId("bots");
  const attentionLabel = gt`Needs you`;
  const editedGroup = groupDialog === "new" ? null : groupDialog;
  const groupNameByBot = new Map(
    sections.botGroups
      .filter((group) => group.id !== editedGroup?.id)
      .flatMap((group) => group.members.map((key) => [key, group.name] as const)),
  );
  const row = (card: SidebarBotCardModel, parent: string, onArt: boolean, indented = false) => (
    <SidebarBotRow
      key={card.botId}
      card={card}
      parent={parent}
      indented={indented}
      isOpen={openRoomId !== null && card.roomId === openRoomId}
      onBackdrop={onArt}
      onOpen={onOpen}
    />
  );
  return (
    <div
      ref={attachSidebarTree}
      data-testid="sidebar-bot-card"
      data-sidebar-art={onBackdrop ? list.first : undefined}
      className={cn(
        "relative z-10 mx-2 flex shrink-0 flex-col",
        onBackdrop &&
          "before:pointer-events-none before:absolute before:inset-x-0 before:top-0 before:-z-10 before:h-(--sidebar-art-rows) before:rounded-lg before:bg-black/65",
      )}
    >
      <SidebarSectionBar
        section="bots"
        count={cards.length}
        collapsed={collapsed}
        indicator={
          collapsed
            ? hiddenAttention(
                cards.filter((card) => !list.rest.includes(card)),
                attentionLabel,
                onBackdrop,
              )
            : undefined
        }
        onToggle={() => actions.toggleSection("bots")}
        onBackdrop={onBackdrop}
      >
        <MenuItem disabled={props.onNewBot === undefined} onClick={props.onNewBot}>
          <T>New bot</T>
        </MenuItem>
        <MenuItem disabled={cards.length === 0} onClick={() => setGroupDialog("new")}>
          <T>New group…</T>
        </MenuItem>
        <MenuSeparator />
        <SidebarSortMenu
          value={sections.botSort}
          options={[
            { value: "status", label: <T>Status</T> },
            { value: "name", label: <T>Name</T> },
          ]}
          onChange={actions.setBotSort}
        />
        <MenuCheckboxItem
          checked={sections.botShowAll}
          onCheckedChange={(checked) => actions.setBotShowAll(Boolean(checked))}
        >
          <T>
            Show all <Var>{cards.length}</Var>
          </T>
        </MenuCheckboxItem>
      </SidebarSectionBar>
      {list.first === "empty" ? (
        <SidebarBotsEmpty
          onNewBot={props.onNewBot}
          buildReportUrl={props.buildReportUrl}
          onUploadReport={props.onUploadReport}
          loadError={props.loadError}
          onBackdrop={onBackdrop}
        />
      ) : (
        <ul aria-label={gt`Bots`} className="flex flex-col">
          {list.groups.map(({ group, items, shown }, index) => {
            const onArt = onBackdrop && index === 0;
            const hidden = items.filter((card) => !shown.includes(card));
            return [
              <SidebarSectionGroupHeading
                key={`group:${group.id}`}
                section="bots"
                group={group}
                count={items.length}
                indicator={hiddenAttention(hidden, attentionLabel, onArt)}
                onToggle={() => actions.toggleGroup("bots", group.id)}
                onEdit={() => setGroupDialog(group)}
                onUngroup={() => actions.ungroup("bots", group.id)}
                onBackdrop={onArt}
              />,
              ...shown.map((card) =>
                row(card, sidebarSectionGroupRowId("bots", group.id), false, true),
              ),
            ];
          })}
          {list.rest.map((card, index) =>
            row(card, sectionRow, onBackdrop && list.first === "bot" && index === 0),
          )}
          {list.hidden.length > 0 ? (
            <li className="list-none group-data-[collapsible=icon]:hidden">
              <button
                type="button"
                data-sidebar-row="bots:more"
                data-sidebar-parent={sectionRow}
                className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-0.5 text-start text-sidebar-muted-foreground text-xs outline-hidden ring-ring hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset"
                onClick={props.onOpenAll}
              >
                <span className="min-w-0 truncate">
                  <T>
                    All bots (+<Var>{list.hidden.length}</Var>)
                  </T>
                </span>
                {hiddenAttention(list.hidden, attentionLabel, false)}
              </button>
            </li>
          ) : null}
        </ul>
      )}
      {groupDialog !== null ? (
        <SidebarGroupDialog
          {...(editedGroup === null
            ? {}
            : {
                group: {
                  name: editedGroup.name,
                  members: editedGroup.members.filter((key) =>
                    cards.some((card) => card.botId === key),
                  ),
                },
              })}
          items={cards.map((card) => ({
            key: card.botId,
            label: card.name,
            currentGroup: groupNameByBot.get(card.botId),
          }))}
          onSubmit={(draft) =>
            editedGroup === null
              ? actions.createGroup("bots", draft)
              : actions.editGroup("bots", editedGroup.id, draft)
          }
          onClose={() => setGroupDialog(null)}
        />
      ) : null}
    </div>
  );
}

function ConnectedSidebarBotCard({
  environmentId,
  serverVersion,
  serverPlatform,
  onBackdrop,
}: {
  environmentId: EnvironmentId;
  serverVersion: string | null;
  serverPlatform: string | null;
  onBackdrop: boolean;
}) {
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const [creating, setCreating] = useState(false);
  const canCreate = useAtomValue(roomEnvironment.createBot.permissionAtom(environmentId));
  const openRoomId = useLocation({
    select: ({ pathname, search }) =>
      pathname === "/rooms" && search.env === environmentId ? (search.room ?? null) : null,
  });
  const botsQuery = useEnvironmentQuery(roomEnvironment.bots({ environmentId, input: {} }));
  const listQuery = useEnvironmentQuery(roomEnvironment.list({ environmentId, input: {} }));
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- subscribes to window error and unhandledrejection events for redacted diagnostics
  useEffect(() => installRecentRuntimeErrorCapture(), []);
  const rooms = listQuery.data?.rooms ?? NO_ROOMS;
  const watched = botMemberThreadIds(rooms);
  // A string signature: the sidebar re-renders only when a bot thread's work state changes.
  const signature = useAtomValue(environmentSnapshotAtom(environmentId), (snapshot) =>
    liveThreadSignature(snapshot, watched),
  );
  const queryError: unknown = botsQuery.error ?? listQuery.error;
  const loadError =
    queryError instanceof Error
      ? queryError.message
      : typeof queryError === "object" &&
          queryError !== null &&
          "message" in queryError &&
          typeof queryError.message === "string"
        ? queryError.message
        : queryError
          ? String(queryError)
          : null;
  const bots = botsQuery.data?.bots;
  const cards =
    bots === undefined
      ? queryError
        ? []
        : null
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
    <>
      <SidebarBotCardView
        cards={cards}
        loadError={loadError}
        onBackdrop={onBackdrop}
        buildReportUrl={() =>
          buildGithubDiagnosticsIssueUrl({
            source: "sidebar-bot-card",
            error: loadError,
            serverVersion,
            serverPlatform,
          })
        }
        onUploadReport={() =>
          reportGithubIssueWithPreview({
            source: "sidebar-bot-card",
            error: loadError,
            serverVersion,
            serverPlatform,
          })
        }
        onOpen={(card) => go(card.roomId)}
        onOpenAll={() => go(null)}
        onNewBot={canCreate ? () => setCreating(true) : undefined}
        openRoomId={openRoomId}
      />
      {creating ? (
        <CreateBotDialog environmentId={environmentId} onClose={() => setCreating(false)} />
      ) : null}
    </>
  );
}

export const SidebarBotCard = memo(function SidebarBotCard() {
  const labsEnabled = useRoomsLabsEnabled();
  const primaryEnvironment = usePrimaryEnvironment();
  const stageLabel = useEnvironmentStageLabel();
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  if (!labsEnabled || primaryEnvironment === null) return null;
  const onBackdrop =
    environmentIdentificationMode === "artwork" ||
    resolveSidebarStageBackdropVariant(stageLabel, environmentIdentificationMode) !== null;
  const serverInfo = primaryEnvironment.serverConfig?.environment;
  const serverPlatform = serverInfo
    ? `${serverInfo.platform.os}/${serverInfo.platform.arch}`
    : null;
  return (
    <ConnectedSidebarBotCard
      key={primaryEnvironment.environmentId}
      environmentId={primaryEnvironment.environmentId}
      serverVersion={serverInfo?.serverVersion ?? null}
      serverPlatform={serverPlatform}
      onBackdrop={onBackdrop}
    />
  );
});
