// 职责：守住跨进程路径锁：同一路径串行、过期锁可接管、等待超时拒绝、只释放自己的锁。
// 边界：内存锁 IO 与手动/逻辑时钟，不启动 Pi 进程，也不使用真实定时器。
// 不变量：第二把锁只在第一把释放后到手；超时返回 undefined；被接管后原持有者释放不删除新锁。

import { describe, expect, it } from "vite-plus/test";

import { acquirePathLock, pathLockFile, type PathLockClock, type PathLockIo } from "./pathLock.ts";

const flush = async (): Promise<void> => {
  for (let index = 0; index < 20; index++) await Promise.resolve();
};

const missing = (path: string): Error =>
  Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });

interface LockFile {
  contents: string;
  mtimeMs: number;
}

class MemoryLockIo implements PathLockIo {
  readonly files = new Map<string, LockFile>();
  readonly directories = new Set<string>();
  private readonly now: () => number;

  constructor(now: () => number) {
    this.now = now;
  }

  async makeDirectory(path: string): Promise<void> {
    this.directories.add(path);
  }

  async createExclusive(path: string, contents: string): Promise<boolean> {
    if (this.files.has(path)) return false;
    this.files.set(path, { contents, mtimeMs: this.now() });
    return true;
  }

  async readFile(path: string): Promise<string> {
    const file = this.files.get(path);
    if (file === undefined) throw missing(path);
    return file.contents;
  }

  async statMtimeMs(path: string): Promise<number | undefined> {
    return this.files.get(path)?.mtimeMs;
  }

  async remove(path: string): Promise<void> {
    this.files.delete(path);
  }

  touch(path: string, mtimeMs: number): void {
    const file = this.files.get(path);
    if (file !== undefined) file.mtimeMs = mtimeMs;
  }
}

/** 手动时钟：sleep 挂起，tick 推进到最早的到期时间并唤醒全部等待者。 */
class ManualClock implements PathLockClock {
  nowMs: number;
  private readonly sleepers: Array<{ readonly at: number; readonly resolve: () => void }> = [];

  constructor(start = 0) {
    this.nowMs = start;
  }

  now(): number {
    return this.nowMs;
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.sleepers.push({ at: this.nowMs + ms, resolve });
    });
  }

  async tick(): Promise<void> {
    const due = this.sleepers.splice(0);
    if (due.length > 0) this.nowMs = Math.max(this.nowMs, ...due.map((sleeper) => sleeper.at));
    for (const sleeper of due) sleeper.resolve();
    await flush();
  }
}

/** 自动时钟：sleep 立即推进逻辑时间，用来驱动“等到超时”的循环而不使用真实定时器。 */
function autoClock(): { readonly clock: PathLockClock; readonly now: () => number } {
  let nowMs = 0;
  return {
    now: () => nowMs,
    clock: {
      now: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms;
      },
    },
  };
}

describe("acquirePathLock", () => {
  it("serializes two acquisitions on the same canonical path", async () => {
    const clock = new ManualClock();
    const io = new MemoryLockIo(() => clock.now());
    const options = { directory: "/state", targetPath: "/ws/src/app.ts", io, clock };

    const first = await acquirePathLock(options);
    expect(first).toBeDefined();

    let secondAcquired = false;
    const secondPromise = acquirePathLock(options).then((handle) => {
      secondAcquired = true;
      return handle;
    });
    await flush();
    expect(secondAcquired).toBe(false);
    expect(io.files.size).toBe(1);

    await first!.release();
    await clock.tick();
    const second = await secondPromise;
    expect(secondAcquired).toBe(true);
    expect(second).toBeDefined();

    await second!.release();
    expect(io.files.size).toBe(0);
  });

  it("does not block acquisitions for a different target path", async () => {
    const clock = new ManualClock();
    const io = new MemoryLockIo(() => clock.now());
    const first = await acquirePathLock({
      directory: "/state",
      targetPath: "/ws/src/app.ts",
      io,
      clock,
    });
    expect(first).toBeDefined();

    const other = await acquirePathLock({
      directory: "/state",
      targetPath: "/ws/src/other.ts",
      io,
      clock,
      timeoutMs: 10,
    });
    expect(other).toBeDefined();

    await first!.release();
    await other!.release();
  });

  it("takes over a lock whose mtime is older than the stale threshold", async () => {
    const clock = new ManualClock();
    const io = new MemoryLockIo(() => clock.now());
    const options = { directory: "/state", targetPath: "/ws/src/app.ts", io, clock, staleMs: 100 };
    const first = await acquirePathLock(options);
    expect(first).toBeDefined();
    const lockPath = pathLockFile("/state", "/ws/src/app.ts");
    io.touch(lockPath, clock.now() - 101);

    const second = await acquirePathLock(options);
    expect(second).toBeDefined();

    // 接管后原持有者的 release 不能删除新锁。
    await first!.release();
    expect(io.files.has(lockPath)).toBe(true);
    await second!.release();
    expect(io.files.has(lockPath)).toBe(false);
  });

  it("returns undefined when the wait exceeds the timeout instead of proceeding", async () => {
    const { clock, now } = autoClock();
    const io = new MemoryLockIo(now);
    const base = { directory: "/state", targetPath: "/ws/src/app.ts", io, clock };
    const held = await acquirePathLock(base);
    expect(held).toBeDefined();

    const refused = await acquirePathLock({ ...base, timeoutMs: 120, retryMs: 20 });
    expect(refused).toBeUndefined();
    expect(io.files.size).toBe(1);

    await held!.release();
    expect(io.files.size).toBe(0);
  });
});
