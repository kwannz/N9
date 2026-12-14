// 职责：以轻量线性扫描收集 Markdown 渲染后的锚点片段（标题 slug、HTML id 与脚注 id）。
// 边界：只模拟 collectFragments(wordsHast(...)) 的 id 语义；不构建 HAST，也不解析完整 Markdown 语法树。
// 不变量：片段顺序、原始 id 的 user-content- 前缀与 taken 去重必须与 wordsHast 后的结果一致；围栏/注释/缩进代码内不产生片段。
import { decodeHTML, decodeHTMLAttribute } from "entities";

import {
  githubHeadingSlug,
  normalizeMarkdownFragmentId,
} from "~/components/chat/markdownFragments";
import {
  isBlankLine,
  isFenceClose,
  parseFenceOpen,
  type FenceMarker,
} from "@t4tools/shared/markdownFenceHelpers";

export interface MarkdownFragment {
  readonly id: string;
  readonly slug: string | null;
}

export interface MarkdownFragmentScanOptions {
  readonly math?: boolean;
  readonly footnotes?: "omit" | "omit-seeded" | "only";
}

type ScanEvent =
  | {
      readonly kind: "heading";
      readonly template: string;
      readonly children: ReadonlyArray<ScanEvent>;
    }
  | {
      readonly kind: "fixedHeading";
      readonly actualId: string;
      readonly template: string;
      readonly children: ReadonlyArray<ScanEvent>;
    }
  | { readonly kind: "fixed"; readonly actualId: string; readonly slug: string | null }
  | { readonly kind: "ref"; readonly label: string };

type OutputEvent =
  | { readonly kind: "heading"; readonly slug: string }
  | { readonly kind: "fixed"; readonly actualId: string; readonly slug: string | null };

interface BlockRecord {
  readonly events: ReadonlyArray<OutputEvent>;
  readonly seedCandidate: boolean;
}

interface ScannedBlockRecord {
  readonly events: ReadonlyArray<ScanEvent>;
  readonly seedCandidate: boolean;
}

interface InlineScanResult {
  readonly text: string;
  readonly events: ReadonlyArray<ScanEvent>;
}

interface FootnoteDefinition {
  readonly label: string;
  readonly content: string;
}

interface FootnoteResolution {
  readonly bodyBlocks: ReadonlyArray<BlockRecord>;
  readonly sectionEvents: ReadonlyArray<OutputEvent>;
  readonly hasSection: boolean;
}

