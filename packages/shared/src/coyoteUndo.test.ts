// 职责：用全序列属性测试固化「延迟提交撤回」与 Workflow Stop 三态撤回的状态机契约。
// 边界：只跑纯状态机，不读时钟、不碰网络；提交与撤回都只是转移结果的比较。
// 不变量：一次 arm 至多提交一次；撤回后零副作用；时间耗尽必收敛；stopped 吸收不再发第二发。

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  advanceCoyoteUndo,
  advanceWorkflowStop,
  advanceWorkflowStopCoyote,
  idleCoyoteUndo,
  initialWorkflowStopCoyoteSession,
  runningWorkflowStop,
  type CoyoteUndoEvent,
  type CoyoteUndoState,
  type WorkflowStopCoyoteEvent,
  type WorkflowStopCoyoteSession,
  type WorkflowStopEvent,
  type WorkflowStopState,
} from "./coyoteUndo.ts";

const action = fc.constantFrom("stop-run", "archive-thread", "revoke-share");
const event: fc.Arbitrary<CoyoteUndoEvent<string>> = fc.oneof(
  fc
    .tuple(action, fc.nat({ max: 5 }))
    .map(([armed, graceMs]): CoyoteUndoEvent<string> => ({ kind: "arm", action: armed, graceMs })),
  fc.constant<CoyoteUndoEvent<string>>({ kind: "undo" }),
  fc.constant<CoyoteUndoEvent<string>>({ kind: "reset" }),
  fc.nat({ max: 4 }).map((elapsedMs): CoyoteUndoEvent<string> => ({ kind: "elapse", elapsedMs })),
);

const run = (events: ReadonlyArray<CoyoteUndoEvent<string>>) => {
  let state: CoyoteUndoState<string> = idleCoyoteUndo<string>();
  const commits: string[] = [];
  const undos: string[] = [];
  // 每次 arm 单独记账：被下一次 arm 顶掉的待提交动作不发，arm 之后至多提交一次。
  let current: { readonly action: string; committed: boolean } | null = null;
  const perArmCommits: number[] = [];
  for (const next of events) {
    const outcome = advanceCoyoteUndo(state, next);
    if (next.kind === "arm") {
      if (current !== null) perArmCommits.push(current.committed ? 1 : 0);
      current = { action: next.action, committed: false };
    }
    if (outcome.commit !== null) {
      commits.push(outcome.commit);
      if (current !== null) current.committed = true;
    }
    if (outcome.undone !== null) undos.push(outcome.undone);
    state = outcome.state;
  }
  if (current !== null) perArmCommits.push(current.committed ? 1 : 0);
  return { state, commits, undos, perArmCommits };
};

