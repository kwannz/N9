// 职责：Markdown 围栏代码块的公共判定：开围栏解析、字符/长度/信息串与语言提取、闭合匹配及空白行识别。
// 边界与依赖：纯字符串函数，不处理 Markdown 容器前缀，不依赖 DOM/React 或具体渲染器。
// 核心不变量：开围栏最多缩进 3 个空格；反引号围栏信息串不得含反引号；闭合围栏须同字符、长度不短于开启且余量仅空白。

export type FenceChar = "`" | "~";

export interface FenceMarker {
  readonly char: FenceChar;
  readonly marker: string;
  readonly length: number;
  readonly indent: number;
  readonly info: string;
  readonly language: string;
}

/** ASCII 空格、制表符与可选的行尾 CR 组成的空行。 */
export function isBlankLine(line: string): boolean {
  return /^[ \t]*\r?$/u.test(line);
}

function firstLineOf(line: string): string {
  const newline = line.indexOf("\n");
  return newline === -1 ? line : line.slice(0, newline);
}

/** 解析一行能否作为围栏开启行；反引号信息串含反引号时视为行内代码而非围栏。 */
export function parseFenceOpen(line: string): FenceMarker | null {
  const content = firstLineOf(line);
  const match = /^( {0,3})(`{3,}|~{3,})/u.exec(content);
  if (match === null) return null;
  const indent = match[1] ?? "";
  const marker = match[2];
  if (marker === undefined) return null;
  const char: FenceChar = marker[0] === "~" ? "~" : "`";
  const rawInfo = content.slice(match[0].length);
  if (char === "`" && rawInfo.includes("`")) return null;
  const info = rawInfo.endsWith("\r") ? rawInfo.slice(0, -1) : rawInfo;
  const trimmedInfo = info.trim();
  const language = trimmedInfo === "" ? "" : (trimmedInfo.split(/\s+/u)[0] ?? "");
  return { char, marker, length: marker.length, indent: indent.length, info, language };
}

export function parseFenceClose(
  line: string,
  fence: Pick<FenceMarker, "char" | "length">,
): FenceMarker | null {
  const parsed = parseFenceOpen(line);
  if (parsed === null || parsed.char !== fence.char || parsed.length < fence.length) return null;
  return /^[ \t]*$/u.test(parsed.info) ? parsed : null;
}

/** 判断一行是否闭合给定围栏；用于分块与流式切块共享同一套闭合规则。 */
export function isFenceClose(line: string, fence: Pick<FenceMarker, "char" | "length">): boolean {
  return parseFenceClose(line, fence) !== null;
}
