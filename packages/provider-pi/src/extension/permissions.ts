// oxlint-disable effecttsgo/node-builtin-import, t4code/no-global-process-runtime -- Pi extensions run outside Effect and read the host platform directly.
// 职责：Pi 注入扩展的运行时模式解析、工具路径判定与审批摘要。
// 边界：仅通过 Pi 的公开 tool_call 钩子工作，不替换 Pi 自身权限策略；路径判定依赖 node 内建模块。
// 不变量：模式缺省或非法时按 full-access 处理；自动接受编辑只覆盖工作区内 nlink=1 的文件。

import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { stripFrontmatter } from "@earendil-works/pi-coding-agent";

import {
  PI_FILE_CHANGE_TOOLS,
  T4_PI_RUNTIME_MODE_ENV,
  t4ExtensionEnv,
  type T4ExtensionRuntimeMode,
} from "./constants.ts";

export const T4_FILE_CHANGE_TOOLS = new Set<string>(PI_FILE_CHANGE_TOOLS);
export const T4_READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);

// Keep the skill loader here so the bundle imports each node builtin exactly once;
// the runtime test harness strips imports and relies on stable global names.
export async function readT4SkillBody(path: string): Promise<string> {
  return stripFrontmatter(await NodeFSP.readFile(path, "utf8")).trim();
}

export function t4SkillReferenceDirectory(path: string): string {
  return NodePath.dirname(path);
}

export function isSameT4ExtensionPath(left: string, right: string): boolean {
  return NodePath.resolve(left) === NodePath.resolve(right);
}

export function t4RuntimeMode(): T4ExtensionRuntimeMode {
  const value = t4ExtensionEnv(T4_PI_RUNTIME_MODE_ENV);
  return value === "approval-required" ||
    value === "auto-accept-edits" ||
    value === "auto" ||
    value === "full-access"
    ? value
    : "full-access";
}

function isInside(root: string, target: string): boolean {
  return (
    target.startsWith(root.endsWith(NodePath.sep) ? root : root + NodePath.sep) && target !== root
  );
}

// Pi's built-in edit/write normalize these forms before resolving against cwd.
// Leave Windows shell aliases, device paths, and ambiguous names for confirmation.
function resolveEditPath(input: string, cwd: string): string | undefined {
  let path = input.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
  if (path.startsWith("@")) path = path.slice(1);
  if (path === "~") path = NodeOS.homedir();
  else if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))) {
    path = NodePath.join(NodeOS.homedir(), path.slice(2));
  }
  if (path.startsWith("file://")) path = NodeURL.fileURLToPath(path);
  if (path.length === 0 || path.includes("\0")) return;
  if (process.platform === "win32") {
    if (path.startsWith("/") || path.startsWith("\\") || /^[a-z]:(?![\\/])/i.test(path)) return;
    const segments = path.replace(/^[a-z]:/i, "").split(/[\\/]/);
    if (
      segments.some(
        (segment) =>
          segment !== "." &&
          segment !== ".." &&
          (/[. ]$/.test(segment) ||
            /[:<>"|?*]/.test(segment) ||
            /^(con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(segment)),
      )
    )
      return;
  }
  return NodePath.resolve(cwd, path);
}

export async function isT4WorkspaceEdit(
  toolName: string,
  input: unknown,
  cwd: string,
): Promise<boolean> {
  if (
    typeof input !== "object" ||
    input === null ||
    !("path" in input) ||
    typeof input.path !== "string" ||
    typeof cwd !== "string" ||
    !NodePath.isAbsolute(cwd)
  )
    return false;
  try {
    const launchCwd = process.cwd();
    const root = await NodeFSP.realpath(launchCwd);
    if (cwd !== launchCwd && (await NodeFSP.realpath(cwd)) !== root) return false;
    const target = resolveEditPath(input.path, cwd);
    if (target === undefined || (!isInside(cwd, target) && !isInside(root, target))) return false;
    let candidate = target;
    for (;;) {
      const real = await NodeFSP.realpath(candidate).catch((error: NodeJS.ErrnoException) => {
        if (toolName === "write" && error.code === "ENOENT") return undefined;
        throw error;
      });
      if (real !== undefined) {
        if (candidate === target) {
          if (!isInside(root, real)) return false;
          const file = await NodeFSP.stat(real);
          return file.isFile() && file.nlink === 1;
        }
        return (real === root || isInside(root, real)) && (await NodeFSP.stat(real)).isDirectory();
      }
      // A dangling symlink is an existing entry even though realpath returned ENOENT.
      const exists = await NodeFSP.lstat(candidate).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return false;
          throw error;
        },
      );
      const parent = NodePath.dirname(candidate);
      if (exists || parent === candidate) return false;
      candidate = parent;
    }
  } catch {
    return false;
  }
}

// N9 keys "Always allow this session" on this text, so a cut summary ends with the
// full input's hash: calls that differ only past the cut get separate grants.
export function t4ToolInputSummary(input: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(input, null, 2) ?? String(input);
  } catch {
    text = String(input);
  }
  if (text.length <= 4_000) return text;
  const hash = NodeCrypto.createHash("sha256").update(text, "utf16le").digest("hex");
  return (
    text.slice(0, 4_000) +
    "\n... " +
    (text.length - 4_000) +
    " more characters not shown (sha256 " +
    hash +
    ")"
  );
}