describe("delayed commit undo", () => {
  it("∀ sequence: an arm commits at most once, and only the action it armed", () => {
    fc.assert(
      fc.property(fc.array(event, { maxLength: 20 }), (events) => {
        const { commits, perArmCommits } = run(events);
        for (const count of perArmCommits) expect(count).toBeLessThanOrEqual(1);
        expect(commits.length).toBe(perArmCommits.reduce((sum, count) => sum + count, 0));
      }),
      { numRuns: 300 },
    );
  });

  it("∀ sequence: undoing a pending commit never commits it afterwards", () => {
    fc.assert(
      fc.property(fc.array(event, { maxLength: 20 }), (events) => {
        const { commits, undos } = run(events);
        for (const undone of undos) {
          expect(commits.filter((entry) => entry === undone).length).toBeLessThanOrEqual(
            events.filter((entry) => entry.kind === "arm" && entry.action === undone).length - 1,
          );
        }
      }),
      { numRuns: 300 },
    );
  });

  it("∀ armed state: elapsed time always converges to exactly one commit", () => {
    fc.assert(
      fc.property(
        action,
        fc.integer({ min: 1, max: 50 }),
        fc.integer({ min: 1, max: 5 }),
        (armed, graceMs, step) => {
          const started = advanceCoyoteUndo(idleCoyoteUndo<string>(), {
            kind: "arm",
            action: armed,
            graceMs,
          });
          expect(started.commit).toBeNull();
          let state = started.state;
          let commits = 0;
          let elapsed = 0;
          while (state.status === "armed" && elapsed < graceMs + step * 64) {
            const outcome = advanceCoyoteUndo(state, { kind: "elapse", elapsedMs: step });
            commits += outcome.commit === null ? 0 : 1;
            state = outcome.state;
            elapsed += step;
          }
          expect(state.status).toBe("committed");
          expect(commits).toBe(1);
          // 已提交后再推进时间与撤回都不再发第二发。
          expect(advanceCoyoteUndo(state, { kind: "elapse", elapsedMs: step }).commit).toBeNull();
          expect(advanceCoyoteUndo(state, { kind: "undo" }).undone).toBeNull();
        },
      ),
      { numRuns: 300 },
    );
  });

  it("∀ state: invariants hold on every reachable state", () => {
    fc.assert(
      fc.property(fc.array(event, { maxLength: 20 }), (events) => {
        let state = idleCoyoteUndo<string>();
        for (const next of [...events, { kind: "elapse" as const, elapsedMs: 0 }]) {
          const outcome = advanceCoyoteUndo(state, next);
          if (outcome.state.status === "armed") {
            expect(outcome.state.action).not.toBeNull();
            expect(outcome.state.remainingMs).toBeGreaterThan(0);
            expect(outcome.commit).toBeNull();
          } else {
            expect(outcome.state.remainingMs).toBe(0);
          }
          if (outcome.commit !== null) expect(outcome.state.status).toBe("committed");
          if (outcome.undone !== null) expect(outcome.state.status).toBe("undone");
          state = outcome.state;
        }
      }),
      { numRuns: 300 },
    );
  });

  it("commits a zero grace arm immediately, and undo before that is a no-op", () => {
    const armed = advanceCoyoteUndo(idleCoyoteUndo<string>(), {
      kind: "arm",
      action: "stop-run",
      graceMs: 0,
    });
    expect(armed).toMatchObject({ commit: "stop-run", state: { status: "committed" } });
    expect(advanceCoyoteUndo(idleCoyoteUndo<string>(), { kind: "undo" }).undone).toBeNull();
  });
});

const stopEvent = fc.constantFrom<WorkflowStopEvent>("pause", "resumePaused", "stop", "timeout");

describe("workflow stop undo", () => {
  it("∀ sequence: a stop is sent once, and a stopped run sends nothing more", () => {
    fc.assert(
      fc.property(fc.array(stopEvent, { maxLength: 20 }), (events) => {
        let state: WorkflowStopState = runningWorkflowStop;
        let stops = 0;
        for (const next of events) {
          const outcome = advanceWorkflowStop(state, next);
          if (outcome.effect === "stop") {
            stops += 1;
            expect(outcome.state.phase).toBe("stopped");
          }
          if (state.phase === "stopped") expect(outcome.effect).toBe("none");
          state = outcome.state;
        }
        expect(stops).toBe(state.phase === "stopped" ? 1 : 0);
      }),
      { numRuns: 300 },
    );
  });

  it("∀ sequence: resuming a paused stop is lossless — no stale timer stops it", () => {
    fc.assert(
      fc.property(fc.array(stopEvent, { maxLength: 20 }), (events) => {
        let state: WorkflowStopState = runningWorkflowStop;
        let pausedSinceResume = false;
        let resumed = false;
        for (const next of events) {
          const outcome = advanceWorkflowStop(state, next);
          if (outcome.effect === "resume") {
            resumed = true;
            pausedSinceResume = false;
          }
          if (outcome.effect === "pause") pausedSinceResume = true;
          if (outcome.effect === "stop" && resumed) {
            // 放开之后再停，只能是新的暂停周期（pause→stop）或用户显式 stop。
            expect(pausedSinceResume || next === "stop").toBe(true);
          }
          // 过期计时器永远停不了已放开的运行。
          if (next === "timeout" && state.phase !== "paused") expect(outcome.effect).toBe("none");
          state = outcome.state;
        }
      }),
      { numRuns: 300 },
    );
  });

  it("∀ paused run: timeout converges to stopped, while resume keeps it running", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom<WorkflowStopEvent>("timeout", "stop"), { minLength: 1 }),
        (events) => {
          const paused = advanceWorkflowStop(runningWorkflowStop, "pause");
          expect(paused.effect).toBe("pause");
          let state = paused.state;
          let stops = 0;
          for (const next of events) {
            const outcome = advanceWorkflowStop(state, next);
            stops += outcome.effect === "stop" ? 1 : 0;
            state = outcome.state;
          }
          expect(state.phase).toBe("stopped");
          expect(stops).toBe(1);
          const resumed = advanceWorkflowStop(paused.state, "resumePaused");
          expect(resumed).toMatchObject({ effect: "resume", state: { phase: "resumed" } });
          expect(advanceWorkflowStop(resumed.state, "timeout")).toMatchObject({
            effect: "none",
            state: { phase: "resumed" },
          });
        },
      ),
      { numRuns: 100 },
    );
  });

  it("never pauses or resumes a stopped run", () => {
    const stopped = advanceWorkflowStop(runningWorkflowStop, "stop");
    expect(stopped).toMatchObject({ effect: "stop", state: { phase: "stopped" } });
    for (const event of ["pause", "resumePaused", "stop", "timeout"] as const) {
      expect(advanceWorkflowStop(stopped.state, event)).toMatchObject({
        effect: "none",
        state: { phase: "stopped" },
      });
    }
  });
});

