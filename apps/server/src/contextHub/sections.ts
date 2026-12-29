// 职责：解析 Markdown 标题为可定位 section，并按 UTF-8 字节/字符预算分页读取。
// 边界：纯函数模块，不读写 SQLite；标题解析忽略 fenced code block 内的 `#` 行。
// 不变量：section 偏移基于 UTF-16 code unit；返回文本与 next_offset 受 16 KiB UTF-8 硬顶约束。
import {
  DEFAULT_MAX_CHARS,
  HARD_MAX_CHARS,
  MAX_PAGE_UTF8_BYTES,
  MAX_TOOL_PAYLOAD_BYTES,
  jsonByteLength,
} from "./mcpWireBudget.ts";

export interface Section {
  readonly index: number;
  readonly level: number;
  readonly heading: string;
  readonly start: number;
  readonly end: number;
  readonly chars: number;
}

export interface SectionsDirectory {
  readonly sections: ReadonlyArray<Section>;
  readonly total_sections: number;
  readonly sections_truncated: boolean;
}

export interface PageParams {
  readonly section?: string | number | undefined;
  readonly offset?: number | undefined;
  readonly max_chars?: number | undefined;
  readonly full?: boolean | undefined;
}

export interface PageData {
  readonly sections: ReadonlyArray<Section>;
  readonly total_sections: number;
  readonly sections_truncated: boolean;
  readonly offset: number;
  readonly selected_section: Section | null;
  readonly section_chars: number;
  readonly total_chars: number;
  readonly text: string;
  readonly returned_chars: number;
  readonly truncated: boolean;
  readonly next_offset: number | null;
  readonly preview: boolean;
}

const MAX_HEADING_CHARS = 256;
const PREVIEW_HEADING_CHARS = 160;
const PREVIEW_TOC_BYTES = 4096;
const PREVIEW_TOC_ITEMS = 100;
const DEFAULT_PREVIEW_THRESHOLD_BYTES = 8 * 1024;

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

export function truncateCodeUnits(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, isHighSurrogate(last) ? max - 1 : max);
}

interface LineSlice {
  readonly text: string;
  readonly start: number;
  readonly next: number;
}

function lineAt(content: string, start: number): LineSlice | undefined {
  if (start >= content.length) return undefined;
  let end = start;
  while (end < content.length) {
    const code = content.charCodeAt(end);
    if (code === 0x0a || code === 0x0d) break;
    end += 1;
  }
  let next = end;
  if (next < content.length) {
    next += content.charCodeAt(next) === 0x0d && content.charCodeAt(next + 1) === 0x0a ? 2 : 1;
  }
  return { text: content.slice(start, end), start, next };
}

const BOM_CODE = 0xfeff;

export function stripBom(text: string): string {
  return text.charCodeAt(0) === BOM_CODE ? text.slice(1) : text;
}

export interface FrontmatterInfo {
  readonly fields: ReadonlyMap<string, string>;
  readonly end: number;
}

export function parseFrontmatter(content: string): FrontmatterInfo | undefined {
  const start = content.charCodeAt(0) === BOM_CODE ? 1 : 0;
  const opening = lineAt(content, start);
  if (opening === undefined || opening.text.trimEnd() !== "---") return undefined;
  const fields = new Map<string, string>();
  let cursor = opening.next;
  while (cursor < content.length) {
    const line = lineAt(content, cursor);
    if (line === undefined) break;
    if (line.text.trimEnd() === "---" || line.text.trimEnd() === "...") {
      return { fields, end: line.next };
    }
    const match = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*?)\s*$/u.exec(line.text);
    if (match !== null) fields.set(match[1]!, match[2]!);
    cursor = line.next;
  }
  return undefined;
}

function headingOfLine(
  rawLine: string,
): { readonly level: number; readonly heading: string } | undefined {
  const line = rawLine.replace(/[\r\n]+$/u, "");
  const match = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*#*[ \t]*$/u.exec(line);
  if (match === null) return undefined;
  const content = match[2]?.trim() ?? "";
  return { level: match[1]!.length, heading: content.length > 0 ? content : "(untitled)" };
}

export function parseSections(
  content: string,
  options: { readonly frontmatter?: boolean | undefined } = {},
): Section[] {
  const sections: Array<{
    index: number;
    level: number;
    heading: string;
    start: number;
    end: number;
    chars: number;
  }> = [];
  const add = (heading: string, level: number, start: number) => {
    const previous = sections.at(-1);
    if (previous !== undefined) {
      previous.end = start;
      previous.chars = start - previous.start;
    }
    sections.push({
      index: sections.length + 1,
      level,
      heading: truncateCodeUnits(heading, MAX_HEADING_CHARS),
      start,
      end: content.length,
      chars: content.length - start,
    });
  };
  let fence: { readonly marker: "`" | "~"; readonly length: number } | undefined;
  const frontmatter = options.frontmatter === true ? parseFrontmatter(content) : undefined;
  const frontmatterEnd = frontmatter?.end ?? 0;
  let lineStart = frontmatterEnd;
  let sawHeading = false;
  while (lineStart <= content.length) {
    const line = lineAt(content, lineStart);
    if (line === undefined) break;
    const lineText = line.start === 0 ? stripBom(line.text) : line.text;
    const trimmed = lineText.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/u.exec(trimmed);
    if (fenceMatch !== null) {
      const marker = fenceMatch[1]![0] as "`" | "~";
      const length = fenceMatch[1]!.length;
      if (fence === undefined) fence = { marker, length };
      else if (fence.marker === marker && length >= fence.length) fence = undefined;
    } else if (fence === undefined) {
      const heading = headingOfLine(lineText);
      if (heading !== undefined) {
        if (
          !sawHeading &&
          lineStart > frontmatterEnd &&
          content.slice(frontmatterEnd, lineStart).trim().length > 0
        ) {
          add("(preamble)", 0, frontmatterEnd);
        }
        sawHeading = true;
        add(heading.heading, heading.level, lineStart);
      }
    }
    if (line.start >= content.length || line.next > content.length) break;
    lineStart = line.next;
  }
  if (sections.length === 0) add("(full)", 0, 0);
  return sections;
}

