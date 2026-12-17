// 职责：守住跨进程路径锁：共享锁根、同一路径串行、活着的持有者不被接管、超时拒绝、只释放自己的锁。
// 边界：内存锁 IO 与手动/逻辑时钟，不启动 Pi 进程，也不使用真实定时器。
// 不变量：第二把锁只在第一把释放后到手；活着的持有者永不被过期接管；revalidate 同时校验 token 与目标指纹；
// 同一路径的大小写/分隔符变体在 Windows/macOS 语义下落到同一锁文件。

import * as fc from "fast-check";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- 跨平台路径分隔符断言
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  SHARED_PATH_LOCK_ROOT,
  acquirePathLock,
  normalizeLockTarget,
  pathLockFile,
  sharedPathLockRoot,
  type PathLockClock,
  type PathLockIo,
  type TargetFingerprint,
} from "./pathLock.ts";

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
  readonly targets = new Map<string, TargetFingerprint>();
  readonly alive = new Set<number>();
  readonly readErrors = new Map<string, Error>();
  readonly removeErrors = new Map<string, Error>();
  readonly removedPaths: Array<string> = [];
  readonly renamedPaths: Array<{ readonly from: string; readonly to: string }> = [];
  beforeRename: ((from: string, to: string) => Promise<void> | void) | undefined;
  fingerprintError: Error | undefined;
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
    const injected = this.readErrors.get(path);
    if (injected !== undefined) throw injected;
    const file = this.files.get(path);
    if (file === undefined) throw missing(path);
    return file.contents;
  }

  async statMtimeMs(path: string): Promise<number | undefined> {
    return this.files.get(path)?.mtimeMs;
  }

  async remove(path: string): Promise<void> {
    const injected = this.removeErrors.get(path);
    if (injected !== undefined) throw injected;
    this.removedPaths.push(path);
    this.files.delete(path);
  }

  async rename(from: string, to: string): Promise<void> {
    if (this.beforeRename !== undefined) await this.beforeRename(from, to);
    const file = this.files.get(from);
    if (file === undefined) throw missing(from);
    this.files.delete(from);
    this.files.set(to, { ...file });
    this.renamedPaths.push({ from, to });
  }

  async link(existingPath: string, newPath: string): Promise<void> {
    const file = this.files.get(existingPath);
    if (file === undefined) throw missing(existingPath);
    if (this.files.has(newPath)) {
      throw Object.assign(new Error(`EEXIST: ${newPath}`), { code: "EEXIST" });
    }
    this.files.set(newPath, { ...file });
  }

  async fingerprint(path: string): Promise<TargetFingerprint> {
    if (this.fingerprintError !== undefined) throw this.fingerprintError;
    return this.targets.get(path) ?? { exists: false };
  }

  isProcessAlive(pid: number): boolean {
    return pid === process.pid || this.alive.has(pid);
  }

  /** 伪造目标文件：哈希就用内容本身，测试只需要可比性。 */
  writeTarget(path: string, content: string, mtimeMs: number): void {
    this.targets.set(path, {
      exists: true,
      mtimeMs,
      size: content.length,
      hash: content,
    });
  }

  dropTarget(path: string): void {
    this.targets.delete(path);
  }

  /** 把锁文件换成另一个持有者的记录，并把它推到过期。 */
  expireLock(lockPath: string, pid: number, mtimeMs: number): void {
    this.files.set(lockPath, {
      contents: JSON.stringify({ pid, createdAt: mtimeMs, token: `holder-${pid}` }),
      mtimeMs,
    });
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

const TARGET = "/ws/src/app.ts";
const LOCK_ROOT = "/shared/state/path-locks";

describe("acquirePathLock", () => {
  it("serializes two acquisitions on the same canonical path", async () => {
    const clock = new ManualClock();
    const io = new MemoryLockIo(() => clock.now());
    const options = { directory: "/state", lockRoot: LOCK_ROOT, targetPath: TARGET, io, clock };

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
      lockRoot: LOCK_ROOT,
      targetPath: TARGET,
      io,
      clock,
    });
    expect(first).toBeDefined();

    const other = await acquirePathLock({
      directory: "/state",
      lockRoot: LOCK_ROOT,
      targetPath: "/ws/src/other.ts",
      io,
      clock,
      timeoutMs: 10,
    });
    expect(other).toBeDefined();

    await first!.release();
    await other!.release();
  });

  it("shares one lock file across instances that have their own state directory", async () => {
    const { clock, now } = autoClock();
    const io = new MemoryLockIo(now);
    const common = { lockRoot: LOCK_ROOT, targetPath: TARGET, io, clock };
    const first = await acquirePathLock({ ...common, directory: "/state/pi-instance-a" });
    expect(first).toBeDefined();
    expect([...io.files.keys()]).toEqual([pathLockFile(LOCK_ROOT, TARGET)]);

    // 第二个 Pi 实例有自己的 agentDir；锁身份只由规范路径决定，所以必须被拒绝。
    const second = await acquirePathLock({
      ...common,
      directory: "/state/pi-instance-b",
      timeoutMs: 120,
      retryMs: 20,
    });
    expect(second).toBeUndefined();
    expect(io.files.size).toBe(1);

    await first!.release();
  });

  it("never takes over a lock whose recorded process is still alive", async () => {
    const { clock, now } = autoClock();
    const io = new MemoryLockIo(now);
    const options = {
      directory: "/state",
      lockRoot: LOCK_ROOT,
      targetPath: TARGET,
      io,
      clock,
      staleMs: 100,
    };
    const held = await acquirePathLock(options);
    expect(held).toBeDefined();
    // 人工审批耗时越过 stale 阈值，但持有进程还活着：绝不能接管。
    const lockPath = pathLockFile(LOCK_ROOT, TARGET);
    io.expireLock(lockPath, 424_242, clock.now() - 10_000);
    io.alive.add(424_242);

    const refused = await acquirePathLock({ ...options, timeoutMs: 200, retryMs: 50 });
    expect(refused).toBeUndefined();
    expect(io.files.get(lockPath)?.contents).toContain("holder-424242");
  });

  it("takes over a stale lock only after its holder process died", async () => {
    const clock = new ManualClock();
    const io = new MemoryLockIo(() => clock.now());
    const options = {
      directory: "/state",
      lockRoot: LOCK_ROOT,
      targetPath: TARGET,
      io,
      clock,
      staleMs: 100,
    };
    const first = await acquirePathLock(options);
    expect(first).toBeDefined();
    const lockPath = pathLockFile(LOCK_ROOT, TARGET);
    io.expireLock(lockPath, 424_242, clock.now() - 101);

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
    const base = { directory: "/state", lockRoot: LOCK_ROOT, targetPath: TARGET, io, clock };
    const held = await acquirePathLock(base);
    expect(held).toBeDefined();

    const refused = await acquirePathLock({ ...base, timeoutMs: 120, retryMs: 20 });
    expect(refused).toBeUndefined();
    expect(io.files.size).toBe(1);

    await held!.release();
    expect(io.files.size).toBe(0);
  });

  it("derives the lock file from the root and the canonical target only", () => {
    const file = pathLockFile(SHARED_PATH_LOCK_ROOT, TARGET);
    expect(NodePath.dirname(file)).toBe(SHARED_PATH_LOCK_ROOT);
    expect(file.endsWith(".lock")).toBe(true);
    // 目标路径本身（含分隔符）不进入文件名，只留摘要。
    expect(file).not.toContain("app.ts");
    expect(pathLockFile(SHARED_PATH_LOCK_ROOT, "/ws/src/other.ts")).not.toBe(file);
    expect(pathLockFile("/other-root", TARGET)).not.toBe(file);
    expect(pathLockFile(SHARED_PATH_LOCK_ROOT, TARGET)).toBe(file);
  });
});

