// 职责：用全序列属性测试固化「延迟提交撤回」与 Workflow Stop 三态撤回的状态机契约。
// 边界：只跑纯状态机，不读时钟、不碰网络；提交与撤回都只是转移结果的比较。
// 不变量：一次 arm 至多提交一次；撤回后零副作用；时间耗尽必收敛；stopped 吸收不再发第二发。

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  advanceCoyoteUndo,
  advanceWorkflowStop,
  idleCoyoteUndo,
  runningWorkflowStop,
  type CoyoteUndoEvent,
  type CoyoteUndoState,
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
