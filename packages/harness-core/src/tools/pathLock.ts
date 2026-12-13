// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- harness-core tools run inside the Pi process, where Effect is not available.
// 职责：按规范路径跨 Pi 进程互斥写工具：从 admit 之前一直持有到 tool_result 重新快照之后。
// 边界：只管理状态目录下 path-locks/ 的锁文件；不解析业务路径，也不认识 Pi 事件。
// 不变量：同一规范路径至多一个持有者；等待超时返回 undefined；过期锁按 mtime 接管；
// 释放只删除自己 token 写入的文件；等待基于异步定时器，不阻塞事件循环。

import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

const PATH_LOCK_DIRECTORY = "path-locks";
/** 等待另一进程释放太久的写调用由调用方拒绝，让模型稍后重试而不是并发写。 */
const PATH_LOCK_TIMEOUT_MS = 10_000;
const PATH_LOCK_RETRY_MS = 50;
/**
 * 持有者只在校验、执行与重新快照之间持锁；阈值取得较长，是为了不抢占正在等待
 * 人工审批的会话。崩溃遗留的锁最多阻塞这么久的写入，之后按接管路径清理。
 */
const PATH_LOCK_STALE_MS = 5 * 60_000;

export interface PathLockIo {
  makeDirectory(path: string): Promise<void>;
  /** 以 wx 创建锁文件并写入持有者信息；文件已存在（含悬空软链接）时返回 false。 */
  createExclusive(path: string, contents: string): Promise<boolean>;
  readFile(path: string): Promise<string>;
  /** 缺失返回 undefined；其它错误照常抛出。 */
  statMtimeMs(path: string): Promise<number | undefined>;
  remove(path: string): Promise<void>;
}

export interface PathLockClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface PathLockOptions {
  /** Pi 状态目录（T4_HARNESS_STATE_DIR 或 PI_CODING_AGENT_DIR）。 */
  readonly directory: string;
  /** 已规范化的目标文件路径；锁身份只由它决定。 */
  readonly targetPath: string;
  readonly io?: PathLockIo;
  readonly clock?: PathLockClock;
  readonly timeoutMs?: number;
  readonly retryMs?: number;
  readonly staleMs?: number;
}

export interface PathLockHandle {
  release(): Promise<void>;
}

const isErrno = (error: unknown, code: string): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === code;

const nodePathLockIo: PathLockIo = {
  makeDirectory: async (path) => {
    await NodeFSP.mkdir(path, { recursive: true });
  },
  createExclusive: async (path, contents) => {
    let handle: NodeFSP.FileHandle;
    try {
      handle = await NodeFSP.open(path, "wx");
    } catch (error) {
      if (isErrno(error, "EEXIST")) return false;
      throw error;
    }
    try {
      await handle.writeFile(contents, "utf8");
    } finally {
      await handle.close();
    }
    return true;
  },
  readFile: async (path) => NodeFSP.readFile(path, "utf8"),
  statMtimeMs: async (path) => {
    try {
      // lstat：不跟随软链接，避免被替换成链接的锁文件指向别处。
      return (await NodeFSP.lstat(path)).mtimeMs;
    } catch (error) {
      if (isErrno(error, "ENOENT")) return undefined;
      throw error;
    }
  },
  remove: async (path) => {
    try {
      await NodeFSP.unlink(path);
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
    }
  },
};

const nodePathLockClock: PathLockClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** 锁文件名用目标路径的摘要，避免长路径与文件名分隔符进入锁目录。 */
export function pathLockFile(directory: string, targetPath: string): string {
  const digest = NodeCrypto.createHash("sha256").update(targetPath).digest("hex");
  return NodePath.join(directory, PATH_LOCK_DIRECTORY, `${digest.slice(0, 40)}.lock`);
}

function recordToken(contents: string): string | undefined {
  try {
    const value = JSON.parse(contents) as { readonly token?: unknown };
    return typeof value.token === "string" && value.token.length > 0 ? value.token : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 获取目标路径的跨进程锁。返回 undefined 表示在 timeoutMs 内没有拿到，
 * 调用方必须拒绝本次写调用，而不是无锁继续。
 */
export async function acquirePathLock(
  options: PathLockOptions,
): Promise<PathLockHandle | undefined> {
  const io = options.io ?? nodePathLockIo;
  const clock = options.clock ?? nodePathLockClock;
  const timeoutMs = options.timeoutMs ?? PATH_LOCK_TIMEOUT_MS;
  const retryMs = options.retryMs ?? PATH_LOCK_RETRY_MS;
  const staleMs = options.staleMs ?? PATH_LOCK_STALE_MS;
  const lockPath = pathLockFile(options.directory, options.targetPath);
  const token = `${process.pid}-${clock.now()}-${NodeCrypto.randomUUID()}`;
  const contents = JSON.stringify({ pid: process.pid, createdAt: clock.now(), token });
  await io.makeDirectory(NodePath.dirname(lockPath));

  const deadline = clock.now() + timeoutMs;
  for (;;) {
    if (await io.createExclusive(lockPath, contents)) {
      return { release: () => releaseOwnedLock(io, lockPath, token) };
    }
    if (await takeOverStaleLock(io, clock, lockPath, staleMs)) continue;
    const remaining = deadline - clock.now();
    if (remaining <= 0) return undefined;
    await clock.sleep(Math.min(retryMs, remaining));
  }
}

async function takeOverStaleLock(
  io: PathLockIo,
  clock: PathLockClock,
  lockPath: string,
  staleMs: number,
): Promise<boolean> {
  const observed = await io.statMtimeMs(lockPath);
  if (observed === undefined) return true;
  if (clock.now() - observed < staleMs) return false;
  // 删除前复核 mtime：若别人刚接管并写入新锁，不能把它一起删掉。
  const confirmed = await io.statMtimeMs(lockPath);
  if (confirmed !== observed) return false;
  await io.remove(lockPath);
  return true;
}

async function releaseOwnedLock(io: PathLockIo, lockPath: string, token: string): Promise<void> {
  try {
    // 锁可能已被判定过期并由别的进程接管：只释放自己 token 的文件。
    if (recordToken(await io.readFile(lockPath)) !== token) return;
    await io.remove(lockPath);
  } catch {
    // 文件已消失或不可读时没有可释放的锁。
  }
}