describe("revalidate before resuming a write", () => {
  const acquire = async (
    io: MemoryLockIo,
    options: { readonly targetPath?: string } = {},
  ): Promise<NonNullable<Awaited<ReturnType<typeof acquirePathLock>>>> => {
    const handle = await acquirePathLock({
      directory: "/state",
      lockRoot: LOCK_ROOT,
      targetPath: options.targetPath ?? TARGET,
      io,
      clock: { now: () => 0, sleep: async () => undefined },
      timeoutMs: 0,
    });
    expect(handle).toBeDefined();
    return handle!;
  };

  it("allows the resume when the lock and the target file are unchanged", async () => {
    const io = new MemoryLockIo(() => 0);
    io.writeTarget(TARGET, "one\n", 1_000);
    const handle = await acquire(io);
    expect(handle.target).toEqual({ exists: true, mtimeMs: 1_000, size: 4, hash: "one\n" });

    expect(await handle.revalidate()).toEqual({ ok: true });
    await handle.release();
  });

  it("fails closed when another session took the lock over", async () => {
    const io = new MemoryLockIo(() => 0);
    io.writeTarget(TARGET, "one\n", 1_000);
    const handle = await acquire(io);
    io.expireLock(pathLockFile(LOCK_ROOT, TARGET), 999_999, 0);

    expect(await handle.revalidate()).toEqual({ ok: false, reason: "lock-lost" });
    expect(await handle.revalidate()).toMatchObject({ ok: false });
  });

  it("fails closed when the target changed, vanished, or was rebuilt from the same bytes", async () => {
    const io = new MemoryLockIo(() => 0);
    io.writeTarget(TARGET, "one\n", 1_000);
    const handle = await acquire(io);

    io.writeTarget(TARGET, "two\n", 2_000);
    expect(await handle.revalidate()).toEqual({ ok: false, reason: "target-changed" });

    io.dropTarget(TARGET);
    expect(await handle.revalidate()).toEqual({ ok: false, reason: "target-changed" });

    // 删除后按同一内容重建：内容哈希回来了，mtime 变了，仍然不是同一个文件状态。
    io.writeTarget(TARGET, "one\n", 3_000);
    expect(await handle.revalidate()).toEqual({ ok: false, reason: "target-changed" });
    await handle.release();
  });

  it("fails closed when a new file appeared under a lock taken before it existed", async () => {
    const io = new MemoryLockIo(() => 0);
    const handle = await acquire(io);
    expect(handle.target).toEqual({ exists: false });

    io.writeTarget(TARGET, "created by someone else\n", 500);
    expect(await handle.revalidate()).toEqual({ ok: false, reason: "target-changed" });
    await handle.release();
  });

  it("fails closed when the target cannot be read back", async () => {
    const io = new MemoryLockIo(() => 0);
    io.writeTarget(TARGET, "one\n", 1_000);
    const handle = await acquire(io);
    io.fingerprintError = Object.assign(new Error("EACCES: denied"), { code: "EACCES" });

    expect(await handle.revalidate()).toEqual({ ok: false, reason: "target-unreadable" });
    await handle.release();
  });

  it("does not hand out a lock it cannot fingerprint", async () => {
    const io = new MemoryLockIo(() => 0);
    io.fingerprintError = Object.assign(new Error("EACCES: denied"), { code: "EACCES" });
    await expect(
      acquirePathLock({
        directory: "/state",
        lockRoot: LOCK_ROOT,
        targetPath: TARGET,
        io,
        clock: { now: () => 0, sleep: async () => undefined },
        timeoutMs: 0,
      }),
    ).rejects.toThrow("EACCES");
    expect(io.files.size).toBe(0);
  });
});

