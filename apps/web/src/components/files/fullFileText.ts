// 职责：流式下载大文本并统计行数/UTF-8 字节数，同时把大文件 splitMarkdown 异步下发到 Worker。
// 边界：只处理下载、缓存与 Worker 分块消息；预览协议定义仍由 largeTextProtocol 提供，不在此改动。
// 不变量：行数与字节统计必须与逐字符/TextEncoder 一致；Worker 请求需可取消、按文本缓存并支持无 Worker 回退。
import { useAtomValue } from "@effect/atom-react";
import { createLegacyTextEncodingDetector } from "@t4tools/shared/filePreview";
import { splitMarkdown, type SplitMarkdown } from "@t4tools/shared/markdownChunks";
import * as Effect from "effect/Effect";
import { useEffect, useState } from "react";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "~/connection/runtime";
import { useClientSettings } from "~/hooks/useSettings";

import { FULL_TEXT_MAX_BYTES, RENDERED_MAX_LINES } from "./largeTextProtocol";

// A slow download swaps in what has arrived this often, so the reader is not left at 1 MB.
const SWAP_INTERVAL = "1 second";
// Switching back to a recently closed file reuses its text instead of downloading it again.
const RECENT_FILE_TTL_MS = 60_000;

interface Downloaded {
  readonly text: string;
  readonly lines: number;
  readonly cr: boolean;
}

export function countLineBreaks(text: string, prevCr = false): number {
  let lines = 0;
  if (!text.includes("\r")) {
    for (let i = prevCr ? 1 : 0; (i = text.indexOf("\n", i)) !== -1; i++) lines++;
    return lines;
  }
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 13 || (code === 10 && !prevCr)) lines += 1;
    prevCr = code === 13;
  }
  return lines;
}

/** UTF-8 byte length without allocating an encoded copy. */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

// Past either cap the main thread cannot hold or lay the text out.
const tooLarge = (file: Downloaded) =>
  file.lines > RENDERED_MAX_LINES || file.text.length > FULL_TEXT_MAX_BYTES;

const EMPTY: Downloaded = { text: "", lines: 1, cr: false };
const append = (chunk: string, file = EMPTY): Downloaded => ({
  text: file.text + chunk,
  lines: file.lines + countLineBreaks(chunk, file.cr),
  cr: chunk ? chunk.endsWith("\r") : file.cr,
});

function decodeLegacy(chunks: ReadonlyArray<Uint8Array>): string | null {
  const strict = (encoding: string) => {
    const decoder = new TextDecoder(encoding, { fatal: true });
    try {
      const text = chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join("");
      return text + decoder.decode();
    } catch {
      return null;
    }
  };
  if (strict("utf-8") !== null) return null;
  const detector = createLegacyTextEncodingDetector();
  for (const chunk of chunks) detector.push(chunk);
  return strict(detector.encoding());
}

// UTF-8 as it arrives, dropping a leading BOM as the 1 MB preview read does. Once the download
// ends, text with replacement characters that reads as GBK or CP949 is swapped for that text.
const decodeText = <E, R>(bytes: Stream.Stream<Uint8Array, E, R>) =>
  Stream.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let replaced = false;
    return bytes.pipe(
      Stream.tap((chunk) => Effect.sync(() => chunks.push(chunk))),
      Stream.decodeText,
      Stream.tap((text) => Effect.sync(() => (replaced ||= text.includes("\uFFFD")))),
      Stream.concat(
        Stream.suspend(() => {
          const whole = replaced ? decodeLegacy(chunks) : null;
          return whole === null ? Stream.empty : Stream.make({ whole });
        }),
      ),
    );
  });

/** A file's text so far, at most once per interval, ending at its whole text or past a cap. */
export const downloadText = (src: string) =>
  HttpClient.get(src).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.map((response) => response.stream),
    Effect.provideService(FetchHttpClient.RequestInit, { cache: "no-store" }),
    // The asset token is a path segment, which span URL redaction keeps.
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Stream.unwrap,
    decodeText,
    Stream.scan(
      () => EMPTY,
      (file, part) => (typeof part === "string" ? append(part, file) : append(part.whole)),
    ),
    Stream.takeUntil(tooLarge),
    Stream.groupedWithin(Number.MAX_SAFE_INTEGER, SWAP_INTERVAL),
    Stream.map((swaps) => swaps[swaps.length - 1]!),
  );

