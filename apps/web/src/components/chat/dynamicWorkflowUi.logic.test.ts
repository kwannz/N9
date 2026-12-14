// 职责：验证审批卡的纯逻辑：阶段折叠、预算徽章、内置运行不可保存为命令的判定，以及 Stop 宽限期会话。
// 边界：只测纯函数与契约值，不发请求、不读时钟、不依赖 React。
// 不变量：内置名永远不可保存；二次停止不锁死；每个 token 至多一次 pause 与一次 stop/resume；过期 token 幂等无效。
import { describe, expect, it } from "vite-plus/test";
import * as fc from "fast-check";

import {
  APPROVAL_PHASES_VISIBLE,
  advanceWorkflowStopCoyote,
  approvalPhaseCount,
  approvalScaleFacts,
  canSaveWorkflowRunAsCommand,
  initialWorkflowStopCoyoteSession,
  isBuiltinWorkflowRunName,
  type WorkflowStopCoyoteEvent,
  type WorkflowStopCoyoteSession,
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

// A stale delivery is `{ stale: n }`: the caller hands it a token it is not armed with.
type StopOp =
  | { readonly kind: "start"; readonly runId: string }
  | { readonly kind: "undo" }
  | { readonly kind: "timeout"; readonly stale: number | null }
  | { readonly kind: "pauseFailed"; readonly stale: number | null }
  | { readonly kind: "unmount" };

const stopOp: fc.Arbitrary<StopOp> = fc.oneof(
  fc.record({
    kind: fc.constant("start" as const),
    runId: fc.constantFrom("run-a", "run-b", "run-c"),
  }),
  fc.constant({ kind: "undo" } as const),
  fc.record({ kind: fc.constant("timeout" as const), stale: fc.option(fc.nat(4), { nil: null }) }),
  fc.record({
    kind: fc.constant("pauseFailed" as const),
    stale: fc.option(fc.nat(4), { nil: null }),
  }),
  fc.constant({ kind: "unmount" } as const),
);

const eventFor = (session: WorkflowStopCoyoteSession, op: StopOp): WorkflowStopCoyoteEvent => {
  if (op.kind === "timeout" || op.kind === "pauseFailed") {
    // A fresh delivery uses the armed token; a stale one is guaranteed to be a different number.
    const token = op.stale === null ? session.token : session.token + op.stale + 1;
    return { kind: op.kind, token };
  }
  return op;
};

const isTerminal = (kind: string): boolean => kind === "stop" || kind === "resume";

describe("advanceWorkflowStopCoyote", () => {
  it("keeps every stop reachable and every token single-use under random sequences", () => {
    fc.assert(
      fc.property(fc.array(stopOp, { maxLength: 24 }), (ops) => {
        let session = initialWorkflowStopCoyoteSession;
        const terminalTokens = new Set<number>();
        const pausedTokens = new Set<number>();
        for (const op of ops) {
          const event = eventFor(session, op);
          const before = session;
          const outcome = advanceWorkflowStopCoyote(before, event);
          session = outcome.session;
          const action = outcome.action;

          // A timer or failure callback is only honoured by the arming it belongs to.
          const staleDelivery =
            (event.kind === "timeout" || event.kind === "pauseFailed") &&
            (before.armedRunId === null || before.token !== event.token);
          if (staleDelivery) {
            expect(outcome.session).toBe(before);
            expect(action).toBeNull();
          }

          if (action === null) {
            // Nothing else may consume a token, and the token counter never rewinds.
            expect(session.nextToken).toBe(before.nextToken);
            if (event.kind === "pauseFailed" && !staleDelivery) {
              expect(session.armedRunId).toBeNull();
            }
            continue;
          }

          if (action.kind === "pause") {
            // A fresh pause is exactly one new token, armed on the run that asked for it.
            expect(event.kind).toBe("start");
            expect(before.armedRunId).toBeNull();
            expect(session.nextToken).toBe(before.nextToken + 1);
            expect(session.token).toBe(before.nextToken);
            expect(session.armedRunId).toBe(action.runId);
            expect(pausedTokens.has(session.token)).toBe(false);
            pausedTokens.add(session.token);
            continue;
          }

          expect(isTerminal(action.kind)).toBe(true);
          // A stop or resume is owed by the run that was armed, once, on its own token.
          expect(action.runId).toBe(before.armedRunId);
          expect(pausedTokens.has(before.token)).toBe(true);
          expect(terminalTokens.has(before.token)).toBe(false);
          terminalTokens.add(before.token);
          expect(session.armedRunId).toBeNull();
          expect(session.token).toBe(0);
        }
      }),
    );
  });

  it("never locks the next stop out after a commit, an undo, or a failed pause", () => {
    const start = (session: WorkflowStopCoyoteSession, runId: string) =>
      advanceWorkflowStopCoyote(session, { kind: "start", runId });
    const cases: ReadonlyArray<StopOp> = [
      { kind: "timeout", stale: null },
      { kind: "undo" },
      { kind: "pauseFailed", stale: null },
      { kind: "unmount" },
    ];
    for (const settled of cases) {
      const armed = start(initialWorkflowStopCoyoteSession, "run-a");
      const after = advanceWorkflowStopCoyote(armed.session, eventFor(armed.session, settled));
      const next = start(after.session, "run-a");
      expect(next.action).toEqual({ kind: "pause", runId: "run-a" });
      expect(next.session.armedRunId).toBe("run-a");
    }
  });

  it("ignores a repeated tap inside the grace period and a stale timer after a re-arm", () => {
    const armed = advanceWorkflowStopCoyote(initialWorkflowStopCoyoteSession, {
      kind: "start",
      runId: "run-a",
    });
    const repeat = advanceWorkflowStopCoyote(armed.session, { kind: "start", runId: "run-a" });
    expect(repeat.action).toBeNull();
    expect(repeat.session).toBe(armed.session);

    const undone = advanceWorkflowStopCoyote(armed.session, { kind: "undo" });
    expect(undone.action).toEqual({ kind: "resume", runId: "run-a" });
    // The same run stopping again gets a new token; the old timer cannot stop it.
    const rearmed = advanceWorkflowStopCoyote(undone.session, { kind: "start", runId: "run-a" });
    const stale = advanceWorkflowStopCoyote(rearmed.session, {
      kind: "timeout",
      token: armed.session.token,
    });
    expect(stale.action).toBeNull();
    expect(stale.session).toBe(rearmed.session);
    const fresh = advanceWorkflowStopCoyote(rearmed.session, {
      kind: "timeout",
      token: rearmed.session.token,
    });
    expect(fresh.action).toEqual({ kind: "stop", runId: "run-a" });
  });
});
