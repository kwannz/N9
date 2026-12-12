// 职责：守住窗口裁剪与配对修复：任意切点都切不开 tool_use/tool_result，裁后尾部不超过目标。
// 边界：纯 branchEntries 测试，不启动 Pi、不调用模型。
// 不变量（I15）：裁剪后的保留下半区配对违规恒为 0；再次裁剪同一里程碑得到同一切点。

import { describe, expect, it } from "vite-plus/test";

import type { AgentMessageLike } from "./messages.ts";
import { toolPairViolations } from "./messages.ts";
import {
  type BranchEntryLike,
  estimateEntriesFrom,
  estimateEntriesTokens,
  selectPrunedCut,
} from "./prune.ts";

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

const textBlock = (text: string): ReadonlyArray<{ type: "text"; text: string }> => [
  { type: "text", text },
];

function randomBranch(random: () => number): ReadonlyArray<BranchEntryLike> {
  const entries: Array<BranchEntryLike> = [];
  const turns = 3 + Math.floor(random() * 8);
  let entryOrdinal = 0;
  const push = (message: AgentMessageLike): void => {
    entries.push({ id: `e${entryOrdinal}`, type: "message", message });
    entryOrdinal += 1;
  };
  for (let turn = 0; turn < turns; turn += 1) {
    push({ role: "user", content: textBlock(`turn ${turn} request ${"x".repeat(80)}`) });
    const calls = 1 + Math.floor(random() * 3);
    const callBlocks = Array.from({ length: calls }, (_, call) => ({
      type: "toolCall" as const,
      id: `t${turn}-${call}`,
      name: "read",
      arguments: { path: `src/file-${turn}-${call}.ts` },
    }));
    push({
      role: "assistant",
      content: [...textBlock(`working ${turn}`), ...callBlocks],
    });
    for (const call of callBlocks) {
      push({
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: textBlock(`result ${call.id} ${"y".repeat(40 + Math.floor(random() * 400))}`),
      });
    }
    if (random() < 0.4) push({ role: "assistant", content: textBlock(`done ${turn}`) });
  }
  return entries;
}

function keptMessages(entries: ReadonlyArray<BranchEntryLike>, index: number): AgentMessageLike[] {
  return entries
    .slice(index)
    .flatMap((entry) => (entry.type === "message" && entry.message ? [entry.message] : []));
}

describe("window pruning with pair repair (I15)", () => {
  it("never splits a tool call from its result for arbitrary cuts and targets", () => {
    const random = seededRandom(0x22_c0de);
    for (let sample = 0; sample < 400; sample += 1) {
      const entries = randomBranch(random);
      const originalIndex = Math.floor(random() * entries.length);
      const original = entries[originalIndex];
      if (original === undefined) continue;
      const total = estimateEntriesTokens(entries);
      const target = Math.floor(random() * (total + 1));
      const result = selectPrunedCut({
        entries,
        firstKeptEntryId: original.id,
        targetTokens: target,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.cut.index).toBeGreaterThanOrEqual(0);
      expect(result.cut.index).toBeLessThan(entries.length);
      expect(result.cut.firstKeptEntryId).toBe(entries[result.cut.index]?.id);
      expect(result.cut.keptTokens).toBe(estimateEntriesFrom(entries, result.cut.index));
      expect(toolPairViolations(keptMessages(entries, result.cut.index)).total).toBe(0);
    }
  });

  it("moves a cut that lands on a tool result back to its assistant call", () => {
    const entries: ReadonlyArray<BranchEntryLike> = [
      {
        id: "u1",
        type: "message",
        message: { role: "user", content: textBlock("start") },
      },
      {
        id: "a1",
        type: "message",
        message: {
          role: "assistant",
          content: [
            ...textBlock("calling"),
            { type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } },
          ],
        },
      },
      {
        id: "r1",
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "call-1",
          toolName: "read",
          content: textBlock("A".repeat(4_000)),
        },
      },
      {
        id: "a2",
        type: "message",
        message: { role: "assistant", content: textBlock("finished") },
      },
    ];
    // 目标刚好容得下结果与它后面的消息，但容不下 assistant 调用：裁剪会停在 r1。
    const target = estimateEntriesFrom(entries, 2);
    const result = selectPrunedCut({ entries, firstKeptEntryId: "u1", targetTokens: target });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.cut.firstKeptEntryId).toBe("a1");
    expect(toolPairViolations(keptMessages(entries, result.cut.index)).total).toBe(0);
  });

  it("is idempotent and reports missing cuts", () => {
    const random = seededRandom(0x22_1de);
    for (let sample = 0; sample < 100; sample += 1) {
      const entries = randomBranch(random);
      const original = entries[Math.floor(random() * entries.length)];
      if (original === undefined) continue;
      const first = selectPrunedCut({
        entries,
        firstKeptEntryId: original.id,
        targetTokens: sample,
      });
      expect(first.ok).toBe(true);
      if (!first.ok) continue;
      const second = selectPrunedCut({
        entries,
        firstKeptEntryId: first.cut.firstKeptEntryId,
        targetTokens: sample,
      });
      expect(second).toEqual(first);
    }
    expect(selectPrunedCut({ entries: [], firstKeptEntryId: "nope", targetTokens: 0 })).toEqual({
      ok: false,
      reason: "no-entries",
    });
    const entries = randomBranch(seededRandom(1));
    expect(selectPrunedCut({ entries, firstKeptEntryId: "nope", targetTokens: 0 })).toEqual({
      ok: false,
      reason: "cut-not-found",
    });
  });
});