describe("cross-platform lock identity", () => {
  it("folds Windows/macOS case and separator variants to one lock file", () => {
    const root = "/shared/state/path-locks";
    expect(pathLockFile(root, "C:\\Repo\\Src\\app.ts")).toBe(
      pathLockFile(root, "c:/repo/src/APP.ts"),
    );
    expect(pathLockFile(root, "C:\\Repo\\Src\\").startsWith(root)).toBe(true);
  });

  it("prefers N9CODE_HOME for the shared lock root and falls back to ~/.n9", () => {
    expect(sharedPathLockRoot({ N9CODE_HOME: "/custom/n9" })).toBe(
      NodePath.join("/custom/n9", "path-locks"),
    );
    expect(
      sharedPathLockRoot({ N9CODE_HOME: "  " }).endsWith(NodePath.join(".n9", "path-locks")),
    ).toBe(true);
  });

  it("holds lock identity over generated drive and UNC variants", () => {
    const segment = fc.stringMatching(/^[A-Za-z0-9_-]{1,8}$/u);
    const variant = fc.oneof(
      fc.tuple(segment, segment).map(([a, b]) => ({
        upper: `C:\\${a.toUpperCase()}\\${b.toUpperCase()}\\File.TS`,
        lower: `c:/${a.toLowerCase()}/${b.toLowerCase()}/file.ts`,
      })),
      fc.tuple(segment, segment).map(([a, b]) => ({
        upper: `\\\\SERVER\\Share\\${a.toUpperCase()}\\${b.toUpperCase()}\\File.TS`,
        lower: `//server/share/${a.toLowerCase()}/${b.toLowerCase()}/file.ts`,
      })),
    );
    fc.assert(
      fc.property(variant, ({ upper, lower }) => {
        expect(pathLockFile(SHARED_PATH_LOCK_ROOT, upper)).toBe(
          pathLockFile(SHARED_PATH_LOCK_ROOT, lower),
        );
      }),
      { numRuns: 60 },
    );
  });

  it("normalizes trailing separators without collapsing filesystem roots", () => {
    expect(normalizeLockTarget("/ws/dir/")).toBe(normalizeLockTarget("/ws/dir"));
    expect(normalizeLockTarget("/")).toBe("/");
    expect(normalizeLockTarget("C:\\")).toMatch(/^[a-z]:\/$/u);
  });
});

