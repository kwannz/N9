// 职责：守住摘要审计的确定性红线和标识符提取：缺章节、丢标识符一律判不通过。
// 边界：纯文本测试，不调用模型；确定性摘要必须同输入逐字节相同。
// 不变量：审计只依赖摘要文本与必需标识符；确定性摘要覆盖全部必需标识符与固定章节。

import { describe, expect, it } from "vite-plus/test";

import type { AgentMessageLike } from "./messages.ts";
import {
  auditSummary,
  buildSummaryRequest,
  deterministicSummary,
  extractKeyIdentifiers,
  extractUserConstraints,
  hasSummarySection,
  serializeMessagesForSummary,
} from "./summary.ts";
import { COMPACTION_SUMMARY_PROMPT } from "./prompt.ts";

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

function validSummary(extra = ""): string {
  return [
    "## Goal",
    "Refactor `src/http/client.ts` without changing `requestWithRetry`.",
    "",
    "## Progress",
    "Read and edited the client.",
    "",
    "## Files",
    "- src/http/client.ts",
    "- src/http/client.test.ts",
    "",
    "## Constraints",
    "- The `Retry-After` header must keep working.",
    "",
    "## Next steps",
    "Run the tests.",
    extra,
  ].join("\n");
}

describe("deterministic summary audit", () => {
  it("passes a summary with every required section and identifier", () => {
    const audit = auditSummary({
      summary: validSummary(),
      requiredIdentifiers: ["src/http/client.ts", "requestWithRetry", "Retry-After"],
    });
    expect(audit).toEqual({ ok: true, problems: [] });
  });

  it("rejects summaries missing a section", () => {
    const withoutConstraints = validSummary().replace("## Constraints", "## Notes");
    const audit = auditSummary({ summary: withoutConstraints, requiredIdentifiers: [] });
    expect(audit.ok).toBe(false);
    expect(audit.problems).toContain("missing section: Constraints");
  });

  it("rejects summaries that dropped an identifier", () => {
    const audit = auditSummary({
      summary: validSummary().replaceAll("requestWithRetry", "the helper"),
      requiredIdentifiers: ["requestWithRetry"],
    });
    expect(audit.ok).toBe(false);
    expect(audit.problems).toContain("missing identifier: requestWithRetry");
  });

  it("rejects empty summaries and accepts markdown heading variants", () => {
    expect(auditSummary({ summary: "   ", requiredIdentifiers: [] }).ok).toBe(false);
    for (const heading of ["## Goal", "**Goal**", "Goal:", "### Goal"]) {
      expect(hasSummarySection(`${heading}\nbody`, "Goal")).toBe(true);
    }
    expect(hasSummarySection("## Goals\nbody", "Goal")).toBe(false);
  });
});

describe("identifier extraction", () => {
  const messages: ReadonlyArray<AgentMessageLike> = [
    user("Change `requestWithRetry` in `src/http/client.ts`. Never touch src/legacy/client.ts."),
    assistant("Editing.", [
      { id: "c1", name: "edit", arguments: { path: "src/http/client.ts" } },
      { id: "c2", name: "read", arguments: { path: "src/http/util.ts" } },
    ]),
    user("Make sure `Retry-After` still works and the timeout must stay 30s."),
  ];

  it("keeps user identifiers first, then write paths, then read paths", () => {
    const identifiers = extractKeyIdentifiers(messages);
    expect(identifiers.slice(0, 4)).toEqual([
      "requestWithRetry",
      "src/http/client.ts",
      "Retry-After",
      "src/legacy/client.ts",
    ]);
    expect(identifiers).toContain("src/http/util.ts");
    expect(new Set(identifiers).size).toBe(identifiers.length);
  });

  it("extracts user constraint sentences verbatim", () => {
    const constraints = extractUserConstraints(messages);
    expect(constraints).toContain("Never touch src/legacy/client.ts.");
    expect(constraints).toContain(
      "Make sure `Retry-After` still works and the timeout must stay 30s.",
    );
  });
});