/** `src` is the asset URL with its revision, so a changed file downloads again. */
const fullFileTextAtom = Atom.family((src: string) =>
  connectionAtomRuntime
    .atom(downloadText(src))
    .pipe(Atom.setIdleTTL(RECENT_FILE_TTL_MS), Atom.withLabel(`full-file-text:${src}`)),
);

export type FullFileText =
  | { readonly text: string; readonly done: boolean }
  | "too-large"
  | "failed";

/** A file past the 1 MB read: the preview at once, then the full file as it downloads. */
export function useFullFileText(src: string, preview: string): FullFileText {
  const result = useAtomValue(fullFileTextAtom(src));
  if (AsyncResult.isFailure(result)) return "failed";
  if (!AsyncResult.isSuccess(result)) return { text: preview, done: false };
  if (tooLarge(result.value)) return "too-large";
  if (!result.waiting) return { text: result.value.text, done: true };
  // Whole lines only, so the last row does not flicker as it fills in; the first swap can still
  // hold less than the preview already shows.
  const raw = result.value.text;
  const text = raw.slice(0, Math.max(raw.lastIndexOf("\n"), raw.lastIndexOf("\r")) + 1);
  return { text: text.length >= preview.length ? text : preview, done: false };
}

interface SplitMarkdownWorkerRequest {
  readonly type: "splitMarkdown";
  readonly id: number;
  readonly text: string;
  readonly math: boolean;
}

interface MarkdownChunksWorkerResult {
  readonly type: "markdownChunks";
  readonly id: number;
  readonly chunks?: SplitMarkdown["chunks"];
  readonly definitions?: string;
  readonly footnotes?: SplitMarkdown["footnotes"];
  readonly error?: string;
}

interface PendingSplit {
  readonly resolve: (result: SplitMarkdown) => void;
  readonly reject: (cause: Error) => void;
}

let markdownWorker: Worker | null = null;
let nextMarkdownRequestId = 0;
const pendingMarkdownSplits = new Map<number, PendingSplit>();

function failPendingSplits(cause: Error) {
  for (const pending of pendingMarkdownSplits.values()) pending.reject(cause);
  pendingMarkdownSplits.clear();
}

function markdownSplitWorker(): Worker | null {
  if (typeof Worker === "undefined") return null;
  if (markdownWorker !== null) return markdownWorker;
  try {
    const worker = new Worker(new URL("./largeText.worker.ts", import.meta.url), {
      type: "module",
    });
    worker.addEventListener(
      "message",
      (event: MessageEvent<MarkdownChunksWorkerResult | { readonly type: string }>) => {
        const data = event.data;
        if (data.type !== "markdownChunks") return;
        const response = data as MarkdownChunksWorkerResult;
        const pending = pendingMarkdownSplits.get(response.id);
        if (pending === undefined) return;
        pendingMarkdownSplits.delete(response.id);
        if (response.chunks !== undefined && response.error === undefined) {
          pending.resolve({
            chunks: response.chunks,
            definitions: response.definitions ?? "",
            ...(response.footnotes === undefined ? {} : { footnotes: response.footnotes }),
          });
        } else {
          pending.reject(new Error(response.error ?? "split-markdown-failed"));
        }
      },
    );
    worker.addEventListener("error", () => {
      if (markdownWorker === worker) markdownWorker = null;
      failPendingSplits(new Error("markdown-worker-failed"));
      worker.terminate();
    });
    markdownWorker = worker;
    return worker;
  } catch {
    return null;
  }
}

