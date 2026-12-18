// 职责：守住 I16：写入被接受时磁盘哈希等于该会话最近一次读取或自身写入的哈希，校验与写入同锁。
// 边界：属性测试用内存文件系统与真实调度器组合，不启动 Pi 进程；软链接/大小写由指纹层保证。
// 不变量：放行必然 prior===disk（新文件 write 除外），拦截必然 prior 缺失或与 disk 不同；两者都不写盘。

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { WriteBatchScheduler } from "./execution.ts";
import { preflightToolBatch } from "./preflight.ts";
import {
  FileWriteGate,
  N9_TOOL_CONTRACT_REJECTION_REASON,
  admitFileWrite,
  type RejectionCause,
} from "./readBeforeEdit.ts";
import { contentHash, type FileSnapshotIo } from "./fingerprint.ts";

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

const CANONICAL = "/ws/src/app.ts";

function workspaceIo(): MemoryFileIo {
  const io = new MemoryFileIo();
  io.entries.set("/", ["ws"]);
  io.entries.set("/ws", ["src", "link.ts"]);
  io.entries.set("/ws/src", ["app.ts"]);
  io.files.set(CANONICAL, "one\n");
  io.links.set("/ws/link.ts", CANONICAL);
  return io;
}

interface AttemptResult {
  readonly accepted: boolean;
  readonly cause?: RejectionCause;
  readonly reason?: string;
}

interface AttemptInput {
  readonly scheduler: WriteBatchScheduler;
  readonly gate: FileWriteGate;
  readonly io: MemoryFileIo;
  readonly sessionId: string;
  readonly tool: "edit" | "write";
  readonly path: string;
  readonly content: string;
  readonly format?: (content: string) => string;
}

async function attemptWrite(input: AttemptInput): Promise<AttemptResult> {
  const batch = await input.scheduler.beginBatch([input.tool]);
  try {
    const admission = await input.gate.admit({
      sessionId: input.sessionId,
      tool: input.tool,
      path: input.path,
      cwd: "/ws",
    });
    if (admission.admission === "reject") {
      return { accepted: false, cause: admission.cause, reason: admission.reason };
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
      reason: N9_TOOL_CONTRACT_REJECTION_REASON,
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
    await gate.recordRead({ sessionId: "a", path: CANONICAL, cwd: "/ws" });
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
    await gate.recordRead({ sessionId: "a", path: CANONICAL, cwd: "/ws" });
    for (const path of [CANONICAL, "/ws/link.ts", "/WS/SRC/APP.TS"]) {
      expect(await gate.admit({ sessionId: "a", tool: "edit", path, cwd: "/ws" })).toMatchObject({
        admission: "allow",
      });
    }
  });

  it("rejects after an external change and allows after a re-read", async () => {
    const io = workspaceIo();
    const gate = new FileWriteGate(io);
    await gate.recordRead({ sessionId: "a", path: CANONICAL, cwd: "/ws" });
    io.write(CANONICAL, "externally changed\n");
    expect(
      await gate.admit({ sessionId: "a", tool: "edit", path: CANONICAL, cwd: "/ws" }),
    ).toMatchObject({ admission: "reject", cause: "changed" });
    await gate.recordRead({ sessionId: "a", path: CANONICAL, cwd: "/ws" });
    expect(
      await gate.admit({ sessionId: "a", tool: "edit", path: CANONICAL, cwd: "/ws" }),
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
        { toolCallId: "1", toolName: "read", input: { path: CANONICAL } },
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
    await gate.recordRead({ sessionId: "a", path: CANONICAL, cwd: "/ws" });
    const decisions = await preflightToolBatch({
      sessionId: "a",
      cwd: "/ws",
      calls: [
        { toolCallId: "direct", toolName: "edit", input: { path: CANONICAL } },
        { toolCallId: "linked", toolName: "write", input: { path: "/ws/link.ts" } },
      ],
      gate,
    });
    expect(decisions.get("direct")).toMatchObject({
      kind: "allow-write",
      canonicalPath: CANONICAL,
    });
    expect(decisions.get("linked")).toMatchObject({
      kind: "reject-write",
      canonicalPath: CANONICAL,
      reason: N9_TOOL_CONTRACT_REJECTION_REASON,
    });
  });

  it("keeps the batch verdicts when one call's path cannot be resolved", async () => {
    const io = workspaceIo();
    const gate = new FileWriteGate(io);
    await gate.recordRead({ sessionId: "a", path: CANONICAL, cwd: "/ws" });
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
        { toolCallId: "first", toolName: "write", input: { path: CANONICAL } },
        { toolCallId: "secret", toolName: "edit", input: { path: "/ws/secret.txt" } },
        { toolCallId: "second", toolName: "write", input: { path: CANONICAL } },
      ],
      gate,
    });

    expect(decisions.size).toBe(3);
    expect(decisions.get("first")).toMatchObject({
      kind: "allow-write",
      canonicalPath: CANONICAL,
    });
    // 无法规范化路径的调用 fail closed；同批第二次写仍要看到 first 已占用该文件。
    expect(decisions.get("secret")).toEqual({
      kind: "reject-write",
      reason: N9_TOOL_CONTRACT_REJECTION_REASON,
    });
    expect(decisions.get("second")).toMatchObject({
      kind: "reject-write",
      canonicalPath: CANONICAL,
      reason: N9_TOOL_CONTRACT_REJECTION_REASON,
    });
  });

  it("rejects an unread write and passes a write that creates a new file", async () => {
    const io = workspaceIo();
    const gate = new FileWriteGate(io);
    const decisions = await preflightToolBatch({
      sessionId: "a",
      cwd: "/ws",
      calls: [
        { toolCallId: "existing", toolName: "edit", input: { path: CANONICAL } },
        { toolCallId: "new", toolName: "write", input: { path: "/ws/src/new.ts" } },
        { toolCallId: "bad", toolName: "edit", input: {} },
      ],
      gate,
    });
    expect(decisions.get("existing")).toMatchObject({
      kind: "reject-write",
      reason: N9_TOOL_CONTRACT_REJECTION_REASON,
    });
    expect(decisions.get("new")).toMatchObject({ kind: "allow-write" });
    expect(decisions.get("bad")).toEqual({ kind: "pass" });
  });
});