describe("path lock properties", () => {
  type LockHandle = NonNullable<Awaited<ReturnType<typeof acquirePathLock>>>;
  const target = "/ws/src/shared.ts";
  const otherTarget = "/ws/src/other.ts";

  it("∀ acquire/release/touch sequences: one holder per canonical target and only its own release frees it", async () => {
    const stepArb = fc.record({
      kind: fc.constantFrom("acquire" as const, "release" as const, "touch" as const),
      target: fc.constantFrom(target, otherTarget),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 24 }), async (steps) => {
        const { clock, now } = autoClock();
        const io = new MemoryLockIo(now);
        const handles = new Map<string, LockHandle>();
        let touchCounter = 0;
        const acquire = (targetPath: string) =>
          acquirePathLock({
            directory: "/state",
            lockRoot: LOCK_ROOT,
            targetPath,
            io,
            clock,
            timeoutMs: 0,
          });
        for (const step of steps) {
          const lockPath = pathLockFile(LOCK_ROOT, step.target);
          if (step.kind === "acquire") {
            const held = handles.get(lockPath);
            const contents = io.files.get(lockPath)?.contents;
            const handle = await acquire(step.target);
            if (held !== undefined) {
              expect(handle).toBeUndefined();
              expect(io.files.get(lockPath)?.contents).toBe(contents);
            } else {
              expect(handle).toBeDefined();
              handles.set(lockPath, handle!);
              expect(io.files.has(lockPath)).toBe(true);
              expect(await handle!.revalidate()).toEqual({ ok: true });
            }
          } else if (step.kind === "release") {
            const handle = handles.get(lockPath);
            if (handle !== undefined) {
              await handle.release();
              handles.delete(lockPath);
              expect(io.files.has(lockPath)).toBe(false);
            }
          } else {
            touchCounter += 1;
            io.writeTarget(step.target, `touch-${touchCounter}`, now() + touchCounter);
            const handle = handles.get(lockPath);
            if (handle !== undefined) {
              expect(await handle.revalidate()).toEqual({ ok: false, reason: "target-changed" });
            }
          }
        }
        for (const handle of handles.values()) await handle.release();
        expect(io.files.size).toBe(0);
      }),
      { numRuns: 25 },
    );
  });

  it("∀ target state transitions: revalidate fails closed on any fingerprint change and passes only unchanged", async () => {
    const initialArb = fc.record({
      content: fc.string({ maxLength: 16 }),
      mtime: fc.nat({ max: 10_000 }),
      size: fc.nat({ max: 64 }),
      exists: fc.boolean(),
    });
    const mutationArb = fc.array(
      fc.constantFrom(
        "none" as const,
        "content" as const,
        "mtime" as const,
        "size" as const,
        "exists" as const,
      ),
      { maxLength: 8 },
    );
    await fc.assert(
      fc.asyncProperty(initialArb, mutationArb, async (initial, mutations) => {
        const io = new MemoryLockIo(() => 0);
        const writeFingerprint = (state: typeof initial) => {
          if (state.exists) {
            io.targets.set(TARGET, {
              exists: true,
              mtimeMs: state.mtime,
              size: state.size,
              hash: state.content,
            });
          } else {
            io.targets.delete(TARGET);
          }
        };
        writeFingerprint(initial);
        const handle = await acquirePathLock({
          directory: "/state",
          lockRoot: LOCK_ROOT,
          targetPath: TARGET,
          io,
          clock: { now: () => 0, sleep: async () => undefined },
          timeoutMs: 0,
        });
        expect(handle).toBeDefined();
        let { content, mtime, size, exists } = initial;
        for (const mutation of mutations) {
          if (mutation === "content") content = `${content}x`;
          else if (mutation === "mtime") mtime += 1;
          else if (mutation === "size") size += 1;
          else if (mutation === "exists") exists = !exists;
          writeFingerprint({ content, mtime, size, exists });
          const changed =
            initial.exists !== exists ||
            (initial.exists &&
              (initial.content !== content || initial.mtime !== mtime || initial.size !== size));
          expect(await handle!.revalidate()).toEqual(
            changed ? { ok: false, reason: "target-changed" } : { ok: true },
          );
        }
        await handle!.release();
      }),
      { numRuns: 25 },
    );
  });
});

