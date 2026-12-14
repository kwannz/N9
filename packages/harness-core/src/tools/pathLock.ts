// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers, t4code/no-global-process-runtime -- harness-core tools run inside the Pi process, where Effect is not available.
// 职责：按规范路径跨 Pi 进程互斥写工具：从 admit 之前一直持有到 tool_result 重新快照之后。
// 边界：只管理共享锁根下的锁文件；不解析业务路径，也不认识 Pi 事件。
// 不变量：同一规范路径至多一个持有者；活着的持有者永不因过期被接管；释放只删除自己 token 的文件；
// 长审批后恢复写入前必须 revalidate 同时通过锁 token 与目标指纹，失配即 fail-closed。

import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/**
 * 锁根必须与实例状态目录无关：每个 Pi 实例的 agentDir 不同，用它会让两个实例对同一文件各持一把锁。
 * 优先使用 T4CODE_HOME；否则放在用户主目录而不是 os.tmpdir()，因为 macOS/Electron 的 TMPDIR 按进程族不同。
 */
export function sharedPathLockRoot(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.T4CODE_HOME?.trim();
  const base =
    configured !== undefined && configured.length > 0
      ? NodePath.resolve(configured)
      : NodePath.join(NodeOS.homedir(), ".t4");
  return NodePath.join(base, "path-locks");
}

export const SHARED_PATH_LOCK_ROOT = sharedPathLockRoot();

/** 等待另一进程释放太久的写调用由调用方拒绝，让模型稍后重试而不是并发写。 */
const PATH_LOCK_TIMEOUT_MS = 10_000;
const PATH_LOCK_RETRY_MS = 50;
/**
 * 崩溃遗留的锁最多阻塞这么久的写入，之后按接管路径清理。
 * 人工审批可能远长于这个阈值，所以过期还必须同时满足“记录里的进程已不在”。
 */
const PATH_LOCK_STALE_MS = 5 * 60_000;

/** 目标文件在锁期内的指纹；文件不存在单独成一档，“不存在”绝不等价于“同内容”。 */
export type TargetFingerprint =
  | { readonly exists: false }
  | {
      readonly exists: true;
      readonly mtimeMs: number;
      readonly size: number;
      readonly hash: string;
    };

export interface PathLockIo {
  makeDirectory(path: string): Promise<void>;
  /** 以 wx 创建锁文件并写入持有者信息；文件已存在（含悬空软链接）时返回 false。 */
  createExclusive(path: string, contents: string): Promise<boolean>;
  readFile(path: string): Promise<string>;
  /** 缺失返回 undefined；其它错误照常抛出。 */
  statMtimeMs(path: string): Promise<number | undefined>;
  remove(path: string): Promise<void>;
  /** 目标文件当前指纹；不存在时返回 `{ exists: false }`，其它错误照常抛出。 */
  fingerprint(path: string): Promise<TargetFingerprint>;
  /** 锁记录里的 pid 是否仍在运行；无法证明已死就算活着，绝不因误判而接管。 */
  isProcessAlive(pid: number): boolean;
}

export interface PathLockClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface PathLockOptions {
  /**
   * @deprecated 锁根固定为跨实例共享目录，实例状态目录会让两个 Pi 实例互不相斥；仅为旧调用点保留。
   */
  readonly directory?: string | undefined;
  /** 覆盖共享锁根；只应由测试或托管宿主使用。 */
  readonly lockRoot?: string | undefined;
  /** 已规范化的目标文件路径；锁身份只由它决定。 */
  readonly targetPath: string;
  readonly io?: PathLockIo;
  readonly clock?: PathLockClock;
  readonly timeoutMs?: number;
  readonly retryMs?: number;
  readonly staleMs?: number;
}

export type PathLockRevalidation =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "lock-lost" | "target-changed" | "target-unreadable";
    };

export interface PathLockHandle {
  /** 持锁时看到的目标指纹；调用方在恢复写入前用它比对磁盘是否仍是同一状态。 */
  readonly target: TargetFingerprint;
  release(): Promise<void>;
  /**
   * 人工审批或其他长时间等待后、真正写入之前调用。锁仍是自己的 token 且目标指纹与
   * `target` 完全一致才放行；任一失配都必须拒绝本次覆写，绝不无锁或无校验地继续。
   */
  revalidate(): Promise<PathLockRevalidation>;
}

const isErrno = (error: unknown, code: string): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === code;

const contentDigest = (content: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(content).digest("hex");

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
    for (let attempt = 0; ; attempt += 1) {
      try {
        await NodeFSP.unlink(path);
        return;
      } catch (error) {
        if (isErrno(error, "ENOENT")) return;
        const retryable = isErrno(error, "EPERM") || isErrno(error, "EBUSY");
        if (!retryable || attempt >= 5) throw error;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
  },
  fingerprint: async (path) => {
    try {
      const stat = await NodeFSP.stat(path);
      const content = await NodeFSP.readFile(path);
      return { exists: true, mtimeMs: stat.mtimeMs, size: stat.size, hash: contentDigest(content) };
    } catch (error) {
      if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) return { exists: false };
      throw error;
    }
  },
  isProcessAlive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      // EPERM 说明进程存在但属于别人：无法证明已死，就不接管。
      return !isErrno(error, "ESRCH");
    }
  },
};

