// oxlint-disable effecttsgo/node-builtin-import -- harness-core tools run inside the Pi process, where Effect is not available.
// 职责：工具契约的文件指纹：内容哈希、真实路径归一与会话级快照表。
// 边界：只依赖注入的文件系统适配器；不认识 Pi 事件，绑定层在 provider-t4 里。
// 不变量：内容哈希是唯一判据（不看 mtime、大小或 inode）；软链接与大小写/Unicode 变体得到同一键。

import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export interface PathIdentityIo {
  realpath(path: string): Promise<string>;
  readdir(path: string): Promise<ReadonlyArray<string>>;
}

export interface FileSnapshotIo extends PathIdentityIo {
  readFile(path: string): Promise<Uint8Array>;
}

export interface FileSnapshot {
  readonly path: string;
  readonly hash: string;
  readonly bytes: number;
  readonly content: Uint8Array;
}

/** 内容哈希即唯一判据；字符串与字节序列按 UTF-8 得到同一结果。 */
export function contentHash(content: string | Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(content).digest("hex");
}

/**
 * 格式化谱系签名：忽略空白、逗号、分号与引号风格差异后仍相同，说明磁盘变化是自身的
 * 格式化命令造成的，而不是别人改写。只在哈希漂移后用于区分二者，引号只归一不删除。
 */
export function formattingLineage(content: string | Uint8Array): string {
  const text =
    typeof content === "string"
      ? content
      : Buffer.from(content.buffer, content.byteOffset, content.byteLength).toString("utf8");
  return contentHash(text.replace(/'/gu, '"').replace(/[\s,;]+/gu, ""));
}

const isMissing = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error.code === "ENOENT" || error.code === "ENOTDIR");

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/gu;

/**
 * 与 Pi 内置工具一致的入参路径展开：`@` 前缀、`~`、file:// 与不可见空格。
 * 若两边展开不一致，`@/etc/passwd` 之类的写法就能绕过会话指纹。
 */
export function normalizeToolPath(path: string, cwd: string): string {
  let value = path.replace(UNICODE_SPACES, " ");
  if (value.startsWith("@")) value = value.slice(1);
  if (value === "~") {
    value = NodeOS.homedir();
  } else if (value.startsWith("~/") || (NodePath.sep === "\\" && value.startsWith("~\\"))) {
    value = NodePath.join(NodeOS.homedir(), value.slice(2));
  }
  if (value.startsWith("file://")) value = NodeURL.fileURLToPath(value);
  if (value.includes("\0")) throw new Error("Tool path contains a NUL byte.");
  return NodePath.resolve(cwd, value);
}

/**
 * 解析到可用于会话键的规范路径：先做与 Pi 相同的入参展开，再 realpath 消解软链接，
 * 最后按目录实项校正大小写与 Unicode 形式。文件尚不存在时递归解析最近的已存在父目录。
 */
export async function canonicalPath(
  input: { readonly path: string; readonly cwd: string },
  io: PathIdentityIo,
): Promise<string> {
  const absolute = normalizeToolPath(input.path, input.cwd);
  const real = await realpathAllowMissing(absolute, io);
  return canonicalizeCase(real.path, real.resolvedSegments, io);
}

interface RealPathResult {
  readonly path: string;
  /** 已由 realpath 证实的目录片段数；其后是尚不存在的新路径片段。 */
  readonly resolvedSegments: number;
}

const pathSegments = (path: string): ReadonlyArray<string> =>
  path
    .slice(NodePath.parse(path).root.length)
    .split(NodePath.sep)
    .filter((segment) => segment.length > 0);

async function realpathAllowMissing(path: string, io: PathIdentityIo): Promise<RealPathResult> {
  try {
    const real = await io.realpath(path);
    return { path: real, resolvedSegments: pathSegments(real).length };
  } catch (error) {
    if (!isMissing(error)) throw error;
    const parent = NodePath.dirname(path);
    if (parent === path) return { path, resolvedSegments: 0 };
    const resolvedParent = await realpathAllowMissing(parent, io);
    return {
      path: NodePath.join(resolvedParent.path, NodePath.basename(path)),
      resolvedSegments: resolvedParent.resolvedSegments,
    };
  }
}

const foldName = (value: string): string => value.normalize("NFC").toLowerCase();

async function canonicalizeCase(
  path: string,
  resolvedSegments: number,
  io: PathIdentityIo,
): Promise<string> {
  const parsed = NodePath.parse(path);
  const segments = pathSegments(path);
  let current = parsed.root;
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index]!;
    if (index >= resolvedSegments) {
      // 新文件片段没有被 realpath 证实；只统一 Unicode 形式，不能把大小写不同的新名字并到旧文件。
      current = NodePath.join(current, segment.normalize("NFC"));
      continue;
    }
    let entries: ReadonlyArray<string>;
    try {
      entries = await io.readdir(current);
    } catch {
      entries = [];
    }
    const exact = entries.find((entry) => entry === segment);
    // 大小写不敏感的文件系统上 realpath 可能保留输入写法；用目录实项收敛。
    const onDisk =
      exact ?? entries.find((entry) => foldName(entry) === foldName(segment)) ?? segment;
    current = NodePath.join(current, onDisk.normalize("NFC"));
  }
  return current;
}

export const nodeFileIo: FileSnapshotIo = {
  realpath: (path) => NodeFSP.realpath(path),
  readdir: (path) => NodeFSP.readdir(path),
  readFile: (path) => NodeFSP.readFile(path),
};

export async function snapshotFile(path: string, io: FileSnapshotIo): Promise<FileSnapshot> {
  const content = await io.readFile(path);
  return { path, hash: contentHash(content), bytes: content.byteLength, content };
}

/** 文件缺失时返回 undefined；其它读取错误照常抛出，避免把权限问题当成“未读”。 */
export async function snapshotFileIfPresent(
  path: string,
  io: FileSnapshotIo,
): Promise<FileSnapshot | undefined> {
  try {
    return await snapshotFile(path, io);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

interface FingerprintEntry {
  readonly hash: string;
  /** 仅自身写入记录：格式化后的内容仍与它同谱系时，可以刷新快照而不要求重读。 */
  readonly lineage?: string;
}

/**
 * 会话级快照表。键是规范路径，值是最近一次读取或自身写入的内容哈希；
 * 两个会话即使读到同一文件也互不授权。
 */
export class FingerprintTable {
  private readonly sessions = new Map<string, Map<string, FingerprintEntry>>();

  record(sessionId: string, canonicalFilePath: string, hash: string, lineage?: string): void {
    const session = this.sessions.get(sessionId) ?? new Map<string, FingerprintEntry>();
    session.set(canonicalFilePath, lineage === undefined ? { hash } : { hash, lineage });
    this.sessions.set(sessionId, session);
  }

  latest(sessionId: string, canonicalFilePath: string): string | undefined {
    return this.sessions.get(sessionId)?.get(canonicalFilePath)?.hash;
  }

  latestLineage(sessionId: string, canonicalFilePath: string): string | undefined {
    return this.sessions.get(sessionId)?.get(canonicalFilePath)?.lineage;
  }

  forgetPath(sessionId: string, canonicalFilePath: string): void {
    this.sessions.get(sessionId)?.delete(canonicalFilePath);
  }

  forgetSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  clear(): void {
    this.sessions.clear();
  }
}
