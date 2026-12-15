// 职责：验证 composer 的流程命令前置判断：活动 run 与待答工作流问题。
// 边界：只测纯判定函数，不挂载组件、不发 RPC。
// 不变量：同一线程有未结束的 process-* run 拒绝第二个流程；有未答问题阻止前台提交。
import { ThreadId } from "@t4tools/contracts";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { hasActiveProcessRun, isBlockedByPendingWorkflowQuestion } from "./ChatComposer";

describe("hasActiveProcessRun", () => {
  it("treats an unknown or empty list as free", () => {
    expect(hasActiveProcessRun(undefined)).toBe(false);
    expect(hasActiveProcessRun([])).toBe(false);
  });

  it("blocks only a live process-* run", () => {
    expect(hasActiveProcessRun([{ workflow: "process-bug-fix", endedAt: null }])).toBe(true);
    expect(
      hasActiveProcessRun([
        { workflow: "process-bug-fix", endedAt: "2026-01-01T00:00:00.000Z" },
        { workflow: "review", endedAt: null },
      ]),
    ).toBe(false);
  });

  it("blocks exactly when some process run has not ended", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            workflow: fc.constantFrom("process-bug-fix", "process-feature", "review", "deploy"),
            endedAt: fc.option(fc.constant("2026-01-01T00:00:00.000Z"), { nil: null }),
          }),
        ),
        (runs) => {
          const expected = runs.some(
            (run) => run.workflow.startsWith("process-") && run.endedAt === null,
          );
          expect(hasActiveProcessRun(runs)).toBe(expected);
        },
      ),
    );
  });
});

describe("isBlockedByPendingWorkflowQuestion", () => {
  const threadId = ThreadId.make("thread-1");

  it("blocks a foreground send only when an unanswered workflow question owns the thread", () => {
    expect(
      isBlockedByPendingWorkflowQuestion({
        pendingUserInputCount: 0,
        workflowsEnabled: true,
        activeThreadId: threadId,
        workflowQuestionCount: 1,
        submissionIntent: "foreground",
      }),
    ).toBe(true);
    expect(
      isBlockedByPendingWorkflowQuestion({
        pendingUserInputCount: 1,
        workflowsEnabled: true,
        activeThreadId: threadId,
        workflowQuestionCount: 1,
        submissionIntent: "foreground",
      }),
    ).toBe(false);
    expect(
      isBlockedByPendingWorkflowQuestion({
        pendingUserInputCount: 0,
        workflowsEnabled: false,
        activeThreadId: threadId,
        workflowQuestionCount: 1,
        submissionIntent: "foreground",
      }),
    ).toBe(false);
    expect(
      isBlockedByPendingWorkflowQuestion({
        pendingUserInputCount: 0,
        workflowsEnabled: true,
        activeThreadId: null,
        workflowQuestionCount: 1,
        submissionIntent: "foreground",
      }),
    ).toBe(false);
    expect(
      isBlockedByPendingWorkflowQuestion({
        pendingUserInputCount: 0,
        workflowsEnabled: true,
        activeThreadId: threadId,
        workflowQuestionCount: 0,
        submissionIntent: "foreground",
      }),
    ).toBe(false);
    expect(
      isBlockedByPendingWorkflowQuestion({
        pendingUserInputCount: 0,
        workflowsEnabled: true,
        activeThreadId: threadId,
        workflowQuestionCount: 1,
        submissionIntent: "background",
      }),
    ).toBe(false);
  });

  it("matches the conjunction and exempts background sends for every input combination", () => {
    fc.assert(
      fc.property(
        fc.nat({ max: 4 }),
        fc.boolean(),
        fc.option(fc.stringMatching(/^[a-z0-9-]{1,16}$/u).map(ThreadId.make), { nil: null }),
        fc.nat({ max: 4 }),
        fc.constantFrom("foreground", "background", "next", "alternate" as const),
        (
          pendingUserInputCount,
          workflowsEnabled,
          activeThreadId,
          workflowQuestionCount,
          intent,
        ) => {
          const expected =
            pendingUserInputCount === 0 &&
            workflowsEnabled &&
            activeThreadId !== null &&
            workflowQuestionCount > 0 &&
            intent !== "background";
          expect(
            isBlockedByPendingWorkflowQuestion({
              pendingUserInputCount,
              workflowsEnabled,
              activeThreadId,
              workflowQuestionCount,
              submissionIntent: intent,
            }),
          ).toBe(expected);
        },
      ),
    );
  });
});
