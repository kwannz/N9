// 职责：找出草稿里独立出现且不在 Markdown 代码中的 `ultracode:` 关键词，并支持移除。
// 边界：纯字符串与文本段处理，不读设置、不依赖编辑器；网页、两个移动端与服务端共用同一判定。
// 不变量：反引号内联代码与围栏代码块里的关键词永不返回；只有完整 token `ultracode:` 才算，
//           紧邻字母、数字或下划线的同词不算；返回的偏移始终指向原始文本。

export interface UltracodeKeywordRange {
  readonly start: number;
  readonly end: number;
}

/** 一段文本及其是否位于代码中；网页把 Tiptap 的文本节点按代码标记切成这些段。 */
export interface UltracodeTextRun {
  readonly text: string;
  readonly code: boolean;
}

const KEYWORD = /ultracode:/giu;
const WORD_CHARACTER = /[\p{L}\p{N}_]/u;
const KEYWORD_SOURCE = "ultracode:";

const isWordCharacter = (value: string | undefined): boolean =>
  value !== undefined && WORD_CHARACTER.test(value);

/** 关键词前一个字符是文本边界（空白、标点或开头）时才算独立 token。 */
export function isUltracodeKeywordBoundary(text: string, start: number): boolean {
  return start === 0 || !isWordCharacter(text[start - 1]);
}

/** 用空格替换内联代码，保持长度，让偏移与原文一一对应。 */
function maskInlineCode(line: string): string {
  if (!line.includes("`")) return line;
  const characters = line.split("");
  let index = 0;
  while (index < line.length) {
    if (line[index] !== "`") {
      index += 1;
      continue;
    }
    let run = 1;
    while (line[index + run] === "`") run += 1;
    const close = line.indexOf("`".repeat(run), index + run);
    if (close === -1) {
      index += run;
      continue;
    }
    for (let cursor = index; cursor < close + run; cursor += 1) characters[cursor] = " ";
    index = close + run;
  }
  return characters.join("");
}

/** 与 permission.ts 相同的围栏规则：未闭合的围栏一直延伸到文本结尾。 */
function maskMarkdownCode(text: string): string {
  const lines = text.split("\n");
  const masked: string[] = [];
  let fence: string | undefined;
  for (const line of lines) {
    const match = /^\s*(`{3,}|~{3,})/u.exec(line);
    if (fence === undefined) {
      if (match !== null) {
        fence = (match[1]?.[0] === "~" ? "~" : "`").repeat(match[1]?.length ?? 3);
        masked.push(" ".repeat(line.length));
        continue;
      }
      masked.push(maskInlineCode(line));
      continue;
    }
    const rest = match === null ? line : line.slice(match[0].length);
    if (
      match !== null &&
      match[1]?.[0] === fence[0] &&
      (match[1]?.length ?? 0) >= fence.length &&
      rest.trim() === ""
    ) {
      fence = undefined;
    }
    masked.push(" ".repeat(line.length));
  }
  return masked.join("\n");
}

/** 把代码段替换为等长空格；`enabled` 让调用方只遮住代码段。 */
function maskRuns(runs: ReadonlyArray<UltracodeTextRun>): string {
  return runs.map((run) => (run.code ? " ".repeat(run.text.length) : run.text)).join("");
}

function findRanges(text: string, masked: string): ReadonlyArray<UltracodeKeywordRange> {
  if (!text.toLowerCase().includes(KEYWORD_SOURCE)) return [];
  const ranges: UltracodeKeywordRange[] = [];
  for (const match of text.matchAll(KEYWORD)) {
    const start = match.index;
    if (start === undefined || !isUltracodeKeywordBoundary(text, start)) continue;
    const end = start + match[0].length;
    let inCode = false;
    for (let cursor = start; cursor < end; cursor += 1) {
      if (masked[cursor] !== text[cursor]) {
        inCode = true;
        break;
      }
    }
    if (!inCode) ranges.push({ start, end });
  }
  return ranges;
}

/**
 * 草稿里的关键词范围：Markdown 文本按反引号与围栏规则遮住代码后再找。
 * 网页的富文本直接传入口径一致的文本段，避免把已标记的代码重新当 Markdown 解析。
 */
export function ultracodeKeywordRanges(text: string): ReadonlyArray<UltracodeKeywordRange> {
  return findRanges(text, maskMarkdownCode(text));
}

/** 文本段版本：`code` 为真的段整体不参与匹配。 */
export function ultracodeKeywordRangesInRuns(
  runs: ReadonlyArray<UltracodeTextRun>,
): ReadonlyArray<UltracodeKeywordRange> {
  return findRanges(runs.map((run) => run.text).join(""), maskRuns(runs));
}

export function hasUltracodeKeyword(text: string): boolean {
  return ultracodeKeywordRanges(text).length > 0;
}

/** 取消一个关键词：连同它一侧的一个空白一起移除，避免留下双空格或空行首空格。 */
export function removeUltracodeKeyword(text: string, range: UltracodeKeywordRange): string {
  const before = text.slice(0, range.start);
  const after = text.slice(range.end);
  if (after.startsWith(" ")) return `${before}${after.slice(1)}`;
  if (after.startsWith("\n")) return `${before}${after.slice(1)}`;
  if (before.endsWith(" ")) return `${before.slice(0, -1)}${after}`;
  return `${before}${after}`;
}

/** 取消草稿里的第一个关键词；没有关键词时原样返回。 */
export function removeFirstUltracodeKeyword(text: string): string {
  const [first] = ultracodeKeywordRanges(text);
  return first === undefined ? text : removeUltracodeKeyword(text, first);
}
