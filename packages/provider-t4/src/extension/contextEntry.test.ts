// 职责：上下文扩展入口的纯辅助与接线测试：入口指令树、ctx.cwd、appContext 提醒、规则重置与 usage 映射。
// 边界：真实临时工作区覆盖发现逻辑；假 Pi 事件总线不启动 Pi 进程或网络。
// 不变量：systemPrompt 不含动态 appContext；失败工具结果不激活规则；session_compact 后规则与 appContext 可重发。
// oxlint-disable effecttsgo/node-builtin-import -- 真实临时工作区是入口指令与规则发现边界的一部分。
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  assembleSystemPrompt,
  appContextFilePath,
  discoverEntryInstructionPaths,
  shouldRecordRuleRead,
  toolResultFilePath,
  turnCacheUsageFromEvent,
} from "./contextEntry.ts";
import t4HarnessContextExtension from "./contextEntry.ts";

describe("appContextFilePath", () => {
  it("keeps distinct thread ids in distinct files", () => {
    const slash = appContextFilePath("/ctx", "thread/a");
    const underscore = appContextFilePath("/ctx", "thread_a");
    expect(slash).toMatch(/^\/ctx\/dGhyZWFkL2E\.[0-9a-f]{8}\.json$/u);
    expect(underscore).not.toBe(slash);
  });

  it("escapes path separators instead of letting them traverse", () => {
    const path = appContextFilePath("/ctx", "../other");
    expect(path).toMatch(/^\/ctx\/[A-Za-z0-9_.-]+\.json$/u);
    expect(path).not.toContain("..json");
    expect(path).not.toContain("../");
  });

  it("omits the path without both a directory and a thread id", () => {
    expect(appContextFilePath(undefined, "thread")).toBeUndefined();
    expect(appContextFilePath("/ctx", undefined)).toBeUndefined();
    expect(appContextFilePath("  ", "thread")).toBeUndefined();
    expect(appContextFilePath("/ctx", " ")).toBeUndefined();
  });
});

describe("assembleSystemPrompt", () => {
  it("keeps static parts when another part throws and never accepts dynamic appContext", () => {
    const assembled = assembleSystemPrompt({
      systemPrompt: "base",
      prefix: () => {
        throw new Error("prefix broke");
      },
      instructions: () => "instructions",
    });
    expect(assembled).toBe("base\n\ninstructions");
  });

  it("skips empty parts and drops a fully broken turn to empty", () => {
    expect(assembleSystemPrompt({ systemPrompt: "base", prefix: () => "  " })).toBe("base");
    expect(
      assembleSystemPrompt({
        systemPrompt: undefined,
        prefix: () => {
          throw new Error("prefix broke");
        },
      }),
    ).toBe("");
  });
});

describe("toolResultFilePath and read gating", () => {
  it("uses filePath when Pi provides it", () => {
    expect(toolResultFilePath({ filePath: "/ws/a.ts" })).toBe("/ws/a.ts");
  });

  it("falls back to the file tools' input path fields", () => {
    expect(toolResultFilePath({ input: { path: "src/a.ts" } })).toBe("src/a.ts");
    expect(toolResultFilePath({ input: { file_path: "/ws/b.ts" } })).toBe("/ws/b.ts");
    expect(toolResultFilePath({ input: { filePath: "c.ts" } })).toBe("c.ts");
    expect(toolResultFilePath({ input: { command: "ls" } })).toBeUndefined();
  });

  it("records only successful read tool results", () => {
    expect(shouldRecordRuleRead({ toolName: "read", isError: false })).toBe(true);
    expect(shouldRecordRuleRead({ isError: false })).toBe(true);
    expect(shouldRecordRuleRead({ toolName: "read", isError: true })).toBe(false);
    expect(shouldRecordRuleRead({ toolName: "write", isError: false })).toBe(false);
    expect(shouldRecordRuleRead({ toolName: "bash", isError: false })).toBe(false);
  });
});

