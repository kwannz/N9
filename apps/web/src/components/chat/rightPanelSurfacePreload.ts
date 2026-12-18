import { preloadChunk } from "../../lib/chunkReloadGuard";
import type { RightPanelSurface } from "../../rightPanelStore";

export const loadPullRequestDetailPanel = () =>
  import("../pullRequest/PullRequestDetailPanel").then((module) => ({
    default: module.PullRequestDetailPanel,
  }));

export const loadIssueDetailPanel = () =>
  import("../issue/IssueDetailPanel").then((module) => ({
    default: module.IssueDetailPanel,
  }));

export const loadThreadPullRequestsPanel = () =>
  import("../pullRequest/ThreadPullRequestsPanel").then((module) => ({
    default: module.ThreadPullRequestsPanel,
  }));

export const loadThreadN9BotsPanel = () =>
  import("./ThreadN9BotsPanel").then((module) => ({
    default: module.ThreadN9BotsPanel,
  }));

export const loadDiffPanel = () => import("../DiffPanel");

export const loadFilePreviewPanel = () =>
  import("../files/FilePreviewPanel").then((module) => ({
    default: module.default,
  }));

export const loadPreviewPanel = () =>
  import("../preview/PreviewPanel").then((module) => ({
    default: module.PreviewPanel,
  }));

export function preloadPullRequestDetailPanel(): void {
  preloadChunk(loadPullRequestDetailPanel);
}

export function preloadIssueDetailPanel(): void {
  preloadChunk(loadIssueDetailPanel);
}

export function preloadThreadPullRequestsPanel(): void {
  preloadChunk(loadThreadPullRequestsPanel);
}

export function preloadThreadN9BotsPanel(): void {
  preloadChunk(loadThreadN9BotsPanel);
}

export function preloadDiffPanel(): void {
  preloadChunk(loadDiffPanel);
}

export function preloadFilePreviewPanel(): void {
  preloadChunk(loadFilePreviewPanel);
}

export function preloadPreviewPanel(): void {
  preloadChunk(loadPreviewPanel);
}

export function preloadRightPanelSurface(kind: RightPanelSurface["kind"]): void {
  switch (kind) {
    case "pull-request":
      preloadPullRequestDetailPanel();
      return;
    case "issue":
      preloadIssueDetailPanel();
      return;
    case "pull-requests":
      preloadThreadPullRequestsPanel();
      return;
    case "n9-bots":
      preloadThreadN9BotsPanel();
      return;
    case "diff":
      preloadDiffPanel();
      return;
    case "files":
    case "file":
      preloadFilePreviewPanel();
      return;
    case "preview":
      preloadPreviewPanel();
      return;
    default:
      return;
  }
}