type StopSessionOp =
  | { readonly kind: "start"; readonly runId: string }
  | { readonly kind: "undo" }
  | { readonly kind: "timeout"; readonly token: TokenChoice }
  | { readonly kind: "pauseFailed"; readonly token: TokenChoice }
  | { readonly kind: "unmount" };

type TokenChoice = { readonly mode: "fresh" } | { readonly mode: "stale"; readonly offset: number };

const sessionRun = fc.constantFrom("run-a", "run-b", "run-c");
const tokenChoice: fc.Arbitrary<TokenChoice> = fc.oneof(
  fc.constant<TokenChoice>({ mode: "fresh" }),
  fc.integer({ min: 1, max: 4 }).map((offset): TokenChoice => ({ mode: "stale", offset })),
);
const stopSessionOp: fc.Arbitrary<StopSessionOp> = fc.oneof(
  fc.record({ kind: fc.constant("start" as const), runId: sessionRun }),
  fc.constant({ kind: "undo" } as const),
  fc.record({ kind: fc.constant("timeout" as const), token: tokenChoice }),
  fc.record({ kind: fc.constant("pauseFailed" as const), token: tokenChoice }),
  fc.constant({ kind: "unmount" } as const),
);

const eventForSessionOp = (
  session: WorkflowStopCoyoteSession,
  op: StopSessionOp,
): WorkflowStopCoyoteEvent => {
  switch (op.kind) {
    case "timeout":
    case "pauseFailed":
      return {
        kind: op.kind,
        token: op.token.mode === "fresh" ? session.token : session.token + op.token.offset,
      };
    default:
      return op;
  }
};

