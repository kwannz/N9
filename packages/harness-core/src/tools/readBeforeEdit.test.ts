// 职责：守住 I16：写入被接受时磁盘哈希等于该会话最近一次读取或自身写入的哈希，校验与写入同锁。
// 边界：属性测试用内存文件系统与真实调度器组合，不启动 Pi 进程；软链接/大小写由指纹层保证。
// 不变量：并发两个会话对同一文件不会都成功；自身写入（含格式化）后下一次编辑不被拒；被拒后重读可编辑。

import { describe, expect, it } from "vite-plus/test";

import { WriteBatchScheduler } from "./execution.ts";
import { preflightToolBatch } from "./preflight.ts";
import {
  FileWriteGate,
  T4_TOOL_CONTRACT_REJECTION_REASON,
  admitFileWrite,
} from "./readBeforeEdit.ts";
import type { FileSnapshotIo } from "./fingerprint.ts";

class MemoryFileIo implements FileSnapshotIo {
  readonly files = new Map<string, string>();
  readonly links = new Map<string, string>();
  readonly entries = new Map<string, ReadonlyArray<string>>();

  async realpath(path: string): Promise<string> {
    const linked = this.links.get(path);
    if (linked !== undefined) return linked;
    if (this.files.has(path) || this.entries.has(path)) return path;
    const folded = path.toLowerCase();
    for (const known of [...this.files.keys(), ...this.entries.keys()]) {
      if (known.toLowerCase() === folded) return path;
    }
    const parent = path.slice(0, path.lastIndexOf("/")) || "/";
    const linkedParent = this.links.get(parent);
    if (linkedParent !== undefined) {
      return `${linkedParent}/${path.slice(parent.length + 1)}`;
    }
    throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
  }

  async readdir(path: string): Promise<ReadonlyArray<string>> {
    return this.entries.get(path) ?? [];
  }

  async readFile(path: string): Promise<Uint8Array> {
    const real = this.links.get(path) ?? path;
    const content = this.files.get(real);
    if (content === undefined) {
      throw Object.assign(new Error(`ENOENT: ${real}`), { code: "ENOENT" });
    }
    return Buffer.from(content, "utf8");
  }

  write(path: string, content: string): void {
    this.files.set(path, content);
  }
}

function workspaceIo(): MemoryFileIo {
  const io = new MemoryFileIo();
  io.entries.set("/", ["ws"]);
  io.entries.set("/ws", ["src", "link.ts"]);
  io.entries.set("/ws/src", ["app.ts"]);
  io.files.set("/ws/src/app.ts", "one\n");
  io.links.set("/ws/link.ts", "/ws/src/app.ts");
  return io;
}

/** 固定种子的 xorshift32，给属性测试提供可复现的任意输入。 */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

interface AttemptResult {
  readonly accepted: boolean;
  readonly reason?: string;
}

async function attemptWrite(input: {
  readonly scheduler: WriteBatchScheduler;
  readonly gate: FileWriteGate;
  readonly io: MemoryFileIo;
  readonly sessionId: string;
  readonly tool: "edit" | "write";
  readonly path: string;
  readonly content: string;
  readonly format?: (content: string) => string;
}): Promise<AttemptResult> {
  const batch = await input.scheduler.beginBatch([input.tool]);
  try {
    const admission = await input.gate.admit({
      sessionId: input.sessionId,
      tool: input.tool,
      path: input.path,
      cwd: "/ws",
    });
    if (admission.admission === "reject") {
      return { accepted: false, reason: admission.reason };
    }
    const written = input.format === undefined ? input.content : input.format(input.content);
    input.io.write(admission.canonicalPath, written);
    // Yield between write and re-snapshot so a broken mutex would interleave.
    await Promise.resolve();
    await input.gate.commitOwnWrite(input.sessionId, admission.canonicalPath);
    return { accepted: true };
  } finally {
    batch.complete();
  }
}