export function directory(
  sections: ReadonlyArray<Section>,
  maxBytes = PREVIEW_TOC_BYTES,
): SectionsDirectory {
  const result: Section[] = [];
  let size = 2;
  for (const section of sections) {
    const item = { ...section, heading: truncateCodeUnits(section.heading, PREVIEW_HEADING_CHARS) };
    size += jsonByteLength(item) + 1;
    if (size > maxBytes || result.length === PREVIEW_TOC_ITEMS) break;
    result.push(item);
  }
  return {
    sections: result,
    total_sections: sections.length,
    sections_truncated: result.length < sections.length,
  };
}

export function resolveSection(
  sections: ReadonlyArray<Section>,
  selector: string | number,
): Section | undefined {
  if (typeof selector === "number") {
    if (!Number.isSafeInteger(selector) || selector < 1) return undefined;
    return sections[selector - 1];
  }
  const text = selector.trim();
  if (text.length === 0) return undefined;
  if (/^[1-9]\d*$/u.test(text)) {
    const index = Number(text);
    if (Number.isSafeInteger(index) && index <= sections.length) return sections[index - 1];
  }
  const lower = text.toLowerCase();
  return sections.find((section) => section.heading.toLowerCase().includes(lower));
}

export function safeSnippetStart(text: string, index: number): number {
  let start = Math.min(text.length, Math.max(0, Math.trunc(index)));
  if (
    start > 0 &&
    start < text.length &&
    isLowSurrogate(text.charCodeAt(start)) &&
    isHighSurrogate(text.charCodeAt(start - 1))
  ) {
    start -= 1;
  }
  return start;
}

function safeOffset(text: string, offset: number): number {
  let value = Math.min(text.length, Math.max(0, Math.trunc(offset)));
  if (
    value > 0 &&
    value < text.length &&
    isLowSurrogate(text.charCodeAt(value)) &&
    isHighSurrogate(text.charCodeAt(value - 1))
  ) {
    value += 1;
  }
  return value;
}

function maxChars(requested: number | undefined, full: boolean): number {
  if (requested === undefined) return full ? HARD_MAX_CHARS : DEFAULT_MAX_CHARS;
  if (!Number.isFinite(requested) || requested < 1) return -1;
  return Math.min(Math.trunc(requested), HARD_MAX_CHARS);
}

function fitsBytes(text: string, max: number): number {
  if (utf8Bytes(text) <= max) return text.length;
  let low = 0;
  let high = Math.min(text.length, max);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (utf8Bytes(truncateCodeUnits(text, mid)) <= max) low = mid;
    else high = mid - 1;
  }
  return truncateCodeUnits(text, low).length;
}

export function readPage<T extends object>(
  content: string,
  sections: ReadonlyArray<Section>,
  params: PageParams,
  metadata: T,
): T & PageData {
  const offset = Math.min(content.length, Math.max(0, Math.trunc(params.offset ?? 0)));
  const selected =
    params.section === undefined ? undefined : resolveSection(sections, params.section);
  const target = selected !== undefined ? content.slice(selected.start, selected.end) : content;
  const startOffset = safeOffset(target, offset);
  const isFull = params.full === true;
  const fullPageBytes = utf8Bytes(content) > DEFAULT_PREVIEW_THRESHOLD_BYTES;
  const usePreview =
    fullPageBytes &&
    selected === undefined &&
    startOffset === 0 &&
    !isFull &&
    params.max_chars === undefined;
  const capChars = usePreview
    ? Math.min(maxChars(params.max_chars, isFull), DEFAULT_MAX_CHARS)
    : maxChars(params.max_chars, isFull);
  const remaining = target.slice(startOffset);
  const alignSize = (size: number): number => {
    const clamped = Math.max(0, Math.min(remaining.length, Math.trunc(size)));
    if (
      clamped > 0 &&
      clamped < remaining.length &&
      isHighSurrogate(remaining.charCodeAt(clamped - 1)) &&
      isLowSurrogate(remaining.charCodeAt(clamped))
    ) {
      const aligned = clamped + 1;
      return utf8Bytes(truncateCodeUnits(remaining, aligned)) <= MAX_PAGE_UTF8_BYTES
        ? aligned
        : clamped - 1;
    }
    return clamped;
  };
  let length = alignSize(Math.min(fitsBytes(remaining, MAX_PAGE_UTF8_BYTES), capChars));
  const result = (size: number) => {
    const text = truncateCodeUnits(remaining, alignSize(size));
    return {
      ...metadata,
      ...directory(sections, PREVIEW_TOC_BYTES),
      offset: startOffset,
      selected_section:
        selected === undefined
          ? null
          : { ...selected, heading: truncateCodeUnits(selected.heading, PREVIEW_HEADING_CHARS) },
      section_chars: target.length,
      total_chars: content.length,
      text,
      returned_chars: text.length,
      truncated: startOffset + text.length < target.length,
      next_offset: startOffset + text.length < target.length ? startOffset + text.length : null,
      preview: usePreview,
    };
  };
  const first = result(length);
  if (jsonByteLength(first) <= MAX_TOOL_PAYLOAD_BYTES) return first;
  let low = 0;
  let high = length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (jsonByteLength(result(mid)) <= MAX_TOOL_PAYLOAD_BYTES) low = mid;
    else high = mid - 1;
  }
  return result(low);
}
