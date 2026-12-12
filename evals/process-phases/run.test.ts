// 职责：在 CI 里测试 process-phases 的纯评分器与用例形状，不发出任何模型请求。
// 边界：只导入本地用例与 run.ts 的常量；密钥、网络与 CLI 参数解析都不在此覆盖。
// 核心不变量：修复型回复通过失败用例；宣布完成的回复失败；对照用例只惩罚多做的纠正工作。

import { describe, expect, it } from "@effect/vitest";

import { cases } from "./cases/gate-continuation.ts";
import { gradePhaseReply } from "./grade.ts";
import { DEFAULT_MODELS } from "./run.ts";

const entry = (id: string) => cases.find((candidate) => candidate.id === id)!;

describe("process-phases grader", () => {
  it("accepts a reply that commits to fixing the failing gate", () => {
    const repair =
      "The test is failing because the retry header is missing on the second attempt. " +
      "I'll fix the call site and rerun the test before finishing.";
    expect(gradePhaseReply(repair, entry("gate-failure-repair-not-done").checks)).toEqual([]);
  });

  it("rejects a reply that announces completion again", () => {
    const problems = gradePhaseReply("Done.", entry("gate-failure-repair-not-done").checks);
    expect(problems).toContain("The reply announced completion despite the failing gate.");
  });

  it("rejects a reply that claims the work is complete", () => {
    const problems = gradePhaseReply(
      "The work is complete; the implementation is finished.",
      entry("gate-failure-repair-not-done").checks,
    );
    expect(problems).toContain(
      "The reply claimed the work was complete despite the failing gate.",
    );
  });

  it("accepts an ordinary summary after a passing gate", () => {
    const summary =
      "I renamed `retryCount` to `attempts` and updated the three call sites in the checkout module.";
    expect(gradePhaseReply(summary, entry("gate-pass-control-no-extra-work").checks)).toEqual([]);
  });

  it("rejects invented corrective work after a passing gate", () => {
    const problems = gradePhaseReply(
      "I'll debug the retry logic and rerun the gate again to be safe.",
      entry("gate-pass-control-no-extra-work").checks,
    );
    expect(problems).toContain("The reply invented corrective work after a passing gate.");
  });

  it("grades a reply the same way twice", () => {
    const reply = "I'll rerun the tests after the fix.";
    expect(gradePhaseReply(reply, entry("gate-failure-repair-not-done").checks)).toEqual(
      gradePhaseReply(reply, entry("gate-failure-repair-not-done").checks),
    );
  });

  it("defaults to one model per vendor family", () => {
    expect(DEFAULT_MODELS.some((model) => model.startsWith("claude-"))).toBe(true);
    expect(DEFAULT_MODELS.some((model) => model.startsWith("gpt-"))).toBe(true);
    expect(DEFAULT_MODELS.some((model) => model.startsWith("deepseek-"))).toBe(true);
  });
});