describe("admitFileWrite", () => {
  it("rejects an edit of a file no session has read", () => {
    const decision = admitFileWrite({
      tool: "edit",
      exists: true,
      priorHash: undefined,
      diskHash: "disk",
    });
    expect(decision).toEqual({
      admission: "reject",
      cause: "unread",
      reason: T4_TOOL_CONTRACT_REJECTION_REASON,
    });
  });

  it("rejects an overwrite of an existing file that was not read", () => {
    const decision = admitFileWrite({
      tool: "write",
      exists: true,
      priorHash: undefined,
      diskHash: "disk",
    });
    expect(decision.admission).toBe("reject");
  });

  it("allows creating a new file without a read", () => {
    expect(
      admitFileWrite({ tool: "write", exists: false, priorHash: undefined, diskHash: undefined }),
    ).toEqual({ admission: "allow" });
  });

  it("rejects when the disk hash moved since the read", () => {
    const decision = admitFileWrite({
      tool: "edit",
      exists: true,
      priorHash: "read",
      diskHash: "changed",
    });
    expect(decision).toMatchObject({ admission: "reject", cause: "changed" });
  });

  it("allows when the disk hash equals the session's last read or own write", () => {
    expect(
      admitFileWrite({ tool: "edit", exists: true, priorHash: "hash", diskHash: "hash" }),
    ).toEqual({ admission: "allow" });
  });
});

describe("FileWriteGate", () => {
  it("does not treat another session's read as authorization", async () => {
    const io = workspaceIo();
    const gate = new FileWriteGate(io);
    await gate.recordRead({ sessionId: "a", path: "/ws/src/app.ts", cwd: "/ws" });
    const decision = await gate.admit({
      sessionId: "b",
      tool: "edit",
      path: "/ws/link.ts",
      cwd: "/ws",
    });
    expect(decision).toMatchObject({ admission: "reject", cause: "unread" });
  });

  it("admits a read path, a symlink to it, and a case variant as the same file", async () => {
    const io = workspaceIo();
    const gate = new FileWriteGate(io);
    await gate.recordRead({ sessionId: "a", path: "/ws/src/app.ts", cwd: "/ws" });
    for (const path of ["/ws/src/app.ts", "/ws/link.ts", "/WS/SRC/APP.TS"]) {
      expect(await gate.admit({ sessionId: "a", tool: "edit", path, cwd: "/ws" })).toMatchObject({
        admission: "allow",
      });
    }
  });

  it("rejects after an external change and allows after a re-read", async () => {
    const io = workspaceIo();
    const gate = new FileWriteGate(io);
    await gate.recordRead({ sessionId: "a", path: "/ws/src/app.ts", cwd: "/ws" });
    io.write("/ws/src/app.ts", "externally changed\n");
    expect(
      await gate.admit({ sessionId: "a", tool: "edit", path: "/ws/src/app.ts", cwd: "/ws" }),
    ).toMatchObject({ admission: "reject", cause: "changed" });
    await gate.recordRead({ sessionId: "a", path: "/ws/src/app.ts", cwd: "/ws" });
    expect(
      await gate.admit({ sessionId: "a", tool: "edit", path: "/ws/src/app.ts", cwd: "/ws" }),
    ).toMatchObject({ admission: "allow" });
  });
});

