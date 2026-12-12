// 职责：守住 Pi 绑定层的行为：成功交出摘要，底座超限时取消而不是空转，两类超限错误走泄洪路径。
// 边界：假 Pi API 的纯逻辑测试，不启动 Pi、不发请求。
// 不变量：没有上下文窗口时交回 undefined 让 Pi 原生压缩；失败必取消并通知。

import { describe, expect, it } from "vite-plus/test";
import { isRecord, type AgentMessageLike, type BranchEntryLike } from "@t4tools/harness-core/compaction";

import t4HarnessCompactionExtension, {
  type T4HarnessCompactionContext,
  type T4HarnessCompactionEvent,
  type T4HarnessCompactionPi,
  type T4HarnessCompactionResult,
  registerT4HarnessCompaction,
} from "./compaction.ts";

const user = (text: string): AgentMessageLike => ({
  role: "user",
  content: [{ type: "text", text }],
});

const assistant = (text: string, toolCallId: string): AgentMessageLike => ({
  role: "assistant",
  content: [
    { type: "text", text },
    {
      type: "toolCall",
      id: toolCallId,
      name: "read",
      arguments: { path: "src/http/client.ts" },
    },
  ],
});

const toolResult = (id: string, text: string): AgentMessageLike => ({
  role: "toolResult",
  toolCallId: id,
  toolName: "read",
  content: [{ type: "text", text }],
});

const entry = (id: string, message: AgentMessageLike): BranchEntryLike => ({
  id,
  type: "message",
  message,
});

function event(
  keptText = "Next run the tests.",
  finalText = "Tests pass.",
): T4HarnessCompactionEvent {
  const branchEntries: ReadonlyArray<BranchEntryLike> = [
    entry(
      "e0",
      user(
        "Refactor `src/http/client.ts`. Do not change `requestWithRetry`; the `Retry-After` header must keep working.",
      ),
    ),
    entry("e1", assistant("Reading.", "c1")),
    entry("e2", toolResult("c1", "x".repeat(4_000))),
    entry("e3", user("The `Retry-After` header must keep working.")),
    entry("e4", assistant("Done.", "c2")),
    entry("e5", user(keptText)),
    entry("e6", assistant(finalText, "c3")),
  ];
  return {
    preparation: {
      tokensBefore: 900,
      firstKeptEntryId: "e5",
      messagesToSummarize: branchEntries
        .slice(0, 5)
        .flatMap((item) => (item.message === undefined ? [] : [item.message])),
      turnPrefixMessages: [],
      settings: { reserveTokens: 200 },
    },
    branchEntries,
    reason: "threshold",
    willRetry: false,
  };
}

type CompactionHandler = (
  event: T4HarnessCompactionEvent,
  ctx: T4HarnessCompactionContext,
) => Promise<T4HarnessCompactionResult | undefined> | T4HarnessCompactionResult | undefined;

function fakePi(): {
  readonly pi: T4HarnessCompactionPi;
  handler: () => CompactionHandler;
} {
  let captured: CompactionHandler | undefined;
  const pi: T4HarnessCompactionPi = {
    on: (_event, handler) => {
      captured = handler;
    },
  };
  return {
    pi,
    handler: () => {
      if (captured === undefined) throw new Error("no handler registered");
      return captured;
    },
  };
}

function overflowInDetails(details: unknown): string | undefined {
  if (!isRecord(details) || !Array.isArray(details.t4Compaction)) return undefined;
  const first = details.t4Compaction[0];
  return isRecord(first) && typeof first.overflow === "string" ? first.overflow : undefined;
}

describe("Pi compaction binding", () => {
  it("returns a deterministic audited compaction when no model summarizer is configured", async () => {
    const { pi, handler } = fakePi();
    t4HarnessCompactionExtension(pi);
    const result = await handler()(event(), { model: { contextWindow: 1_000 } });
    expect(result?.cancel).toBeUndefined();
    expect(result?.compaction?.summary).toContain("## Goal");
    expect(result?.compaction?.summary).toContain("src/http/client.ts");
    expect(result?.compaction?.firstKeptEntryId).toBe("e5");
    expect(result?.compaction?.tokensBefore).toBe(900);
  });

  it("leaves compaction to Pi when no context window is known", async () => {
    const { pi, handler } = fakePi();
    registerT4HarnessCompaction(pi);
    expect(await handler()(event(), {})).toBeUndefined();
  });

  it("defers to a prepared compaction without running the pipeline", async () => {
    const { pi, handler } = fakePi();
    let summarizeCalls = 0;
    registerT4HarnessCompaction(pi, {
      shouldDeferToPrepared: () => true,
      summarize: async () => {
        summarizeCalls += 1;
        return { text: "## Goal\nunused" };
      },
    });
    expect(await handler()(event(), { model: { contextWindow: 1_000 } })).toBeUndefined();
    expect(summarizeCalls).toBe(0);
  });

  it("cancels with a notice when the base exceeds the threshold", async () => {
    const { pi, handler } = fakePi();
    const notices: Array<{ message: string; level: string | undefined }> = [];
    registerT4HarnessCompaction(pi, {
      notify: (message, level) => notices.push({ message, level }),
    });
    const result = await handler()(
      event("Next run the tests.", "kept ".repeat(2_000)),
      { model: { contextWindow: 1_000 } },
    );
    expect(result).toEqual({ cancel: true });
    expect(notices).toHaveLength(1);
    expect(notices[0]?.message).toContain("base-over-threshold");
    expect(notices[0]?.level).toBe("error");
  });

  it("routes both overflow error shapes into the flood path", async () => {
    for (const error of [
      { status: 413 },
      { status: 400, code: "context_length_exceeded" },
    ]) {
      const { pi, handler } = fakePi();
      registerT4HarnessCompaction(pi, {
        summarize: async () => {
          throw error;
        },
      });
      const result = await handler()(event(), { model: { contextWindow: 1_000 } });
      expect(result?.compaction).toBeDefined();
      expect(overflowInDetails(result?.compaction?.details)).toBe(
        error.status === 413 ? "http-413" : "context-length-exceeded",
      );
    }
  });
});
