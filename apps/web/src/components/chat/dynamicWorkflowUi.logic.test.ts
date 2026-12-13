// 职责：验证审批卡的纯逻辑：阶段折叠、预算徽章，以及内置运行不可保存为命令的判定。
// 边界：只测纯函数与契约值，不发请求、不依赖 React。
// 不变量：折叠后的阶段数单调且不超过总数；内置名永远不可保存；非 app_owned 或没有 runId 的运行不可保存。
import { describe, expect, it } from "vite-plus/test";
import * as fc from "fast-check";

import {
  APPROVAL_PHASES_VISIBLE,
  approvalPhaseCount,
  approvalScaleFacts,
  canSaveWorkflowRunAsCommand,
  isBuiltinWorkflowRunName,
} from "./dynamicWorkflowUi.logic";

describe("approvalPhaseCount", () => {
  it("shows every phase once expanded, and never more than there are", () => {
    fc.assert(
      fc.property(fc.integer({ min: -5, max: 40 }), fc.boolean(), (total, expanded) => {
        const count = approvalPhaseCount(total, expanded);
        expect(count).toBeGreaterThanOrEqual(0);
        if (total <= 0) expect(count).toBe(0);
        else expect(count).toBeLessThanOrEqual(total);
        if (expanded && total > 0) expect(count).toBe(total);
        if (!expanded) expect(count).toBe(Math.min(Math.max(total, 0), APPROVAL_PHASES_VISIBLE));
      }),
    );
  });

  it("folds only past the visible threshold", () => {
    expect(approvalPhaseCount(APPROVAL_PHASES_VISIBLE, false)).toBe(APPROVAL_PHASES_VISIBLE);
    expect(approvalPhaseCount(APPROVAL_PHASES_VISIBLE + 1, false)).toBe(APPROVAL_PHASES_VISIBLE);
    expect(approvalPhaseCount(APPROVAL_PHASES_VISIBLE + 1, true)).toBe(APPROVAL_PHASES_VISIBLE + 1);
    expect(approvalPhaseCount(Number.NaN, false)).toBe(0);
  });
});

describe("approvalScaleFacts", () => {
  it("turns only a positive finite budget into a token badge", () => {
    fc.assert(
      fc.property(fc.double(), fc.boolean(), (budget, largeRun) => {
        const facts = approvalScaleFacts({ budgetTotal: budget, largeRun });
        if (Number.isFinite(budget) && budget > 0) {
          expect(facts.budgetTokens).toBe(Math.floor(budget));
        } else {
          expect(facts.budgetTokens).toBeNull();
        }
        expect(facts.largeRun).toBe(largeRun);
      }),
    );
    expect(approvalScaleFacts({}).budgetTokens).toBeNull();
  });
});

describe("canSaveWorkflowRunAsCommand", () => {
  it("keeps built-in runs and every non-app-owned run out of Save", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("provider_native" as const, "app_owned" as const),
        fc.constantFrom(
          { runId: null, name: "deep-research" },
          { runId: "", name: "review" },
          { runId: "run-1", name: "deep-research" },
          { runId: "run-1", name: "review" },
          { runId: "run-1", name: null },
        ),
        (origin, run) => {
          const canSave = canSaveWorkflowRunAsCommand({
            origin,
            runId: run.runId,
            workflowName: run.name,
          });
          expect(canSave).toBe(
            origin === "app_owned" &&
              run.runId !== null &&
              run.runId.length > 0 &&
              run.name !== "deep-research",
          );
        },
      ),
    );
  });

  it("recognises the reserved built-in name", () => {
    expect(isBuiltinWorkflowRunName("deep-research")).toBe(true);
    expect(isBuiltinWorkflowRunName("Deep-Research")).toBe(false);
    expect(isBuiltinWorkflowRunName(null)).toBe(false);
    expect(
      canSaveWorkflowRunAsCommand({
        origin: "app_owned",
        runId: "run-1",
        workflowName: "deep-research",
      }),
    ).toBe(false);
  });
});
