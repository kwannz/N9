// 职责：一次「延迟提交 + 宽限期撤回」的本地状态：撤回零副作用，到点或卸载提交恰好一次。
// 边界：只持有时钟与 @n9tools/shared/coyoteUndo 状态机；真正的 RPC 由 onCommit 发出，hook 不发请求。
// 不变量：每次 arm 至多提交一次；undo 之后永不提交；定时器挂在 owner window 上，卸载时清除并收口。
import {
  advanceCoyoteUndo,
  idleCoyoteUndo,
  type CoyoteUndoEvent,
  type CoyoteUndoState,
} from "@n9tools/shared/coyoteUndo";
import { useEffect, useRef, useState } from "react";

import { useOwnerWindow } from "../lib/ownerWindow";

export const COYOTE_UNDO_GRACE_MS = 4_000;

export interface CoyoteUndoArmOptions {
  /** Commit any currently armed action atomically before arming the new one. */
  readonly flushPrevious?: boolean;
}

export interface CoyoteUndoControls<Action> {
  readonly state: CoyoteUndoState<Action>;
  /** Start the grace period; the action commits when it runs out. */
  readonly arm: (action: Action, options?: CoyoteUndoArmOptions) => void;
  /** Take the action back; returns it so the caller can restore its optimistic preview. */
  readonly undo: () => Action | null;
  /** Arms an action `undo` took back again, unless another action is already waiting. */
  readonly restore: (action: Action) => void;
}

export function useCoyoteUndo<Action>(
  onCommit: (action: Action) => void,
  graceMs = COYOTE_UNDO_GRACE_MS,
): CoyoteUndoControls<Action> {
  const view = useOwnerWindow();
  const [state, setState] = useState<CoyoteUndoState<Action>>(() => idleCoyoteUndo<Action>());
  const stateRef = useRef(state);
  const commitRef = useRef(onCommit);
  const timerRef = useRef<number | null>(null);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- keeps the timer's commit callback on the render that armed it
  useEffect(() => {
    commitRef.current = onCommit;
  }, [onCommit]);

  const clearTimer = () => {
    if (timerRef.current === null) return;
    view.clearTimeout(timerRef.current);
    timerRef.current = null;
  };

  const apply = (event: CoyoteUndoEvent<Action>): Action | null => {
    clearTimer();
    const outcome = advanceCoyoteUndo(stateRef.current, event);
    stateRef.current = outcome.state;
    setState(outcome.state);
    if (outcome.commit !== null) commitRef.current(outcome.commit);
    return outcome.undone;
  };

  const arm = (action: Action, options?: CoyoteUndoArmOptions) => {
    clearTimer();
    let current = stateRef.current;
    let flushedCommit: Action | null = null;
    if (options?.flushPrevious === true && current.status === "armed" && current.action !== null) {
      const flushed = advanceCoyoteUndo(current, {
        kind: "elapse",
        elapsedMs: current.remainingMs,
      });
      current = flushed.state;
      flushedCommit = flushed.commit;
    }
    const outcome = advanceCoyoteUndo(current, { kind: "arm", action, graceMs });
    stateRef.current = outcome.state;
    setState(outcome.state);
    if (outcome.commit === null && outcome.state.status === "armed") {
      // One shot per arm: the state machine refuses a second elapse after the first commit.
      timerRef.current = view.setTimeout(() => {
        timerRef.current = null;
        apply({ kind: "elapse", elapsedMs: graceMs });
      }, graceMs);
    }
    if (flushedCommit !== null) commitRef.current(flushedCommit);
    if (outcome.commit !== null) commitRef.current(outcome.commit);
  };

  const undo = (): Action | null => apply({ kind: "undo" });

  const restore = (action: Action) => {
    if (stateRef.current.status !== "armed") arm(action);
  };

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- commits the pending removal or stop when the view goes away
  useEffect(
    () => () => {
      if (timerRef.current !== null) view.clearTimeout(timerRef.current);
      timerRef.current = null;
      const pending = stateRef.current;
      if (pending.status !== "armed" || pending.action === null) return;
      const outcome = advanceCoyoteUndo(pending, {
        kind: "elapse",
        elapsedMs: pending.remainingMs,
      });
      if (outcome.commit !== null) commitRef.current(outcome.commit);
    },
    [view],
  );

  return { state, arm, undo, restore };
}
