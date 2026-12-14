// oxlint-disable effecttsgo/node-builtin-import -- the binding runs inside the Pi process, where Effect is not available; the test drives real temp files.
// 职责：守住绑定的跨进程锁语义：别进程持锁时拒绝写调用、目标钉到真实路径、执行结束释放锁。
// 边界：真实临时文件系统 + 逻辑锁时钟；不启动 Pi 进程，不使用真实定时器。
// 不变量：锁未到手时 tool_call 必须 block；tool_call 后输入 path 等于已校验规范路径；
// tool_execution_end 之后同一路径可立即重新加锁。

import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as fc from "fast-check";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { canonicalPath, nodeFileIo } from "../../../harness-core/src/tools/fingerprint.ts";
import { acquirePathLock, type PathLockClock } from "../../../harness-core/src/tools/pathLock.ts";
import { T4_TOOL_CONTRACT_REJECTION_REASON } from "../../../harness-core/src/tools/readBeforeEdit.ts";
import {
  createToolContractExtension,
  type ToolContractContext,
  type ToolContractExtensionApi,
} from "./toolContract.ts";

interface ToolCallSpec {
  readonly id: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
}

interface Harness {
  readonly api: ToolContractExtensionApi;
  emit(event: string, payload: unknown, ctx: ToolContractContext): Promise<unknown>;
}

