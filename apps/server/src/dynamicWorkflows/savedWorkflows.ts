/**
 * 职责：保存为命令的脚本在项目级 `.claude/workflows/` 与个人级目录里的解析、列出、加载与写入（D13）。
 * 边界：只做文件系统与预检，不启动运行；调用方给出工作目录、仓库根与个人目录的候选列表。
 * 不变量：名称不含分隔符或 `..`；项目级拒绝写穿符号链接；加载路径不越出所在目录与 containRoot；
 *           同名命令不被静默覆盖；坏文件不进列表，按名加载时跳过它继续找下一个位置。
 */
// oxlint-disable t4code/no-global-process-runtime -- 跨平台大小写折叠按宿主平台决定
// oxlint-disable-next-line effecttsgo/node-builtin-import -- 临时文件名需要唯一随机串
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- 保存位置判定需要 realpath/lstat 与路径操作
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- 同上
import * as NodePath from "node:path";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- 保存位置判定需要常量位
import * as NodeFS from "node:fs";

import { preflight, PreflightError } from "@n9tools/dynamic-workflow/preflight";
import type { WorkflowMeta } from "@n9tools/dynamic-workflow/meta";
import * as DateTime from "effect/DateTime";

import type { DynamicWorkflowSavedScope } from "@n9tools/contracts";

const SAVED_WORKFLOW_EXTENSION = ".js";
const SAVED_WORKFLOW_MAX_BYTES = 524288;
/** 目录列表缓存：菜单反复打开时不再逐个解析文件。 */
const SAVED_WORKFLOW_CACHE_TTL_MS = 5_000;

export type SavedWorkflowErrorReason =
  | "invalid-name"
  | "not-found"
  | "symlink"
  | "read"
  | "write"
  | "preflight";

// oxlint-disable-next-line effecttsgo/extends-native-error -- 文件系统错误由服务层显式映射为 RPC 原因码
export class SavedWorkflowError extends Error {
  readonly reason: SavedWorkflowErrorReason;
  readonly path: string | undefined;

  constructor(reason: SavedWorkflowErrorReason, message: string, path?: string) {
    super(message);
    this.name = "SavedWorkflowError";
    this.reason = reason;
    this.path = path;
  }
}

export interface SavedWorkflow {
  readonly name: string;
  readonly description: string;
  readonly scope: DynamicWorkflowSavedScope;
  readonly path: string;
}

export interface SavedWorkflowLocation {
  readonly directory: string;
  readonly scope: DynamicWorkflowSavedScope;
  /** 只读兼容目录（`~/.claude/workflows/`），保存不会写到这里。 */
  readonly readOnly?: boolean;
  /**
   * 该位置的真实目录必须仍落在这个根的真实路径内（I34）。项目位置用它挡住
   * `.claude/workflows` 被提交成指向工作区外的符号链接；个人目录不设根。
   */
  readonly containRoot?: string;
}

export interface SavedWorkflowSource {
  readonly source: string;
  readonly path: string;
  readonly meta: WorkflowMeta;
  readonly scope: DynamicWorkflowSavedScope;
}

export interface ProjectWorkflowLocation {
  /** 目标 `.claude/workflows` 目录；可能尚不存在。 */
  readonly directory: string;
  /** 含 `.claude` 的那一层，用于符号链接检查。 */
  readonly projectDirectory: string;
}

const explain = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const WINDOWS_ILLEGAL_NAME_CHARS = /[<>:"|?*\u0000-\u001f]/u;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;
const WINDOWS_STYLE_PATH = /^(?:[A-Za-z]:[\\/]|\\\\|\/\/)/u;

const hasWindowsReservedBase = (name: string): boolean => {
  if (WINDOWS_RESERVED_NAME.test(name)) return true;
  const base = name.split(".")[0] ?? "";
  return WINDOWS_RESERVED_NAME.test(base);
};

/** 用 path.relative + 大小写折叠判断包含关系，兼容 Windows/macOS 的大小写不敏感文件系统。 */
const isWithin = (root: string, target: string): boolean => {
  const windowsStyle = WINDOWS_STYLE_PATH.test(root) || WINDOWS_STYLE_PATH.test(target);
  const pathApi = windowsStyle ? NodePath.win32 : NodePath;
  const caseInsensitive = windowsStyle || NodePath.sep === "\\" || process.platform === "darwin";
  const fold = (value: string): string => {
    const normalized = pathApi.normalize(value);
    return caseInsensitive ? normalized.toLowerCase() : normalized;
  };
  const relative = pathApi.relative(fold(root), fold(target));
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(relative))
  );
};