const USER_CONTENT_PREFIX = "user-content-";
const HEADING_TAG = /^h([1-6])$/i;
const ATX_HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?)|[ \t]*)$/;
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const THEMATIC_BREAK = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const FOOTNOTE_DEFINITION = /^ {0,3}\[\^((?:[^ \t\r\n\\[\]]|\\[^\r\n])+)\]:/;
const BLOCKQUOTE_PREFIX = /^(?: {0,3}> ?)+/;
const LIST_PREFIX = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/;
const URI_AUTOLINK = /^<[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\x00-\x20\x7f<>]*>/;
const EMAIL_AUTOLINK =
  /^<[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*>/;
const INLINE_HTML_TAG =
  /^<(?:[A-Za-z][A-Za-z0-9-]*(?:[ \t\r\n]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t\r\n]*=[ \t\r\n]*(?:[^ \t\r\n"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t\r\n]*\/?>|\/[A-Za-z][A-Za-z0-9-]*[ \t\r\n]*>)/;
const HTML_DECLARATION = /^<![^>]*>/;
const HTML_PROCESSING = /^<\?[\s\S]*?\?>/;
const HTML_CDATA = /^<!\[CDATA\[[\s\S]*?\]\]>/;
const ATTRIBUTE =
  /([^\t\n\f\r "'>/=]+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r "'<>`]+)))?/g;
const ESCAPABLE = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;
const EVENT_SPECIAL_CHAR = /[[\\`$<!]/g;

function footnoteKey(label: string): string {
  return label
    .replace(/[\t\n\r ]+/g, " ")
    .replace(/^ | $/g, "")
    .toLowerCase()
    .toUpperCase();
}

function stripContainers(line: string): string {
  let content = line;
  for (let depth = 0; depth < 16; depth += 1) {
    const withoutQuote = content.replace(BLOCKQUOTE_PREFIX, "");
    if (withoutQuote !== content) {
      content = withoutQuote;
      continue;
    }
    const withoutList = content.replace(LIST_PREFIX, "");
    if (withoutList !== content) {
      content = withoutList;
      continue;
    }
    break;
  }
  return content;
}

function isPlainBlockLine(first: string | undefined): boolean {
  if (first === undefined) return false;
  if (
    first === ">" ||
    first === " " ||
    first === "\t" ||
    first === "-" ||
    first === "*" ||
    first === "+"
  ) {
    return false;
  }
  const code = first.charCodeAt(0);
  return code < 48 || code > 57;
}

function indentationWidth(whitespace: string): number {
  let width = 0;
  for (const ch of whitespace) width += ch === "\t" ? 4 - (width % 4) : 1;
  return width;
}

function removeIndentation(content: string, width: number): string {
  let removed = 0;
  let index = 0;
  while (index < content.length && removed < width) {
    const ch = content[index]!;
    if (ch === " ") {
      removed += 1;
      index += 1;
    } else if (ch === "\t") {
      const next = removed + (4 - (removed % 4));
      if (next > width) break;
      removed = next;
      index += 1;
    } else {
      break;
    }
  }
  return content.slice(index);
}

function stripBlockLine(
  line: string,
  listIndent: number | null,
): { readonly content: string; readonly listIndent: number | null } {
  const first = line[0];
  if (
    listIndent === null &&
    first !== undefined &&
    first !== ">" &&
    first !== " " &&
    first !== "\t" &&
    first !== "-" &&
    first !== "*" &&
    first !== "+" &&
    (first < "0" || first > "9")
  ) {
    return { content: line, listIndent: null };
  }
  let content = line;
  let activeList = listIndent;
  content = content.replace(BLOCKQUOTE_PREFIX, "");
  if (activeList !== null && !isBlankLine(content)) {
    const leading = /^[ \t]*/.exec(content)?.[0] ?? "";
    if (indentationWidth(leading) < activeList) activeList = null;
    else content = removeIndentation(content, activeList);
  }
  for (let depth = 0; depth < 8; depth += 1) {
    const quote = content.replace(BLOCKQUOTE_PREFIX, "");
    if (quote !== content) {
      content = quote;
      continue;
    }
    const list = /^( {0,3})((?:[-*+]|\d{1,9}[.)]))([ \t]+|$)/.exec(content);
    if (list === null) break;
    const markerLength = list[0].length;
    content = content.slice(markerLength);
    activeList = content.trim() === "" ? null : (activeList ?? 0) + markerLength;
  }
  return { content, listIndent: activeList };
}

function stripHtmlComments(line: string, state: { inComment: boolean }): string {
  let kept = "";
  let cursor = 0;
  if (state.inComment) {
    const end = line.indexOf("-->", cursor);
    if (end === -1) return "";
    state.inComment = false;
    cursor = end + 3;
  }
  while (cursor < line.length) {
    if (line.startsWith("<!--", cursor)) {
      const end = line.indexOf("-->", cursor + 4);
      if (end === -1) {
        state.inComment = true;
        return kept;
      }
      cursor = end + 3;
      continue;
    }
    if (line[cursor] === "`") {
      const code = codeSpanEnd(line, cursor);
      if (code !== null) {
        kept += line.slice(cursor, code.end);
        cursor = code.end;
        continue;
      }
    }
    if (line[cursor] === "\\") {
      kept += line.slice(cursor, cursor + 2);
      cursor += 2;
      continue;
    }
    kept += line[cursor]!;
    cursor += 1;
  }
  return kept;
}

function decodeEntityAt(source: string, index: number): { value: string; length: number } | null {
  const match = /^&(?:#\d+|#x[0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]+);/.exec(source.slice(index));
  if (match === null) return null;
  return { value: decodeHTML(match[0]), length: match[0].length };
}

function parseAttributes(tag: string): Map<string, string | true> {
  const attributes = new Map<string, string | true>();
  const body = tag.replace(/^<\/?[A-Za-z][A-Za-z0-9-]*/, "").replace(/\/?>$/, "");
  for (const match of body.matchAll(ATTRIBUTE)) {
    const name = match[1]!.toLowerCase();
    const raw = match[2] ?? match[3] ?? match[4];
    attributes.set(name, raw === undefined ? true : decodeHTMLAttribute(raw));
  }
  return attributes;
}

function codeSpanEnd(source: string, start: number): { end: number; content: string } | null {
  let run = 1;
  while (source[start + run] === "`") run += 1;
  let cursor = start + run;
  while (cursor < source.length) {
    const next = source.indexOf("`", cursor);
    if (next === -1) return null;
    let closeRun = 1;
    while (source[next + closeRun] === "`") closeRun += 1;
    if (closeRun === run) {
      let content = source.slice(start + run, next).replace(/\r\n?|\n/g, " ");
      if (content.startsWith(" ") && content.endsWith(" ") && /[^ ]/.test(content)) {
        content = content.slice(1, -1);
      }
      return { end: next + closeRun, content };
    }
    cursor = next + closeRun;
  }
  return null;
}

function rawHeadingInnerEnd(source: string, start: number, tag: string): number {
  const closePattern = new RegExp(`</${tag}[ \\t\\r\\n]*>`, "i");
  const rest = source.slice(start);
  const match = closePattern.exec(rest);
  return match === null ? -1 : start + match.index;
}

function mathSpanEnd(source: string, start: number, math: boolean): number {
  if (!math) return -1;
  const next = source[start + 1];
  if (next === "(" || next === "[") {
    if (source[start] !== "\\") return -1;
    const closer = next === "(" ? "\\)" : "\\]";
    const end = source.indexOf(closer, start + 2);
    return end === -1 ? -1 : end + 2;
  }
  if (source[start] !== "$") return -1;
  let run = 1;
  while (source[start + run] === "$") run += 1;
  const afterOpen = source[start + run];
  if (afterOpen === undefined || afterOpen === "\n" || afterOpen === "\r") return -1;
  if (run === 1 && (afterOpen === " " || afterOpen === "\t")) return -1;
  let cursor = start + run;
  while (cursor < source.length) {
    const nextDollar = source.indexOf("$", cursor);
    if (nextDollar === -1) return -1;
    let closeRun = 1;
    while (source[nextDollar + closeRun] === "$") closeRun += 1;
    if (closeRun === run) {
      const beforeClose = source[nextDollar - 1];
      if (beforeClose !== "\n" && beforeClose !== "\r" && beforeClose !== " ") {
        return nextDollar + closeRun;
      }
    }
    cursor = nextDollar + closeRun;
  }
  return -1;
}

function mathPlainText(tex: string): string {
  const cleaned = tex
    .replace(/\\(?:text|mathrm|mathbf|mathit|operatorname)\{([^{}]*)\}/g, "$1")
    .replace(/\\[A-Za-z]+/g, "")
    .replace(/[{}]/g, "");
  let result = "";
  for (const ch of cleaned) {
    const code = ch.charCodeAt(0);
    if (code >= 65 && code <= 90) result += String.fromCodePoint(0x1d434 + code - 65);
    else if (code >= 97 && code <= 122) {
      result += String.fromCodePoint(code === 104 ? 0x210e : 0x1d44e + code - 97);
    } else if (ch === "_" || ch === "^") continue;
    else result += ch;
  }
  return result;
}

function findLinkEnd(source: string, openBracket: number): { label: string; end: number } | null {
  let depth = 0;
  let index = openBracket;
  while (index < source.length) {
    const ch = source[index];
    if (ch === "\\") {
      index += 2;
      continue;
    }
    if (ch === "`") {
      const code = codeSpanEnd(source, index);
      if (code !== null) {
        index = code.end;
        continue;
      }
      index += 1;
      continue;
    }
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        const label = source.slice(openBracket + 1, index);
        const after = index + 1;
        if (source[after] === "(") {
          let parens = 0;
          let cursor = after + 1;
          while (cursor < source.length) {
            const c = source[cursor];
            if (c === "\\") {
              cursor += 2;
              continue;
            }
            if (c === "(") parens += 1;
            else if (c === ")") {
              if (parens === 0) return { label, end: cursor + 1 };
              parens -= 1;
            } else if (c === "\n" || c === "\r") {
              break;
            }
            cursor += 1;
          }
          return null;
        }
        if (source[after] === "[") {
          const close = source.indexOf("]", after + 1);
          if (close !== -1) return { label, end: close + 1 };
        }
        return null;
      }
    }
    index += 1;
  }
  return null;
}

function findFootnoteLabelEnd(source: string, start: number): number {
  let cursor = start;
  while (cursor < source.length) {
    const ch = source[cursor]!;
    if (ch === "\\") {
      const next = source[cursor + 1];
      if (next === undefined || next === "\n" || next === "\r") break;
      cursor += 2;
      continue;
    }
    if (ch === "]" || ch === "[" || /[ \t\n\r]/.test(ch)) break;
    cursor += 1;
  }
  if (cursor > start && source[cursor] === "]") return cursor;
  return -1;
}

function scanInline(
  source: string,
  options: { readonly math: boolean },
  depth = 0,
  collectText = true,
): InlineScanResult {
  if (depth > 8) return { text: source, events: [] };
  let text = "";
  const events: ScanEvent[] = [];
  const append = (value: string) => {
    if (collectText) text += value;
  };
  let index = 0;
  while (index < source.length) {
    const ch = source[index]!;
    if (ch === "\\") {
      const next = source[index + 1];
      if (options.math && (next === "(" || next === "[")) {
        const end = mathSpanEnd(source, index, true);
        if (end !== -1) {
          append(mathPlainText(source.slice(index + 2, end - 2)));
          index = end;
          continue;
        }
      }
      if (next !== undefined && ESCAPABLE.test(next)) {
        append(next);
        index += 2;
        continue;
      }
      append(ch);
      index += 1;
      continue;
    }
    if (ch === "`") {
      const code = codeSpanEnd(source, index);
      if (code !== null) {
        append(code.content);
        index = code.end;
        continue;
      }
      let run = 1;
      while (source[index + run] === "`") run += 1;
      append(source.slice(index, index + run));
      index += run;
      continue;
    }
    if (options.math && ch === "$") {
      let run = 1;
      while (source[index + run] === "$") run += 1;
      const end = mathSpanEnd(source, index, true);
      if (end !== -1) {
        append(mathPlainText(source.slice(index + run, end - run)));
        index = end;
        continue;
      }
      append(source.slice(index, index + run));
      index += run;
      continue;
    }
    if (ch === "<") {
      const autolink =
        URI_AUTOLINK.exec(source.slice(index)) ?? EMAIL_AUTOLINK.exec(source.slice(index));
      if (autolink !== null) {
        append(autolink[0].slice(1, -1));
        index += autolink[0].length;
        continue;
      }
      if (source.startsWith("<!--", index)) {
        const close = source.indexOf("-->", index + 4);
        if (close !== -1) {
          index = close + 3;
          continue;
        }
      }
      const declaration =
        HTML_CDATA.exec(source.slice(index)) ??
        HTML_PROCESSING.exec(source.slice(index)) ??
        HTML_DECLARATION.exec(source.slice(index));
      if (declaration !== null) {
        index += declaration[0].length;
        continue;
      }
      const tagMatch = INLINE_HTML_TAG.exec(source.slice(index));
      if (tagMatch !== null) {
        const tag = tagMatch[0];
        const closing = tag.startsWith("</");
        const selfClosing = tag.endsWith("/>");
        if (!closing) {
          const name = /^<([A-Za-z][A-Za-z0-9-]*)/.exec(tag)?.[1] ?? "";
          const attributes = parseAttributes(tag);
          const idValue = attributes.get("id");
          const authoredId = typeof idValue === "string" ? idValue : null;
          const headingMatch = HEADING_TAG.exec(name);
          if (headingMatch !== null && !selfClosing) {
            const closeStart = rawHeadingInnerEnd(source, index + tag.length, name);
            const innerEnd = closeStart === -1 ? source.length : closeStart;
            const innerSource = source.slice(index + tag.length, innerEnd);
            const inner = scanInline(innerSource, options, depth + 1, true);
            const children = inner.events;
            if (authoredId !== null) {
              events.push({
                kind: "fixedHeading",
                actualId: `${USER_CONTENT_PREFIX}${authoredId}`,
                template: inner.text,
                children,
              });
            } else {
              events.push({ kind: "heading", template: inner.text, children });
            }
            const closeEnd =
              closeStart === -1
                ? source.length
                : closeStart +
                  (new RegExp(`^</${name}[ \\t\\r\\n]*>`, "i").exec(source.slice(closeStart))?.[0]
                    .length ?? 0);
            index = closeEnd;
            continue;
          }
          if (authoredId !== null) {
            events.push({
              kind: "fixed",
              actualId: `${USER_CONTENT_PREFIX}${authoredId}`,
              slug: null,
            });
          }
        }
        index += tag.length;
        continue;
      }
    }
    if (ch === "!" && source[index + 1] === "[") {
      const link = findLinkEnd(source, index + 1);
      if (link !== null) {
        index = link.end;
        continue;
      }
    }
    if (ch === "[") {
      if (source[index + 1] === "^") {
        const labelEnd = findFootnoteLabelEnd(source, index + 2);
        if (labelEnd !== -1) {
          events.push({ kind: "ref", label: source.slice(index + 2, labelEnd) });
          if (collectText) text += "\uE000";
          index = labelEnd + 1;
          continue;
        }
      }
      const link = findLinkEnd(source, index);
      if (link !== null) {
        const inner = scanInline(link.label, options, depth + 1, collectText);
        append(inner.text);
        events.push(...inner.events);
        index = link.end;
        continue;
      }
      append(ch);
      index += 1;
      continue;
    }
    if (ch === "*" || ch === "~") {
      index += 1;
      continue;
    }
    if (ch === "_") {
      let run = 1;
      while (source[index + run] === "_") run += 1;
      if (!collectText) {
        index += run;
        continue;
      }
      const before = source[index - 1];
      const after = source[index + run];
      const whitespace = (value: string | undefined) => value === undefined || /\s/u.test(value);
      const punctuation = (value: string | undefined) =>
        value !== undefined && /[\p{P}\p{S}]/u.test(value);
      const leftFlanking =
        !whitespace(after) && (!punctuation(after) || whitespace(before) || punctuation(before));
      const rightFlanking =
        !whitespace(before) && (!punctuation(before) || whitespace(after) || punctuation(after));
      const canOpen = leftFlanking && (!rightFlanking || punctuation(before));
      if (!canOpen) {
        text += source.slice(index, index + run);
        index += run;
        continue;
      }
      let close = -1;
      let cursor = index + run;
      while (cursor < source.length) {
        if (source[cursor] === "\\") {
          cursor += 2;
          continue;
        }
        if (source[cursor] === "`") {
          const code = codeSpanEnd(source, cursor);
          cursor = code === null ? cursor + 1 : code.end;
          continue;
        }
        if (source[cursor] === "_") {
          let closeRun = 1;
          while (source[cursor + closeRun] === "_") closeRun += 1;
          if (closeRun === run) {
            const closeBefore = source[cursor - 1];
            const closeAfter = source[cursor + closeRun];
            const closeLeft =
              !whitespace(closeAfter) &&
              (!punctuation(closeAfter) || whitespace(closeBefore) || punctuation(closeBefore));
            const closeRight =
              !whitespace(closeBefore) &&
              (!punctuation(closeBefore) || whitespace(closeAfter) || punctuation(closeAfter));
            if (closeRight && (!closeLeft || punctuation(closeAfter))) {
              close = cursor;
              break;
            }
          }
          cursor += closeRun;
          continue;
        }
        cursor += 1;
      }
      if (close !== -1) {
        const inner = scanInline(source.slice(index + run, close), options, depth + 1, collectText);
        append(inner.text);
        events.push(...inner.events);
        index = close + run;
        continue;
      }
      append(source.slice(index, index + run));
      index += run;
      continue;
    }
    if (ch === "&") {
      if (collectText) {
        const entity = decodeEntityAt(source, index);
        if (entity !== null) {
          append(entity.value);
          index += entity.length;
          continue;
        }
      }
    }
    if (ch === "\r") {
      if (source[index + 1] === "\n") index += 1;
      append("\n");
      index += 1;
      continue;
    }
    if (collectText) {
      text += ch;
      index += 1;
    } else {
      EVENT_SPECIAL_CHAR.lastIndex = index + 1;
      const next = EVENT_SPECIAL_CHAR.exec(source);
      if (next === null) break;
      index = next.index;
    }
  }
  return { text, events };
}

function scanBlocks(
  source: string,
  options: { readonly math: boolean },
): {
  readonly blocks: ScannedBlockRecord[];
  readonly definitions: Map<string, FootnoteDefinition>;
} {
  const lines = source.split(/\r\n?|\n/);
  const containsComments = source.includes("<!--");
  const blocks: ScannedBlockRecord[] = [];
  const definitions = new Map<string, FootnoteDefinition>();
  let fence: FenceMarker | null = null;
  const commentState = { inComment: false };
  let paragraphLines: string[] = [];
  let inIndentedCode = false;
  let listIndent: number | null = null;
  let currentDefinition:
    | {
        readonly label: string;
        readonly lines: string[];
      }
    | undefined;

  const pushParagraph = () => {
    if (paragraphLines.length === 0) return;
    let needsScan = false;
    for (const line of paragraphLines) {
      if (line.includes("<") || line.includes("[^")) {
        needsScan = true;
        break;
      }
    }
    if (!needsScan) {
      blocks.push({ events: [], seedCandidate: false });
      paragraphLines = [];
      return;
    }
    const paragraph = paragraphLines.join("\n");
    const inline = scanInline(paragraph, options, 0, false);
    const seedCandidate =
      inline.events.length > 0 && inline.events.every((event) => event.kind === "ref");
    blocks.push({ events: inline.events, seedCandidate });
    paragraphLines = [];
  };

  const pushHeading = (content: string) => {
    const inline = scanInline(content, options);
    blocks.push({
      events: [{ kind: "heading", template: inline.text, children: inline.events }],
      seedCandidate: false,
    });
  };

  const finishDefinition = () => {
    if (currentDefinition === undefined) return;
    const key = footnoteKey(currentDefinition.label);
    if (!definitions.has(key)) {
      definitions.set(key, {
        label: currentDefinition.label,
        content: currentDefinition.lines.join("\n"),
      });
    }
    currentDefinition = undefined;
  };

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const rawLine = lines[lineIndex]!;
    if (fence !== null) {
      const stripped = stripBlockLine(rawLine, listIndent);
      listIndent = stripped.listIndent;
      if (isFenceClose(stripped.content, fence)) fence = null;
      continue;
    }
    if (inIndentedCode) {
      const stripped = stripBlockLine(rawLine, listIndent);
      listIndent = stripped.listIndent;
      if (isBlankLine(rawLine) || /^(?: {4}|\t)/.test(stripped.content)) continue;
      inIndentedCode = false;
    }
    if (currentDefinition !== undefined) {
      const isNewDefinition =
        FOOTNOTE_DEFINITION.test(rawLine) && !/^(?: {4}|\t)/.test(stripContainers(rawLine));
      if (isNewDefinition) {
        finishDefinition();
      } else if (isBlankLine(rawLine)) {
        let next = lineIndex + 1;
        while (next < lines.length && isBlankLine(lines[next]!)) next += 1;
        const nextLine = lines[next];
        if (nextLine !== undefined && /^(?: {4}|\t)/.test(nextLine)) {
          currentDefinition.lines.push("");
          continue;
        }
        finishDefinition();
        pushParagraph();
        continue;
      } else if (/^(?: {4}|\t)/.test(rawLine)) {
        currentDefinition.lines.push(rawLine.replace(/^(?: {4}|\t)/, ""));
        continue;
      } else {
        finishDefinition();
      }
    }
    const line = containsComments ? stripHtmlComments(rawLine, commentState) : rawLine;
    if (commentState.inComment && line === "") continue;
    if (line === "" && rawLine.length > 0) {
      listIndent = null;
      continue;
    }
    if (line.length === 0) {
      pushParagraph();
      continue;
    }
    let content = line;
    if (listIndent !== null || !isPlainBlockLine(line[0])) {
      const stripped = stripBlockLine(line, listIndent);
      listIndent = stripped.listIndent;
      content = stripped.content;
    }
    if (
      content.length === 0 ||
      ((content[0] === " " || content[0] === "\t") && isBlankLine(content))
    ) {
      pushParagraph();
      continue;
    }
    let leadIndex = 0;
    while (leadIndex < 3 && content[leadIndex] === " ") leadIndex += 1;
    const lead = content[leadIndex];
    const fenceOpen = lead === "`" || lead === "~" ? parseFenceOpen(content) : null;
    if (fenceOpen !== null) {
      pushParagraph();
      fence = fenceOpen;
      continue;
    }
    const firstContent = content[0];
    if ((firstContent === " " || firstContent === "\t") && /^(?: {4}|\t)/.test(content)) {
      pushParagraph();
      inIndentedCode = true;
      continue;
    }
    const definitionMatch =
      lead === "[" && content[leadIndex + 1] === "^" ? FOOTNOTE_DEFINITION.exec(content) : null;
    if (definitionMatch !== null) {
      pushParagraph();
      currentDefinition = {
        label: definitionMatch[1]!,
        lines: [content.slice(definitionMatch[0].length).replace(/^[ \t]/, "")],
      };
      continue;
    }
    if (
      (lead === "=" || lead === "-") &&
      paragraphLines.length > 0 &&
      SETEXT_UNDERLINE.test(content)
    ) {
      const headingLines = paragraphLines;
      paragraphLines = [];
      pushHeading(headingLines.join("\n"));
      continue;
    }
    if ((lead === "-" || lead === "*" || lead === "_") && THEMATIC_BREAK.test(content)) {
      pushParagraph();
      continue;
    }
    const headingMatch = lead === "#" ? ATX_HEADING.exec(content) : null;
    if (headingMatch !== null) {
      pushParagraph();
      let headingText = headingMatch[2] ?? "";
      headingText = headingText.replace(/[ \t]+#+[ \t]*$/, "").trim();
      pushHeading(headingText);
      continue;
    }
    paragraphLines.push(content);
  }
  finishDefinition();
  pushParagraph();
  return { blocks, definitions };
}

function resolveFootnotes(
  blocks: ReadonlyArray<ScannedBlockRecord>,
  definitions: ReadonlyMap<string, FootnoteDefinition>,
  options: MarkdownFragmentScanOptions,
): FootnoteResolution {
  const numberByKey = new Map<string, number>();
  const occurrences = new Map<number, number>();
  const orderedDefinitions: FootnoteDefinition[] = [];
  const resolveRef = (
    label: string,
  ): { readonly event: OutputEvent | null; readonly display: string } => {
    const key = footnoteKey(label);
    const definition = definitions.get(key);
    if (definition === undefined) return { event: null, display: `[^${label}]` };
    let number = numberByKey.get(key);
    if (number === undefined) {
      number = orderedDefinitions.length + 1;
      numberByKey.set(key, number);
      orderedDefinitions.push(definition);
    }
    const occurrence = (occurrences.get(number) ?? 0) + 1;
    occurrences.set(number, occurrence);
    return {
      event: {
        kind: "fixed",
        actualId: `${USER_CONTENT_PREFIX}${USER_CONTENT_PREFIX}fnref-${number}${
          occurrence > 1 ? `-${occurrence}` : ""
        }`,
        slug: null,
      },
      display: String(number),
    };
  };

  const resolveEvents = (
    events: ReadonlyArray<ScanEvent>,
  ): { readonly resolved: OutputEvent[]; readonly displays: string[] } => {
    const resolved: OutputEvent[] = [];
    const displays: string[] = [];
    for (const event of events) {
      if (event.kind === "ref") {
        const outcome = resolveRef(event.label);
        displays.push(outcome.display);
        if (outcome.event !== null) resolved.push(outcome.event);
        continue;
      }
      if (event.kind === "fixed") {
        resolved.push(event);
        continue;
      }
      const children = resolveEvents(event.children);
      displays.push(...children.displays);
      let placeholder = 0;
      const text = event.template.replace(/\uE000/g, () => children.displays[placeholder++] ?? "");
      const slug = githubHeadingSlug(text);
      if (event.kind === "heading") {
        if (slug !== "") resolved.push({ kind: "heading", slug });
        resolved.push(...children.resolved);
      } else {
        const normalized = normalizeMarkdownFragmentId(event.actualId);
        const derived =
          slug !== "" &&
          (normalized === slug ||
            (normalized.startsWith(`${slug}-`) && /^\d+$/.test(normalized.slice(slug.length + 1))));
        resolved.push({
          kind: "fixed",
          actualId: event.actualId,
          slug: derived ? slug : null,
        });
        resolved.push(...children.resolved);
      }
    }
    return { resolved, displays };
  };

  const omitSeed = options.footnotes === "omit-seeded";
  let droppedSeed = false;
  const bodyBlocks: BlockRecord[] = [];
  for (const block of blocks) {
    const result = resolveEvents(block.events);
    if (omitSeed && !droppedSeed && block.seedCandidate) {
      droppedSeed = true;
      continue;
    }
    bodyBlocks.push({ events: result.resolved, seedCandidate: block.seedCandidate });
  }

  const footnotesMode = options.footnotes;
  if (
    footnotesMode === "omit" ||
    footnotesMode === "omit-seeded" ||
    orderedDefinitions.length === 0
  ) {
    return { bodyBlocks, sectionEvents: [], hasSection: false };
  }
  const sectionEvents: OutputEvent[] = [
    {
      kind: "fixed",
      actualId: `${USER_CONTENT_PREFIX}footnote-label`,
      slug: null,
    },
  ];
  for (let index = 0; index < orderedDefinitions.length; index += 1) {
    const number = index + 1;
    const definition = orderedDefinitions[index]!;
    sectionEvents.push({
      kind: "fixed",
      actualId: `${USER_CONTENT_PREFIX}${USER_CONTENT_PREFIX}fn-${number}`,
      slug: null,
    });
    const scanned = scanBlocks(definition.content, { math: options.math === true });
    for (const block of scanned.blocks) {
      sectionEvents.push(...resolveEvents(block.events).resolved);
    }
  }
  return { bodyBlocks, sectionEvents, hasSection: true };
}

/**
 * Collects rendered fragment ids in the same order and shape as
 * `collectFragments(wordsHast(markdown, options))`.
 */
export function collectMarkdownFragments(
  markdown: string,
  options: MarkdownFragmentScanOptions = {},
): readonly MarkdownFragment[] {
  const scanned = scanBlocks(markdown, { math: options.math === true });
  const resolution = resolveFootnotes(scanned.blocks, scanned.definitions, options);
  const footnotesMode = options.footnotes;
  const events: OutputEvent[] = [];
  if (footnotesMode !== "only") {
    for (const block of resolution.bodyBlocks) events.push(...block.events);
  }
  if (footnotesMode !== "omit" && footnotesMode !== "omit-seeded") {
    events.push(...resolution.sectionEvents);
  }
  const taken = new Set<string>();
  for (const event of events) {
    if (event.kind === "fixed") taken.add(event.actualId);
  }
  const nextSuffix = new Map<string, number>();
  const fragments: MarkdownFragment[] = [];
  for (const event of events) {
    if (event.kind === "fixed") {
      fragments.push({
        id: normalizeMarkdownFragmentId(event.actualId),
        slug: event.slug,
      });
      continue;
    }
    if (event.kind !== "heading") continue;
    let count = nextSuffix.get(event.slug) ?? 0;
    let actualId = `${USER_CONTENT_PREFIX}${event.slug}`;
    while (taken.has(actualId)) {
      count += 1;
      actualId = `${USER_CONTENT_PREFIX}${event.slug}-${count}`;
    }
    nextSuffix.set(event.slug, count);
    taken.add(actualId);
    fragments.push({
      id: normalizeMarkdownFragmentId(actualId),
      slug: event.slug,
    });
  }
  return fragments;
}