function createHarness(): Harness {
  const handlers = new Map<string, Array<(event: unknown, ctx: ToolContractContext) => unknown>>();
  const api = {
    on(event: string, handler: (event: unknown, ctx: ToolContractContext) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
  } as unknown as ToolContractExtensionApi;
  return {
    api,
    async emit(event, payload, ctx) {
      let result: unknown;
      for (const handler of handlers.get(event) ?? []) {
        const current = await handler(payload, ctx);
        if (current !== undefined) result = current;
      }
      return result;
    },
  };
}

const assistantMessage = (calls: ReadonlyArray<ToolCallSpec>) => ({
  message: {
    role: "assistant",
    content: calls.map((call) => ({
      type: "toolCall",
      id: call.id,
      name: call.name,
      arguments: call.args,
    })),
  },
});

const contextFor = (cwd: string, sessionFile: string): ToolContractContext => ({
  cwd,
  sessionManager: { getSessionFile: () => sessionFile },
});

/** 逻辑时钟：sleep 立即前进，锁等待循环在没有真实定时器的情况下到达超时。 */
function autoClock(): PathLockClock {
  let nowMs = 0;
  return {
    now: () => nowMs,
    sleep: async (ms) => {
      nowMs += ms;
    },
  };
}

describe("tool contract cross-process path lock", () => {
  const roots: Array<string> = [];

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  const tempWorkspace = async (): Promise<{
    readonly root: string;
    readonly stateDir: string;
    readonly target: string;
  }> => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t4-tool-contract-"));
    roots.push(root);
    const stateDir = NodePath.join(root, "state");
    const target = NodePath.join(root, "src", "app.ts");
    await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
    await NodeFSP.writeFile(target, "export const value = 1;\n");
    return { root, stateDir, target };
  };

  const readTarget = async (
    harness: Harness,
    ctx: ToolContractContext,
    target: string,
  ): Promise<void> => {
    await harness.emit(
      "message_end",
      assistantMessage([{ id: "read-1", name: "read", args: { path: target } }]),
      ctx,
    );
    await harness.emit(
      "tool_result",
      { toolCallId: "read-1", toolName: "read", input: { path: target } },
      ctx,
    );
  };

  it("refuses a write while another process holds the path lock", async () => {
    const { root, stateDir, target } = await tempWorkspace();
    const ctx = contextFor(root, NodePath.join(root, "session-a.jsonl"));
    const harness = createHarness();
    await createToolContractExtension({
      stateDir,
      pathLock: { clock: autoClock(), timeoutMs: 120, retryMs: 20 },
    })(harness.api);
    await readTarget(harness, ctx, target);

    const canonical = await canonicalPath({ path: target, cwd: root }, nodeFileIo);
    const held = await acquirePathLock({
      directory: stateDir,
      targetPath: canonical,
      clock: autoClock(),
      timeoutMs: 120,
      retryMs: 20,
    });
    expect(held).toBeDefined();

    await harness.emit(
      "message_end",
      assistantMessage([{ id: "edit-1", name: "edit", args: { path: target } }]),
      ctx,
    );
    const blocked = await harness.emit(
      "tool_call",
      { toolCallId: "edit-1", toolName: "edit", input: { path: target } },
      ctx,
    );

    expect(blocked).toMatchObject({
      block: true,
      reason: T4_TOOL_CONTRACT_REJECTION_REASON,
    });
    expect(await NodeFSP.readFile(target, "utf8")).toBe("export const value = 1;\n");
    await held!.release();
  });

  it("pins the admitted real path and releases the lock when execution ends", async () => {
    const { root, stateDir, target } = await tempWorkspace();
    const link = NodePath.join(root, "link.ts");
    await NodeFSP.symlink(target, link);
    const ctx = contextFor(root, NodePath.join(root, "session-b.jsonl"));
    const harness = createHarness();
    await createToolContractExtension({
      stateDir,
      pathLock: { clock: autoClock(), timeoutMs: 120, retryMs: 20 },
    })(harness.api);
    await readTarget(harness, ctx, link);

    const canonical = await canonicalPath({ path: link, cwd: root }, nodeFileIo);
    await harness.emit(
      "message_end",
      assistantMessage([{ id: "edit-1", name: "edit", args: { path: link } }]),
      ctx,
    );
    const input: { path?: string } = { path: link };
    const decision = await harness.emit(
      "tool_call",
      { toolCallId: "edit-1", toolName: "edit", input },
      ctx,
    );
    expect(decision).toBeUndefined();
    // 执行目标被钉在已校验的真实路径上，而不是可被换靶的软链接。
    expect(input.path).toBe(canonical);

    // 执行期间软链接换靶：工具拿到的输入不再经过它。
    const other = NodePath.join(root, "other.ts");
    await NodeFSP.writeFile(other, "other\n");
    await NodeFSP.unlink(link);
    await NodeFSP.symlink(other, link);
    expect(input.path).toBe(canonical);

    await harness.emit("tool_execution_end", { toolCallId: "edit-1" }, ctx);
    const reacquired = await acquirePathLock({
      directory: stateDir,
      targetPath: canonical,
      clock: autoClock(),
      timeoutMs: 10,
      retryMs: 5,
    });
    expect(reacquired).toBeDefined();
    await reacquired!.release();
  });

  it("∀ turns: read-before-write survives agent_end and is forgotten only on session_shutdown", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.boolean(), async (turns, shutdown) => {
        const { root, stateDir, target } = await tempWorkspace();
        const ctx = contextFor(root, NodePath.join(root, "session-property.jsonl"));
        const harness = createHarness();
        await createToolContractExtension({
          stateDir,
          pathLock: { clock: autoClock(), timeoutMs: 120, retryMs: 20 },
        })(harness.api);
        await readTarget(harness, ctx, target);
        const canonical = await canonicalPath({ path: target, cwd: root }, nodeFileIo);

        for (let turn = 0; turn < turns; turn += 1) {
          const id = `edit-${turn}`;
          await harness.emit(
            "message_end",
            assistantMessage([{ id, name: "edit", args: { path: target } }]),
            ctx,
          );
          const input: { path?: string } = { path: target };
          const decision = await harness.emit(
            "tool_call",
            { toolCallId: id, toolName: "edit", input },
            ctx,
          );
          expect(decision).toBeUndefined();
          expect(input.path).toBe(canonical);
          await harness.emit("tool_execution_end", { toolCallId: id }, ctx);
          await harness.emit("agent_end", {}, ctx);
        }

        if (!shutdown) {
          const id = `edit-after-${turns}`;
          await harness.emit(
            "message_end",
            assistantMessage([{ id, name: "edit", args: { path: target } }]),
            ctx,
          );
          const input: { path?: string } = { path: target };
          expect(
            await harness.emit("tool_call", { toolCallId: id, toolName: "edit", input }, ctx),
          ).toBeUndefined();
          expect(input.path).toBe(canonical);
          await harness.emit("tool_execution_end", { toolCallId: id }, ctx);
          return;
        }

        await harness.emit("session_shutdown", {}, ctx);
        await harness.emit(
          "message_end",
          assistantMessage([{ id: "edit-closed", name: "edit", args: { path: target } }]),
          ctx,
        );
        const rejected = await harness.emit(
          "tool_call",
          { toolCallId: "edit-closed", toolName: "edit", input: { path: target } },
          ctx,
        );
        expect(rejected).toMatchObject({
          block: true,
          reason: T4_TOOL_CONTRACT_REJECTION_REASON,
        });
      }),
      { numRuns: 5 },
    );
  });
});
