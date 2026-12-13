/**
 * 职责：守护 Nitro 端房间 4s 撤回的纯状态转移：宽限期内不提交、undo 零提交、到点只提交一次。
 * 边界：只测 roomUndo.logic；计时器与 RPC 在 useRoomUndo 中，不在这里测。
 * 核心不变量：一次 arm 至多一次 commit；undo 后永远没有 commit；armed 之外没有本地隐藏。
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  ROOM_UNDO_GRACE_MS,
  armRoomUndo,
  armedRoomUndoAction,
  elapseRoomUndo,
  undoRoomUndo,
  type RoomUndoAction,
} from "./roomUndo.logic.ts";

const removeMember: RoomUndoAction = { kind: "removeMember", id: "bot:red" };

describe("room undo", () => {
  it("arms the 4 second grace period without committing anything", () => {
    const outcome = armRoomUndo(removeMember);
    expect(outcome.state).toMatchObject({ status: "armed", remainingMs: ROOM_UNDO_GRACE_MS });
    expect(outcome.commit).toBeNull();
    expect(armedRoomUndoAction(outcome.state)).toBe(removeMember);
  });

  it("commits once at the deadline and never again", () => {
    const armed = armRoomUndo(removeMember).state;
    const almost = elapseRoomUndo(armed, ROOM_UNDO_GRACE_MS - 1);
    expect(almost.commit).toBeNull();
    expect(almost.state.status).toBe("armed");
    const expired = elapseRoomUndo(almost.state, 1);
    expect(expired.commit).toBe(removeMember);
    expect(armedRoomUndoAction(expired.state)).toBeNull();
    expect(elapseRoomUndo(expired.state, 10_000).commit).toBeNull();
  });

  it("undoes with zero side effects and no later commit", () => {
    const armed = armRoomUndo(removeMember).state;
    const undone = undoRoomUndo(armed);
    expect(undone.undone).toBe(removeMember);
    expect(undone.commit).toBeNull();
    expect(armedRoomUndoAction(undone.state)).toBeNull();
    expect(elapseRoomUndo(undone.state, ROOM_UNDO_GRACE_MS).commit).toBeNull();
    expect(undoRoomUndo(undone.state).undone).toBeNull();
  });

  it("for any event sequence commits at most once and only after the deadline", () => {
    const event = fc.oneof(
      fc.constant({ kind: "undo" as const }),
      fc
        .integer({ min: 0, max: 6_000 })
        .map((elapsedMs) => ({ kind: "elapse" as const, elapsedMs })),
    );
    fc.assert(
      fc.property(fc.array(event, { maxLength: 12 }), (events) => {
        let state = armRoomUndo(removeMember).state;
        let commits = 0;
        let longest = 0;
        let elapsed = 0;
        for (const next of events) {
          if (next.kind === "undo") {
            const outcome = undoRoomUndo(state);
            expect(outcome.commit).toBeNull();
            state = outcome.state;
            continue;
          }
          const outcome = elapseRoomUndo(state, next.elapsedMs);
          elapsed += next.elapsedMs;
          longest = Math.max(longest, elapsed);
          if (outcome.commit !== null) {
            commits += 1;
            expect(elapsed).toBeGreaterThanOrEqual(ROOM_UNDO_GRACE_MS);
            expect(outcome.commit).toBe(removeMember);
          }
          state = outcome.state;
        }
        expect(commits).toBeLessThanOrEqual(1);
        expect(longest).toBeLessThan(Number.MAX_SAFE_INTEGER);
      }),
    );
  });

  it("only the armed action is locally hidden", () => {
    const armed = armRoomUndo(removeMember).state;
    expect(armedRoomUndoAction(armed)).toEqual(removeMember);
    expect(armedRoomUndoAction(undoRoomUndo(armed).state)).toBeNull();
    expect(armedRoomUndoAction(elapseRoomUndo(armed, ROOM_UNDO_GRACE_MS).state)).toBeNull();
  });
});
