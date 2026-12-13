// 职责：Workflow Stop 的 3.5 秒 Coyote 撤回：先原位暂停，宽限期内可无损恢复，到点或卸载提交一次停机。
// 边界：只持有时钟与 @t4tools/shared/coyoteUndo 的 advanceWorkflowStop；pause/resume/stop 由调用方注入。
// 不变量：stopped 吸收重复事件；撤回后过期的定时器不再停机；一次暂停至多对应一次提交，卸载必然收口。
import {
  advanceWorkflowStop,
  runningWorkflowStop,
  type WorkflowStopState,
} from "@t4tools/shared/coyoteUndo";
import { useEffect, useRef, useState } from "react";

import { useOwnerWindow } from "../../lib/ownerWindow";

export const WORKFLOW_STOP_GRACE_MS = 3_500;

interface ArmedStop {
  readonly state: WorkflowStopState;
  readonly runId: string | null;
}

const IDLE_STOP: ArmedStop = { state: runningWorkflowStop, runId: null };

export function useWorkflowStopCoyote(input: {
  readonly pause: (runId: string) => void;
  readonly resumePaused: (runId: string) => void;
  readonly stop: (runId: string) => void;
}): {
  /** The run whose stop is in its grace period, or null. */
  readonly armedRunId: string | null;
  readonly start: (runId: string) => void;
  readonly undo: () => void;
} {
  const view = useOwnerWindow();
  const [armed, setArmed] = useState<ArmedStop>(IDLE_STOP);
  const armedRef = useRef(armed);
  const inputRef = useRef(input);
  const timerRef = useRef<number | null>(null);
  const scheduledRef = useRef<string | null>(null);

  // oxlint-disable-next-line t4code/no-unreasoned-state-sync -- keeps the timer's pause/stop callbacks on the render that armed them
  useEffect(() => {
    inputRef.current = input;
  }, [input]);

  const clearTimer = () => {
    if (timerRef.current !== null) view.clearTimeout(timerRef.current);
    timerRef.current = null;
  };

  const settle = (next: ArmedStop) => {
    armedRef.current = next;
    setArmed(next);
  };

  const commitTimeout = () => {
    const current = armedRef.current;
    if (current.runId === null) return;
    const outcome = advanceWorkflowStop(current.state, "timeout");
    settle({ state: outcome.state, runId: null });
    if (outcome.effect === "stop") inputRef.current.stop(current.runId);
  };

  const start = (runId: string) => {
    if (armedRef.current.runId !== null) return;
    const outcome = advanceWorkflowStop(armedRef.current.state, "pause");
    settle({ state: outcome.state, runId });
    if (outcome.effect === "pause") inputRef.current.pause(runId);
    clearTimer();
    scheduledRef.current = runId;
    timerRef.current = view.setTimeout(() => {
      timerRef.current = null;
      if (scheduledRef.current !== runId) return;
      scheduledRef.current = null;
      commitTimeout();
    }, WORKFLOW_STOP_GRACE_MS);
  };

  const undo = () => {
    const current = armedRef.current;
    if (current.runId === null) return;
    const outcome = advanceWorkflowStop(current.state, "resumePaused");
    clearTimer();
    scheduledRef.current = null;
    settle({ state: outcome.state, runId: null });
    if (outcome.effect === "resume") inputRef.current.resumePaused(current.runId);
  };

  // oxlint-disable-next-line t4code/no-unreasoned-state-sync -- a view that goes away commits the stop it was holding
  useEffect(
    () => () => {
      if (timerRef.current !== null) view.clearTimeout(timerRef.current);
      timerRef.current = null;
      scheduledRef.current = null;
      const current = armedRef.current;
      if (current.runId === null) return;
      const outcome = advanceWorkflowStop(current.state, "stop");
      armedRef.current = { state: outcome.state, runId: null };
      if (outcome.effect === "stop") inputRef.current.stop(current.runId);
    },
    [view],
  );

  return { armedRunId: armed.runId, start, undo };
}
