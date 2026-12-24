// 职责：侧栏 N9 标志下方的 Bot 卡片：头像首字母、名称、状态点、活跃任务数与 SOUL.md 首行简介，点击打开该 Bot 的主独立会话。
// 边界：数据只来自已有的 bots / list 查询与外壳快照，不轮询、不读文件；推导在 sidebarBotCards.logic.ts。
// 不变量：Labs 关闭或无连接环境时不渲染；Bot 列表未返回前不渲染（不闪空态）；状态点静态无动画；
// 图标折叠（data-collapsible=icon）时只剩头像，名称与简介靠 tooltip。
import type { EnvironmentId, RoomSummary } from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { BugIcon, ExternalLinkIcon, PlusIcon } from "lucide-react";
import { memo, useEffect, useState } from "react";

import { useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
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
  reportGithubIssueViaServer,
  type GithubIssueUploadResponse,
} from "../githubIssueReport";
import { botEnvironment, roomEnvironment } from "../rooms/roomAtoms";
import { openBotCreateDialog } from "../rooms/botCreateDialogStore";
import { useRoomsLabsEnabled } from "../rooms/roomLabs";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useSidebarMobile } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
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
  readonly onAddBot: () => void;
  readonly canCreate: boolean;
  readonly buildReportUrl?: () => string;
  readonly onUploadReport?: () => Promise<GithubIssueUploadResponse>;
  readonly loadError?: string | null;
  readonly onBackdrop?: boolean;
}) {
  const gt = useGT();
  const [isReporting, setIsReporting] = useState(false);
  const statusLabel = (status: SidebarBotStatus) =>
    status === "attention" ? gt`Needs you` : status === "working" ? gt`Working` : gt`Idle`;
  const getReportUrl =
    props.buildReportUrl ??
    (() => buildGithubDiagnosticsIssueUrl({ source: "sidebar-bot-card", error: props.loadError }));

  const openUrl = (url: string) => {
    const api = readLocalApi();
    if (api) {
      void api.shell.openExternal(url).catch(() => undefined);
      return;
    }
    window.open(url, "_blank", "noopener,noreferrer");
  };

  const handleUploadReport = () => {
    if (isReporting) return;
    if (!props.onUploadReport) {
      openUrl(getReportUrl());
      return;
    }
    setIsReporting(true);
    void props
      .onUploadReport()
      .then((result) => {
        if (result.uploaded && result.issueUrl) {
          const issueUrl = result.issueUrl;
          toastManager.add({
            type: "success",
            title: gt`Issue uploaded to GitHub`,
            description:
              result.collectedServerFailures > 0
                ? gt`Collected ${{ count: result.collectedServerFailures }} server failures and opened the issue.`
                : gt`Diagnostics were collected and uploaded automatically.`,
            actionProps: {
              children: gt`View issue`,
              onClick: () => openUrl(issueUrl),
            },
          });
          return;
        }
        if (result.reason === "duplicate" && result.issueUrl) {
          const issueUrl = result.issueUrl;
          toastManager.add({
            type: "info",
            title: gt`Matching issue already uploaded`,
            actionProps: {
              children: gt`View issue`,
              onClick: () => openUrl(issueUrl),
            },
          });
          return;
        }
        openUrl(result.fallbackUrl);
        toastManager.add({
          type: "warning",
          title: gt`Opened pre-filled GitHub issue`,
          description:
            result.reason === "unauthenticated"
              ? gt`GitHub CLI is not authenticated on this host. Review and submit in browser.`
              : result.reason === "rate_limited"
                ? gt`Upload rate limit reached. Review and submit in browser.`
                : gt`Automatic upload is unavailable. Review and submit in browser.`,
        });
      })
      .finally(() => setIsReporting(false));
  };

  if (props.cards.length === 0) {
    const onBackdrop = props.onBackdrop === true;
    return (
      <div
        data-testid="sidebar-bot-card-empty"
        className={cn(
          "relative z-10 mx-2 flex flex-col gap-1 rounded-lg p-2 ring-1 ring-inset group-data-[collapsible=icon]:hidden",
          onBackdrop
            ? "bg-black/35 text-white ring-white/20 backdrop-blur-xs"
            : "ring-foreground/[0.08]",
        )}
      >
        <div className="flex items-center gap-2">
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-sm",
              onBackdrop ? "font-medium text-white" : "text-muted-foreground",
            )}
          >
            {props.loadError ? <T>Could not load bots</T> : <T>No bots yet</T>}
          </span>
          {props.canCreate ? (
            onBackdrop ? (
              <button
                type="button"
                onClick={props.onAddBot}
                className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 font-medium text-white text-sm outline-hidden ring-white/70 hover:bg-white/15 focus-visible:ring-2 focus-visible:ring-inset [&_svg]:size-3.5 [&_svg]:shrink-0"
              >
                <PlusIcon />
                <T>Add bot</T>
              </button>
            ) : (
              <Button type="button" size="sm" variant="ghost" onClick={props.onAddBot}>
                <PlusIcon />
                <T>Add bot</T>
              </Button>
            )
          ) : null}
        </div>
        {onBackdrop ? (
          <button
            type="button"
            disabled={isReporting}
            data-testid="sidebar-report-github-button"
            onClick={handleUploadReport}
            className="inline-flex h-6 w-full cursor-pointer items-center justify-center gap-1.5 rounded-md px-2 font-medium text-white text-xs outline-hidden ring-white/70 hover:bg-white/15 focus-visible:ring-2 focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-60 [&_svg]:size-3.5 [&_svg]:shrink-0"
          >
            <BugIcon />
            {isReporting ? <T>Collecting & uploading…</T> : <T>Report error to GitHub</T>}
            <ExternalLinkIcon />
          </button>
        ) : (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={isReporting}
            data-testid="sidebar-report-github-button"
            onClick={handleUploadReport}
          >
            <BugIcon />
            {isReporting ? <T>Collecting & uploading…</T> : <T>Report error to GitHub</T>}
            <ExternalLinkIcon />
          </Button>
        )}
      </div>
    );
  }

  const shown = props.cards.slice(0, SIDEBAR_BOT_CARD_LIMIT);
  const hidden = props.cards.length - shown.length;
  return (
    <div data-testid="sidebar-bot-card" className="relative z-10 mx-2 flex flex-col gap-0.5">
      <div
        data-testid="sidebar-bot-card-header"
        className="flex w-full items-center justify-between gap-1 px-1.5 group-data-[collapsible=icon]:justify-center"
      >
        <span className="min-w-0 flex-1 truncate font-medium text-muted-foreground text-xs group-data-[collapsible=icon]:hidden">
          <T>Bots</T>
        </span>
        {props.canCreate ? (
          <SharedTooltipTrigger
            side="right"
            label={gt`Add bot`}
            render={
              <Button
                type="button"
                size="icon-micro"
                variant="ghost"
                aria-label={gt`Add bot`}
                onClick={props.onAddBot}
              />
            }
          >
            <PlusIcon />
          </SharedTooltipTrigger>
        ) : null}
      </div>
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
  const canCreate = useAtomValue(botEnvironment.create.permissionAtom(environmentId));
  const botsQuery = useEnvironmentQuery(botEnvironment.list({ environmentId, input: {} }));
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

  const openRoomList = () => {
    if (isMobile) setOpenMobile(false);
    void navigate({ to: "/bots", search: { env: environmentId } });
  };
  const openCard = (card: SidebarBotCardModel) => {
    if (isMobile) setOpenMobile(false);
    void navigate({
      to: "/bots/$botId",
      params: { botId: card.botId },
      search: { env: environmentId },
    });
  };
  return (
    <SidebarBotCardView
      cards={cards}
      loadError={loadError}
      canCreate={canCreate}
      onAddBot={() => openBotCreateDialog(environmentId)}
      onOpen={openCard}
      onOpenAll={openRoomList}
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
        reportGithubIssueViaServer({
          source: "sidebar-bot-card",
          error: loadError,
          serverVersion,
          serverPlatform,
        })
      }
    />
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
      environmentId={primaryEnvironment.environmentId}
      serverVersion={serverInfo?.serverVersion ?? null}
      serverPlatform={serverPlatform}
      onBackdrop={onBackdrop}
    />
  );
});
