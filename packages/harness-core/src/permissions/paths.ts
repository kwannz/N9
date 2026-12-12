// oxlint-disable effecttsgo/node-builtin-import -- 纯路径判定没有 Effect 上下文，只做字符串与路径运算。
// 职责：受保护路径判定：工作区根、.git、权限与钩子文件、T4 主目录。
// 边界：输入必须是已 realpath 的绝对路径；本模块不访问文件系统。
// 不变量：低于 Full access 时，根外路径与任何受保护路径都不得自动批准；根判断按路径段而非前缀。

import * as NodePath from "node:path";

/** 整段受保护的目录名：出现任一段即视为权限/钩子或版本库内部。 */
export const PROTECTED_PATH_SEGMENTS: ReadonlyArray<string> = [
  ".git",
  ".claude",
  ".pi",
  ".t4",
  ".agents",
  ".codex",
  ".gemini",
];

/** 即使不在受保护目录里，这些文件名也算权限或钩子配置。 */
export const PROTECTED_FILE_NAMES: ReadonlyArray<string> = [
  "settings.json",
  "settings.local.json",
  "permissions.json",
  "hooks.json",
  ".mcp.json",
  "trusted-folders.json",
];

export interface ProtectedPathInput {
  readonly workspaceRoot: string;
  readonly targetRealPath: string;
  readonly t4HomeDir: string;
  /** macOS 与 Windows 的默认文件系统不区分大小写。 */
  readonly caseInsensitive?: boolean | undefined;
}

function fold(value: string, caseInsensitive: boolean): string {
  return caseInsensitive ? value.toLowerCase() : value;
}

/** `target` 是否严格位于 `root` 之内（等于根本身不算）。 */
export function isPathInside(root: string, target: string, caseInsensitive = false): boolean {
  const relative = NodePath.relative(fold(root, caseInsensitive), fold(target, caseInsensitive));
  return (
    relative.length > 0 &&
    relative !== ".." &&
    !relative.startsWith(`..${NodePath.sep}`) &&
    !NodePath.isAbsolute(relative)
  );
}

function isSamePath(left: string, right: string, caseInsensitive: boolean): boolean {
  return (
    fold(NodePath.normalize(left), caseInsensitive) ===
    fold(NodePath.normalize(right), caseInsensitive)
  );
}

/**
 * 返回阻止自动批准的原因；`undefined` 表示该路径可以按运行模式处理。
 * 根外路径一律返回原因：低于 Full access 的自动写入绝不能落到工作区之外。
 */
export function protectedPathReason(input: ProtectedPathInput): string | undefined {
  const caseInsensitive = input.caseInsensitive === true;
  const target = NodePath.normalize(input.targetRealPath);
  const root = NodePath.normalize(input.workspaceRoot);
  const t4Home = NodePath.normalize(input.t4HomeDir);
  if (
    isSamePath(target, t4Home, caseInsensitive) ||
    isPathInside(t4Home, target, caseInsensitive)
  ) {
    return "the T4 home directory";
  }
  if (!isPathInside(root, target, caseInsensitive)) {
    return "outside the workspace";
  }
  const relative = NodePath.relative(fold(root, caseInsensitive), fold(target, caseInsensitive));
  const segments = relative.split(NodePath.sep).filter((segment) => segment.length > 0);
  const protectedSegments = new Set(
    PROTECTED_PATH_SEGMENTS.map((segment) => fold(segment, caseInsensitive)),
  );
  const protectedNames = new Set(PROTECTED_FILE_NAMES.map((name) => fold(name, caseInsensitive)));
  for (const segment of segments) {
    if (protectedSegments.has(segment)) return `the ${segment} directory`;
  }
  const name = segments.at(-1);
  if (name !== undefined && protectedNames.has(name)) {
    return "a permission or hook file";
  }
  return undefined;
}
