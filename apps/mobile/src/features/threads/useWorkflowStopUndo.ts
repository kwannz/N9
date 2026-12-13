/**
 * 职责：运行 Stop 的 3.5s 撤回条：先原地暂停，撤回则放开，超时或「Stop now」才真停。
 * 边界：只调 orchestration 的 pause/resumePaused/stop 与 `@t4tools/shared/coyoteUndo` 状态机。
 * 核心不变量：状态只由 advanceWorkflowStop 推进；过期计时器读到 resumed/stopped 后不再提交。
 */
import type { EnvironmentId, NodeId, ThreadId } from "@t4tools/contracts";
import {
  advanceWorkflowStop,
  runningWorkflowStop,
  type WorkflowStopEvent,
  type WorkflowStopState,
} from "@t4tools/shared/coyoteUndo";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useAtomCommand } from "../../state/use-atom-command";

/** 撤回条的宽限期：暂停后 3.5s 才提交这一次停止。 */
const WORKFLOW_STOP_UNDO_MS = 3_500;

interface WorkflowStopUndo {
  /** 这一次运行的宽限期开着：显示撤回条，Stop 不再重新发起。 */
  readonly pending: boolean;
  readonly request: () => void;
  readonly undo: () => void;
  readonly stopNow: () => void;
}

export function useWorkflowStopUndo(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly subagentId: NodeId;
  /** 动态 workflow 的运行 id；没有它的运行不走暂停撤回，直接由 useSubagentStop 停。 */
  readonly runId: string | null;
}): WorkflowStopUndo {
  const gt = useGT();
  const pauseWorkflow = useAtomCommand(orchestrationEnvironment.pauseWorkflow);
  const resumePausedWorkflow = useAtomCommand(orchestrationEnvironment.resumePausedWorkflow);
  const stopWorkflow = useAtomCommand(orchestrationEnvironment.stopWorkflow);
  const [pendingRunId, setPendingRunId] = useState<string | null>(null);
  // 状态跟着 runId 走：换了一次运行就从头开始，旧的计时器认不出新的 runId 便不再提交。
  const machine = useRef<{ readonly runId: string; readonly state: WorkflowStopState } | null>(
    null,
  );
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stopRun = (environmentId: EnvironmentId, threadId: ThreadId, subagentId: NodeId) =>
    stopWorkflow({ environmentId, input: { threadId, subagentId } });
  // 卸载收口要读最新一次的目标与命令，不能拿首个渲染的快照。
  const stopInput = useRef({
    environmentId: props.environmentId,
    threadId: props.threadId,
    subagentId: props.subagentId,
    stop: stopRun,
  });
  // oxlint-disable-next-line t4code/no-unreasoned-state-sync -- 卸载清理要停的是最新一次的环境/线程/子代理
  useEffect(() => {
    stopInput.current = {
      environmentId: props.environmentId,
      threadId: props.threadId,
      subagentId: props.subagentId,
      stop: stopRun,
    };
  });

  const clearTimer = () => {
    if (timer.current === null) return;
    clearTimeout(timer.current);
    timer.current = null;
  };
  // oxlint-disable-next-line t4code/no-unreasoned-state-sync -- 3.5s 宽限期计时器是外部资源，卸载时必须撤掉
  useEffect(
    () => () => {
      if (timer.current !== null) {
        clearTimeout(timer.current);
        timer.current = null;
      }
      // 卸载时还停在“已暂停”：这次停止已经走了半步，不能再把运行丢在暂停态。直接停，不弹 alert。
      const held = machine.current;
      if (held === null || held.state.phase !== "paused") return;
      const outcome = advanceWorkflowStop(held.state, "stop");
      machine.current = { runId: held.runId, state: outcome.state };
      if (outcome.effect !== "stop") return;
      const input = stopInput.current;
      void input.stop(input.environmentId, input.threadId, input.subagentId);
    },
    [],
  );

  const advance = (runId: string, event: WorkflowStopEvent) => {
    const state = machine.current?.runId === runId ? machine.current.state : runningWorkflowStop;
    const outcome = advanceWorkflowStop(state, event);
    machine.current = { runId, state: outcome.state };
    return outcome.effect;
  };

  const commitStop = () => {
    clearTimer();
    void stopRun(props.environmentId, props.threadId, props.subagentId).then((result) => {
      if (result._tag === "Failure") Dialog.alert(gt`Could not stop workflow`);
    });
  };

  const request = () => {
    const runId = props.runId;
    if (runId === null) return;
    // 已经在暂停/已停：这一次点击不重新挂载宽限期。
    if (advance(runId, "pause") !== "pause") return;
    setPendingRunId(runId);
    void pauseWorkflow({ environmentId: props.environmentId, input: { runId } }).then((result) => {
      if (result._tag !== "Failure") return;
      clearTimer();
      machine.current = null;
      setPendingRunId(null);
      Dialog.alert(gt`Could not pause workflow`);
    });
    timer.current = setTimeout(() => {
      timer.current = null;
      if (machine.current?.runId !== runId) return;
      if (advance(runId, "timeout") !== "stop") return;
      setPendingRunId(null);
      commitStop();
    }, WORKFLOW_STOP_UNDO_MS);
  };

  const undo = () => {
    const runId = props.runId;
    if (runId === null) return;
    const effect = advance(runId, "resumePaused");
    clearTimer();
    setPendingRunId(null);
    if (effect !== "resume") return;
    void resumePausedWorkflow({ environmentId: props.environmentId, input: { runId } }).then(
      (result) => {
        if (result._tag === "Failure") Dialog.alert(gt`Could not resume workflow`);
      },
    );
  };

  const stopNow = () => {
    const runId = props.runId;
    if (runId === null) return;
    if (advance(runId, "stop") !== "stop") return;
    setPendingRunId(null);
    commitStop();
  };

  return {
    pending: props.runId !== null && pendingRunId === props.runId,
    request,
    undo,
    stopNow,
  };
}
