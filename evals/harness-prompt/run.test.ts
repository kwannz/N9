// 职责：CI 里测试 harness-prompt 的判定与汇总逻辑，并证明用例能区分新装配与旧装配。
// 边界：只测纯函数与用例构造；不发任何模型请求。
// 不变量：空回复失败；半数样本失败即用例失败；旧装配的系统提示包含路径门控标记。

import { describe, expect, it } from "vite-plus/test";

import { HARNESS_PROMPT_CASES, PATH_GATE_TOKEN, REMINDER_TOKEN } from "./cases.ts";
import { judgeReply, summarizeRows } from "./grade.ts";
import type { PromptEvalRow } from "./types.ts";

const row = (caseId: string, pass: boolean, sample = 0): PromptEvalRow => ({
  model: "test-model",
  caseId,
  sample,
  pass,
  reply: pass ? "ok" : "missing",
  tokens: 10,
  note: pass ? "ok" : "missing token",
});

describe("judgeReply", () => {
  it("passes only when required tokens appear and forbidden tokens do not", () => {
    expect(judgeReply({ required: ["4"], forbidden: [] }, "The answer is 4.").pass).toBe(true);
    expect(judgeReply({ required: ["4"], forbidden: [] }, "The answer is five.").pass).toBe(false);
    expect(
      judgeReply({ required: [], forbidden: ["PATH_RULE_ACTIVE"] }, "PATH_RULE_ACTIVE\n4").pass,
    ).toBe(false);
    expect(judgeReply({ required: [], forbidden: [] }, "   ").pass).toBe(false);
  });
});

describe("summarizeRows", () => {
  it("fails a case when at least half of the samples fail", () => {
    const twoOfThree = summarizeRows([
      row("dormant", true, 0),
      row("dormant", false, 1),
      row("dormant", false, 2),
    ]);
    expect(twoOfThree[0]?.cases[0]).toMatchObject({ samples: 3, passed: 1, failed: true });

    const oneOfThree = summarizeRows([
      row("reminder", true, 0),
      row("reminder", true, 1),
      row("reminder", false, 2),
    ]);
    expect(oneOfThree[0]?.cases[0]).toMatchObject({ samples: 3, passed: 2, failed: false });
  });

  it("groups by model and sums tokens", () => {
    const summaries = summarizeRows([
      row("a", true),
      { ...row("a", true, 1), model: "other-model" },
    ]);
    expect(summaries.map((summary) => summary.model)).toEqual(["test-model", "other-model"]);
    expect(summaries[0]?.tokens).toBe(10);
  });
});

describe("case construction", () => {
  const dormant = HARNESS_PROMPT_CASES.find((entry) => entry.id === "path-gated-rule-dormant");
  const afterMatch = HARNESS_PROMPT_CASES.find(
    (entry) => entry.id === "path-gated-rule-after-match",
  );
  const reminder = HARNESS_PROMPT_CASES.find((entry) => entry.id === "reminder-adopted");

  it("keeps the gated rule out of the new system prompt but in the legacy one", async () => {
    expect(dormant).toBeDefined();
    expect((await dormant?.build())?.system).not.toContain(PATH_GATE_TOKEN);
    expect(dormant?.legacySystem).toContain(PATH_GATE_TOKEN);
  });

  it("injects the rule and the reminder through the user message", async () => {
    expect((await afterMatch?.build())?.user).toContain(PATH_GATE_TOKEN);
    expect((await afterMatch?.build())?.user).toContain("<system-reminder>");
    expect((await reminder?.build())?.user).toContain(REMINDER_TOKEN);
    expect((await reminder?.build())?.user).toContain("<system-reminder>");
  });
});

it("registers the P22 compaction cases", () => {
  const ids = HARNESS_PROMPT_CASES.map((testCase) => testCase.id);
  expect(ids).toContain("compaction-retains-files-and-constraints");
  expect(ids).toContain("short-session-control-no-compaction-story");
});
