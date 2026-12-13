// 职责：纯状态机的「延迟提交 + 撤回」：宽限期内撤回零副作用，到点提交一次，重复提交不发第二发。
// 边界：只做状态转移，不读时钟、不发请求；调用方把 tick 的毫秒数与真实动作送出去。
// 不变量：一次 arm 至多提交一次；撤回后永不提交；时间耗尽必然收敛到终态。
//          Workflow Stop 是特例：pause 后可 resumePaused（撤回）或 stop（提交），stopped 吸收。

export type CoyoteUndoStatus = "idle" | "armed" | "committed" | "undone";

export interface CoyoteUndoState<Action> {
  readonly status: CoyoteUndoStatus;
  readonly action: Action | null;
  /** 宽限期还剩多少毫秒；非 armed 状态恒为 0。 */
  readonly remainingMs: number;
}

export type CoyoteUndoEvent<Action> =
  | { readonly kind: "arm"; readonly action: Action; readonly graceMs: number }
  | { readonly kind: "undo" }
  | { readonly kind: "elapse"; readonly elapsedMs: number }
  | { readonly kind: "reset" };

export interface CoyoteUndoOutcome<Action> {
  readonly state: CoyoteUndoState<Action>;
  /** 本次转移要发出去的提交；每次 arm 至多一次，撤回后恒为 null。 */
  readonly commit: Action | null;
  /** 撤回成功时是被撤回的动作，供调用方恢复本地预览；其余为 null。 */
  readonly undone: Action | null;
}

export function idleCoyoteUndo<Action>(): CoyoteUndoState<Action> {
  return { status: "idle", action: null, remainingMs: 0 };
}

const settle = <Action>(
  state: CoyoteUndoState<Action>,
  commit: Action | null,
  undone: Action | null,
): CoyoteUndoOutcome<Action> => ({ state, commit, undone });

/**
 * 一次转移。`elapse` 只推进宽限期：到达 0 才提交，之后重复 `elapse` 不再产生提交；
 * `undo` 只对 armed 生效，把动作还回去并清空宽限期，已提交或已撤回都不是撤回点。
 */
export function advanceCoyoteUndo<Action>(
  state: CoyoteUndoState<Action>,
  event: CoyoteUndoEvent<Action>,
): CoyoteUndoOutcome<Action> {
  switch (event.kind) {
    case "reset":
      return settle(idleCoyoteUndo<Action>(), null, null);
    case "arm": {
      const graceMs = Math.max(0, event.graceMs);
      if (graceMs === 0) {
        return settle({ status: "committed", action: null, remainingMs: 0 }, event.action, null);
      }
      return settle({ status: "armed", action: event.action, remainingMs: graceMs }, null, null);
    }
    case "undo": {
      if (state.status !== "armed" || state.action === null) return settle(state, null, null);
      return settle({ status: "undone", action: null, remainingMs: 0 }, null, state.action);
    }
    case "elapse": {
      if (state.status !== "armed" || state.action === null) return settle(state, null, null);
      const remainingMs = state.remainingMs - Math.max(0, event.elapsedMs);
      if (remainingMs > 0) return settle({ ...state, remainingMs }, null, null);
      return settle({ status: "committed", action: null, remainingMs: 0 }, state.action, null);
    }
  }
}

export type WorkflowStopPhase = "running" | "paused" | "resumed" | "stopped";

export type WorkflowStopEffect = "none" | "pause" | "resume" | "stop";

export interface WorkflowStopState {
  readonly phase: WorkflowStopPhase;
}

export type WorkflowStopEvent = "pause" | "resumePaused" | "stop" | "timeout";

export interface WorkflowStopOutcome {
  readonly state: WorkflowStopState;
  readonly effect: WorkflowStopEffect;
}

export const runningWorkflowStop: WorkflowStopState = { phase: "running" };

const stopTransition = (
  phase: WorkflowStopPhase,
  effect: WorkflowStopEffect,
): WorkflowStopOutcome => ({
  state: { phase },
  effect,
});

/**
 * Workflow Stop 的三态撤回：`pause` 只挂起，`resumePaused` 无损放开（半途弃停）。暂停中的
 * `stop` 或宽限期超时提交这一次停止；放开之后残留的 timeout 是过期计时器，不再停任何东西。
 * `stopped` 吸收，重复事件都不再发第二发。
 */
export function advanceWorkflowStop(
  state: WorkflowStopState,
  event: WorkflowStopEvent,
): WorkflowStopOutcome {
  if (state.phase === "stopped") return stopTransition("stopped", "none");
  switch (event) {
    case "pause":
      return state.phase === "paused"
        ? stopTransition("paused", "none")
        : stopTransition("paused", "pause");
    case "resumePaused":
      return state.phase === "paused"
        ? stopTransition("resumed", "resume")
        : stopTransition(state.phase, "none");
    case "stop":
      return stopTransition("stopped", "stop");
    case "timeout":
      return state.phase === "paused"
        ? stopTransition("stopped", "stop")
        : stopTransition(state.phase, "none");
  }
}
