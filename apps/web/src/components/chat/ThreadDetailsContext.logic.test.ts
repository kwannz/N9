// 职责：验证上下文详情面板纯逻辑：拆解行、缓存命中/写入与过期推导、compact/clear 指令载荷。
// 边界：只调用纯函数与契约 fixture，不渲染组件或建立连接。
// 不变量：缓存缺失值保持 null；过期时间只由 live 用量或 TTL 推导；空指令不发送。
import { CommandId, ThreadId } from "@t4tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  contextBreakdownRows,
  controlThreadContextInput,
  omittedPointerKey,
  resolveContextCacheUsage,
  threadContextCommandText,
} from "./ThreadDetailsContext.logic";

describe("contextBreakdownRows", () => {
  it("keeps every server count and byte total unmodified", () => {
    expect(
      contextBreakdownRows({
        runs: 4,
        activeRuns: 1,
        messages: 9,
        turnItems: 17,
        contextHandoffs: 2,
        pendingHandoffs: 1,
        compactions: 3,
        messageBytes: 1_234,
        handoffSummaryBytes: 456,
        compactionSummaryBytes: 789,
      }),
    ).toEqual([
      { key: "messages", count: 9, bytes: 1_234 },
      { key: "turnItems", count: 17, bytes: null },
      { key: "handoffs", count: 2, bytes: 456 },
      { key: "compactions", count: 3, bytes: 789 },
      { key: "runs", count: 4, bytes: null },
    ]);
  });
});

describe("resolveContextCacheUsage", () => {
  const at = "2026-03-17T19:12:28.000Z";

  it("derives cache read/write and expiry from live usage", () => {
    const usage = resolveContextCacheUsage({
      usage: { inputTokens: 1_000, cachedInputTokens: 600 },
      liveUsage: {
        inputTokens: 1_000,
        cachedInputTokens: 600,
        promptCacheExpiresAt: "2026-03-17T19:17:28.000Z",
        updatedAt: at,
      },
      nowMs: Date.parse("2026-03-17T19:14:28.000Z"),
    });
    expect(usage).toEqual({
      cacheReadTokens: 600,
      cacheWriteTokens: 400,
      expiresAt: "2026-03-17T19:17:28.000Z",
      expired: false,
      expiresInMs: 180_000,
    });
  });

  it("derives expiry from TTL and reports expired caches without going negative", () => {
    const usage = resolveContextCacheUsage({
      usage: {},
      liveUsage: {
        promptCacheTtlMs: 300_000,
        updatedAt: at,
      },
      nowMs: Date.parse("2026-03-17T19:20:00.000Z"),
    });
    expect(usage.cacheReadTokens).toBeNull();
    expect(usage.cacheWriteTokens).toBeNull();
    expect(usage.expiresAt).toBe("2026-03-17T19:17:28.000Z");
    expect(usage.expired).toBe(true);
    expect(usage.expiresInMs).toBe(0);
  });
});

describe("thread context controls", () => {
  it("previews and builds compact/clear commands with optional trimmed instructions", () => {
    const threadId = ThreadId.make("thread-1");
    const commandId = CommandId.make("command-1");
    expect(threadContextCommandText("compact", "  focus on tests  ")).toBe(
      "/compact focus on tests",
    );
    expect(threadContextCommandText("compact", "   ")).toBe("/compact");
    expect(threadContextCommandText("clear")).toBe("/clear");
    expect(threadContextCommandText("clear", " start fresh ")).toBe("start fresh");
    expect(
      controlThreadContextInput({ threadId, commandId, action: "compact", instruction: "  " }),
    ).toEqual({ threadId, commandId, action: "compact" });
    expect(
      controlThreadContextInput({
        threadId,
        commandId,
        action: "clear",
        instruction: "  fresh start ",
      }),
    ).toEqual({ threadId, commandId, action: "clear", instruction: "fresh start" });
  });

  it("keys omitted pointers by kind, source and id", () => {
    expect(
      omittedPointerKey({
        kind: "turn_item",
        id: "item-1" as never,
        source: "handoff_history",
      }),
    ).toBe("turn_item:handoff_history:item-1");
  });
});