describe("workflow stop coyote session", () => {
  it("∀ sequence: tokens stay monotonic and every token performs at most one pause and one settle", () => {
    fc.assert(
      fc.property(fc.array(stopSessionOp, { maxLength: 30 }), (ops) => {
        let session = initialWorkflowStopCoyoteSession;
        let highestToken = 0;
        const pausedTokens = new Set<number>();
        const settledTokens = new Set<number>();
        for (const op of ops) {
          const event = eventForSessionOp(session, op);
          const before = session;
          const outcome = advanceWorkflowStopCoyote(before, event);
          session = outcome.session;
          const action = outcome.action;
          expect(session.nextToken).toBeGreaterThanOrEqual(before.nextToken);
          if (action === null) {
            expect(session.nextToken).toBe(before.nextToken);
            continue;
          }
          if (action.kind === "pause") {
            expect(event.kind).toBe("start");
            expect(before.armedRunId).toBeNull();
            expect(session.token).toBe(before.nextToken);
            expect(session.token).toBeGreaterThan(highestToken);
            expect(session.nextToken).toBe(before.nextToken + 1);
            expect(session.armedRunId).toBe(action.runId);
            expect(pausedTokens.has(session.token)).toBe(false);
            highestToken = session.token;
            pausedTokens.add(session.token);
            continue;
          }
          expect(before.armedRunId).not.toBeNull();
          expect(action.runId).toBe(before.armedRunId);
          expect(pausedTokens.has(before.token)).toBe(true);
          expect(settledTokens.has(before.token)).toBe(false);
          settledTokens.add(before.token);
          expect(session.armedRunId).toBeNull();
          expect(session.token).toBe(0);
          expect(session.state.phase).toBe(action.kind === "stop" ? "stopped" : "resumed");
        }
      }),
      { numRuns: 400 },
    );
  });

  it("∀ armed session: stale timeout/pauseFailed never change state or emit an action", () => {
    fc.assert(
      fc.property(
        sessionRun,
        fc.integer({ min: 1, max: 4 }),
        fc.constantFrom("timeout" as const, "pauseFailed" as const),
        (runId, offset, kind) => {
          const armed = advanceWorkflowStopCoyote(initialWorkflowStopCoyoteSession, {
            kind: "start",
            runId,
          });
          expect(armed.action).toEqual({ kind: "pause", runId });
          const staleToken = armed.session.token + offset;
          const outcome = advanceWorkflowStopCoyote(armed.session, { kind, token: staleToken });
          expect(outcome.session).toBe(armed.session);
          expect(outcome.action).toBeNull();
          const fresh = advanceWorkflowStopCoyote(armed.session, {
            kind,
            token: armed.session.token,
          });
          if (kind === "timeout") {
            expect(fresh.action).toEqual({ kind: "stop", runId });
          } else {
            expect(fresh.action).toBeNull();
          }
          expect(fresh.session.armedRunId).toBeNull();
          expect(fresh.session.token).toBe(0);
          expect(fresh.session.nextToken).toBe(armed.session.nextToken);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("∀ sequence: unmount cleans timer state and commits a paused stop exactly once", () => {
    fc.assert(
      fc.property(fc.array(stopSessionOp, { maxLength: 24 }), sessionRun, (ops, runId) => {
        let session = initialWorkflowStopCoyoteSession;
        for (const op of ops) {
          session = advanceWorkflowStopCoyote(session, eventForSessionOp(session, op)).session;
        }
        const before = session;
        const outcome = advanceWorkflowStopCoyote(before, { kind: "unmount" });
        if (before.armedRunId === null) {
          expect(outcome.session).toBe(before);
          expect(outcome.action).toBeNull();
        } else {
          expect(outcome.action).toEqual({ kind: "stop", runId: before.armedRunId });
          expect(outcome.session.armedRunId).toBeNull();
          expect(outcome.session.token).toBe(0);
          expect(outcome.session.nextToken).toBe(before.nextToken);
          expect(outcome.session.state.phase).toBe("stopped");
        }
        // 卸载后重复清理幂等，直到下一次显式 start 才分配新 token。
        const repeated = advanceWorkflowStopCoyote(outcome.session, { kind: "unmount" });
        expect(repeated.action).toBeNull();
        expect(repeated.session).toBe(outcome.session);
        const rearmed = advanceWorkflowStopCoyote(outcome.session, { kind: "start", runId });
        expect(rearmed.action).toEqual({ kind: "pause", runId });
        expect(rearmed.session.token).toBe(outcome.session.nextToken);
        expect(rearmed.session.token).toBeGreaterThanOrEqual(before.nextToken);
      }),
      { numRuns: 300 },
    );
  });

  it("hits every session branch, including stale timers and all settle paths", () => {
    const seen = new Set<string>();
    const apply = (
      session: WorkflowStopCoyoteSession,
      event: WorkflowStopCoyoteEvent,
    ): WorkflowStopCoyoteSession => {
      const outcome = advanceWorkflowStopCoyote(session, event);
      seen.add(
        `${event.kind}:${outcome.action?.kind ?? "none"}:${outcome.session === session ? "same" : "next"}`,
      );
      return outcome.session;
    };
    let session = initialWorkflowStopCoyoteSession;
    session = apply(session, { kind: "start", runId: "run-a" });
    const token = session.token;
    apply(session, { kind: "start", runId: "run-b" });
    apply(session, { kind: "timeout", token: token + 1 });
    apply(session, { kind: "pauseFailed", token: token + 1 });
    session = apply(session, { kind: "timeout", token });
    session = apply(session, { kind: "undo" });
    session = apply(session, { kind: "start", runId: "run-b" });
    session = apply(session, { kind: "undo" });
    session = apply(session, { kind: "start", runId: "run-c" });
    session = apply(session, { kind: "pauseFailed", token: session.token });
    session = apply(session, { kind: "start", runId: "run-a" });
    session = apply(session, { kind: "unmount" });
    apply(session, { kind: "unmount" });
    expect([...seen].sort()).toEqual([
      "pauseFailed:none:next",
      "pauseFailed:none:same",
      "start:none:same",
      "start:pause:next",
      "timeout:none:same",
      "timeout:stop:next",
      "undo:none:same",
      "undo:resume:next",
      "unmount:none:same",
      "unmount:stop:next",
    ]);
  });
});