type HistoryOp =
  | { readonly kind: "read"; readonly session: string; readonly path: string }
  | { readonly kind: "external"; readonly content: string }
  | { readonly kind: "remove" }
  | {
      readonly kind: "write";
      readonly session: string;
      readonly tool: "edit" | "write";
      readonly path: string;
      readonly content: string;
      readonly format: boolean;
    };

const SESSIONS = ["s0", "s1"] as const;
const READ_PATHS = [CANONICAL, "/ws/link.ts", "/WS/SRC/APP.TS"] as const;
const contentArb = fc.stringMatching(/^[a-z0-9 ]{0,24}$/u);

const historyOp: fc.Arbitrary<HistoryOp> = fc.oneof(
  fc.record({
    kind: fc.constant("read" as const),
    session: fc.constantFrom(...SESSIONS),
    path: fc.constantFrom(...READ_PATHS),
  }),
  fc.record({ kind: fc.constant("external" as const), content: contentArb }),
  fc.record({ kind: fc.constant("remove" as const) }),
  fc.record({
    kind: fc.constant("write" as const),
    session: fc.constantFrom(...SESSIONS),
    tool: fc.constantFrom("edit" as const, "write" as const),
    path: fc.constantFrom(...READ_PATHS),
    content: contentArb,
    format: fc.boolean(),
  }),
);

const rejectionCause = (prior: string | undefined): RejectionCause =>
  prior === undefined ? "unread" : "changed";

