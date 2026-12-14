// 职责：展示大文件完整预览，按大小/类型分流到高亮源码、分块 Markdown 或 Worker 纯文本查看器。
// 边界：只协调预览分支与加载状态；下载统计在 fullFileText，分块与虚拟化在 ChunkedMarkdown。
// 不变量：预览字节/行数估算必须缓存，避免每次渲染重复编码；Markdown 分块必须异步下发 Worker 并提供回退。
import type { ScopedThreadRef } from "@t4tools/contracts";
import { DEFAULT_TOKENIZE_MAX_LENGTH } from "@pierre/diffs";
import type { FileOptions } from "@pierre/diffs/react";
import { useGT } from "gt-react";
import { lazy, Suspense, useImperativeHandle, useState, type RefObject } from "react";

import { ChunkedMarkdown } from "./ChunkedMarkdown";
import { FileSurfaceLoading, FileSurfaceOversizedNotice } from "./fileSurfaceChrome";
import {
  countLineBreaks,
  useFullFileMarkdown,
  useFullFileText,
  utf8ByteLength,
} from "./fullFileText";
import { FULL_TEXT_MAX_BYTES, LARGE_TEXT_MAX_BYTES } from "./largeTextProtocol";
import SourceFilePreview, { type ReadOnlySourceQuoteSelection } from "./ReadOnlySourcePreview";

const LargeTextViewer = lazy(() => import("./LargeTextViewer"));

/**
 * A file past the 1 MB read, shown like any other file once its full text arrives. Tables, and
 * files too large to hold or lay out, use the worker-backed plain viewer.
 */
export default function LargeFilePreview(props: {
  readonly src: string;
  readonly isLocalFile?: boolean;
  readonly name: string;
  /** The first megabyte already read. */
  readonly preview: string;
  readonly sizeBytes: number;
  readonly delimiter: "," | "\t" | null;
  /** Renders the file as Markdown resolving links against this workspace; null shows source. */
  readonly markdownCwd: string | null;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceMutationId: string | null;
  readonly copyContents: RefObject<(() => Promise<string>) | null>;
  readonly onRetry: () => void;
  readonly onPostRender?:
    | ((complete: boolean) => FileOptions<unknown, undefined>["onPostRender"])
    | undefined;
  readonly revealLine: number | null;
  readonly revealRequestId: number;
  readonly wordWrap: boolean;
  readonly onQuoteSelection?: (selection: ReadOnlySourceQuoteSelection) => void;
}) {
  const gt = useGT();
  const [oversizedExpanded, setOversizedExpanded] = useState(false);
  if (props.isLocalFile !== true && props.sizeBytes > LARGE_TEXT_MAX_BYTES && !oversizedExpanded) {
    return (
      <FileSurfaceOversizedNotice
        title={gt`This file is too large for an automatic preview.`}
        description={gt`The lightweight viewer is skipped until you ask to load it.`}
        expanded={false}
        onToggle={() => setOversizedExpanded(true)}
        expandLabel={gt`Load preview`}
        collapseLabel={gt`Hide preview`}
      />
    );
  }
  const plain = props.delimiter !== null || props.sizeBytes > FULL_TEXT_MAX_BYTES;
  return plain ? <PlainViewer {...props} /> : <FullTextPreview {...props} />;
}

// Pierre keeps every token of a highlighted file in memory: a 320k-line log took about 280 MB.
const HIGHLIGHT_MAX_LINES = DEFAULT_TOKENIZE_MAX_LENGTH;

const previewStatsCache = new Map<string, { readonly lines: number; readonly bytes: number }>();
const MAX_PREVIEW_STATS_CACHE = 4;

/** Estimates the whole file's lines from the preview, so highlighting is decided once. */
function estimatedLines(preview: string, sizeBytes: number): number {
  let stats = previewStatsCache.get(preview);
  if (stats !== undefined) {
    previewStatsCache.delete(preview);
  } else {
    stats = {
      lines: 1 + countLineBreaks(preview),
      bytes: Math.max(1, utf8ByteLength(preview)),
    };
  }
  previewStatsCache.set(preview, stats);
  while (previewStatsCache.size > MAX_PREVIEW_STATS_CACHE) {
    const oldest = previewStatsCache.keys().next().value;
    if (oldest === undefined) break;
    previewStatsCache.delete(oldest);
  }
  return (stats.lines / stats.bytes) * sizeBytes;
}

function FullTextPreview(props: Parameters<typeof LargeFilePreview>[0]) {
  const gt = useGT();
  const [plainExpanded, setPlainExpanded] = useState(false);
  const file = useFullFileText(props.src, props.preview);
  // Deciding from the full text would highlight the preview, then drop it once the file arrives.
  const highlight = estimatedLines(props.preview, props.sizeBytes) <= HIGHLIGHT_MAX_LINES;
  if (file === "too-large" && !plainExpanded) {
    return (
      <FileSurfaceOversizedNotice
        title={gt`This file is too large for a full preview.`}
        description={gt`Open the lightweight text viewer to inspect it on demand.`}
        expanded={false}
        onToggle={() => setPlainExpanded(true)}
        expandLabel={gt`Open lightweight viewer`}
        collapseLabel={gt`Close lightweight viewer`}
      />
    );
  }
  if (file === "too-large" || file === "failed") return <PlainViewer {...props} />;
  return (
    <>
      <CopyText copyContents={props.copyContents} text={file.done ? file.text : null} />
      {props.markdownCwd !== null ? (
        <MarkdownText {...props} markdownCwd={props.markdownCwd} file={file} />
      ) : (
        <SourceFilePreview
          name={props.name}
          text={file.text}
          onPostRender={props.onPostRender?.(file.done)}
          wordWrap={props.wordWrap}
          tokenizeMaxLength={highlight ? Number.POSITIVE_INFINITY : 0}
          {...(props.onQuoteSelection ? { onQuoteSelection: props.onQuoteSelection } : {})}
        />
      )}
    </>
  );
}

function MarkdownText(
  props: Parameters<typeof LargeFilePreview>[0] & {
    readonly markdownCwd: string;
    readonly file: { readonly text: string; readonly done: boolean };
  },
) {
  const { pending, ...markdown } = useFullFileMarkdown(props.src, props.file.text);
  return (
    <ChunkedMarkdown
      {...markdown}
      loading={!props.file.done || pending === true}
      cwd={props.markdownCwd}
      relativePath={props.name}
      threadRef={props.threadRef}
      workspaceMutationId={props.workspaceMutationId}
    />
  );
}

function CopyText(props: {
  readonly copyContents: RefObject<(() => Promise<string>) | null>;
  readonly text: string | null;
}) {
  const gt = useGT();
  const { text } = props;
  useImperativeHandle(
    props.copyContents,
    () => () =>
      text === null
        ? Promise.reject(new Error(gt`The file is still loading. Try again in a moment.`))
        : Promise.resolve(text),
    [text, gt],
  );
  return null;
}

function PlainViewer(props: Parameters<typeof LargeFilePreview>[0]) {
  return (
    <Suspense fallback={<FileSurfaceLoading />}>
      <LargeTextViewer
        name={props.name}
        src={props.src}
        {...(props.sizeBytes > 0 ? { sizeBytes: props.sizeBytes } : {})}
        isLocalFile={props.isLocalFile === true}
        copyContents={props.copyContents}
        onRetry={props.onRetry}
        delimiter={props.delimiter}
        revealLine={props.revealLine}
        revealRequestId={props.revealRequestId}
        wordWrap={props.wordWrap}
      />
    </Suspense>
  );
}
