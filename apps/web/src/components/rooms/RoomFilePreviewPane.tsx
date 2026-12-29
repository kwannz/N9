// 职责：房间右侧抽屉内的文件 / Diff 预览面板：复用 projectsReadFile、ReadOnlySourcePreview（行号高亮与选区引用）、Markdown/图片预览与工作区 Diff 切换。
// 边界：只读绑定项目目录内的安全路径；通过 WorkspaceFileSystem 权限与 symlink 校验读取内容，兼容本地与远端。
// 不变量：拒绝空字节、secrets/files/<32hex> 与跳出项目根的路径；选区引用回填群聊输入框；无持续重绘 CSS 动画。
import type { AssetResource, EnvironmentId } from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { isWorkspaceImagePreviewPath } from "@n9tools/shared/filePreview";
import { resolveWorkspaceFilePath } from "@n9tools/shared/path";
import { T, useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  FileCode2Icon,
  FileDiffIcon,
  FileTextIcon,
} from "lucide-react";
import { useRef, useState } from "react";

import { useAssetUrlRefresh, useAssetUrlState } from "../../assets/assetUrls";
import { useOpenInPreferredEditor, usePreferredEditor } from "../../editorPreferences";
import { openInEditorMenuLabel } from "../../editorLabels";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { reviewEnvironment } from "../../state/review";
import { serverEnvironment } from "../../state/server";
import ChatMarkdown from "../ChatMarkdown";
import { isMarkdownPreviewFile } from "../files/filePreviewMode";
import { resolveCenteredFileLineScrollTop } from "../files/fileLineReveal";
import {
  FILE_LINK_REVEAL_ATTRIBUTE,
  FileSurfaceFailure,
  FileSurfaceLoading,
} from "../files/fileSurfaceChrome";
import { projectFileCacheKey } from "../files/fileContentRevision";
import { useProjectFileQuery } from "../files/projectFilesQueryState";
import { PreviewImage } from "../files/PreviewImage";
import ReadOnlySourcePreview, {
  type ReadOnlySourceQuoteSelection,
} from "../files/ReadOnlySourcePreview";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { resolveSafeRoomPreviewPath, type RoomFileQuoteSelection } from "./roomFilePath.logic";

export interface RoomFilePreviewTarget {
  readonly path: string;
  readonly line?: number | undefined;
  readonly endLine?: number | undefined;
  readonly requestId: number;
}

type FileViewMode = "preview" | "source" | "diff";