describe("I16 property", () => {
  it("only accepts a write whose prior snapshot equals the disk, and always blocks the other branch", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(historyOp, { maxLength: 12 }),
        contentArb,
        contentArb,
        async (ops, external, own) => {
          const io = workspaceIo();
          const gate = new FileWriteGate(io);
          const scheduler = new WriteBatchScheduler();

          for (const op of ops) {
            if (op.kind === "read") {
              // 读一个已被删除的文件只会报错，不会授权任何写入。
              await gate
                .recordRead({ sessionId: op.session, path: op.path, cwd: "/ws" })
                .catch(() => undefined);
              continue;
            }
            if (op.kind === "external") {
              io.write(CANONICAL, `external ${op.content}\n`);
              continue;
            }
            if (op.kind === "remove") {
              io.files.delete(CANONICAL);
              continue;
            }
            // 文件已删除时大小写变体不再能归一（没有实项可校正），所以按实际规范路径判断。
            const canonical = await gate.resolve({ path: op.path, cwd: "/ws" });
            const exists = io.files.has(canonical);
            const prior = gate.latest(op.session, canonical);
            const diskHash = exists ? contentHash(io.files.get(canonical) ?? "") : undefined;
            const result = await attemptWrite({
              scheduler,
              gate,
              io,
              sessionId: op.session,
              tool: op.tool,
              path: op.path,
              content: op.content,
              ...(op.format ? { format: (text: string) => `${text.trimEnd()}\n` } : {}),
            });
            if (result.accepted) {
              // 放行分支：只有“新文件 write”或 prior 与磁盘一致才允许，且落盘即会话快照。
              expect((op.tool === "write" && !exists) || prior === diskHash).toBe(true);
              expect(gate.latest(op.session, canonical)).toBe(
                contentHash(io.files.get(canonical) ?? ""),
              );
              continue;
            }
            // 拦截分支：必须给出契约文案与真实原因，且磁盘一个字节都不许变。
            expect(result.reason).toBe(N9_TOOL_CONTRACT_REJECTION_REASON);
            expect(result.cause).toBe(rejectionCause(prior));
            expect(io.files.has(canonical)).toBe(exists);
            expect(await gate.diskHash(op.path, "/ws")).toBe(diskHash);
          }

          // 拦截分支：外部改写让该会话的旧快照失效。
          io.write(CANONICAL, `restored ${external}\n`);
          await gate.recordRead({ sessionId: "s0", path: CANONICAL, cwd: "/ws" });
          io.write(CANONICAL, `external ${external}\n`);
          const blocked = await attemptWrite({
            scheduler,
            gate,
            io,
            sessionId: "s0",
            tool: "edit",
            path: CANONICAL,
            content: own,
          });
          expect(blocked).toMatchObject({
            accepted: false,
            cause: "changed",
            reason: N9_TOOL_CONTRACT_REJECTION_REASON,
          });
          expect(io.files.get(CANONICAL)).toBe(`external ${external}\n`);

          // 放行分支：重读之后同一会话可以继续写，并且写后快照就是磁盘。
          await gate.recordRead({ sessionId: "s0", path: CANONICAL, cwd: "/ws" });
          const allowed = await attemptWrite({
            scheduler,
            gate,
            io,
            sessionId: "s0",
            tool: "edit",
            path: CANONICAL,
            content: own,
          });
          expect(allowed).toMatchObject({ accepted: true });
          expect(io.files.get(CANONICAL)).toBe(own);
          expect(gate.latest("s0", CANONICAL)).toBe(await gate.diskHash(CANONICAL, "/ws"));
        },
      ),
      { numRuns: 40 },
    );
  });

  it("lets only one of two concurrent sessions edit the same file", async () => {
    const io = workspaceIo();
    const gate = new FileWriteGate(io);
    const scheduler = new WriteBatchScheduler();
    for (const sessionId of ["a", "b"]) {
      await gate.recordRead({ sessionId, path: CANONICAL, cwd: "/ws" });
    }
    const results = await Promise.all([
      attemptWrite({
        scheduler,
        gate,
        io,
        sessionId: "a",
        tool: "write",
        path: CANONICAL,
        content: "from a\n",
      }),
      attemptWrite({
        scheduler,
        gate,
        io,
        sessionId: "b",
        tool: "write",
        path: CANONICAL,
        content: "from b\n",
      }),
    ]);
    expect(results.filter((result) => result.accepted)).toHaveLength(1);
  });

  it("refreshes the snapshot when the session's own formatter rewrote its write", async () => {
    const io = workspaceIo();
    const gate = new FileWriteGate(io);
    const scheduler = new WriteBatchScheduler();
    await gate.recordRead({ sessionId: "a", path: CANONICAL, cwd: "/ws" });
    const first = await attemptWrite({
      scheduler,
      gate,
      io,
      sessionId: "a",
      tool: "edit",
      path: CANONICAL,
      content: "const value = 'one'\n",
    });
    expect(first.accepted).toBe(true);

    // 模型经 bash 跑了格式化：引号、分号与换行变了，内容仍是自己刚写的同一条语句。
    io.write(CANONICAL, 'const value = "one";\n');

    const second = await attemptWrite({
      scheduler,
      gate,
      io,
      sessionId: "a",
      tool: "edit",
      path: CANONICAL,
      content: "const value = 'two'\n",
    });
    expect(second.accepted).toBe(true);
    expect(io.files.get(CANONICAL)).toBe("const value = 'two'\n");
  });

  it("does not reject the next edit after the session's own write or formatter", async () => {
    const io = workspaceIo();
    const gate = new FileWriteGate(io);
    const scheduler = new WriteBatchScheduler();
    await gate.recordRead({ sessionId: "a", path: CANONICAL, cwd: "/ws" });
    const first = await attemptWrite({
      scheduler,
      gate,
      io,
      sessionId: "a",
      tool: "edit",
      path: CANONICAL,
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
      path: CANONICAL,
      content: "edited again\n",
    });
    expect(second.accepted).toBe(true);
  });

  it("requires a re-read after a rejection before editing succeeds", async () => {
    const io = workspaceIo();
    const gate = new FileWriteGate(io);
    const scheduler = new WriteBatchScheduler();
    await gate.recordRead({ sessionId: "a", path: CANONICAL, cwd: "/ws" });
    io.write(CANONICAL, "moved\n");
    const rejected = await attemptWrite({
      scheduler,
      gate,
      io,
      sessionId: "a",
      tool: "edit",
      path: CANONICAL,
      content: "stale write\n",
    });
    expect(rejected).toMatchObject({
      accepted: false,
      reason: N9_TOOL_CONTRACT_REJECTION_REASON,
    });
    await gate.recordRead({ sessionId: "a", path: CANONICAL, cwd: "/ws" });
    const accepted = await attemptWrite({
      scheduler,
      gate,
      io,
      sessionId: "a",
      tool: "edit",
      path: CANONICAL,
      content: "fresh write\n",
    });
    expect(accepted.accepted).toBe(true);
    expect(io.files.get(CANONICAL)).toBe("fresh write\n");
  });
});
