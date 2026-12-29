// 职责：侧栏顶部的功能卡片：添加 Bot、新建房间、报错上传到 GitHub；有没有 Bot 都固定显示。
// 边界：只负责入口与诊断上报，不列出 Bot 或房间（见 SidebarBotCard.tsx）。
// 不变量：铺在星空背景上时底板足够深，白字在任何时段与主题下都不低于 4.5:1；无权限的入口不渲染。
import type { EnvironmentId } from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { BugIcon, ExternalLinkIcon, MessagesSquareIcon, PlusIcon } from "lucide-react";
import { memo, useEffect, useState, type ReactNode } from "react";

import { reportGithubIssueWithPreview } from "../../githubReportPreview";
import { useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import { usePrimaryEnvironment } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { useSidebarHasBackdrop } from "../SidebarStageBackdrop";
import {
  buildGithubDiagnosticsIssueUrl,
  installRecentRuntimeErrorCapture,
  type GithubIssueUploadResponse,
} from "../githubIssueReport";
import { CreateBotDialog } from "../rooms/CreateBotDialog";
import { roomEnvironment } from "../rooms/roomAtoms";
import { useRoomsLabsEnabled } from "../rooms/roomLabs";
import { Button } from "../ui/button";
import { useSidebarMobile } from "../ui/sidebar";
import { toastManager } from "../ui/toast";

function openUrl(url: string) {
  const api = readLocalApi();
  if (api) {
    void api.shell.openExternal(url).catch(() => undefined);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

function CardAction(props: {
  readonly onBackdrop: boolean;
  readonly onClick: () => void;
  readonly disabled?: boolean;
  readonly testId?: string;
  readonly children: ReactNode;
}) {
  if (!props.onBackdrop) {
    return (
      <Button
        type="button"
        size="compact"
        variant="outline"
        disabled={props.disabled}
        data-testid={props.testId}
        onClick={props.onClick}
      >
        {props.children}
      </Button>
    );
  }
  return (
    <button
      type="button"
      disabled={props.disabled}
      data-testid={props.testId}
      onClick={props.onClick}
      className="inline-flex h-7 min-w-0 cursor-pointer items-center justify-center gap-1.5 rounded-md bg-white/10 px-2 font-medium text-white text-xs outline-hidden ring-1 ring-white/25 ring-inset hover:bg-white/20 focus-visible:ring-2 focus-visible:ring-white disabled:cursor-not-allowed disabled:text-white/70 [&_svg]:size-3.5 [&_svg]:shrink-0"
    >
      {props.children}
    </button>
  );
}

export function SidebarFunctionCardView(props: {
  readonly onBackdrop: boolean;
  /** Null when the person may not add bots, or the bots feature is off. */
  readonly onAddBot: (() => void) | null;
  readonly onNewRoom: (() => void) | null;
  readonly buildReportUrl: () => string;
  readonly onUploadReport: () => Promise<GithubIssueUploadResponse>;
}) {
  const gt = useGT();
  const [isReporting, setIsReporting] = useState(false);
  const { onBackdrop } = props;

  const upload = () => {
    if (isReporting) return;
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
            actionProps: { children: gt`View issue`, onClick: () => openUrl(issueUrl) },
          });
          return;
        }
        if (result.reason === "duplicate" && result.issueUrl) {
          const issueUrl = result.issueUrl;
          toastManager.add({
            type: "info",
            title: gt`Matching issue already uploaded`,
            actionProps: { children: gt`View issue`, onClick: () => openUrl(issueUrl) },
          });
          return;
        }
        if (result.reason === "cancelled") {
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
      .catch(() => openUrl(props.buildReportUrl()))
      .finally(() => setIsReporting(false));
  };

  return (
    <div
      role="group"
      aria-label={gt`Quick actions`}
      data-testid="sidebar-function-card"
      className={cn(
        "relative z-10 mx-2 flex shrink-0 flex-col gap-1.5 rounded-lg p-2 ring-1 ring-inset group-data-[collapsible=icon]:hidden",
        onBackdrop ? "bg-black/65 ring-white/20 backdrop-blur-xs" : "ring-sidebar-border",
      )}
    >
      {props.onAddBot === null && props.onNewRoom === null ? null : (
        <div className="grid auto-cols-fr grid-flow-col gap-1.5">
          {props.onAddBot === null ? null : (
            <CardAction onBackdrop={onBackdrop} onClick={props.onAddBot}>
              <PlusIcon />
              <span className="truncate">
                <T>Add bot</T>
              </span>
            </CardAction>
          )}
          {props.onNewRoom === null ? null : (
            <CardAction onBackdrop={onBackdrop} onClick={props.onNewRoom}>
              <MessagesSquareIcon />
              <span className="truncate">
                <T>New room</T>
              </span>
            </CardAction>
          )}
        </div>
      )}
      <CardAction
        onBackdrop={onBackdrop}
        disabled={isReporting}
        testId="sidebar-report-github-button"
        onClick={upload}
      >
        <BugIcon />
        <span className="truncate">
          {isReporting ? <T>Collecting & uploading…</T> : <T>Report error to GitHub</T>}
        </span>
        <ExternalLinkIcon />
      </CardAction>
    </div>
  );
}

function ConnectedSidebarFunctionCard(props: {
  readonly environmentId: EnvironmentId;
  readonly serverVersion: string | null;
  readonly serverPlatform: string | null;
  readonly onBackdrop: boolean;
}) {
  const { environmentId } = props;
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const [creatingBot, setCreatingBot] = useState(false);
  const labsEnabled = useRoomsLabsEnabled();
  const canCreateBot = useAtomValue(roomEnvironment.createBot.permissionAtom(environmentId));
  const canCreateRoom = useAtomValue(roomEnvironment.create.permissionAtom(environmentId));
  const botsQuery = useEnvironmentQuery(
    labsEnabled ? roomEnvironment.bots({ environmentId, input: {} }) : null,
  );
  const listQuery = useEnvironmentQuery(
    labsEnabled ? roomEnvironment.list({ environmentId, input: {} }) : null,
  );
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- subscribes to window error and unhandledrejection events for redacted diagnostics
  useEffect(() => installRecentRuntimeErrorCapture(), []);
  const report = {
    source: "sidebar-bot-card" as const,
    error: botsQuery.error ?? listQuery.error,
    serverVersion: props.serverVersion,
    serverPlatform: props.serverPlatform,
  };
  return (
    <>
      <SidebarFunctionCardView
        onBackdrop={props.onBackdrop}
        onAddBot={
          labsEnabled && canCreateBot
            ? () => {
                if (isMobile) setOpenMobile(false);
                setCreatingBot(true);
              }
            : null
        }
        onNewRoom={
          labsEnabled && canCreateRoom
            ? () => {
                if (isMobile) setOpenMobile(false);
                void navigate({ to: "/rooms", search: { env: environmentId, new: "1" } });
              }
            : null
        }
        buildReportUrl={() => buildGithubDiagnosticsIssueUrl(report)}
        onUploadReport={() => reportGithubIssueWithPreview(report)}
      />
      {creatingBot ? (
        <CreateBotDialog environmentId={environmentId} onClose={() => setCreatingBot(false)} />
      ) : null}
    </>
  );
}

export const SidebarFunctionCard = memo(function SidebarFunctionCard() {
  const primaryEnvironment = usePrimaryEnvironment();
  const onBackdrop = useSidebarHasBackdrop(useEnvironmentIdentificationMode());
  if (primaryEnvironment === null) return null;
  const serverInfo = primaryEnvironment.serverConfig?.environment;
  return (
    <ConnectedSidebarFunctionCard
      key={primaryEnvironment.environmentId}
      environmentId={primaryEnvironment.environmentId}
      serverVersion={serverInfo?.serverVersion ?? null}
      serverPlatform={serverInfo ? `${serverInfo.platform.os}/${serverInfo.platform.arch}` : null}
      onBackdrop={onBackdrop}
    />
  );
});
