// 职责：守住结果预算、微压缩与配对检查：折叠或截断后 tool_use/tool_result 数量与 id 不变。
// 边界：纯消息对象测试，不涉及 Pi 进程或网络。
// 不变量（I15）：合法转录在任意预算与保留量下都保持零配对违规。

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  type AgentMessageLike,
  applyResultBudget,
  estimateMessageTokens,
  estimateMessagesTokens,
  messageText,
  microcompactMessages,
  toolPairViolations,
  toolResultId,
} from "./messages.ts";

const user = (text: string): AgentMessageLike => ({
  role: "user",
  content: [{ type: "text", text }],
});

const assistant = (
  text: string,
  calls: ReadonlyArray<{ id: string; name: string; arguments?: unknown }> = [],
): AgentMessageLike => ({
  role: "assistant",
  content: [
    ...(text.length > 0 ? [{ type: "text", text }] : []),
    ...calls.map((call) => ({
      type: "toolCall",
      id: call.id,
      name: call.name,
      arguments: call.arguments ?? {},
    })),
  ],
});

const toolResult = (id: string, text: string, name = "read"): AgentMessageLike => ({
  role: "toolResult",
  toolCallId: id,
  toolName: name,
  content: [{ type: "text", text }],
});

function validTranscript(): ReadonlyArray<AgentMessageLike> {
  return [
    user("Read the client and fix the retry."),
    assistant("Reading.", [{ id: "c1", name: "read", arguments: { path: "src/client.ts" } }]),
    toolResult("c1", "export const client = 1;\n".repeat(500)),
    assistant("Editing.", [{ id: "c2", name: "edit", arguments: { path: "src/client.ts" } }]),
    toolResult("c2", "ok"),
    user("Now run the tests."),
    assistant("Running.", [{ id: "c3", name: "bash", arguments: { command: "pnpm test" } }]),
    toolResult("c3", "PASS 42 tests\n".repeat(400), "bash"),
  ];
}

describe("result budget guard", () => {
  it("truncates oversized tool results to the budget and keeps their ids", () => {
    const messages = validTranscript();
    const before = messageText(messages[2] as AgentMessageLike).length;
    const outcome = applyResultBudget(messages, 100);
    expect(outcome.truncated).toBe(2);
    for (const message of outcome.messages) {
      if (toolResultId(message) === undefined) continue;
      expect(estimateMessageTokens(message)).toBeLessThanOrEqual(100);
    }
    const truncated = messageText(outcome.messages[2] as AgentMessageLike);
    expect(truncated).toContain("elided by N9 result budget");
    expect(truncated).toContain(String(before));
    expect(outcome.messages.map((message) => toolResultId(message))).toEqual(
      messages.map((message) => toolResultId(message)),
    );
    expect(toolPairViolations(outcome.messages).total).toBe(0);
  });

  it("is idempotent and leaves results already within budget untouched", () => {
    const once = applyResultBudget(validTranscript(), 100).messages;
    const twice = applyResultBudget(once, 100);
    expect(twice.truncated).toBe(0);
    expect(twice.messages).toEqual(once);
  });
});

describe("microcompaction", () => {
  it("folds only older large tool results and preserves every tool call id", () => {
    const messages = validTranscript();
    const outcome = microcompactMessages(messages, 30);
    expect(outcome.folded).toBeGreaterThanOrEqual(1);
    const foldedText = outcome.messages
      .filter((message) => toolResultId(message) !== undefined)
      .map((message) => messageText(message));
    expect(foldedText.some((text) => text.includes("N9 microcompaction"))).toBe(true);
    expect(outcome.messages.map((message) => toolResultId(message))).toEqual(
      messages.map((message) => toolResultId(message)),
    );
    expect(toolPairViolations(outcome.messages).total).toBe(0);
  });

  it("keeps the most recent results verbatim inside the keep budget", () => {
    const messages = validTranscript();
    const outcome = microcompactMessages(messages, 10_000);
    expect(outcome.folded).toBe(0);
    expect(outcome.messages).toEqual(messages);
  });
});

