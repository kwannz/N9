// 职责：守住 Pi 绑定层的行为：成功交出摘要，底座超限时取消而不是空转，两类超限错误走泄洪路径。
// 边界：假 Pi API 的纯逻辑测试，不启动 Pi、不发请求。
// 不变量：没有上下文窗口时交回 undefined 让 Pi 原生压缩；失败必取消并通知。

import { describe, expect, it } from "vite-plus/test";
import {
  estimateEntriesStructureTokens,
  estimateEntriesTokens,
  estimateMessagesStructureTokens,
  estimateMessagesTokens,
  estimateTokens,
  isRecord,
  type AgentMessageLike,
  type BranchEntryLike,
} from "@n9tools/harness-core/compaction";

import { N9_PREPARED_COMPACTION_USED_GLOBAL } from "@n9tools/provider-pi/extension/constants";

import n9HarnessCompactionExtension, {
  type N9HarnessCompactionContext,
  type N9HarnessCompactionEvent,
  type N9HarnessCompactionPi,
  type N9HarnessCompactionResult,
  registerN9HarnessCompaction,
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
): N9HarnessCompactionEvent {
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
  event: N9HarnessCompactionEvent,
  ctx: N9HarnessCompactionContext,
) => Promise<N9HarnessCompactionResult | undefined> | N9HarnessCompactionResult | undefined;

