// 职责：侧栏 Bots 分区的空态：无 Bot 或加载失败的提示、「Add bot」与「Report error to GitHub」按钮。
// 边界：上报经 githubIssueReport.ts；新建对话框由调用方打开；不发 RPC。
// 不变量：高度固定 4rem，与 index.css 中 data-sidebar-art="empty" 的裁切高度一致；上报中不能重复提交；
// 图标折叠时隐藏；onBackdrop 时文字为纯白，底下的遮罩由 SidebarBotCard.tsx 绘制。
import { T, useGT } from "gt-react";
import { BugIcon, ExternalLinkIcon, PlusIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import {
  buildGithubDiagnosticsIssueUrl,
  type GithubIssueUploadResponse,
} from "../githubIssueReport";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

export function SidebarBotsEmpty(props: {
  /** Undefined when this person may not create bots. */
  readonly onNewBot: (() => void) | undefined;
  readonly buildReportUrl?: (() => string) | undefined;
  readonly onUploadReport?: (() => Promise<GithubIssueUploadResponse>) | undefined;
  readonly hideReportAction?: boolean | undefined;
  readonly loadError?: string | null | undefined;
  readonly onBackdrop: boolean;
}) {
  const gt = useGT();
  const { onBackdrop } = props;
  const [isReporting, setIsReporting] = useState(false);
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
        // The user dismissed the pre-send preview; do nothing.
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
      .finally(() => setIsReporting(false));
  };

  return (
    <div
      data-testid="sidebar-bot-card-empty"
      className={cn(
        "flex flex-col justify-center gap-1 px-1.5 group-data-[collapsible=icon]:hidden",
        props.hideReportAction ? "h-10" : "h-16",
      )}
    >
      <div className="flex items-center gap-2">
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-sm",
            onBackdrop ? "font-medium text-white" : "text-sidebar-muted-foreground",
          )}
        >
          {props.loadError ? <T>Could not load bots</T> : <T>No bots yet</T>}
        </span>
        {onBackdrop ? (
          <button
            type="button"
            disabled={props.onNewBot === undefined}
            onClick={props.onNewBot}
            className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 font-medium text-white text-sm outline-hidden ring-white hover:bg-white/10 focus-visible:ring-2 focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-80 [&_svg]:size-3.5 [&_svg]:shrink-0"
          >
            <PlusIcon />
            <T>Add bot</T>
          </button>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={props.onNewBot === undefined}
            onClick={props.onNewBot}
          >
            <PlusIcon />
            <T>Add bot</T>
          </Button>
        )}
      </div>
      {props.hideReportAction ? null : onBackdrop ? (
        <button
          type="button"
          disabled={isReporting}
          data-testid="sidebar-report-github-button"
          onClick={handleUploadReport}
          className="inline-flex h-6 w-full cursor-pointer items-center justify-center gap-1.5 rounded-md px-2 font-medium text-white text-xs outline-hidden ring-white hover:bg-white/10 focus-visible:ring-2 focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-80 [&_svg]:size-3.5 [&_svg]:shrink-0"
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