const nodePathLockClock: PathLockClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

const WINDOWS_STYLE_PATH = /^(?:[A-Za-z]:[\\/]|\\\\|\/\/)/u;

/** 规范化并折叠锁身份：同一 Windows/macOS 文件的不同大小写或分隔符写法必须落到同一把锁。 */
export function normalizeLockTarget(targetPath: string): string {
  const windowsStyle = WINDOWS_STYLE_PATH.test(targetPath);
  const pathApi = windowsStyle ? NodePath.win32 : NodePath;
  let normalized = pathApi.normalize(targetPath);
  if (windowsStyle) normalized = normalized.replaceAll("\\", "/");
  const platform = NodeOS.platform();
  const caseInsensitive = windowsStyle || platform === "win32" || platform === "darwin";
  if (caseInsensitive) normalized = normalized.toLowerCase();
  while (
    normalized.length > 1 &&
    normalized.endsWith("/") &&
    !/^[a-z]:\/$/u.test(normalized) &&
    normalized !== "//"
  ) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

/** 锁文件名用规范化目标路径的摘要，避免长路径与文件名分隔符进入锁目录。 */
export function pathLockFile(lockRoot: string, targetPath: string): string {
  const digest = contentDigest(Buffer.from(normalizeLockTarget(targetPath), "utf8"));
  return NodePath.join(lockRoot, `${digest.slice(0, 40)}.lock`);
}

interface LockRecord {
  readonly pid?: number | undefined;
  readonly token?: string | undefined;
}

function parseRecord(contents: string): LockRecord {
  try {
    const value = JSON.parse(contents) as { readonly pid?: unknown; readonly token?: unknown };
    return {
      pid: typeof value.pid === "number" ? value.pid : undefined,
      token: typeof value.token === "string" && value.token.length > 0 ? value.token : undefined,
    };
  } catch {
    return {};
  }
}

const sameTarget = (expected: TargetFingerprint, current: TargetFingerprint): boolean => {
  if (!expected.exists || !current.exists) return expected.exists === current.exists;
  return (
    expected.mtimeMs === current.mtimeMs &&
    expected.size === current.size &&
    expected.hash === current.hash
  );
};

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
  const lockPath = pathLockFile(options.lockRoot ?? sharedPathLockRoot(), options.targetPath);
  const token = `${process.pid}-${clock.now()}-${NodeCrypto.randomUUID()}`;
  const contents = JSON.stringify({ pid: process.pid, createdAt: clock.now(), token });
  await io.makeDirectory(NodePath.dirname(lockPath));

  const deadline = clock.now() + timeoutMs;
  for (;;) {
    if (await io.createExclusive(lockPath, contents)) {
      let target: TargetFingerprint;
      try {
        // 持锁后再取指纹：从这一刻到 revalidate 之间，任何磁盘变化都不是自己造成的。
        target = await io.fingerprint(options.targetPath);
      } catch (error) {
        await releaseOwnedLock(io, lockPath, token);
        throw error;
      }
      return {
        target,
        release: () => releaseOwnedLock(io, lockPath, token),
        revalidate: () =>
          revalidateOwnedLock({
            io,
            lockPath,
            token,
            targetPath: options.targetPath,
            target,
          }),
      };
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
  // 过期只说明持有者很久没动，不说明它已退出：人工审批可能停了十几分钟。
  if (await liveHolder(io, lockPath)) return false;
  // 删除前复核 mtime：若别人刚接管并写入新锁，不能把它一起删掉。
  const confirmed = await io.statMtimeMs(lockPath);
  if (confirmed !== observed) return false;
  await io.remove(lockPath);
  return true;
}

async function liveHolder(io: PathLockIo, lockPath: string): Promise<boolean> {
  let contents: string;
  try {
    contents = await io.readFile(lockPath);
  } catch {
    return false;
  }
  const pid = parseRecord(contents).pid;
  return pid !== undefined && io.isProcessAlive(pid);
}

async function releaseOwnedLock(io: PathLockIo, lockPath: string, token: string): Promise<void> {
  try {
    // 锁可能已被判定过期并由别的进程接管：只释放自己 token 的文件。
    if (parseRecord(await io.readFile(lockPath)).token !== token) return;
    await io.remove(lockPath);
  } catch {
    // 文件已消失或不可读时没有可释放的锁。
  }
}

async function revalidateOwnedLock(input: {
  readonly io: PathLockIo;
  readonly lockPath: string;
  readonly token: string;
  readonly targetPath: string;
  readonly target: TargetFingerprint;
}): Promise<PathLockRevalidation> {
  let contents: string;
  try {
    contents = await input.io.readFile(input.lockPath);
  } catch {
    return { ok: false, reason: "lock-lost" };
  }
  if (parseRecord(contents).token !== input.token) return { ok: false, reason: "lock-lost" };
  let current: TargetFingerprint;
  try {
    current = await input.io.fingerprint(input.targetPath);
  } catch {
    return { ok: false, reason: "target-unreadable" };
  }
  // mtime 也要相等：删除后按同内容重建的文件已经换了一个人写，不能当作自己看到的那个。
  if (!sameTarget(input.target, current)) return { ok: false, reason: "target-changed" };
  return { ok: true };
}
