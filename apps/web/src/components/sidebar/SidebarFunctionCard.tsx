// 职责：侧栏轻量化故障诊断上报入口（单行紧凑按钮），不与 Bots/Rooms 分组的 + 新建按钮重复占位。
// 边界：只负责报错诊断采集与上传到 GitHub；Bot/Room 列表与新建入口在 SidebarBotCard.tsx。
// 不变量：铺在星空背景上时对比度足够；不阻塞侧栏主导航空间。
import type { EnvironmentId } from "@n9tools/contracts";
import { T, useGT } from "gt-react";
import { BugIcon, ExternalLinkIcon } from "lucide-react";
import { memo, useEffect, useState } from "react";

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
import { reportGithubIssueWithPreview } from "../../githubReportPreview";
import { botEnvironment, roomEnvironment } from "../rooms/roomAtoms";
import { useRoomsLabsEnabled } from "../rooms/roomLabs";
import { toastManager } from "../ui/toast";

function openUrl(url: string) {
  const api = readLocalApi();
  if (api) {
    void api.shell.openExternal(url).catch(() => undefined);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

export function SidebarFunctionCardView(props: {
  readonly onBackdrop: boolean;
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
        "relative z-10 mx-2 mb-1 flex shrink-0 group-data-[collapsible=icon]:hidden",
        onBackdrop ? "rounded-md bg-black/55 backdrop-blur-xs" : "",
      )}
    >
      {onBackdrop ? (
        <button
          type="button"
          disabled={isReporting}
          data-testid="sidebar-report-github-button"
          onClick={upload}
          className="inline-flex h-7 w-full min-w-0 cursor-pointer items-center justify-center gap-1.5 rounded-md bg-white/10 px-2 font-medium text-white text-xs outline-hidden ring-1 ring-white/25 ring-inset hover:bg-white/20 focus-visible:ring-2 focus-visible:ring-white disabled:cursor-not-allowed disabled:text-white/70 [&_svg]:size-3.5 [&_svg]:shrink-0"
        >
          <BugIcon />
          <span className="truncate">
            {isReporting ? <T>Collecting & uploading…</T> : <T>Report error to GitHub</T>}
          </span>
          <ExternalLinkIcon />
        </button>
      ) : (
        <button
          type="button"
          disabled={isReporting}
          data-testid="sidebar-report-github-button"
          onClick={upload}
          className="inline-flex h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-2 font-medium text-sidebar-muted-foreground text-xs outline-hidden ring-ring hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-60 [&_svg]:size-3.5 [&_svg]:shrink-0"
        >
          <BugIcon aria-hidden />
          <span className="min-w-0 flex-1 truncate text-start">
            {isReporting ? <T>Collecting & uploading…</T> : <T>Report error to GitHub</T>}
          </span>
          <ExternalLinkIcon aria-hidden />
        </button>
      )}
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
  const labsEnabled = useRoomsLabsEnabled();
  const botsQuery = useEnvironmentQuery(
    labsEnabled ? botEnvironment.list({ environmentId, input: {} }) : null,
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
    <SidebarFunctionCardView
      onBackdrop={props.onBackdrop}
      buildReportUrl={() => buildGithubDiagnosticsIssueUrl(report)}
      onUploadReport={() => reportGithubIssueWithPreview(report)}
    />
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