describe("deterministic summary", () => {
  it("is byte-identical for the same input and passes its own audit", () => {
    const messages: ReadonlyArray<AgentMessageLike> = [
      user("Fix `src/http/client.ts`; the `Retry-After` header must keep working."),
      assistant("Read `src/http/client.ts` and reproduced the bug."),
      assistant("Edited the retry path."),
      user("Do not change the public API. Next run the tests."),
    ];
    const identifiers = extractKeyIdentifiers(messages);
    const first = deterministicSummary({ messages, requiredIdentifiers: identifiers });
    const second = deterministicSummary({ messages, requiredIdentifiers: identifiers });
    expect(second).toBe(first);
    expect(auditSummary({ summary: first, requiredIdentifiers: identifiers })).toEqual({
      ok: true,
      problems: [],
    });
    expect(first).toContain("src/http/client.ts");
    expect(first).toContain("Retry-After");
  });

  it("passes the manual compaction focus through to the deterministic summary", () => {
    const messages: ReadonlyArray<AgentMessageLike> = [user("Continue the retry refactor.")];
    const identifiers = extractKeyIdentifiers(messages);
    const focus = "Focus on `src/http/client.ts` and the Retry-After delay.";
    const summary = deterministicSummary({
      messages,
      requiredIdentifiers: identifiers,
      customInstructions: focus,
    });
    expect(summary).toContain(focus);
    expect(auditSummary({ summary, requiredIdentifiers: identifiers }).ok).toBe(true);
  });

  it("keeps re-compaction summaries flat instead of nesting the previous envelope", () => {
    const identifiers = ["src/http/client.ts", "Retry-After", "requestWithRetry"];
    let summary = "";
    const lengths: Array<number> = [];
    for (let round = 0; round < 20; round++) {
      // 目标每轮都变，约束逐字不变：只有历史目标会多出一行，约束靠去重收敛。
      const messages: ReadonlyArray<AgentMessageLike> = [
        user(`Round ${round}: fix \`src/http/client.ts\` and the \`Retry-After\` header.`),
        user("Do not change the public API of `requestWithRetry`."),
      ];
      summary = deterministicSummary({
        messages,
        requiredIdentifiers: identifiers,
        ...(round === 0 ? {} : { previousSummary: summary }),
      });
      lengths.push(summary.length);
      expect(auditSummary({ summary, requiredIdentifiers: identifiers }).ok, `round ${round}`).toBe(
        true,
      );
      expect(
        summary.match(/## Earlier summary/gu)?.length ?? 0,
        `round ${round}`,
      ).toBeLessThanOrEqual(1);
    }
    // 每轮的目标都换，前序摘要仍只多一行 Goal；长度从两位数轮次起逐字节稳定。
    expect(new Set(lengths.slice(11)).size).toBe(1);
    expect(summary.length).toBeLessThanOrEqual(1_200);
    expect(summary.match(/## Goal/gu)).toHaveLength(1);
  });

  it("flattens the nested envelope that older summaries put around the previous summary", () => {
    const legacy = [
      "## Earlier summary",
      "## Goal",
      "Keep `src/old/a.ts` working.",
      "",
      "## Files",
      "- src/old/a.ts",
      "",
      "## Constraints",
      "- Never delete `src/old/a.ts`.",
      "",
      "## Goal",
      "Ship the rename.",
    ].join("\n");
    const messages: ReadonlyArray<AgentMessageLike> = [user("Continue the rename.")];
    const summary = deterministicSummary({
      messages,
      requiredIdentifiers: extractKeyIdentifiers(messages),
      previousSummary: legacy,
    });
    // 最后一个 Goal 才是当前目标；前序的文件与约束被摊进同一层，不再多套一层信封。
    expect(summary).toContain("Ship the rename.");
    expect(summary).toContain("Never delete `src/old/a.ts`.");
    expect(summary.match(/## Goal/gu)).toHaveLength(1);
    expect(summary.match(/## Earlier summary/gu)?.length ?? 0).toBeLessThanOrEqual(1);
  });

  it("carries the previous summary's goal, files and constraints forward", () => {
    const previousSummary = [
      "## Goal",
      "Keep `src/old/file.ts` working.",
      "",
      "## Constraints",
      "- Do not change the public API.",
    ].join("\n");
    const messages: ReadonlyArray<AgentMessageLike> = [user("Continue the refactor.")];
    const summary = deterministicSummary({
      messages,
      requiredIdentifiers: extractKeyIdentifiers(messages),
      previousSummary,
    });
    expect(summary).toContain("## Earlier summary");
    expect(summary).toContain("src/old/file.ts");
    expect(summary).toContain("Do not change the public API.");
  });
});

describe("summary request", () => {
  it("embeds the registered prompt, required identifiers, and data delimiters", () => {
    const request = buildSummaryRequest({
      messages: [user("Do the thing.")],
      requiredIdentifiers: ["src/a.ts"],
      maxTokens: 400,
      maxInputTokens: 1_000,
    });
    expect(request.systemPrompt).toBe(COMPACTION_SUMMARY_PROMPT);
    expect(request.maxTokens).toBe(400);
    expect(request.userPrompt).toContain("src/a.ts");
    expect(request.userPrompt).toContain("<conversation>");
    expect(request.userPrompt).toContain("</conversation>");
  });

  it("serializes oldest-first with a deterministic omission header", () => {
    const messages = Array.from({ length: 20 }, (_, index) =>
      user(`message ${index} ${"z".repeat(100)}`),
    );
    const serialized = serializeMessagesForSummary(messages, 300);
    expect(serialized).toContain("earlier messages omitted");
    expect(serializeMessagesForSummary(messages, 300)).toBe(serialized);
    expect(serialized.indexOf("message 19")).toBeGreaterThan(serialized.indexOf("message 18"));
  });
});
