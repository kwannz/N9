// 职责：将流式 Markdown 按空行切分为可独立渲染的块，并以行级增量前缀状态复用它。
// 边界：仅负责块切分与增量状态；文档级全局语法（脚注、引用定义、HTML 块、数学块）仍保守整体回退。
// 不变量：切出的块拼接后与原文一致；增量任意前缀的结果必须与从头扫描完全一致；标题/锚点等全局 ID 由渲染层统一分配。
import {
  isBlankLine,
  isFenceClose,
  parseFenceOpen,
  type FenceMarker,
} from "@t4tools/shared/markdownFenceHelpers";

// Raw HTML/container directives/display math/footnotes tie blocks to the whole document.
const DOCUMENT_WIDE_LINE_START = /^ {0,3}(?:<[A-Za-z!?/]|:::|\$\$|\\\[)/;
// Link definitions apply document-wide, even inside quotes or list items and with multiline labels.
const REFERENCE_DEFINITION_PATTERN =
  /^[ \t]*(?:(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t]))[ \t]*)*\[(?:\\[\s\S]|[^[\]\\])+\]:/m;
// Raw HTML that closes or scopes a paragraph in wordsHast can stay open past the next blank line.
const UNCLOSED_HTML_PATTERN =
  /<(?:address|applet|article|aside|blockquote|button|caption|center|d[dlt]|details|dialog|dir|div|fieldset|fig(?:caption|ure)|footer|form|h[1-6]|header|hgroup|hr|li|listing|main|marquee|menu|nav|object|ol|p|plaintext|pre|search|section|summary|t[dh]|table|template|ul|xmp)(?![\w:-])/i;
// After a blank line these still continue the previous block: a list item or indented content.
const CONTINUATION_PATTERN = /^(?:[ \t]|(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$))/;
// Claude insight fences render as one callout, so they stay in one block until the closing rule.
const INSIGHT_OPEN_PATTERN = /^( {0,3})(`?)★ Insight[ \t]+─{3,}\2[ \t]*$/u;
const INSIGHT_CLOSE_PATTERN = /^( {0,3})(`?)─{3,}\2[ \t]*$/u;

export interface FinishedBlockPrefix {
  readonly parent: FinishedBlockPrefix | null;
  readonly blockIndex: number;
  readonly text: string;
  readonly blocks: ReadonlyArray<string>;
}

const childPrefixCache = new WeakMap<object, Map<string, FinishedBlockPrefix>>();
const rootPrefixCache = new Map<string, FinishedBlockPrefix>();
const MAX_ROOT_PREFIX_CACHE = 256;

// Reuses one token per finished block prefix so renderers can cache derived heading/ID plans.
export function extendFinishedBlockPrefix(
  parent: FinishedBlockPrefix | null,
  blockIndex: number,
  text: string,
): FinishedBlockPrefix {
  let cache: Map<string, FinishedBlockPrefix>;
  if (parent === null) {
    cache = rootPrefixCache;
  } else {
    let byText = childPrefixCache.get(parent);
    if (byText === undefined) {
      byText = new Map();
      childPrefixCache.set(parent, byText);
    }
    cache = byText;
  }
  const existing = cache.get(text);
  if (existing !== undefined && existing.blockIndex === blockIndex) return existing;
  const node: FinishedBlockPrefix = {
    parent,
    blockIndex,
    text,
    blocks: [...(parent?.blocks ?? []), text],
  };
  cache.set(text, node);
  if (parent === null && rootPrefixCache.size > MAX_ROOT_PREFIX_CACHE) {
    const oldest = rootPrefixCache.keys().next().value;
    if (oldest !== undefined) rootPrefixCache.delete(oldest);
  }
  return node;
}