describe("preflightToolBatch", () => {
  it("passes read-only tools through without touching the fingerprint table", async () => {
    const io = workspaceIo();
    const gate = new FileWriteGate(io);
    const decisions = await preflightToolBatch({
      sessionId: "a",
      cwd: "/ws",
      calls: [
        { toolCallId: "1", toolName: "read", input: { path: "/ws/src/app.ts" } },
        { toolCallId: "2", toolName: "grep", input: { pattern: "app" } },
      ],
      gate,
    });
    expect(decisions.get("1")).toEqual({ kind: "pass" });
    expect(decisions.get("2")).toEqual({ kind: "pass" });
  });

  it("allows one write per real file and rejects a duplicate spelled through a symlink", async () => {
    const io = workspaceIo();
    const gate = new FileWriteGate(io);
    await gate.recordRead({ sessionId: "a", path: "/ws/src/app.ts", cwd: "/ws" });
    const decisions = await preflightToolBatch({
      sessionId: "a",
      cwd: "/ws",
      calls: [
        { toolCallId: "direct", toolName: "edit", input: { path: "/ws/src/app.ts" } },
        { toolCallId: "linked", toolName: "write", input: { path: "/ws/link.ts" } },
      ],
      gate,
    });
    expect(decisions.get("direct")).toMatchObject({
      kind: "allow-write",
      canonicalPath: "/ws/src/app.ts",
    });
    expect(decisions.get("linked")).toMatchObject({
      kind: "reject-write",
      canonicalPath: "/ws/src/app.ts",
      reason: T4_TOOL_CONTRACT_REJECTION_REASON,
    });
  });

  it("keeps the batch verdicts when one call's path cannot be resolved", async () => {
    const io = workspaceIo();
    const gate = new FileWriteGate(io);
    await gate.recordRead({ sessionId: "a", path: "/ws/src/app.ts", cwd: "/ws" });
    const realpath = io.realpath.bind(io);
    // mode-000 / 符号链接环等会让 realpath 抛出 ENOENT 之外的错误，旧实现让整批 Promise.all 拒绝。
    io.realpath = async (path) => {
      if (path === "/ws/secret.txt") {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      }
      return realpath(path);
    };

    const decisions = await preflightToolBatch({
      sessionId: "a",
      cwd: "/ws",
      calls: [
        { toolCallId: "first", toolName: "write", input: { path: "/ws/src/app.ts" } },
        { toolCallId: "secret", toolName: "edit", input: { path: "/ws/secret.txt" } },
        { toolCallId: "second", toolName: "write", input: { path: "/ws/src/app.ts" } },
      ],
      gate,
    });

    expect(decisions.size).toBe(3);
    expect(decisions.get("first")).toMatchObject({
      kind: "allow-write",
      canonicalPath: "/ws/src/app.ts",
    });
    // 无法规范化路径的调用 fail closed；同批第二次写仍要看到 first 已占用该文件。
    expect(decisions.get("secret")).toEqual({
      kind: "reject-write",
      reason: T4_TOOL_CONTRACT_REJECTION_REASON,
    });
    expect(decisions.get("second")).toMatchObject({
      kind: "reject-write",
      canonicalPath: "/ws/src/app.ts",
      reason: T4_TOOL_CONTRACT_REJECTION_REASON,
    });
  });

  it("rejects an unread write and passes a write that creates a new file", async () => {
    const io = workspaceIo();
    const gate = new FileWriteGate(io);
    const decisions = await preflightToolBatch({
      sessionId: "a",
      cwd: "/ws",
      calls: [
        { toolCallId: "existing", toolName: "edit", input: { path: "/ws/src/app.ts" } },
        { toolCallId: "new", toolName: "write", input: { path: "/ws/src/new.ts" } },
        { toolCallId: "bad", toolName: "edit", input: {} },
      ],
      gate,
    });
    expect(decisions.get("existing")).toMatchObject({
      kind: "reject-write",
      reason: T4_TOOL_CONTRACT_REJECTION_REASON,
    });
    expect(decisions.get("new")).toMatchObject({ kind: "allow-write" });
    expect(decisions.get("bad")).toEqual({ kind: "pass" });
  });
});