function requestMarkdownSplit(
  text: string,
  math: boolean,
): {
  readonly promise: Promise<SplitMarkdown>;
  readonly cancel: () => void;
} {
  const worker = markdownSplitWorker();
  if (worker === null) {
    return {
      promise: Promise.resolve(splitMarkdown(text, undefined, { math, mathHtmlBlocks: true })),
      cancel: () => {},
    };
  }
  const id = ++nextMarkdownRequestId;
  let rejectPending: ((cause: Error) => void) | null = null;
  const promise = new Promise<SplitMarkdown>((resolve, reject) => {
    rejectPending = reject;
    pendingMarkdownSplits.set(id, { resolve, reject });
    try {
      worker.postMessage(
        { type: "splitMarkdown", id, text, math } satisfies SplitMarkdownWorkerRequest,
        [],
      );
    } catch (cause) {
      pendingMarkdownSplits.delete(id);
      reject(cause instanceof Error ? cause : new Error("split-markdown-failed"));
    }
  });
  return {
    promise,
    cancel: () => {
      const pending = pendingMarkdownSplits.get(id);
      if (pending === undefined) return;
      pendingMarkdownSplits.delete(id);
      rejectPending?.(new Error("markdown-split-cancelled"));
    },
  };
}

interface CachedSplitMarkdown {
  readonly text: string;
  readonly result: SplitMarkdown;
}

const splitMarkdownCache = new Map<string, CachedSplitMarkdown>();
const MAX_SPLIT_MARKDOWN_CACHE = 4;

function splitCacheKey(src: string, math: boolean): string {
  return `${math ? "1" : "0"}\u0000${src}`;
}

function readSplitMarkdownCache(
  src: string,
  text: string,
  math: boolean,
): SplitMarkdown | undefined {
  const key = splitCacheKey(src, math);
  const cached = splitMarkdownCache.get(key);
  if (cached?.text !== text) return undefined;
  splitMarkdownCache.delete(key);
  splitMarkdownCache.set(key, cached);
  return cached.result;
}

function rememberSplitMarkdown(src: string, text: string, math: boolean, result: SplitMarkdown) {
  const key = splitCacheKey(src, math);
  splitMarkdownCache.delete(key);
  splitMarkdownCache.set(key, { text, result });
  while (splitMarkdownCache.size > MAX_SPLIT_MARKDOWN_CACHE) {
    const oldest = splitMarkdownCache.keys().next().value;
    if (oldest === undefined) break;
    splitMarkdownCache.delete(oldest);
  }
}

export type FullFileMarkdown = SplitMarkdown & { readonly pending?: boolean };

const PENDING_SPLIT: FullFileMarkdown = { chunks: [], definitions: "", pending: true };

/** Markdown pieces of the text so far; a finished file's are split once off the main thread. */
export function useFullFileMarkdown(src: string, text: string): FullFileMarkdown {
  const math = useClientSettings((settings) => settings.mathRenderingEnabled);
  const file = useAtomValue(fullFileTextAtom(src));
  const settled =
    AsyncResult.isSuccess(file) &&
    !file.waiting &&
    !tooLarge(file.value) &&
    file.value.text === text;
  const [asyncResult, setAsyncResult] = useState<{
    readonly src: string;
    readonly math: boolean;
    readonly text: string;
    readonly result: SplitMarkdown;
  } | null>(null);
  const cached = readSplitMarkdownCache(src, text, math);
  // oxlint-disable-next-line t4code/no-unreasoned-state-sync -- subscribes to the split-markdown worker and stores its async result
  useEffect(() => {
    if (!settled || cached !== undefined || typeof Worker === "undefined") return;
    let active = true;
    const request = requestMarkdownSplit(text, math);
    void request.promise.then(
      (result) => {
        if (!active) return;
        rememberSplitMarkdown(src, text, math, result);
        setAsyncResult({ src, math, text, result });
      },
      (cause: unknown) => {
        if (!active || (cause instanceof Error && cause.message === "markdown-split-cancelled")) {
          return;
        }
        const result = splitMarkdown(text, undefined, { math, mathHtmlBlocks: true });
        rememberSplitMarkdown(src, text, math, result);
        setAsyncResult({ src, math, text, result });
      },
    );
    return () => {
      active = false;
      request.cancel();
    };
  }, [settled, cached, src, text, math]);
  if (cached !== undefined) return cached;
  if (!settled || typeof Worker === "undefined") {
    const result = splitMarkdown(text, undefined, { math, mathHtmlBlocks: true });
    rememberSplitMarkdown(src, text, math, result);
    return result;
  }
  if (asyncResult?.src === src && asyncResult.math === math && asyncResult.text === text) {
    return asyncResult.result;
  }
  return PENDING_SPLIT;
}