describe("stale lock takeover safety", () => {
  const errorWithCode = (message: string, code: string): Error =>
    Object.assign(new Error(message), { code });

  it("quarantines the stale lock before deleting instead of unlinking the canonical path", async () => {
    const { clock, now } = autoClock();
    const io = new MemoryLockIo(now);
    const lockPath = pathLockFile(LOCK_ROOT, TARGET);
    io.expireLock(lockPath, 424_242, now() - 10_000);
    const handle = await acquirePathLock({
      lockRoot: LOCK_ROOT,
      targetPath: TARGET,
      io,
      clock,
      staleMs: 100,
      timeoutMs: 0,
    });
    expect(handle).toBeDefined();
    expect(io.files.has(lockPath)).toBe(true);
    expect(io.renamedPaths).toHaveLength(1);
    expect(io.renamedPaths[0]?.from).toBe(lockPath);
    expect(io.renamedPaths[0]?.to).toContain(".quarantine-");
    expect(io.removedPaths).toEqual([io.renamedPaths[0]!.to]);
    expect(io.removedPaths).not.toContain(lockPath);
    await handle!.release();
  });

  it("restores a newly created lock when stale takeover atomically captures it by mistake", async () => {
    const { clock, now } = autoClock();
    const io = new MemoryLockIo(now);
    const lockPath = pathLockFile(LOCK_ROOT, TARGET);
    io.expireLock(lockPath, 424_242, now() - 10_000);
    io.beforeRename = () => {
      // 另一个进程在我方 rename 之前刚接管的活锁。
      io.expireLock(lockPath, 555_555, now());
      io.alive.add(555_555);
    };
    const handle = await acquirePathLock({
      lockRoot: LOCK_ROOT,
      targetPath: TARGET,
      io,
      clock,
      staleMs: 100,
      timeoutMs: 0,
    });
    expect(handle).toBeUndefined();
    expect(io.files.get(lockPath)?.contents).toContain("holder-555555");
    expect(io.files.size).toBe(1);
    expect([...io.files.keys()]).toEqual([lockPath]);
  });

  it("∀ stale locks: concurrent takeover never unlinks a freshly established lock", async () => {
    const ids = fc.sample(fc.integer({ min: 1, max: 100_000 }), {
      numRuns: 250,
      seed: 0x71a2_0f9c,
    });
    for (const holderPid of ids) {
      const { clock, now } = autoClock();
      const io = new MemoryLockIo(now);
      const lockPath = pathLockFile(LOCK_ROOT, TARGET);
      io.expireLock(lockPath, holderPid, now() - 10_000);
      let replaced = false;
      io.beforeRename = () => {
        if (replaced) return;
        replaced = true;
        io.expireLock(lockPath, holderPid + 1_000_000, now());
        io.alive.add(holderPid + 1_000_000);
      };
      const handle = await acquirePathLock({
        lockRoot: LOCK_ROOT,
        targetPath: TARGET,
        io,
        clock,
        staleMs: 100,
        timeoutMs: 0,
      });
      expect(handle).toBeUndefined();
      expect(io.files.has(lockPath)).toBe(true);
      expect(io.files.get(lockPath)?.contents).toContain(`holder-${holderPid + 1_000_000}`);
      expect(io.files.size).toBe(1);
    }
  });

  it("fails closed when the stale lock cannot be read or parsed", async () => {
    for (const corrupt of [
      () => {
        const io = new MemoryLockIo(() => 0);
        const lockPath = pathLockFile(LOCK_ROOT, TARGET);
        io.expireLock(lockPath, 424_242, -10_000);
        io.readErrors.set(lockPath, errorWithCode("EACCES: denied", "EACCES"));
        return io;
      },
      () => {
        const io = new MemoryLockIo(() => 0);
        const lockPath = pathLockFile(LOCK_ROOT, TARGET);
        io.files.set(lockPath, { contents: "{not json", mtimeMs: -10_000 });
        return io;
      },
      () => {
        const io = new MemoryLockIo(() => 0);
        const lockPath = pathLockFile(LOCK_ROOT, TARGET);
        io.files.set(lockPath, { contents: JSON.stringify({ token: "x" }), mtimeMs: -10_000 });
        return io;
      },
    ]) {
      const io = corrupt();
      const lockPath = pathLockFile(LOCK_ROOT, TARGET);
      const before = io.files.get(lockPath);
      const handle = await acquirePathLock({
        lockRoot: LOCK_ROOT,
        targetPath: TARGET,
        io,
        clock: { now: () => 0, sleep: async () => undefined },
        staleMs: 100,
        timeoutMs: 0,
      });
      expect(handle).toBeUndefined();
      expect(io.files.get(lockPath)).toEqual(before);
    }
  });

  it("lets exactly one of two concurrent takers acquire a stale lock", async () => {
    const { clock, now } = autoClock();
    const io = new MemoryLockIo(now);
    const lockPath = pathLockFile(LOCK_ROOT, TARGET);
    io.expireLock(lockPath, 424_242, now() - 10_000);
    const options = {
      lockRoot: LOCK_ROOT,
      targetPath: TARGET,
      io,
      clock,
      staleMs: 100,
      timeoutMs: 200,
      retryMs: 20,
    };
    const [first, second] = await Promise.all([acquirePathLock(options), acquirePathLock(options)]);
    const winners = [first, second].filter((handle) => handle !== undefined);
    expect(winners).toHaveLength(1);
    expect(io.files.has(lockPath)).toBe(true);
    expect([...io.files.keys()]).toEqual([lockPath]);
    await winners[0]!.release();
    expect(io.files.has(lockPath)).toBe(false);
  });

  it("reports release failures instead of silently swallowing them", async () => {
    const { clock, now } = autoClock();
    const io = new MemoryLockIo(now);
    const handle = await acquirePathLock({
      lockRoot: LOCK_ROOT,
      targetPath: TARGET,
      io,
      clock,
      timeoutMs: 0,
    });
    expect(handle).toBeDefined();
    const lockPath = pathLockFile(LOCK_ROOT, TARGET);
    io.readErrors.set(lockPath, errorWithCode("EACCES: read denied", "EACCES"));
    await expect(handle!.release()).rejects.toThrow("EACCES");
    io.readErrors.delete(lockPath);
    io.removeErrors.set(lockPath, errorWithCode("EPERM: unlink denied", "EPERM"));
    await expect(handle!.release()).rejects.toThrow("EPERM");
    io.removeErrors.delete(lockPath);
    await handle!.release();
    expect(io.files.has(lockPath)).toBe(false);
  });
});
