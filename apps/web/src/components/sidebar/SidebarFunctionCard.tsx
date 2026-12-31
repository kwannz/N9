// 职责：侧栏顶部的诊断上报快捷入口（报错上传到 GitHub）。
// 边界：只负责诊断上报，不创建或列出 Bot/房间（见 OrcaBotsSidebarSection.tsx）。
// 不变量：铺在星空背景上时底板足够深，白字在任何时段与主题下都不低于 4.5:1。
import { T, useGT } from "gt-react";
import { BugIcon, ExternalLinkIcon } from "lucide-react";
import { memo, useEffect, useState, type ReactNode } from "react";

import { useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import { usePrimaryEnvironment } from "../../state/environments";
import { useSidebarHasBackdrop } from "../SidebarStageBackdrop";
import {
  buildGithubDiagnosticsIssueUrl,
  installRecentRuntimeErrorCapture,
  type GithubIssueUploadResponse,
} from "../githubIssueReport";
import { reportGithubIssueWithPreview } from "../../githubReportPreview";
import { Button } from "../ui/button";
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
        onBackdrop ? "bg-black/75 ring-white/20" : "ring-sidebar-border",
      )}
    >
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
  readonly serverVersion: string | null;
  readonly serverPlatform: string | null;
  readonly onBackdrop: boolean;
}) {
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- subscribes to window error and unhandledrejection events for redacted diagnostics
  useEffect(() => installRecentRuntimeErrorCapture(), []);
  const report = {
    source: "sidebar-bot-card" as const,
    error: null,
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
      serverVersion={serverInfo?.serverVersion ?? null}
      serverPlatform={serverInfo ? `${serverInfo.platform.os}/${serverInfo.platform.arch}` : null}
      onBackdrop={onBackdrop}
    />
  );
});