describe("turnCacheUsageFromEvent", () => {
  it("maps Pi message.usage cacheRead/cacheWrite and falls back to top-level usage", () => {
    expect(
      turnCacheUsageFromEvent({
        message: { usage: { cacheRead: 40, cacheWrite: 10 } },
      }),
    ).toEqual({ cacheReadTokens: 40, cacheWriteTokens: 10 });
    expect(turnCacheUsageFromEvent({ usage: { cacheRead: 7, cacheWrite: 2 } })).toEqual({
      cacheReadTokens: 7,
      cacheWriteTokens: 2,
    });
    expect(
      turnCacheUsageFromEvent({ message: { usage: { cacheReadTokens: 9, cacheWriteTokens: 1 } } }),
    ).toEqual({ cacheReadTokens: 9, cacheWriteTokens: 1 });
    expect(turnCacheUsageFromEvent({ message: { usage: { cacheRead: Number.NaN } } })).toEqual({});
  });

  it("drops invalid or negative counters instead of throwing", () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.integer({ min: -10, max: 100 }), fc.constantFrom(Number.NaN, Infinity)),
        fc.oneof(fc.integer({ min: -10, max: 100 }), fc.constantFrom(undefined)),
        (cacheRead, cacheWrite) => {
          const usage = turnCacheUsageFromEvent({
            message: { usage: { cacheRead, cacheWrite } },
          });
          if (typeof cacheRead === "number" && Number.isFinite(cacheRead) && cacheRead >= 0) {
            expect(usage.cacheReadTokens).toBe(cacheRead);
          } else {
            expect(usage.cacheReadTokens).toBeUndefined();
          }
          if (typeof cacheWrite === "number" && Number.isFinite(cacheWrite) && cacheWrite >= 0) {
            expect(usage.cacheWriteTokens).toBe(cacheWrite);
          } else {
            expect(usage.cacheWriteTokens).toBeUndefined();
          }
        },
      ),
      { numRuns: 80 },
    );
  });
});