/**
 * 名称既是文件名也是 `/名称` 与工具 `name` 入参：拒绝路径分隔符、`..`、空白、隐藏文件、
 * Windows 非法字符/保留设备名/尾随点与空名。允许 Unicode（中文命令名也是合法文件名）。
 */
const isValidSavedWorkflowName = (name: string): boolean => {
  if (name.length === 0 || name.trim() !== name) return false;
  if (name === "." || name.startsWith(".") || name.includes("..")) return false;
  if (name.endsWith(".") || name.endsWith(" ")) return false;
  if (/[/\\\0\s]/u.test(name)) return false;
  if (WINDOWS_ILLEGAL_NAME_CHARS.test(name)) return false;
  if (hasWindowsReservedBase(name)) return false;
  return true;
};

/**
 * Turn a run's `meta.name` into a legal command name for the default save path.
 * Whitespace, separators and Windows-illegal characters become `-`; a name with nothing usable
 * left falls back to `workflow` instead of failing the save with no way to rename in the dialog.
 */
export function sanitizeSavedWorkflowName(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[\s/\\\0<>:"|?*\u0000-\u001f]+/gu, "-")
    .replace(/\.{2,}/gu, "-")
    .replace(/^[.-]+/u, "")
    .replace(/[.-]+$/u, "");
  if (cleaned.length === 0) return "workflow";
  return hasWindowsReservedBase(cleaned) ? `workflow-${cleaned}` : cleaned;
}

const assertSavedWorkflowName = (name: string): void => {
  if (!isValidSavedWorkflowName(name)) {
    throw new SavedWorkflowError(
      "invalid-name",
      `"${name}" cannot name a saved workflow: use a plain file name without path separators, ".." or whitespace.`,
    );
  }
};

const fileExists = async (target: string): Promise<boolean> => {
  try {
    await NodeFSP.lstat(target);
    return true;
  } catch {
    return false;
  }
};

/**
 * 目录里真实存在的条目名。大小写不敏感的文件系统会把 `Deploy.js` 解析到 `deploy.js`，
 * 所以存在性必须按逐条目精确比对，而不是用 lstat/realpath 猜。
 */
const exactEntryNames = async (directory: string): Promise<ReadonlySet<string>> => {
  try {
    return new Set(await NodeFSP.readdir(directory));
  } catch {
    return new Set();
  }
};

const isSymbolicLink = async (target: string): Promise<boolean> => {
  try {
    return (await NodeFSP.lstat(target)).isSymbolicLink();
  } catch {
    return false;
  }
};

const realpathOrNull = async (target: string): Promise<string | null> => {
  try {
    return await NodeFSP.realpath(target);
  } catch {
    return null;
  }
};

/**
 * 从工作目录向仓库根逐层找最近的已存在 `.claude/workflows` 或 `.claude`；都没有时落在仓库根。
 * 同一层里 `.claude/workflows` 优先于 `.claude`，更靠近工作目录的层优先。
 */
export async function resolveProjectWorkflowLocation(input: {
  readonly workingDirectory: string;
  readonly repoRoot: string;
}): Promise<ProjectWorkflowLocation> {
  const root = NodePath.resolve(input.repoRoot);
  const resolvedWorkingDirectory = NodePath.resolve(input.workingDirectory);
  let workingDirectory = isWithin(root, resolvedWorkingDirectory) ? resolvedWorkingDirectory : root;
  const levels: string[] = [];
  while (true) {
    levels.push(workingDirectory);
    if (workingDirectory === root) break;
    const parent = NodePath.dirname(workingDirectory);
    if (parent === workingDirectory) break;
    workingDirectory = parent;
  }
  for (const level of levels) {
    const workflows = NodePath.join(level, ".claude", "workflows");
    if (await fileExists(workflows)) {
      return { directory: workflows, projectDirectory: level };
    }
    const claude = NodePath.join(level, ".claude");
    if (await fileExists(claude)) {
      return { directory: NodePath.join(claude, "workflows"), projectDirectory: level };
    }
  }
  return {
    directory: NodePath.join(root, ".claude", "workflows"),
    projectDirectory: root,
  };
}

/** 个人可写目录：N9 主目录下的 `dynamic-workflows/`。 */
export const personalWorkflowDirectory = (baseDir: string): string =>
  NodePath.join(baseDir, "dynamic-workflows");

/** Claude Code 的用户命令目录，N9 只读不写，方便同一台机器上两边共用命令。 */
export const claudePersonalWorkflowDirectory = (homeDir: string): string =>
  NodePath.join(homeDir, ".claude", "workflows");

/**
 * 项目级保存前检查：`.claude` 与 `.claude/workflows` 都不能是符号链接。
 * 返回可写的目录（必要时创建）；个人级不走这里，只检查目标文件。
 */
export async function prepareProjectWorkflowDirectory(
  location: ProjectWorkflowLocation,
): Promise<string> {
  const claude = NodePath.join(location.projectDirectory, ".claude");
  if ((await isSymbolicLink(claude)) || (await isSymbolicLink(location.directory))) {
    throw new SavedWorkflowError(
      "symlink",
      `Refusing to save a workflow through a symbolic link under ${location.projectDirectory}.`,
      location.directory,
    );
  }
  try {
    await NodeFSP.mkdir(location.directory, { recursive: true });
  } catch (error) {
    throw new SavedWorkflowError(
      "write",
      `Cannot create ${location.directory}: ${explain(error)}`,
      location.directory,
    );
  }
  return location.directory;
}

/** 个人级保存只拒绝目标文件本身是符号链接；目录允许是链接。 */
export async function preparePersonalWorkflowDirectory(directory: string): Promise<string> {
  try {
    await NodeFSP.mkdir(directory, { recursive: true });
  } catch (error) {
    throw new SavedWorkflowError(
      "write",
      `Cannot create ${directory}: ${explain(error)}`,
      directory,
    );
  }
  return directory;
}

const symlinkError = (target: string) =>
  new SavedWorkflowError(
    "symlink",
    `Refusing to write through the symbolic link ${target}.`,
    target,
  );

/**
 * 先写同目录唯一临时文件，再用 link 原子且不覆盖地提交到目标。
 * 目标已存在（含并发创建）时返回 "existing"，由调用方复核内容、大小写变体或符号链接。
 */
async function writeNoFollow(target: string, source: string): Promise<"written" | "existing"> {
  // O_NOFOLLOW is absent on Windows, so the lstat check is what protects that platform.
  if (await isSymbolicLink(target)) throw symlinkError(target);
  const directory = NodePath.dirname(target);
  const temp = NodePath.join(
    directory,
    `.${NodePath.basename(target)}.${process.pid}-${NodeCrypto.randomUUID()}.tmp`,
  );
  let handle: NodeFSP.FileHandle | undefined;
  try {
    handle = await NodeFSP.open(
      temp,
      NodeFS.constants.O_WRONLY | NodeFS.constants.O_CREAT | NodeFS.constants.O_EXCL,
      0o644,
    );
    await handle.writeFile(source, "utf8");
    await handle.close();
    handle = undefined;
    try {
      await NodeFSP.link(temp, target);
      return "written";
    } catch (error) {
      const code = (error as { readonly code?: string }).code;
      if (code === "EEXIST") return "existing";
      throw error;
    }
  } catch (error) {
    const code = (error as { readonly code?: string }).code;
    if (code === "ELOOP") throw symlinkError(target);
    throw new SavedWorkflowError("write", `Cannot write ${target}: ${explain(error)}`, target);
  } finally {
    await handle?.close().catch(() => undefined);
    await NodeFSP.unlink(temp).catch(() => undefined);
  }
}

const savedWorkflowLocks = new Map<string, Promise<void>>();

const foldLockPart = (value: string): string => {
  const normalized = value.normalize("NFC");
  return process.platform === "win32" || process.platform === "darwin"
    ? normalized.toLowerCase()
    : normalized;
};

const savedWorkflowLockKey = async (directory: string, fileName: string): Promise<string> => {
  const resolved = (await realpathOrNull(directory)) ?? NodePath.resolve(directory);
  const normalizedDirectory = WINDOWS_STYLE_PATH.test(resolved)
    ? NodePath.win32.normalize(foldLockPart(resolved))
    : NodePath.normalize(foldLockPart(resolved));
  return `${normalizedDirectory}\u0000${foldLockPart(fileName)}`;
};

async function withSavedWorkflowLock<T>(key: string, action: () => Promise<T>): Promise<T> {
  const previous = savedWorkflowLocks.get(key);
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous === undefined ? current : previous.then(() => current);
  savedWorkflowLocks.set(key, tail);
  if (previous !== undefined) await previous;
  try {
    return await action();
  } finally {
    release();
    if (savedWorkflowLocks.get(key) === tail) savedWorkflowLocks.delete(key);
  }
}

/**
 * 保存一次运行的脚本；先预检，写失败不留下半截命令。
 * 同名命令已存在且内容不同时拒绝而不是静默覆盖：个人目录不在版本控制下，覆盖无法恢复。
 * 内容相同（同一运行被重复保存）视为幂等成功。
 */
export async function saveWorkflowScript(input: {
  readonly name: string;
  readonly source: string;
  readonly scope: DynamicWorkflowSavedScope;
  readonly directory: string;
}): Promise<{
  readonly name: string;
  readonly scope: DynamicWorkflowSavedScope;
  readonly path: string;
}> {
  assertSavedWorkflowName(input.name);
  try {
    preflight(input.source);
  } catch (error) {
    throw new SavedWorkflowError("preflight", explain(error));
  }
  if (Buffer.byteLength(input.source, "utf8") > SAVED_WORKFLOW_MAX_BYTES) {
    throw new SavedWorkflowError("preflight", "The script is larger than the 524288-byte limit.");
  }
  const fileName = `${input.name}${SAVED_WORKFLOW_EXTENSION}`;
  const target = NodePath.join(input.directory, fileName);
  const lockKey = await savedWorkflowLockKey(input.directory, fileName);
  return await withSavedWorkflowLock(lockKey, async () => {
    const exact = (await exactEntryNames(input.directory)).has(fileName);
    // 符号链接交给 writeNoFollow 报 symlink；只有精确同名的普通文件才可能是可恢复的命令。
    if (exact && !(await isSymbolicLink(target))) {
      const existing = await NodeFSP.readFile(target, "utf8").catch(() => undefined);
      if (existing !== input.source) {
        throw new SavedWorkflowError(
          "invalid-name",
          `"${input.name}" already names a saved workflow at ${target}. Choose another name (or delete the old command first).`,
          target,
        );
      }
      clearSavedWorkflowCache();
      return { name: input.name, scope: input.scope, path: target };
    }
    // 大小写不敏感的文件系统上，lstat 命中但目录里没有精确同名条目：那是另一个命令。
    if (!exact && (await fileExists(target))) {
      throw new SavedWorkflowError(
        "invalid-name",
        `"${input.name}" differs only by case from an existing saved workflow at ${target}. Choose another name.`,
        target,
      );
    }
    const outcome = await writeNoFollow(target, input.source);
    if (outcome === "existing") {
      if (await isSymbolicLink(target)) throw symlinkError(target);
      if (!(await exactEntryNames(input.directory)).has(fileName)) {
        throw new SavedWorkflowError(
          "invalid-name",
          `"${input.name}" differs only by case from an existing saved workflow at ${target}. Choose another name.`,
          target,
        );
      }
      const existing = await NodeFSP.readFile(target, "utf8").catch(() => undefined);
      if (existing !== input.source) {
        throw new SavedWorkflowError(
          "invalid-name",
          `"${input.name}" already names a saved workflow at ${target}. Choose another name (or delete the old command first).`,
          target,
        );
      }
    }
    clearSavedWorkflowCache();
    return { name: input.name, scope: input.scope, path: target };
  });
}

interface DirectoryCacheEntry {
  readonly at: number;
  readonly workflows: ReadonlyArray<SavedWorkflow>;
}

const directoryCache = new Map<string, DirectoryCacheEntry>();

const clearSavedWorkflowCache = (): void => {
  directoryCache.clear();
};

/** 位置自身的真实目录越出 `containRoot` 时整段忽略；仓库不能把命令目录重定向到外面。 */
async function locationIsContained(location: SavedWorkflowLocation): Promise<boolean> {
  if (location.containRoot === undefined) return true;
  const realDirectory = await realpathOrNull(location.directory);
  const realRoot = await realpathOrNull(location.containRoot);
  return realDirectory !== null && realRoot !== null && isWithin(realRoot, realDirectory);
}

async function scanSavedWorkflowDirectory(
  location: SavedWorkflowLocation,
): Promise<ReadonlyArray<SavedWorkflow>> {
  let entries: ReadonlyArray<NodeFS.Dirent>;
  try {
    entries = await NodeFSP.readdir(location.directory, { withFileTypes: true });
  } catch {
    return [];
  }
  if (!(await locationIsContained(location))) return [];
  const realDirectory = (await realpathOrNull(location.directory)) ?? location.directory;
  const workflows: SavedWorkflow[] = [];
  for (const entry of entries) {
    if (!entry.name.endsWith(SAVED_WORKFLOW_EXTENSION)) continue;
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const name = entry.name.slice(0, -SAVED_WORKFLOW_EXTENSION.length);
    if (!isValidSavedWorkflowName(name)) continue;
    const candidate = NodePath.join(location.directory, entry.name);
    const real = await realpathOrNull(candidate);
    // I34：仓库里的脚本不能经符号链接读到自己目录之外。
    if (real === null || !isWithin(realDirectory, real)) continue;
    try {
      const stat = await NodeFSP.stat(real);
      if (!stat.isFile() || stat.size > SAVED_WORKFLOW_MAX_BYTES) continue;
      const source = await NodeFSP.readFile(real, "utf8");
      const meta = preflight(source).meta;
      workflows.push({
        name,
        description: meta.description,
        scope: location.scope,
        path: candidate,
      });
    } catch {
      // meta 不是纯字面量、语法错误或读失败：不进入命令菜单。
      continue;
    }
  }
  return workflows;
}

/**
 * 列出各位置里可用的命令。较早的位置优先（项目 → 个人 N9 → `~/.claude`），同名取先出现者。
 * 目录结果缓存 5 秒，菜单反复打开不做线性重解析；保存会立即清缓存。
 */
export async function listSavedWorkflows(
  locations: ReadonlyArray<SavedWorkflowLocation>,
): Promise<ReadonlyArray<SavedWorkflow>> {
  const byName = new Map<string, SavedWorkflow>();
  const now = DateTime.toEpochMillis(DateTime.nowUnsafe());
  for (const location of locations) {
    // 同一目录在不同 containRoot 下的可见条目不同，缓存键必须包含 containment 根。
    const key = `${location.scope}\u0000${location.containRoot ?? ""}\u0000${location.directory}`;
    const cached = directoryCache.get(key);
    let workflows: ReadonlyArray<SavedWorkflow>;
    if (cached !== undefined && now - cached.at < SAVED_WORKFLOW_CACHE_TTL_MS) {
      workflows = cached.workflows;
    } else {
      workflows = await scanSavedWorkflowDirectory(location);
      directoryCache.set(key, { at: now, workflows });
    }
    for (const workflow of workflows) {
      if (!byName.has(workflow.name)) byName.set(workflow.name, workflow);
    }
  }
  return [...byName.values()].sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * 按名称加载保存的脚本；项目位置优先于个人位置。
 * 候选存在但不可用时继续找下一个位置，与列表的遮蔽规则保持一致（列表也跳过坏文件）；
 * 全都不行时抛出第一个错误，而不是把它伪装成 not-found。列表已把该名字藏起来的坏文件
 * 因此不会让同名个人命令「菜单可见、启动必失败」。
 */
export async function loadSavedWorkflow(input: {
  readonly name: string;
  readonly locations: ReadonlyArray<SavedWorkflowLocation>;
}): Promise<SavedWorkflowSource> {
  assertSavedWorkflowName(input.name);
  const fileName = `${input.name}${SAVED_WORKFLOW_EXTENSION}`;
  let firstError: SavedWorkflowError | undefined;
  for (const location of input.locations) {
    if (!(await locationIsContained(location))) continue;
    // 大小写不敏感的文件系统会把 `deploy.js` 解析到 `Deploy.js`；只认目录里的精确同名条目，
    // 这样目录内的符号链接别名（ship.js -> deploy.js）仍能按菜单名字加载。
    if (!(await exactEntryNames(location.directory)).has(fileName)) continue;
    const candidate = NodePath.join(location.directory, fileName);
    const real = await realpathOrNull(candidate);
    if (real === null) continue;
    const realDirectory = (await realpathOrNull(location.directory)) ?? location.directory;
    if (!isWithin(realDirectory, real)) {
      firstError ??= new SavedWorkflowError(
        "symlink",
        `Saved workflow ${candidate} resolves outside ${location.directory}.`,
        candidate,
      );
      continue;
    }
    try {
      const stat = await NodeFSP.stat(real);
      if (!stat.isFile()) continue;
      if (stat.size > SAVED_WORKFLOW_MAX_BYTES) {
        firstError ??= new SavedWorkflowError(
          "read",
          `Saved workflow ${candidate} exceeds the ${SAVED_WORKFLOW_MAX_BYTES}-byte limit.`,
          candidate,
        );
        continue;
      }
      const source = await NodeFSP.readFile(real, "utf8");
      const meta = preflight(source).meta;
      return { source, path: candidate, meta, scope: location.scope };
    } catch (error) {
      firstError ??=
        error instanceof PreflightError
          ? new SavedWorkflowError("preflight", error.message, candidate)
          : error instanceof SavedWorkflowError
            ? error
            : new SavedWorkflowError(
                "read",
                `Cannot read saved workflow ${candidate}: ${explain(error)}`,
                candidate,
              );
      continue;
    }
  }
  if (firstError !== undefined) throw firstError;
  throw new SavedWorkflowError(
    "not-found",
    `No saved workflow named "${input.name}". Save one from a run, or check .claude/workflows.`,
  );
}