function fakePi(): {
  readonly pi: N9HarnessCompactionPi;
  handler: () => CompactionHandler;
} {
  let captured: CompactionHandler | undefined;
  const pi: N9HarnessCompactionPi = {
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

function n9CompactionDetails(details: unknown): Record<string, unknown> | undefined {
  if (!isRecord(details) || !isRecord(details.n9Compaction)) return undefined;
  return details.n9Compaction;
}

function overflowInDetails(details: unknown): string | undefined {
  const attempts = n9CompactionDetails(details)?.attempts;
  if (!Array.isArray(attempts)) return undefined;
  const first = attempts[0];
  return isRecord(first) && typeof first.overflow === "string" ? first.overflow : undefined;
}

function fakeModelRegistry(reply: {
  readonly text?: string;
  readonly stopReason?: string;
  readonly errorMessage?: string;
}) {
  const calls: Array<{ readonly maxTokens: number; readonly systemPrompt: string }> = [];
  return {
    calls,
    registry: {
      complete: async (
        _model: unknown,
        context: { readonly systemPrompt: string },
        options: { readonly maxTokens: number },
      ) => {
        calls.push({ maxTokens: options.maxTokens, systemPrompt: context.systemPrompt });
        return {
          content: reply.text === undefined ? [] : [{ type: "text", text: reply.text }],
          ...(reply.stopReason === undefined ? {} : { stopReason: reply.stopReason }),
          ...(reply.errorMessage === undefined ? {} : { errorMessage: reply.errorMessage }),
          usage: { input: 1, output: 1 },
        };
      },
    },
  };
}

describe("Pi compaction binding", () => {
  it("returns a deterministic audited compaction when no model summarizer is configured", async () => {
    const { pi, handler } = fakePi();
    n9HarnessCompactionExtension(pi);
    const result = await handler()(event(), { model: { contextWindow: 1_000 } });
    expect(result?.cancel).toBeUndefined();
    expect(result?.compaction?.summary).toContain("## Goal");
    expect(result?.compaction?.summary).toContain("src/http/client.ts");
    expect(result?.compaction?.firstKeptEntryId).toBe("e5");
    expect(result?.compaction?.tokensBefore).toBe(900);
  });

  it("leaves compaction to Pi when no context window is known", async () => {
    const { pi, handler } = fakePi();
    registerN9HarnessCompaction(pi);
    expect(await handler()(event(), {})).toBeUndefined();
  });

  it("defers to a prepared compaction without running the pipeline", async () => {
    const { pi, handler } = fakePi();
    let summarizeCalls = 0;
    registerN9HarnessCompaction(pi, {
      shouldDeferToPrepared: () => true,
      summarize: async () => {
        summarizeCalls += 1;
        return { text: "## Goal\nunused" };
      },
    });
    expect(await handler()(event(), { model: { contextWindow: 1_000 } })).toBeUndefined();
    expect(summarizeCalls).toBe(0);
  });

  it("uses the host model hook when no summarizer is injected", async () => {
    const { pi, handler } = fakePi();
    const summary = [
      "## Goal",
      "Refactor `src/http/client.ts`.",
      "## Progress",
      "Read and edited.",
      "## Files",
      "- src/http/client.ts",
      "## Constraints",
      "- Do not change `requestWithRetry`; the `Retry-After` header must keep working.",
      "- The `Retry-After` header must keep working.",
      "## Next steps",
      "Run the tests.",
    ].join("\n");
    const fake = fakeModelRegistry({ text: summary });
    n9HarnessCompactionExtension(pi);
    const result = await handler()(event(), {
      model: { provider: "n9-harness", id: "deepseek-flash", contextWindow: 1_000 },
      modelRegistry: fake.registry,
    });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.systemPrompt).toContain("compact a coding agent");
    expect(result?.compaction?.summary).toBe(summary);
    const details = n9CompactionDetails(result?.compaction?.details);
    expect(details?.summarySource).toBe("model");
    expect(details?.tokensBefore).toBe(900);
    expect(details?.estimatedTokensAfter).toBeGreaterThan(0);
    expect(details?.model).toBe("n9-harness/deepseek-flash");
  });

  it("throws on a host summary that ended in an error and falls back deterministically", async () => {
    const { pi, handler } = fakePi();
    const fake = fakeModelRegistry({
      stopReason: "error",
      errorMessage: "400 context_length_exceeded",
    });
    n9HarnessCompactionExtension(pi);
    const result = await handler()(event(), {
      model: { provider: "n9-harness", id: "deepseek-flash", contextWindow: 1_000 },
      modelRegistry: fake.registry,
    });
    const details = n9CompactionDetails(result?.compaction?.details);
    expect(details?.summarySource).toBe("deterministic");
    expect(overflowInDetails(result?.compaction?.details)).toBe("context-length-exceeded");
  });

  it("defers when the base extension accepted a prepared compaction this emit", async () => {
    const { pi, handler } = fakePi();
    const fake = fakeModelRegistry({ text: "## Goal\nunused" });
    n9HarnessCompactionExtension(pi);
    const signal = globalThis as Record<string, unknown>;
    try {
      signal[N9_PREPARED_COMPACTION_USED_GLOBAL] = true;
      expect(
        await handler()(event(), { model: { contextWindow: 1_000 }, modelRegistry: fake.registry }),
      ).toBeUndefined();
      expect(fake.calls).toHaveLength(0);

      signal[N9_PREPARED_COMPACTION_USED_GLOBAL] = false;
      expect(
        await handler()(event(), { model: { contextWindow: 1_000 }, modelRegistry: fake.registry }),
      ).toBeDefined();
      expect(fake.calls).toHaveLength(1);
    } finally {
      delete signal[N9_PREPARED_COMPACTION_USED_GLOBAL];
    }
  });

  it("cancels with a notice when the base exceeds the threshold", async () => {
    const { pi, handler } = fakePi();
    const notices: Array<{ message: string; level: string | undefined }> = [];
    registerN9HarnessCompaction(pi, {
      notify: (message, level) => notices.push({ message, level }),
    });
    const result = await handler()(event("Next run the tests.", "kept ".repeat(2_000)), {
      model: { contextWindow: 1_000 },
    });
    expect(result).toEqual({ cancel: true });
    expect(notices).toHaveLength(1);
    expect(notices[0]?.message).toContain("base-over-threshold");
    expect(notices[0]?.level).toBe("error");
  });

  it("routes both overflow error shapes into the flood path", async () => {
    for (const error of [{ status: 413 }, { status: 400, code: "context_length_exceeded" }]) {
      const { pi, handler } = fakePi();
      registerN9HarnessCompaction(pi, {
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

  it("returns the cut whose retained entries match estimatedTokensAfter for a large kept tool result", async () => {
    const { pi, handler } = fakePi();
    registerN9HarnessCompaction(pi);
    const branchEntries: ReadonlyArray<BranchEntryLike> = [
      entry("u0", user("Fix src/a.ts.")),
      entry("a0", assistant("Reading.", "c1")),
      entry("r0", toolResult("c1", "x".repeat(40_000))),
      entry("a1", { role: "assistant", content: [{ type: "text", text: "Read done." }] }),
    ];
    const messagesToSummarize = [
      branchEntries[0]!.message as AgentMessageLike,
      branchEntries[1]!.message as AgentMessageLike,
    ];
    const tokensBefore =
      estimateMessagesTokens(messagesToSummarize) +
      estimateEntriesTokens(branchEntries.slice(2)) +
      16;
    const result = await handler()(
      {
        preparation: {
          tokensBefore,
          firstKeptEntryId: "r0",
          messagesToSummarize,
          turnPrefixMessages: [],
          settings: { reserveTokens: 200 },
        },
        branchEntries,
        reason: "threshold",
        willRetry: false,
      },
      { model: { contextWindow: 1_000 } },
    );
    expect(result?.compaction).toBeDefined();
    expect(result?.compaction?.firstKeptEntryId).toBe("a1");
    const cutIndex = branchEntries.findIndex(
      (item) => item.id === result?.compaction?.firstKeptEntryId,
    );
    const actualKept = branchEntries.slice(cutIndex);
    const keptSlice = branchEntries.slice(2);
    const projected =
      estimateMessagesTokens(messagesToSummarize) + estimateEntriesTokens(keptSlice);
    const overhead = Math.max(
      estimateMessagesStructureTokens(messagesToSummarize) +
        estimateEntriesStructureTokens(keptSlice),
      tokensBefore - projected,
    );
    const details = n9CompactionDetails(result?.compaction?.details);
    expect(details?.estimatedTokensAfter).toBe(
      estimateTokens(result?.compaction?.summary ?? "") +
        estimateEntriesTokens(actualKept) +
        overhead,
    );
  });
});