describe("entry instruction discovery", () => {
  it("picks the first existing Pi context file for the workspace", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t4-entry-instructions-"));
    try {
      expect(discoverEntryInstructionPaths(root)).toEqual([]);
      await NodeFSP.writeFile(NodePath.join(root, "AGENTS.md"), "agents");
      await NodeFSP.writeFile(NodePath.join(root, "CLAUDE.md"), "@AGENTS.md");
      expect(discoverEntryInstructionPaths(root)).toEqual([NodePath.join(root, "AGENTS.md")]);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});

type Handler = (event: unknown, ctx: unknown) => unknown;

class FakePi {
  readonly handlers = new Map<string, Handler[]>();
  on(event: string, handler: Handler): void {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
  }
  async emit(event: string, payload: unknown, ctx: unknown): Promise<unknown[]> {
    const results: unknown[] = [];
    for (const handler of this.handlers.get(event) ?? []) {
      results.push(await handler(payload, ctx));
    }
    return results;
  }
}

describe("context extension wiring", () => {
  it("loads entry instructions from ctx.cwd, injects appContext via context, and resets on compact", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t4-context-ext-"));
    const appContextDir = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "t4-context-ext-appctx-"),
    );
    const previousDir = process.env.T4_HARNESS_APP_CONTEXT_DIR;
    const previousThread = process.env.T4CODE_THREAD_ID;
    try {
      await NodeFSP.writeFile(NodePath.join(root, "AGENTS.md"), "root rules\n@extra.md\n");
      await NodeFSP.writeFile(NodePath.join(root, "extra.md"), "expanded extra");
      await NodeFSP.writeFile(NodePath.join(root, "src.ts"), "export const value = 1;\n");
      await NodeFSP.mkdir(NodePath.join(root, ".claude", "rules"), { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(root, ".claude", "rules", "src.md"),
        '---\npaths:\n  - "src/**"\n---\nUse the src helper.\n',
      );
      await NodeFSP.mkdir(NodePath.join(root, "src"), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(root, "src", "app.ts"), "export {};\n");

      process.env.T4_HARNESS_APP_CONTEXT_DIR = appContextDir;
      process.env.T4CODE_THREAD_ID = "thread-1";
      const contextPath = appContextFilePath(appContextDir, "thread-1")!;
      await NodeFSP.writeFile(
        contextPath,
        JSON.stringify({
          entries: [
            { key: "room_identity_daily", text: "<room_identity>red</room_identity>" },
            { key: "room_context_daily", text: "<room_context>daily note</room_context>" },
          ],
        }),
      );

      const pi = new FakePi();
      await t4HarnessContextExtension(pi as never);
      const ctx = { cwd: root, ui: { notify: () => undefined } };
      const before = (await pi.emit("before_agent_start", { systemPrompt: "base" }, ctx))[0] as {
        systemPrompt: string;
      };
      expect(before.systemPrompt).toContain("red");
      expect(before.systemPrompt).toContain("root rules");
      expect(before.systemPrompt).toContain("expanded extra");
      expect(before.systemPrompt).not.toContain("daily note");
      expect(before.systemPrompt).not.toContain("<external_t4_app_context_");

      const messages = [{ role: "user", content: "question" }];
      const firstContext = (await pi.emit("context", { messages }, ctx))[0] as
        | { messages: ReadonlyArray<{ content?: unknown }> }
        | undefined;
      expect(firstContext).toBeDefined();
      const content = String(firstContext?.messages[0]?.content ?? "");
      expect(content).toContain("<system-reminder>");
      expect(content).toContain("daily note");
      expect(content).toContain("<external_t4_app_context_");

      const duplicate = (await pi.emit("context", { messages }, ctx))[0];
      expect(duplicate).toBeUndefined();

      await pi.emit("session_compact", {}, ctx);
      const resent = (await pi.emit("context", { messages }, ctx))[0] as
        | { messages: ReadonlyArray<{ content?: unknown }> }
        | undefined;
      expect(String(resent?.messages[0]?.content ?? "")).toContain("daily note");

      // Error results do not activate rules; successful reads do, and compact restores pending sources.
      await pi.emit(
        "tool_result",
        { toolName: "read", isError: true, input: { path: "src/app.ts" } },
        ctx,
      );
      expect(
        (await pi.emit("context", { messages: [{ role: "user", content: "next" }] }, ctx))[0],
      ).toBeUndefined();
      await pi.emit(
        "tool_result",
        { toolName: "read", isError: false, input: { path: "src/app.ts" } },
        ctx,
      );
      const ruleContext = (
        await pi.emit("context", { messages: [{ role: "user", content: "next" }] }, ctx)
      )[0] as { messages: ReadonlyArray<{ content?: unknown }> } | undefined;
      expect(String(ruleContext?.messages[0]?.content ?? "")).toContain("Use the src helper.");

      await pi.emit("session_compact", {}, ctx);
      await pi.emit(
        "tool_result",
        { toolName: "read", isError: false, input: { path: "src/app.ts" } },
        ctx,
      );
      const afterCompactRule = (
        await pi.emit("context", { messages: [{ role: "user", content: "again" }] }, ctx)
      )[0] as { messages: ReadonlyArray<{ content?: unknown }> } | undefined;
      expect(String(afterCompactRule?.messages[0]?.content ?? "")).toContain("Use the src helper.");
    } finally {
      if (previousDir === undefined) delete process.env.T4_HARNESS_APP_CONTEXT_DIR;
      else process.env.T4_HARNESS_APP_CONTEXT_DIR = previousDir;
      if (previousThread === undefined) delete process.env.T4CODE_THREAD_ID;
      else process.env.T4CODE_THREAD_ID = previousThread;
      await NodeFSP.rm(root, { recursive: true, force: true });
      await NodeFSP.rm(appContextDir, { recursive: true, force: true });
    }
  });
});