// An odd run of backslashes escapes one backtick of an opening run; a closing run is never escaped.
function stripCodeSpans(line: string): string {
  const runEndByLength = new Map<number, number>();
  const spanEndByOpen = new Map<number, number>();
  for (const { 0: ticks, index } of Array.from(line.matchAll(/`+/g)).reverse()) {
    let slashes = 0;
    while (line[index - slashes - 1] === "\\") slashes++;
    const open = index + (slashes % 2);
    const spanEnd = runEndByLength.get(index + ticks.length - open);
    if (spanEnd !== undefined) spanEndByOpen.set(open, spanEnd);
    runEndByLength.set(ticks.length, index + ticks.length);
  }
  let kept = "";
  let from = 0;
  for (const [open, spanEnd] of Array.from(spanEndByOpen).reverse()) {
    if (open < from) continue;
    kept += line.slice(from, open);
    from = spanEnd;
  }
  return kept + line.slice(from);
}

interface ScannerState {
  finishedBlocks: ReadonlyArray<string>;
  finishedPrefix: FinishedBlockPrefix | null;
  blockStart: number;
  fence: FenceMarker | null;
  fenceIndent: number;
  afterBlankLine: boolean;
  insightIndent: string | null;
  afterContentLine: boolean;
  paragraphStart: number;
  paragraphHasHtml: boolean;
  stopped: boolean;
}

function createInitialState(): ScannerState {
  return {
    finishedBlocks: [],
    finishedPrefix: null,
    blockStart: 0,
    fence: null,
    fenceIndent: 0,
    afterBlankLine: false,
    insightIndent: null,
    afterContentLine: false,
    paragraphStart: 0,
    paragraphHasHtml: false,
    stopped: false,
  };
}

function cloneState(state: ScannerState): ScannerState {
  return { ...state };
}

function processLine(state: ScannerState, text: string, lineStart: number, line: string): boolean {
  if (state.stopped) return true;
  const opener = parseFenceOpen(line);
  state.afterContentLine = false;
  if (state.fence !== null) {
    // A line left of an indented fence may end the list item holding it, which isn't tracked.
    if (/\S/.test(line.slice(0, state.fenceIndent))) {
      state.stopped = true;
      return true;
    }
    if (opener !== null && isFenceClose(line, state.fence)) {
      state.fence = null;
    }
  } else if (
    state.insightIndent !== null &&
    INSIGHT_CLOSE_PATTERN.exec(line)?.[1] === state.insightIndent
  ) {
    state.insightIndent = null;
    state.afterBlankLine = false;
  } else if (isBlankLine(line)) {
    state.afterBlankLine = true;
  } else {
    if (
      state.afterBlankLine &&
      state.insightIndent === null &&
      lineStart > state.blockStart &&
      !CONTINUATION_PATTERN.test(line) &&
      // A block starting with a BOM would treat it as the document's leading one.
      !line.startsWith("\ufeff")
    ) {
      const completed = text.slice(state.blockStart, lineStart);
      const blockIndex = state.finishedBlocks.length;
      const prefix = extendFinishedBlockPrefix(state.finishedPrefix, blockIndex, completed);
      state.finishedPrefix = prefix;
      state.finishedBlocks = prefix.blocks;
      state.blockStart = lineStart;
    }
    if (UNCLOSED_HTML_PATTERN.test(line)) {
      if (UNCLOSED_HTML_PATTERN.test(stripCodeSpans(line))) return false;
      state.paragraphHasHtml = true;
    }
    state.afterContentLine = opener === null;
    state.afterBlankLine = false;
    const insightOpener = INSIGHT_OPEN_PATTERN.exec(line)?.[1];
    if (state.insightIndent === null) state.insightIndent = insightOpener ?? null;
    // The renderer skips an opener that isn't a quote's first line and may open this one instead.
    else if (insightOpener !== undefined && insightOpener !== state.insightIndent) return false;
    state.fence = opener;
    if (opener !== null) state.fenceIndent = line.indexOf(opener.marker);
  }
  if (!state.afterContentLine) {
    if (
      state.paragraphHasHtml &&
      UNCLOSED_HTML_PATTERN.test(stripCodeSpans(text.slice(state.paragraphStart, lineStart)))
    )
      return false;
    state.paragraphHasHtml = false;
    state.paragraphStart = lineStart + line.length + 1;
  }
  return true;
}

function isDocumentWideLine(line: string): boolean {
  return line.includes("\r") || line.includes("[^") || DOCUMENT_WIDE_LINE_START.test(line);
}

interface PrefixSampleChunk {
  readonly position: number;
  readonly value: string;
}

interface StreamCheckpoint {
  readonly prefixLength: number;
  readonly fullSample: string | null;
  readonly sampleChunks: ReadonlyArray<PrefixSampleChunk>;
  readonly resumeOffset: number;
  readonly definitionCheckedTo: number;
  readonly state: ScannerState;
}

const SAMPLE_CHUNK_CHARS = 64;
const SAMPLE_CHUNK_COUNT = 32;
const FULL_SAMPLE_MAX_CHARS = SAMPLE_CHUNK_CHARS * SAMPLE_CHUNK_COUNT;

function samplePrefix(text: string): {
  readonly fullSample: string | null;
  readonly sampleChunks: ReadonlyArray<PrefixSampleChunk>;
} {
  if (text.length <= FULL_SAMPLE_MAX_CHARS) {
    return { fullSample: text, sampleChunks: [] };
  }
  const lastPosition = text.length - SAMPLE_CHUNK_CHARS;
  const chunks: PrefixSampleChunk[] = [];
  const seen = new Set<number>();
  for (let index = 0; index < SAMPLE_CHUNK_COUNT; index += 1) {
    const position = Math.floor((lastPosition * index) / (SAMPLE_CHUNK_COUNT - 1));
    if (seen.has(position)) continue;
    seen.add(position);
    chunks.push({
      position,
      value: text.slice(position, position + SAMPLE_CHUNK_CHARS),
    });
  }
  return { fullSample: null, sampleChunks: chunks };
}

function checkpointMatchesPrefix(text: string, checkpoint: StreamCheckpoint): boolean {
  if (text.length < checkpoint.prefixLength) return false;
  if (checkpoint.fullSample !== null) return text.startsWith(checkpoint.fullSample);
  for (const chunk of checkpoint.sampleChunks) {
    if (!text.startsWith(chunk.value, chunk.position)) return false;
  }
  return true;
}

const streamCheckpoints: Array<StreamCheckpoint> = [];
let cachedPrefixChars = 0;
const MAX_CACHED_STREAMS = 12;
const MAX_CACHED_PREFIX_CHARS = 8_000_000;
const MAX_SINGLE_CACHED_PREFIX_CHARS = 16_000_000;

function saveStreamCheckpoint(checkpoint: StreamCheckpoint) {
  if (checkpoint.prefixLength > MAX_SINGLE_CACHED_PREFIX_CHARS) return;
  if (checkpoint.prefixLength > MAX_CACHED_PREFIX_CHARS) {
    streamCheckpoints.length = 0;
    cachedPrefixChars = 0;
    streamCheckpoints.push(checkpoint);
    cachedPrefixChars = checkpoint.prefixLength;
    return;
  }
  while (
    streamCheckpoints.length >= MAX_CACHED_STREAMS ||
    cachedPrefixChars + checkpoint.prefixLength > MAX_CACHED_PREFIX_CHARS
  ) {
    const oldest = streamCheckpoints.shift();
    if (oldest === undefined) break;
    cachedPrefixChars -= oldest.prefixLength;
  }
  streamCheckpoints.push(checkpoint);
  cachedPrefixChars += checkpoint.prefixLength;
}

function findMatchingCheckpoint(text: string): StreamCheckpoint | null {
  let best: StreamCheckpoint | null = null;
  for (let index = streamCheckpoints.length - 1; index >= 0; index -= 1) {
    const checkpoint = streamCheckpoints[index]!;
    if (best !== null && checkpoint.prefixLength <= best.prefixLength) continue;
    if (checkpointMatchesPrefix(text, checkpoint)) best = checkpoint;
  }
  return best;
}

const invalidPrefixes: Array<string> = [];
let invalidPrefixChars = 0;
const MAX_INVALID_PREFIXES = 8;
const MAX_INVALID_PREFIX_CHARS = 8_000_000;

function isKnownInvalidPrefix(text: string): boolean {
  return invalidPrefixes.some((prefix) => text.startsWith(prefix));
}

function rememberInvalidPrefix(text: string) {
  if (text.length === 0 || text.length > MAX_INVALID_PREFIX_CHARS / 2) return;
  if (isKnownInvalidPrefix(text)) return;
  invalidPrefixes.push(text);
  invalidPrefixChars += text.length;
  while (
    invalidPrefixes.length > MAX_INVALID_PREFIXES ||
    invalidPrefixChars > MAX_INVALID_PREFIX_CHARS
  ) {
    const oldest = invalidPrefixes.shift();
    if (oldest === undefined) break;
    invalidPrefixChars -= oldest.length;
  }
}

/** Incremental result for a streamed Markdown prefix. */
export interface MarkdownStreamDocument {
  readonly blocks: ReadonlyArray<string>;
  readonly finishedBlocks: ReadonlyArray<string>;
  readonly finishedCount: number;
  readonly finishedPrefix: FinishedBlockPrefix | null;
}

/**
 * Cuts Markdown at blank lines that close every open block, resuming from the last complete
 * line's scanner state so streamed prefixes only rescan the open line and newly appended lines.
 */
export function splitMarkdownBlocksDocument(text: string): MarkdownStreamDocument | null {
  if (text.startsWith("\ufeff") || isKnownInvalidPrefix(text)) {
    rememberInvalidPrefix(text);
    return null;
  }
  const match = findMatchingCheckpoint(text);
  const definitionCheckedTo = match?.definitionCheckedTo ?? 0;
  for (
    let position = text.indexOf("]:", Math.max(0, definitionCheckedTo - 1));
    position !== -1;
    position = text.indexOf("]:", position + 2)
  ) {
    if (position + 2 <= definitionCheckedTo) continue;
    if (REFERENCE_DEFINITION_PATTERN.test(text.slice(0, position + 2))) {
      rememberInvalidPrefix(text);
      return null;
    }
  }
  const resumeOffset = match?.resumeOffset ?? 0;
  const completeState = cloneState(match?.state ?? createInitialState());
  let cursor = resumeOffset;
  while (cursor < text.length) {
    const newline = text.indexOf("\n", cursor);
    if (newline === -1) break;
    const line = text.slice(cursor, newline);
    if (isDocumentWideLine(line) || !processLine(completeState, text, cursor, line)) {
      rememberInvalidPrefix(text);
      return null;
    }
    cursor = newline + 1;
  }
  const viewState = cloneState(completeState);
  if (cursor < text.length) {
    const line = text.slice(cursor);
    if (isDocumentWideLine(line) || !processLine(viewState, text, cursor, line)) {
      rememberInvalidPrefix(text);
      return null;
    }
  }
  const blocks = [...viewState.finishedBlocks, text.slice(viewState.blockStart)];
  const { fullSample, sampleChunks } = samplePrefix(text);
  saveStreamCheckpoint({
    prefixLength: text.length,
    fullSample,
    sampleChunks,
    resumeOffset: cursor,
    definitionCheckedTo: text.length,
    state: cloneState(completeState),
  });
  return {
    blocks,
    finishedBlocks: viewState.finishedBlocks,
    finishedCount: viewState.finishedBlocks.length,
    finishedPrefix: viewState.finishedPrefix,
  };
}

/**
 * Cuts Markdown at blank lines that close every open block, so each piece renders exactly as it
 * would inside the whole text. Returns null when the text uses syntax that spans blocks.
 */
export function splitMarkdownBlocks(text: string): string[] | null {
  const document = splitMarkdownBlocksDocument(text);
  return document === null ? null : [...document.blocks];
}
