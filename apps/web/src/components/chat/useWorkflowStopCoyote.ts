// 职责：Workflow Stop 的 3.5 秒 Coyote 撤回：先原位暂停，宽限期内可无损恢复，到点或卸载提交一次停机。
// 边界：只持有时钟与 @n9tools/shared/coyoteUndo 的单源会话状态机；pause/resume/stop 由调用方注入。
// 不变量：宽限期内重复点击幂等；每个 token 至多一次 pause 与一次收口；过期的定时器与晚到的失败回调永不生效。
import {
  advanceWorkflowStopCoyote,
  initialWorkflowStopCoyoteSession,
  type WorkflowStopCoyoteEvent,
  type WorkflowStopCoyoteOutcome,
  type WorkflowStopCoyoteSession,
} from "@n9tools/shared/coyoteUndo";
import { useEffect, useRef, useState } from "react";

import { useOwnerWindow } from "../../lib/ownerWindow";

export const WORKFLOW_STOP_GRACE_MS = 3_500;

/** A pause that reports back later; a pending callback is the only non-boolean shape `pause` returns. */
const isPendingPause = (
  result: boolean | void | Promise<boolean | void>,
): result is Promise<boolean | void> =>
  typeof result === "object" && result !== null && "then" in result;

export function useWorkflowStopCoyote(input: {
  /** Returns false when the pause was refused, so the grace period rolls back instead of stopping. */
  readonly pause: (runId: string) => void | boolean | Promise<boolean | void>;
  readonly resumePaused: (runId: string) => void;
  readonly stop: (runId: string) => void;
}): {
  /** The run whose stop is in its grace period, or null. */
  readonly armedRunId: string | null;
  readonly start: (runId: string) => void;
  readonly undo: () => void;
} {
  const view = useOwnerWindow();
  const [session, setSession] = useState<WorkflowStopCoyoteSession>(
    initialWorkflowStopCoyoteSession,
  );
  const sessionRef = useRef(session);
  const inputRef = useRef(input);
  const timerRef = useRef<number | null>(null);

  // oxlint-disable-next-line t4code/no-unreasoned-state-sync -- keeps the timer's pause/stop callbacks on the render that armed them
  useEffect(() => {
    inputRef.current = input;
  }, [input]);

  const settle = (next: WorkflowStopCoyoteSession): void => {
    sessionRef.current = next;
    setSession(next);
  };

  const advance = (event: WorkflowStopCoyoteEvent): WorkflowStopCoyoteOutcome => {
    const outcome = advanceWorkflowStopCoyote(sessionRef.current, event);
    settle(outcome.session);
    return outcome;
  };

  const clearTimer = (): void => {
    if (timerRef.current !== null) view.clearTimeout(timerRef.current);
    timerRef.current = null;
  };

  const rollback = (token: number): void => {
    // Only the arming this callback belongs to may be rolled back; a newer stop owns the timer now.
    if (sessionRef.current.token !== token) return;
    clearTimer();
    advance({ kind: "pauseFailed", token });
  };

  const start = (runId: string): void => {
    const outcome = advance({ kind: "start", runId });
    if (outcome.action === null) return;
    const token = outcome.session.token;
    const result = inputRef.current.pause(runId);
    if (result === false) {
      // A synchronous refusal paused nothing: drop the grace period before any timer exists.
      advance({ kind: "pauseFailed", token });
      return;
    }
    timerRef.current = view.setTimeout(() => {
      timerRef.current = null;
      // 过期计时器属于已被替换或放开的 arming，不得再推进状态。
      if (sessionRef.current.token !== token) return;
      const stopped = advance({ kind: "timeout", token });
      if (stopped.action !== null) inputRef.current.stop(stopped.action.runId);
    }, WORKFLOW_STOP_GRACE_MS);
    if (isPendingPause(result)) {
      void result.then(
        (ok) => {
          if (ok === false) rollback(token);
        },
        () => {
          rollback(token);
        },
      );
    }
  };

  const undo = (): void => {
    const outcome = advance({ kind: "undo" });
    const action = outcome.action;
    if (action === null) return;
    clearTimer();
    inputRef.current.resumePaused(action.runId);
  };

  // oxlint-disable-next-line t4code/no-unreasoned-state-sync -- a view that goes away commits the stop it was holding
  useEffect(
    () => () => {
      if (timerRef.current !== null) view.clearTimeout(timerRef.current);
      timerRef.current = null;
      // 卸载收口：清掉计时器与已挂起状态，仍暂停中的运行补发唯一一次 stop。
      const outcome = advanceWorkflowStopCoyote(sessionRef.current, { kind: "unmount" });
      sessionRef.current = outcome.session;
      if (outcome.action !== null) inputRef.current.stop(outcome.action.runId);
    },
    [view],
  );

  return { armedRunId: session.armedRunId, start, undo };
}