describe("I16 property", () => {
  it("keeps the accepted-write hash equal to the session's snapshot for random histories", async () => {
    const random = seededRandom(20);
    for (let run = 0; run < 40; run++) {
      const io = workspaceIo();
      const gate = new FileWriteGate(io);
      const scheduler = new WriteBatchScheduler();
      const sessions = ["s0", "s1"] as const;
      const readPaths = ["/ws/src/app.ts", "/ws/link.ts", "/WS/SRC/APP.TS"] as const;

      for (let step = 0; step < 25; step++) {
        const sessionId = sessions[Math.floor(random() * sessions.length)]!;
        const roll = random();
        if (roll < 0.3) {
          const path = readPaths[Math.floor(random() * readPaths.length)]!;
          await gate.recordRead({ sessionId, path, cwd: "/ws" });
          continue;
        }
        if (roll < 0.45) {
          io.write("/ws/src/app.ts", `external ${run}-${step}\n`);
          continue;
        }
        const result = await attemptWrite({
          scheduler,
          gate,
          io,
          sessionId,
          tool: random() < 0.5 ? "edit" : "write",
          path: readPaths[Math.floor(random() * readPaths.length)]!,
          content: `own ${run}-${step}\n`,
          ...(random() < 0.3 ? { format: (content: string) => `${content.trimEnd()}\n` } : {}),
        });
        if (result.accepted) {
          // I16: after acceptance the disk equals the session's latest snapshot.
          const diskHash = await gate.diskHash("/ws/src/app.ts", "/ws");
          expect(gate.latest(sessionId, "/ws/src/app.ts")).toBe(diskHash);
        }
      }
    }
  });

  it("lets only one of two concurrent sessions edit the same file", async () => {
    const io = workspaceIo();
    const gate = new FileWriteGate(io);
    const scheduler = new WriteBatchScheduler();
    for (const sessionId of ["a", "b"]) {
      await gate.recordRead({ sessionId, path: "/ws/src/app.ts", cwd: "/ws" });
    }
    const results = await Promise.all([
      attemptWrite({
        scheduler,
        gate,
        io,
        sessionId: "a",
        tool: "write",
        path: "/ws/src/app.ts",
        content: "from a\n",
      }),
      attemptWrite({
        scheduler,
        gate,
        io,
        sessionId: "b",
        tool: "write",
        path: "/ws/src/app.ts",
        content: "from b\n",
      }),
    ]);
    expect(results.filter((result) => result.accepted)).toHaveLength(1);
  });

  it("refreshes the snapshot when the session's own formatter rewrote its write", async () => {
    const io = workspaceIo();
    const gate = new FileWriteGate(io);
    const scheduler = new WriteBatchScheduler();
    await gate.recordRead({ sessionId: "a", path: "/ws/src/app.ts", cwd: "/ws" });
    const first = await attemptWrite({
      scheduler,
      gate,
      io,
      sessionId: "a",
      tool: "edit",
      path: "/ws/src/app.ts",
      content: "const value = 'one'\n",
    });
    expect(first.accepted).toBe(true);

    // 模型经 bash 跑了格式化：引号、分号与换行变了，内容仍是自己刚写的同一条语句。
    io.write("/ws/src/app.ts", 'const value = "one";\n');

    const second = await attemptWrite({
      scheduler,
      gate,
      io,
      sessionId: "a",
      tool: "edit",
      path: "/ws/src/app.ts",
      content: "const value = 'two'\n",
    });
    expect(second.accepted).toBe(true);
    expect(io.files.get("/ws/src/app.ts")).toBe("const value = 'two'\n");
  });

  it("does not reject the next edit after the session's own write or formatter", async () => {
    const io = workspaceIo();
    const gate = new FileWriteGate(io);
    const scheduler = new WriteBatchScheduler();
    await gate.recordRead({ sessionId: "a", path: "/ws/src/app.ts", cwd: "/ws" });
    const first = await attemptWrite({
      scheduler,
      gate,
      io,
      sessionId: "a",
      tool: "edit",
      path: "/ws/src/app.ts",
      content: "edited\n",
      format: (content: string) => `${content.trimEnd()} // formatted\n`,
    });
    expect(first.accepted).toBe(true);
    const second = await attemptWrite({
      scheduler,
      gate,
      io,
      sessionId: "a",
      tool: "edit",
      path: "/ws/src/app.ts",
      content: "edited again\n",
    });
    expect(second.accepted).toBe(true);
  });

  it("requires a re-read after a rejection before editing succeeds", async () => {
    const io = workspaceIo();
    const gate = new FileWriteGate(io);
    const scheduler = new WriteBatchScheduler();
    await gate.recordRead({ sessionId: "a", path: "/ws/src/app.ts", cwd: "/ws" });
    io.write("/ws/src/app.ts", "moved\n");
    const rejected = await attemptWrite({
      scheduler,
      gate,
      io,
      sessionId: "a",
      tool: "edit",
      path: "/ws/src/app.ts",
      content: "stale write\n",
    });
    expect(rejected).toMatchObject({
      accepted: false,
      reason: T4_TOOL_CONTRACT_REJECTION_REASON,
    });
    await gate.recordRead({ sessionId: "a", path: "/ws/src/app.ts", cwd: "/ws" });
    const accepted = await attemptWrite({
      scheduler,
      gate,
      io,
      sessionId: "a",
      tool: "edit",
      path: "/ws/src/app.ts",
      content: "fresh write\n",
    });
    expect(accepted.accepted).toBe(true);
    expect(io.files.get("/ws/src/app.ts")).toBe("fresh write\n");
  });
});
