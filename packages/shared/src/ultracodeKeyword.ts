// 职责：找出草稿里独立出现且不在 Markdown 代码中的 `ultracode:` 关键词，并支持移除。
// 边界：纯字符串与文本段处理，不读设置、不依赖编辑器；网页、两个移动端与服务端共用同一判定。
// 不变量：反引号内联代码（可跨行）、围栏代码块与缩进代码块里的关键词永不返回；只有完整 token
//           `ultracode:` 才算，紧邻字母、数字或下划线的同词不算；返回的偏移始终指向原始文本。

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

/**
 * 遮住内联代码段。代码段可以包含换行（CommonMark），所以按整段正文匹配：
 * 开反引号串只由等长的反引号串闭合，不同长度的反引号串整体跳过。
 */
function maskInlineCode(text: string): string {
  if (!text.includes("`")) return text;
  const characters = text.split("");
  let index = 0;
  while (index < text.length) {
    if (text[index] !== "`") {
      index += 1;
      continue;
    }
    let openingRun = 1;
    while (text[index + openingRun] === "`") openingRun += 1;
    let cursor = index + openingRun;
    let close = -1;
    while (cursor < text.length) {
      if (text[cursor] !== "`") {
        cursor += 1;
        continue;
      }
      let closingRun = 1;
      while (text[cursor + closingRun] === "`") closingRun += 1;
      if (closingRun === openingRun) {
        close = cursor;
        break;
      }
      cursor += closingRun;
    }
    if (close === -1) {
      index += openingRun;
      continue;
    }
    for (let position = index; position < close + openingRun; position += 1) {
      if (characters[position] !== "\n") characters[position] = " ";
    }
    index = close + openingRun;
  }
  return characters.join("");
}

interface MarkdownFence {
  readonly character: string;
  readonly length: number;
}

/** CommonMark 围栏最多缩进 3 个空格；4 个空格起是缩进代码块。 */
const INDENTED_CODE = /^(?: {4}|\t)/u;

function openingFence(line: string): MarkdownFence | undefined {
  const match = /^ {0,3}(`{3,}|~{3,})/u.exec(line);
  if (match === null) return undefined;
  const run = match[1];
  if (run === undefined) return undefined;
  // 反引号围栏的 info string 不允许再出现反引号。
  if (run[0] === "`" && line.slice(match[0].length).includes("`")) return undefined;
  return { character: run[0] ?? "`", length: run.length };
}

function closesFence(line: string, fence: MarkdownFence): boolean {
  const run = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/u.exec(line)?.[1];
  return run !== undefined && run[0] === fence.character && run.length >= fence.length;
}

/**
 * 按 CommonMark 的代码块子集遮罩：0–3 空格缩进的围栏（闭合围栏同样最多 3 空格，未闭合延伸到文末）、
 * 4 空格或制表符缩进且不能打断段落的缩进代码块；余下正文按段落遮住可跨行的内联代码。
 */
function maskMarkdownCode(text: string): string {
  const lines = text.split("\n");
  /** 整行属于围栏或缩进代码块；其余连续正文行再按段落匹配内联代码。 */
  const blockCode = lines.map(() => false);
  let fence: MarkdownFence | undefined;
  let indented = false;
  let blockBoundary = true;
  for (const [index, line] of lines.entries()) {
    if (fence !== undefined) {
      blockCode[index] = true;
      if (closesFence(line, fence)) {
        fence = undefined;
        blockBoundary = true;
      }
      continue;
    }
    if (indented) {
      if (line.trim() === "" || INDENTED_CODE.test(line)) {
        blockCode[index] = true;
        continue;
      }
      indented = false;
    }
    if (blockBoundary && INDENTED_CODE.test(line)) {
      indented = true;
      blockCode[index] = true;
      continue;
    }
    const opening = openingFence(line);
    if (opening !== undefined) {
      fence = opening;
      blockCode[index] = true;
      continue;
    }
    blockBoundary = line.trim() === "";
  }

  const masked = [...lines];
  for (let start = 0; start < lines.length; start += 1) {
    if (blockCode[start] === true || lines[start]?.trim() === "") continue;
    let end = start;
    while (end + 1 < lines.length && blockCode[end + 1] !== true && lines[end + 1]?.trim() !== "") {
      end += 1;
    }
    const paragraph = lines.slice(start, end + 1).join("\n");
    const maskedParagraph = maskInlineCode(paragraph).split("\n");
    for (let line = start; line <= end; line += 1) {
      masked[line] = maskedParagraph[line - start] ?? lines[line] ?? "";
    }
    start = end;
  }
  for (const [index, line] of lines.entries()) {
    if (blockCode[index] === true) masked[index] = " ".repeat(line.length);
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