export function RoomFilePreviewPane(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | undefined;
  readonly target: RoomFilePreviewTarget | null;
  readonly onQuoteSelection?: ((quote: RoomFileQuoteSelection) => void) | undefined;
  readonly onOpenFileInPanel?:
    | ((target: {
        readonly path: string;
        readonly line?: number | undefined;
        readonly endLine?: number | undefined;
      }) => void)
    | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const availableEditors = serverConfig?.availableEditors ?? [];
  const [preferredEditor] = usePreferredEditor(availableEditors);
  const openInPreferredEditor = useOpenInPreferredEditor(
    props.environmentId,
    availableEditors,
    props.cwd,
  );
  const openInEditorLabel = openInEditorMenuLabel(preferredEditor, m);

  const safePath =
    props.target === null ? null : resolveSafeRoomPreviewPath(props.target.path, props.cwd);
  const isImage = safePath !== null && isWorkspaceImagePreviewPath(safePath);
  const isMarkdown = safePath !== null && isMarkdownPreviewFile(safePath);
  const targetKey = `${props.target?.requestId ?? 0}:${safePath ?? ""}`;
  const [modeState, setModeState] = useState<{
    readonly key: string;
    readonly mode: FileViewMode;
  }>(() => ({ key: targetKey, mode: "preview" }));
  const mode: FileViewMode =
    modeState.key === targetKey
      ? modeState.mode
      : isMarkdown && props.target?.line === undefined
        ? "preview"
        : "source";
  const setMode = (nextMode: FileViewMode) => setModeState({ key: targetKey, mode: nextMode });

  const containerRef = useRef<HTMLDivElement | null>(null);
  const revealedRequestRef = useRef<number | null>(null);

  const fileQuery = useProjectFileQuery(
    props.environmentId,
    props.cwd ?? "",
    safePath,
    safePath !== null && props.cwd !== undefined && !isImage && mode !== "diff",
    m,
  );

  const diffQuery = useEnvironmentQuery(
    safePath !== null && props.cwd !== undefined && mode === "diff"
      ? reviewEnvironment.diffFilePatch({
          environmentId: props.environmentId,
          input: {
            cacheKey: `room-preview:${props.environmentId}:${props.cwd}:${safePath}`,
            request: {
              cwd: props.cwd,
              ignoreWhitespace: false,
              file: {
                path: safePath,
                previousPath: null,
                sourceKind: "working-tree",
              },
            },
          },
        })
      : null,
    m,
  );

  const imageResource: AssetResource | null =
    safePath !== null && props.cwd !== undefined && isImage
      ? {
          _tag: "draft-workspace-file",
          cwd: props.cwd,
          path: resolveWorkspaceFilePath(safePath, props.cwd),
        }
      : null;
  const imageAsset = useAssetUrlState(props.environmentId, imageResource);
  const refreshImageAsset = useAssetUrlRefresh(props.environmentId, imageResource);

  if (props.target === null) {
    return (
      <div
        data-testid="room-file-preview-empty"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-muted-foreground text-xs"
      >
        <FileCode2Icon className="size-6 opacity-60" aria-hidden />
        <p>
          <T>Click any file chip or path link in chat to preview it here.</T>
        </p>
      </div>
    );
  }

  if (safePath === null || props.cwd === undefined) {
    return (
      <div
        data-testid="room-file-preview-blocked"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-muted-foreground text-xs"
      >
        <p>
          <T>Only files inside this room&apos;s bound project folder can be previewed.</T>
        </p>
      </div>
    );
  }

  const revealLine = props.target.line ?? null;
  const revealRequestId = props.target.requestId;
  const handlePostRender = (node: HTMLElement) => {
    if (revealLine === null || revealedRequestRef.current === revealRequestId) return;
    const shadow = node.shadowRoot;
    const searchRoot: ParentNode = shadow ?? node;
    const lineNode = searchRoot.querySelector<HTMLElement>(`[data-line="${revealLine}"]`);
    if (lineNode === null) return;
    revealedRequestRef.current = revealRequestId;
    for (const prev of searchRoot.querySelectorAll(`[${FILE_LINK_REVEAL_ATTRIBUTE}]`)) {
      prev.removeAttribute(FILE_LINK_REVEAL_ATTRIBUTE);
    }
    lineNode.setAttribute(FILE_LINK_REVEAL_ATTRIBUTE, "");
    const scrollHost =
      containerRef.current?.querySelector<HTMLElement>(".file-preview-virtualizer") ??
      containerRef.current;
    if (scrollHost !== null) {
      const hostRect = scrollHost.getBoundingClientRect();
      const lineRect = lineNode.getBoundingClientRect();
      scrollHost.scrollTop = resolveCenteredFileLineScrollTop({
        scrollTop: scrollHost.scrollTop,
        scrollHeight: scrollHost.scrollHeight,
        viewportTop: hostRect.top,
        viewportHeight: scrollHost.clientHeight,
        fileTop: 0,
        estimatedLine: { top: lineRect.top - hostRect.top, height: lineRect.height || 20 },
        renderedLine: { top: lineRect.top, height: lineRect.height || 20 },
      });
    }
  };

  const handleQuoteSelection =
    props.onQuoteSelection === undefined
      ? undefined
      : (selection: ReadOnlySourceQuoteSelection) => {
          props.onQuoteSelection?.({
            path: safePath,
            startLine: selection.startLine,
            endLine: selection.endLine,
            contents: selection.contents,
          });
        };

  const openExternally = () => {
    const absolutePath = resolveWorkspaceFilePath(safePath, props.cwd!);
    const target = revealLine === null ? absolutePath : `${absolutePath}:${revealLine}`;
    void openInPreferredEditor(target);
  };

  const fileContents = fileQuery.data?.contents ?? null;
  const diffPatch = diffQuery.data?.diff ?? "";

  return (
    <div
      ref={containerRef}
      data-testid="room-file-preview-pane"
      data-preview-path={safePath}
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-muted/20 px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="truncate font-mono text-xs font-medium text-foreground">
            {safePath}
            {revealLine === null ? "" : `:${revealLine}`}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <div
            role="tablist"
            aria-label={gt`File preview mode`}
            className="inline-flex items-center rounded-md border border-border/60 bg-background p-0.5 text-xs"
          >
            {isMarkdown ? (
              <button
                type="button"
                role="tab"
                aria-selected={mode === "preview"}
                className={cn(
                  "cursor-pointer rounded-sm px-2 py-0.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  mode === "preview"
                    ? "bg-secondary font-medium text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
                onClick={() => setMode("preview")}
              >
                <T>Preview</T>
              </button>
            ) : null}
            <button
              type="button"
              role="tab"
              aria-selected={mode === "source" || (!isMarkdown && mode === "preview")}
              className={cn(
                "cursor-pointer rounded-sm px-2 py-0.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                mode === "source" || (!isMarkdown && mode === "preview")
                  ? "bg-secondary font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
              onClick={() => setMode("source")}
            >
              {isMarkdown ? <T>Source</T> : <T>Preview</T>}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "diff"}
              className={cn(
                "inline-flex cursor-pointer items-center gap-1 rounded-sm px-2 py-0.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                mode === "diff"
                  ? "bg-secondary font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
              onClick={() => setMode("diff")}
            >
              <FileDiffIcon className="size-3" aria-hidden />
              <T>Diff</T>
            </button>
          </div>
          <SharedTooltipTrigger
            label={isCopied ? gt`Copied path` : gt`Copy path`}
            render={
              <Button
                size="compact"
                variant="ghost"
                aria-label={gt`Copy path`}
                onClick={() => void copyToClipboard(safePath)}
              >
                {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
              </Button>
            }
          />
          <SharedTooltipTrigger
            label={openInEditorLabel}
            render={
              <Button
                size="compact"
                variant="ghost"
                aria-label={openInEditorLabel}
                onClick={openExternally}
              >
                <ExternalLinkIcon className="size-3.5" />
              </Button>
            }
          />
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-auto">
        {mode === "diff" ? (
          diffQuery.isPending ? (
            <FileSurfaceLoading />
          ) : diffQuery.error !== null ? (
            <FileSurfaceFailure message={diffQuery.error} onRetry={() => diffQuery.refresh()} />
          ) : diffPatch.trim().length === 0 ? (
            <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-center text-muted-foreground text-xs">
              <T>No uncommitted changes for this file.</T>
            </div>
          ) : (
            <ReadOnlySourcePreview
              name={`${safePath}.diff`}
              text={diffPatch}
              cacheKey={`room-diff:${projectFileCacheKey(props.cwd, safePath, diffPatch)}`}
              {...(handleQuoteSelection === undefined
                ? {}
                : { onQuoteSelection: handleQuoteSelection })}
            />
          )
        ) : isImage ? (
          imageAsset._tag === "Loading" ? (
            <FileSurfaceLoading />
          ) : imageAsset._tag === "Success" ? (
            <div className="flex min-h-0 flex-1 items-center justify-center p-4">
              <PreviewImage src={imageAsset.url} name={safePath} />
            </div>
          ) : (
            <FileSurfaceFailure
              message={gt`Unable to load image preview.`}
              onRetry={() => refreshImageAsset()}
            />
          )
        ) : fileQuery.isPending && fileContents === null ? (
          <FileSurfaceLoading />
        ) : fileQuery.error !== null ? (
          <FileSurfaceFailure message={fileQuery.error} onRetry={() => fileQuery.refresh()} />
        ) : fileContents === null ? (
          <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-center text-muted-foreground text-xs">
            <T>File content unavailable.</T>
          </div>
        ) : isMarkdown && mode === "preview" ? (
          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
            <ChatMarkdown
              text={fileContents}
              cwd={props.cwd}
              environmentId={props.environmentId}
              onOpenFileInPanel={props.onOpenFileInPanel}
              className="text-foreground"
            />
          </div>
        ) : (
          <ReadOnlySourcePreview
            name={safePath}
            text={fileContents}
            cacheKey={projectFileCacheKey(props.cwd, safePath, fileContents)}
            onPostRender={handlePostRender}
            {...(handleQuoteSelection === undefined
              ? {}
              : { onQuoteSelection: handleQuoteSelection })}
          />
        )}
      </div>
    </div>
  );
}