describe("tool pairing (I15)", () => {
  it("accepts a complete transcript", () => {
    expect(toolPairViolations(validTranscript()).total).toBe(0);
  });

  it("reports orphan results, unanswered calls, and out-of-order results", () => {
    const orphan = toolPairViolations([user("x"), toolResult("missing", "data")]);
    expect(orphan.orphanResults).toEqual(["missing"]);

    const unanswered = toolPairViolations([
      assistant("calling", [{ id: "c1", name: "read" }]),
      user("interrupt"),
    ]);
    expect(unanswered.unansweredCalls).toEqual(["c1"]);

    const outOfOrder = toolPairViolations([
      assistant("calling", [{ id: "c1", name: "read" }]),
      toolResult("c2", "belongs to no call in this batch"),
    ]);
    expect(outOfOrder.outOfOrder).toEqual(["c2"]);
    expect(outOfOrder.unansweredCalls).toEqual(["c1"]);
  });
});

describe("message estimation", () => {
  it("is deterministic and additive over messages", () => {
    const messages = validTranscript();
    expect(estimateMessagesTokens(messages)).toBe(
      messages.reduce((total, message) => total + estimateMessageTokens(message), 0),
    );
    expect(estimateMessagesTokens(messages)).toBe(estimateMessagesTokens(messages));
  });
});

describe("CJK and UTF-16 safe result budget", () => {
  it("keeps any truncated tool result within its token budget without lone surrogates", () => {
    const textArb = fc.string({
      unit: fc.constantFrom("a", " ", "\n", "中", "文", "🙂", "é"),
      maxLength: 2_000,
    });
    fc.assert(
      fc.property(textArb, fc.integer({ min: 20, max: 300 }), (text, budget) => {
        const outcome = applyResultBudget([toolResult("c1", text)], budget);
        const message = outcome.messages[0]!;
        expect(estimateMessageTokens(message)).toBeLessThanOrEqual(budget);
        expect(hasLoneSurrogate(messageText(message))).toBe(false);
      }),
      { numRuns: 80 },
    );
  });

  it("counts CJK tokens conservatively compared with ASCII characters", () => {
    expect(estimateMessageTokens(toolResult("c1", "中文内容"))).toBeGreaterThan(
      estimateMessageTokens(toolResult("c1", "abcd")),
    );
  });
});

function hasLoneSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("result budget numeric boundaries", () => {
  it("∀ NaN and 0..3 token budgets: truncation keeps a marker and never expands content", () => {
    const budgets = fc.sample(
      fc.oneof(
        fc.constant(Number.NaN),
        fc.constant(Number.NEGATIVE_INFINITY),
        fc.constantFrom(-10, -1, 0, 1, 2, 3),
      ),
      { numRuns: 250, seed: 0x3f8b_2c17 },
    );
    for (const budget of budgets) {
      const original = toolResult("c1", "x".repeat(1_000));
      const outcome = applyResultBudget([original], budget);
      expect(outcome.truncated, `budget=${String(budget)}`).toBe(1);
      const truncated = outcome.messages[0]!;
      const text = messageText(truncated);
      expect(text.length, `budget=${String(budget)}`).toBeGreaterThan(0);
      expect(text, `budget=${String(budget)}`).toContain("elided");
      expect(estimateMessageTokens(truncated), `budget=${String(budget)}`).toBeLessThanOrEqual(
        estimateMessageTokens(original),
      );
      expect(text.length).toBeLessThan(1_000);
    }
  });

  it("does not let NaN overflow into full-text duplication", () => {
    const original = toolResult("c1", "long content ".repeat(500));
    const outcome = applyResultBudget([original], Number.NaN);
    const text = messageText(outcome.messages[0]!);
    expect(text).not.toBe(messageText(original));
    expect(text.length).toBeLessThan(200);
    expect(text).toContain("elided");
  });
});
