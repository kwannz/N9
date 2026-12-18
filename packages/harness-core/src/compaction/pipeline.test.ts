// 职责：守住四阶段管线的熔断：I17 严格下降与最多 3 次、底座快速失败、两类超限进同一条泄洪路径。
// 边界：纯管线测试，模型摘要用注入的假函数，不发请求。
// 不变量：任意随机输入下重试次数不超过 3，相邻两次估算严格下降，否则以 no-progress 失败。

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { estimateTokens } from "./estimate.ts";
import {
  type AgentMessageLike,
  estimateMessagesStructureTokens,
  estimateMessagesTokens,
} from "./messages.ts";
import {
  type CompactionPipelineInput,
  type CompactionSummarize,
  MAX_COMPACTION_ATTEMPTS,
  runCompactionPipeline,
} from "./pipeline.ts";
import {
  type BranchEntryLike,
  estimateEntriesStructureTokens,
  estimateEntriesTokens,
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

function validSummary(): string {
  return [
    "## Goal",
    "Refactor src/http/client.ts and keep Retry-After working.",
    "",
    "## Progress",
    "Read src/http/client.ts and reproduced the timeout.",
    "",
    "## Files",
    "- src/http/client.ts",
    "",
    "## Constraints",
    "- Do not change the public API of `requestWithRetry`; the `Retry-After` header must keep working.",
    "- The `Retry-After` header must keep working.",
    "",
    "## Next steps",
    "Run the tests.",
  ].join("\n");
}

function scenario(
  input: {
    readonly keptText?: string;
    readonly finalText?: string;
    readonly summarizedResultSize?: number;
  } = {},
): CompactionPipelineInput {
  const entries: ReadonlyArray<BranchEntryLike> = [
    entry(
      "e0",
      user(
        "Refactor `src/http/client.ts`. Do not change the public API of `requestWithRetry`; the `Retry-After` header must keep working.",
      ),
    ),
    entry(
      "e1",
      assistant("Reading.", [
        { id: "c1", name: "read", arguments: { path: "src/http/client.ts" } },
      ]),
    ),
    entry("e2", toolResult("c1", "x".repeat(input.summarizedResultSize ?? 4_000))),
    entry("e3", user("The `Retry-After` header must keep working.")),
    entry("e4", assistant("Done reading.")),
    entry("e5", user(input.keptText ?? "Next run the tests.")),
    entry("e6", assistant(input.finalText ?? "Tests pass.")),
  ];
  const cutIndex = 5;
  return {
    contextWindow: 1_000,
    reserveTokens: 200,
    tokensBefore: 900,
    firstKeptEntryId: "e5",
    branchEntries: entries,
    messagesToSummarize: entries
      .slice(0, cutIndex)
      .flatMap((item) => (item.message === undefined ? [] : [item.message])),
    turnPrefixMessages: [],
  };
}

function countingSummarize(
  produce: (call: number) => Promise<{ text: string }> | { text: string },
): { summarize: CompactionSummarize; calls: () => number } {
  let calls = 0;
  return {
    summarize: async () => {
      calls += 1;
      return produce(calls);
    },
    calls: () => calls,
  };
}

describe("four-stage pipeline", () => {
  it("accepts a model summary that passes the deterministic audit", async () => {
    const summarize = countingSummarize(() => ({ text: validSummary() }));
    const outcome = await runCompactionPipeline(scenario(), summarize.summarize);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.summarySource).toBe("model");
    expect(outcome.attempts).toHaveLength(1);
    expect(outcome.attempts[0]?.audit.ok).toBe(true);
    expect(outcome.estimatedTokensAfter).toBeLessThanOrEqual(outcome.thresholds.pruneTargetTokens);
    expect(outcome.firstKeptEntryId).toBe("e5");
  });

  it("uses the deterministic summary when no model summarizer is injected", async () => {
    const outcome = await runCompactionPipeline(scenario());
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.summarySource).toBe("deterministic");
    expect(outcome.summary).toContain("src/http/client.ts");
    expect(outcome.summary).toContain("Retry-After");
  });

  it("keeps the previous summary's identifiers when falling back to the deterministic summary", async () => {
    const previousSummary = "## Goal\nKeep src/old/file.ts working.\n\n## Files\n- src/old/file.ts";
    const outcome = await runCompactionPipeline({ ...scenario(), previousSummary });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.summarySource).toBe("deterministic");
    expect(outcome.summary).toContain("src/old/file.ts");
    expect(outcome.attempts[0]?.audit.ok).toBe(true);
  });

  it("retries an audited summary only when the estimate strictly drops", async () => {
    const summarize = countingSummarize((call) =>
      call === 1 ? { text: "no required sections ".repeat(100) } : { text: validSummary() },
    );
    const outcome = await runCompactionPipeline(
      { ...scenario(), deterministicFallback: false },
      summarize.summarize,
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(summarize.calls()).toBe(2);
    expect(outcome.attempts).toHaveLength(2);
    expect(outcome.attempts[0]?.audit.ok).toBe(false);
    expect(outcome.attempts[0]?.failure).toBe("audit");
    expect(outcome.attempts[1]?.audit.ok).toBe(true);
    const [first, second] = outcome.attempts;
    expect(first?.estimatedTokensAfter).toBeGreaterThan(second?.estimatedTokensAfter ?? 0);
  });

  it("fails with no-progress when a retry does not strictly lower the estimate", async () => {
    const summarize = countingSummarize(() => ({ text: "same audited text ".repeat(60) }));
    const outcome = await runCompactionPipeline(
      { ...scenario(), deterministicFallback: false },
      summarize.summarize,
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe("no-progress");
    expect(outcome.attempts).toHaveLength(2);
    expect(summarize.calls()).toBe(2);
  });

  it("stops after three attempts", async () => {
    const summarize = countingSummarize((call) => ({
      text: "missing sections ".repeat(500 - call * 100),
    }));
    const outcome = await runCompactionPipeline(
      { ...scenario(), deterministicFallback: false },
      summarize.summarize,
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe("attempts-exhausted");
    expect(outcome.attempts).toHaveLength(MAX_COMPACTION_ATTEMPTS);
    expect(summarize.calls()).toBe(MAX_COMPACTION_ATTEMPTS);
  });

  it("fails fast when the base already exceeds the threshold", async () => {
    const summarize = countingSummarize(() => ({ text: validSummary() }));
    const outcome = await runCompactionPipeline(
      scenario({ finalText: "kept ".repeat(2_000) }),
      summarize.summarize,
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe("base-over-threshold");
    expect(outcome.attempts).toHaveLength(0);
    expect(summarize.calls()).toBe(0);
  });

  it("counts system and tool overhead in the base", async () => {
    const summarize = countingSummarize(() => ({ text: validSummary() }));
    const outcome = await runCompactionPipeline(
      { ...scenario(), tokensBefore: 10_000 },
      summarize.summarize,
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe("base-over-threshold");
    expect(summarize.calls()).toBe(0);
  });

  it("does not let already-summarized raw history hide a base over the threshold", async () => {
    const projected: ReadonlyArray<BranchEntryLike> = [
      entry("e0", user("Refactor `src/http/client.ts`. Never change `requestWithRetry`.")),
      entry("e1", assistant("Reading.")),
      entry("e2", assistant("Done.")),
      entry("e3", user("x".repeat(48_000))),
    ];
    // Pi 的 tokensBefore 只统计压缩后仍可见的投影内容（5000 开销 + 最后一条 12004）；
    // raw 分支里更早的 50000 令牌历史已被摘要，不应参与 overhead 的钳位。
    const input: CompactionPipelineInput = {
      contextWindow: 32_000,
      reserveTokens: 16_000,
      tokensBefore: 17_038,
      firstKeptEntryId: "e2",
      branchEntries: [entry("old0", user("o".repeat(200_000))), ...projected],
      messagesToSummarize: [
        projected[0]!.message as AgentMessageLike,
        projected[1]!.message as AgentMessageLike,
      ],
      turnPrefixMessages: [],
    };
    const withRawHistory = await runCompactionPipeline(input);
    expect(withRawHistory.ok).toBe(false);
    if (withRawHistory.ok) return;
    expect(withRawHistory.reason).toBe("base-over-threshold");

    const control = await runCompactionPipeline({ ...input, branchEntries: projected });
    expect(control.ok).toBe(false);
    if (control.ok) return;
    expect(control.reason).toBe("base-over-threshold");
  });

  it("computes the same outcome for any amount of summarized raw history", async () => {
    const projected: ReadonlyArray<BranchEntryLike> = [
      entry("e0", user("Refactor `src/http/client.ts`. Never change `requestWithRetry`.")),
      entry("e1", assistant("Reading.")),
      entry("e2", user("x".repeat(48_000))),
    ];
    const base: CompactionPipelineInput = {
      contextWindow: 32_000,
      reserveTokens: 16_000,
      tokensBefore: 17_038,
      firstKeptEntryId: "e2",
      branchEntries: projected,
      messagesToSummarize: [
        projected[0]!.message as AgentMessageLike,
        projected[1]!.message as AgentMessageLike,
      ],
      turnPrefixMessages: [],
    };
    const signature = (outcome: Awaited<ReturnType<typeof runCompactionPipeline>>) =>
      outcome.ok
        ? { ok: true, after: outcome.estimatedTokensAfter, summary: outcome.summary }
        : { ok: false, reason: outcome.reason };
    const expected = signature(await runCompactionPipeline(base));

    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.string({ maxLength: 200 }), { maxLength: 20 }),
        async (texts) => {
          const rawHistory = texts.map((text, index) => entry(`old-${index}`, user(text)));
          const outcome = await runCompactionPipeline({
            ...base,
            branchEntries: [...rawHistory, ...projected],
          });
          expect(signature(outcome)).toEqual(expected);
        },
      ),
    );
  });

  it("does not report success when the summary grows the context", async () => {
    const branch: ReadonlyArray<BranchEntryLike> = [
      entry(
        "e0",
        user(
          "Always keep the Retry-After header working and never change the public signature of requestWithRetry.",
        ),
      ),
      entry("e1", assistant("Working.")),
      entry("e2", user("x".repeat(64_000))),
    ];
    const outcome = await runCompactionPipeline({
      contextWindow: 100_000,
      reserveTokens: 16_000,
      tokensBefore: 22_000,
      firstKeptEntryId: "e2",
      branchEntries: branch,
      messagesToSummarize: [
        branch[0]!.message as AgentMessageLike,
        branch[1]!.message as AgentMessageLike,
      ],
      turnPrefixMessages: [],
      previousSummary:
        "## Goal\nKeep `src/http/client.ts` working.\n\n## Files\n- src/http/client.ts\n\n## Constraints\n- Never touch src/legacy/retry.ts.",
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    // 首轮就被判为不缩小；后续重试可能因摘要逐字节相同而先触发 I17 的 no-progress。
    expect(outcome.attempts[0]?.failure).toBe("does-not-shrink");
    expect(outcome.attempts.every((attempt) => attempt.estimatedTokensAfter >= 22_000)).toBe(true);
    expect(["attempts-exhausted", "no-progress"]).toContain(outcome.reason);
  });

  it("includes messages pruned past the original cut in the summary input", async () => {
    const tailOnly = "Handle `src/pruned/tail.ts` before finishing. ";
    const outcome = await runCompactionPipeline(
      scenario({ keptText: tailOnly + "x".repeat(2_000) }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // 原切点是 e5；它的文本超出裁剪目标，切点前移到 e6，e5 必须被摘要而不是丢掉。
    expect(outcome.firstKeptEntryId).toBe("e6");
    expect(outcome.summary).toContain("src/pruned/tail.ts");
  });

  it("routes both overflow shapes into the same flood path", async () => {
    for (const error of [
      { status: 413, message: "payload too large" },
      { status: 400, code: "context_length_exceeded", message: "too many tokens" },
    ]) {
      const summarize = countingSummarize(async () => {
        throw error;
      });
      const outcome = await runCompactionPipeline(scenario(), summarize.summarize);
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) continue;
      expect(outcome.summarySource).toBe("deterministic");
      expect(outcome.attempts[0]?.overflow).toBe(
        error.status === 413 ? "http-413" : "context-length-exceeded",
      );
    }
  });

  it("does not fall back on non-overflow model errors and reports summary-failed", async () => {
    const summarize = countingSummarize(async () => {
      throw { status: 429, code: "rate_limit_exceeded" };
    });
    const outcome = await runCompactionPipeline(scenario(), summarize.summarize);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe("summary-failed");
    expect(summarize.calls()).toBe(MAX_COMPACTION_ATTEMPTS);
  });
});

describe("I17: retries strictly lower the estimated token count", () => {
  it("holds for arbitrary texts and failure modes", async () => {
    const random = seededRandom(0x17_2026);
    for (let sample = 0; sample < 200; sample += 1) {
      const modes = ["valid", "invalid", "overflow", "error"] as const;
      const mode = modes[Math.floor(random() * modes.length)] ?? "valid";
      const summarize = countingSummarize((call) => {
        if (mode === "overflow") throw { status: 413 };
        if (mode === "error") throw new Error("boom");
        if (mode === "invalid") {
          return { text: "nope ".repeat(20 + Math.floor(random() * 300) + call) };
        }
        return { text: validSummary().repeat(1 + Math.floor(random() * 2)) };
      });
      const outcome = await runCompactionPipeline(
        { ...scenario(), deterministicFallback: random() < 0.5 },
        summarize.summarize,
      );
      expect(outcome.attempts.length).toBeLessThanOrEqual(MAX_COMPACTION_ATTEMPTS);
      if (!outcome.ok && outcome.reason === "no-progress") {
        const last = outcome.attempts.at(-1);
        const before = outcome.attempts.at(-2);
        expect(last?.estimatedTokensAfter).toBeGreaterThanOrEqual(
          before?.estimatedTokensAfter ?? 0,
        );
        continue;
      }
      for (let index = 1; index < outcome.attempts.length; index += 1) {
        const previous = outcome.attempts[index - 1];
        const current = outcome.attempts[index];
        expect(current?.estimatedTokensAfter).toBeLessThan(previous?.estimatedTokensAfter ?? 0);
      }
    }
  });
});

describe("P22: structural overhead and long compaction chains", () => {
  const readCall = (id: string, path: string) => ({
    id,
    name: "read",
    arguments: { path },
  });

  it("fails fast when the structure alone exceeds the base limit", async () => {
    // 投影总量被钳到 0 时，消息与工具调用的结构仍占真实窗口；不能因为相减为 0 就放行。
    const calls = Array.from({ length: 200 }, (_, index) =>
      readCall(`c${index}`, `src/f${index}.ts`),
    );
    const branch: ReadonlyArray<BranchEntryLike> = [
      entry("e0", assistant("Reading every handler.", calls)),
      entry("e1", user("Done.")),
    ];
    const summarize = countingSummarize(() => ({ text: validSummary() }));
    const outcome = await runCompactionPipeline(
      {
        contextWindow: 1_000,
        reserveTokens: 200,
        tokensBefore: 1,
        firstKeptEntryId: "e1",
        branchEntries: branch,
        messagesToSummarize: [branch[0]!.message as AgentMessageLike],
        turnPrefixMessages: [],
      },
      summarize.summarize,
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe("base-over-threshold");
    expect(outcome.attempts).toHaveLength(0);
    expect(summarize.calls()).toBe(0);
  });

  it("never estimates the after-state below the kept structure floor", async () => {
    const calls = Array.from({ length: 40 }, (_, index) => ({
      id: `c${index}`,
      name: "read",
      arguments: { path: `src/http/handler-${index}.ts`, note: "y".repeat(400) },
    }));
    const branch: ReadonlyArray<BranchEntryLike> = [
      entry("e0", assistant("Reading all handlers.", calls)),
      entry("e1", user("Done.")),
    ];
    // tokensBefore 低于本模块的保守投影，相减会钳到 0；结构下限仍是 8+12*40+8 个令牌。
    const outcome = await runCompactionPipeline({
      contextWindow: 8_000,
      reserveTokens: 2_000,
      tokensBefore: 4_500,
      firstKeptEntryId: "e1",
      branchEntries: branch,
      messagesToSummarize: [branch[0]!.message as AgentMessageLike],
      turnPrefixMessages: [],
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const structureFloor = 8 + 12 * 40 + 8;
    expect(outcome.estimatedTokensAfter).toBeGreaterThanOrEqual(structureFloor);
    expect(outcome.estimatedTokensAfter).toBeLessThanOrEqual(outcome.thresholds.usableTokens);
  });

  it("keeps 20 rounds with fresh files inside the usable window", async () => {
    const contextWindow = 8_000;
    const reserveTokens = 3_500;
    const tokensBefore = 1_500;
    let previousSummary: string | undefined;
    const summaryTokens: Array<number> = [];

    for (let round = 1; round <= 20; round++) {
      const label = String(round).padStart(2, "0");
      const files = Array.from(
        { length: 8 },
        (_, index) => `src/routes/round-${label}/handler-${index}.ts`,
      );
      const branch: ReadonlyArray<BranchEntryLike> = [
        entry(
          `u${label}`,
          user(
            `Round ${label}: audit ${files.map((file) => `\`${file}\``).join(", ")}; verify \`Retry-After\`.`,
          ),
        ),
        entry(
          `a${label}`,
          assistant(
            "Reading the handlers.",
            files.slice(0, 4).map((file, index) => readCall(`c${label}-${index}`, file)),
          ),
        ),
        entry(`r${label}`, toolResult(`c${label}-0`, "x".repeat(2_000))),
        entry(`k${label}`, user(`Continue round ${label}.`)),
      ];
      const outcome = await runCompactionPipeline({
        contextWindow,
        reserveTokens,
        tokensBefore,
        firstKeptEntryId: `k${label}`,
        branchEntries: branch,
        messagesToSummarize: branch
          .slice(0, 3)
          .flatMap((item) => (item.message === undefined ? [] : [item.message])),
        turnPrefixMessages: [],
        ...(previousSummary === undefined ? {} : { previousSummary }),
      });
      expect(outcome.ok, `round ${round}`).toBe(true);
      if (!outcome.ok) return;
      expect(
        outcome.attempts.every((attempt) => attempt.failure === undefined),
        `round ${round}`,
      ).toBe(true);
      expect(outcome.estimatedTokensAfter).toBeLessThanOrEqual(outcome.thresholds.usableTokens);
      expect(outcome.estimatedTokensAfter).toBeLessThanOrEqual(tokensBefore);
      // 每轮都读新的 8 个路径：摘要令牌数必须在配额内封顶，而且从第二轮起不再增长。
      summaryTokens.push(estimateTokens(outcome.summary));
      expect(estimateTokens(outcome.summary), `round ${round}`).toBeLessThanOrEqual(600);
      expect(outcome.summary.match(/## Earlier summary/gu)?.length ?? 0).toBeLessThanOrEqual(1);
      for (const file of files) expect(outcome.summary, `round ${round}`).toContain(file);
      previousSummary = outcome.summary;
    }

    // 前几轮把历史配额填满，之后每轮摘要逐字节稳定（旧实现这里会一直线性增长）。
    const tail = summaryTokens.slice(4);
    expect(new Set(tail).size, summaryTokens.join(",")).toBe(1);
    expect(previousSummary).toContain("Retry-After");
  });
});

describe("kept tail estimation matches the actually retained entries", () => {
  function overheadFor(input: CompactionPipelineInput): number {
    const originalIndex = input.branchEntries.findIndex(
      (item) => item.id === input.firstKeptEntryId,
    );
    const kept = input.branchEntries.slice(originalIndex);
    const summarized = [...input.messagesToSummarize, ...input.turnPrefixMessages];
    const projected =
      estimateMessagesTokens(summarized) +
      estimateEntriesTokens(kept) +
      (input.previousSummary === undefined ? 0 : estimateTokens(input.previousSummary));
    return Math.max(
      estimateMessagesStructureTokens(summarized) + estimateEntriesStructureTokens(kept),
      input.tokensBefore - projected,
    );
  }

  function tokensBeforeFor(input: Omit<CompactionPipelineInput, "tokensBefore">): number {
    const originalIndex = input.branchEntries.findIndex(
      (item) => item.id === input.firstKeptEntryId,
    );
    return (
      estimateMessagesTokens(input.messagesToSummarize) +
      estimateMessagesTokens(input.turnPrefixMessages) +
      estimateEntriesTokens(input.branchEntries.slice(originalIndex)) +
      16
    );
  }

  it("prunes an oversized kept tool result into the summary and reports its real retained tail", async () => {
    const huge = toolResult("c1", "x".repeat(40_000));
    const branchEntries: ReadonlyArray<BranchEntryLike> = [
      entry("u0", user("Fix the parser. Do not change the public API.")),
      entry(
        "a0",
        assistant("Reading.", [{ id: "c1", name: "read", arguments: { path: "src/parser.ts" } }]),
      ),
      entry("r0", huge),
      entry("a1", assistant("Read done; next edit src/parser.ts.")),
    ];
    const partial: Omit<CompactionPipelineInput, "tokensBefore"> = {
      contextWindow: 1_000,
      reserveTokens: 200,
      firstKeptEntryId: "r0",
      branchEntries,
      messagesToSummarize: [
        branchEntries[0]!.message as AgentMessageLike,
        branchEntries[1]!.message as AgentMessageLike,
      ],
      turnPrefixMessages: [],
    };
    const input: CompactionPipelineInput = {
      ...partial,
      tokensBefore: tokensBeforeFor(partial),
    };
    const outcome = await runCompactionPipeline(input);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const cutIndex = branchEntries.findIndex((item) => item.id === outcome.firstKeptEntryId);
    const actualKept = branchEntries.slice(cutIndex);
    expect(outcome.firstKeptEntryId).toBe("a1");
    expect(outcome.keptEntries).toEqual(actualKept);
    expect(outcome.keptTokens).toBe(estimateEntriesTokens(actualKept));
    expect(outcome.estimatedTokensAfter).toBe(
      estimateTokens(outcome.summary) + estimateEntriesTokens(actualKept) + overheadFor(input),
    );
    expect(outcome.estimatedTokensAfter).toBeLessThanOrEqual(outcome.thresholds.usableTokens);
    expect(outcome.estimatedTokensAfter).toBeLessThanOrEqual(input.tokensBefore);
  });

  it("never under-estimates kept tool results that microcompaction would have folded", async () => {
    const olderHuge = toolResult("c1", "y".repeat(20_000));
    const branchEntries: ReadonlyArray<BranchEntryLike> = [
      entry("u0", user("Fix src/a.ts.")),
      entry(
        "a0",
        assistant("Reading.", [{ id: "c1", name: "read", arguments: { path: "src/a.ts" } }]),
      ),
      entry("r0", olderHuge),
      entry("u1", user("Now edit src/a.ts.")),
      entry(
        "a1",
        assistant("Editing.", [{ id: "c2", name: "edit", arguments: { path: "src/a.ts" } }]),
      ),
      entry("r1", toolResult("c2", "ok")),
      entry("a2", assistant("Done.")),
    ];
    const partial: Omit<CompactionPipelineInput, "tokensBefore"> = {
      contextWindow: 1_000,
      reserveTokens: 200,
      firstKeptEntryId: "a0",
      branchEntries,
      messagesToSummarize: [branchEntries[0]!.message as AgentMessageLike],
      turnPrefixMessages: [],
    };
    const input: CompactionPipelineInput = {
      ...partial,
      tokensBefore: tokensBeforeFor(partial),
    };
    const outcome = await runCompactionPipeline(input);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const cutIndex = branchEntries.findIndex((item) => item.id === outcome.firstKeptEntryId);
    const actualKept = branchEntries.slice(cutIndex);
    expect(outcome.keptEntries).toEqual(actualKept);
    expect(outcome.keptEntries.some((item) => item.id === "r0")).toBe(false);
    expect(outcome.keptTokens).toBe(estimateEntriesTokens(actualKept));
    expect(outcome.estimatedTokensAfter).toBe(
      estimateTokens(outcome.summary) + estimateEntriesTokens(actualKept) + overheadFor(input),
    );
    expect(outcome.estimatedTokensAfter).toBeLessThanOrEqual(outcome.thresholds.usableTokens);
  });

  it("fails base-over-threshold when the unavoidable last kept tool result alone is too large", async () => {
    const huge = toolResult("c1", "x".repeat(40_000));
    const branch: ReadonlyArray<BranchEntryLike> = [
      entry("u0", user("Fix the parser. Do not change the public API.")),
      entry(
        "a0",
        assistant("Reading.", [{ id: "c1", name: "read", arguments: { path: "src/parser.ts" } }]),
      ),
      entry("r0", huge),
    ];
    const outcome = await runCompactionPipeline({
      contextWindow: 1_000,
      reserveTokens: 200,
      tokensBefore: 900,
      firstKeptEntryId: "r0",
      branchEntries: branch,
      messagesToSummarize: [
        branch[0]!.message as AgentMessageLike,
        branch[1]!.message as AgentMessageLike,
      ],
      turnPrefixMessages: [],
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe("base-over-threshold");
    expect(outcome.attempts).toHaveLength(0);
  });

  it("holds for arbitrary oversized last tool results without reporting false success", async () => {
    const textArb = fc.integer({ min: 8_000, max: 40_000 }).map((length) => "y".repeat(length));
    await fc.assert(
      fc.asyncProperty(textArb, fc.constantFrom(0, 1), async (text, branch) => {
        const huge = toolResult("c1", text);
        const branchEntries: ReadonlyArray<BranchEntryLike> = [
          entry("u0", user("Do not change the public API.")),
          entry(
            "a0",
            assistant("Reading.", [{ id: "c1", name: "read", arguments: { path: "src/a.ts" } }]),
          ),
          entry("r0", huge),
        ];
        const outcome = await runCompactionPipeline(
          {
            contextWindow: 1_000,
            reserveTokens: 200,
            tokensBefore: 900,
            firstKeptEntryId: branch === 0 ? "r0" : "a0",
            branchEntries,
            messagesToSummarize: [branchEntries[0]!.message as AgentMessageLike],
            turnPrefixMessages: [],
          },
          branch === 0 ? undefined : async () => ({ text: validSummary() }),
        );
        expect(outcome.ok).toBe(false);
        if (outcome.ok) return;
        expect(outcome.reason).toBe("base-over-threshold");
      }),
      { numRuns: 40 },
    );
  });
});
