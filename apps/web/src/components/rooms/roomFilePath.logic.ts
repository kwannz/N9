// 职责：房间内文件链接预览路径安全校验与行选区引用格式化纯函数。
// 边界：纯字符串与路径解析；不碰文件系统、DOM 或网络。
// 不变量：拒绝空字节、波浪号（~ / ~/...）、UNC/网络路径、驱动器相对路径、secrets/files/<32hex> 路径、无绑定目录或任何跳出工作区根目录的 .. / 越界绝对路径。

const SECRETS_FILE_PATH_PATTERN = /(?:^|[\\/])secrets[\\/]files[\\/][0-9a-f]{32}(?:$|[\\/])/iu;
const WINDOWS_DRIVE_ABSOLUTE_PATTERN = /^[a-zA-Z]:\//u;
const WINDOWS_DRIVE_RELATIVE_PATTERN = /^[a-zA-Z]:(?!\/)/u;

function isTildePath(normalized: string): boolean {
  return normalized.startsWith("~");
}

function isUncOrNetworkLikePath(raw: string, normalized: string): boolean {
  return raw.startsWith("\\\\") || normalized.startsWith("//");
}

function normalizeLexicalSegments(raw: string): ReadonlyArray<string> | null {
  const parts = raw.replaceAll("\\", "/").split("/");
  const stack: Array<string> = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (stack.length === 0) return null;
      stack.pop();
      continue;
    }
    stack.push(part);
  }
  return stack;
}

/**
 * Validates that a clicked file path stays inside `workspaceRoot`, returning its normalized
 * project-relative path (forward slashes) or `null` when unsafe or outside the bound root.
 */
export function resolveSafeRoomPreviewPath(
  rawPath: string,
  workspaceRoot: string | undefined,
): string | null {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed.includes("\0")) return null;
  if (SECRETS_FILE_PATH_PATTERN.test(trimmed)) return null;
  if (workspaceRoot === undefined) return null;
  const trimmedRoot = workspaceRoot.trim();
  if (trimmedRoot.length === 0 || trimmedRoot.includes("\0")) return null;

  const normalized = trimmed.replaceAll("\\", "/");
  const normalizedRoot = trimmedRoot.replaceAll("\\", "/");
  if (
    isTildePath(normalized) ||
    isTildePath(normalizedRoot) ||
    isUncOrNetworkLikePath(trimmed, normalized) ||
    isUncOrNetworkLikePath(trimmedRoot, normalizedRoot) ||
    WINDOWS_DRIVE_RELATIVE_PATTERN.test(normalized) ||
    WINDOWS_DRIVE_RELATIVE_PATTERN.test(normalizedRoot)
  ) {
    return null;
  }

  const isPosixAbsolute = normalized.startsWith("/");
  const isWindowsAbsolute = WINDOWS_DRIVE_ABSOLUTE_PATTERN.test(normalized);
  if (isPosixAbsolute || isWindowsAbsolute) {
    const rootIsPosix = normalizedRoot.startsWith("/");
    const rootIsWindows = WINDOWS_DRIVE_ABSOLUTE_PATTERN.test(normalizedRoot);
    if (isPosixAbsolute !== rootIsPosix || isWindowsAbsolute !== rootIsWindows) return null;
    if (
      isWindowsAbsolute &&
      normalized.slice(0, 3).toLowerCase() !== normalizedRoot.slice(0, 3).toLowerCase()
    ) {
      return null;
    }
    const rootSegments = normalizeLexicalSegments(normalizedRoot);
    const pathSegments = normalizeLexicalSegments(normalized);
    if (rootSegments === null || pathSegments === null) return null;
    if (pathSegments.length <= rootSegments.length) return null;
    for (let i = 0; i < rootSegments.length; i += 1) {
      const left = isWindowsAbsolute && i === 0 ? pathSegments[i]!.toLowerCase() : pathSegments[i];
      const right = isWindowsAbsolute && i === 0 ? rootSegments[i]!.toLowerCase() : rootSegments[i];
      if (left !== right) return null;
    }
    const rel = pathSegments.slice(rootSegments.length).join("/");
    return rel.length === 0 || isTildePath(rel) || SECRETS_FILE_PATH_PATTERN.test(rel) ? null : rel;
  }

  const relativeSegments = normalizeLexicalSegments(normalized);
  if (relativeSegments === null || relativeSegments.length === 0) return null;
  const rel = relativeSegments.join("/");
  return isTildePath(rel) || SECRETS_FILE_PATH_PATTERN.test(rel) ? null : rel;
}

export interface RoomFileQuoteSelection {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly contents: string;
}

/** Formats a line selection from the room file preview into a compact quote for the room composer. */
export function formatQuotedFileSnippet(quote: RoomFileQuoteSelection): string {
  const range =
    quote.startLine === quote.endLine
      ? `L${quote.startLine}`
      : `L${quote.startLine}-L${quote.endLine}`;
  const header = `\`${quote.path}:${range}\``;
  const body = quote.contents
    .trimEnd()
    .split(/\r?\n/u)
    .map((line) => `> ${line}`)
    .join("\n");
  return body.length > 0 ? `${header}\n${body}` : header;
}
