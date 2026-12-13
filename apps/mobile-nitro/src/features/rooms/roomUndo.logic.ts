/**
 * 职责：房间删除成员/置顶与停房的 4s 撤回：把共享 coyote 状态机包成房间的三种动作。
 * 边界：只做纯状态转移；计时器与 RPC 在 useRoomUndo 里，这里不读时钟也不发请求。
 * 核心不变量：一次 arm 至多提交一次；undo 后零提交；只有 armed 的动作在本地隐藏。
 */
import {
  advanceCoyoteUndo,
  idleCoyoteUndo,
  type CoyoteUndoOutcome,
  type CoyoteUndoState,
} from "@t4tools/shared/coyoteUndo";

export const ROOM_UNDO_GRACE_MS = 4_000;

export type RoomUndoAction =
  | { readonly kind: "removeMember"; readonly id: string }
  | { readonly kind: "removePin"; readonly id: string }
  | { readonly kind: "stop"; readonly id: string };

export function armRoomUndo(
  action: RoomUndoAction,
  graceMs: number = ROOM_UNDO_GRACE_MS,
): CoyoteUndoOutcome<RoomUndoAction> {
  return advanceCoyoteUndo<RoomUndoAction>(idleCoyoteUndo<RoomUndoAction>(), {
    kind: "arm",
    action,
    graceMs,
  });
}

export function elapseRoomUndo(
  state: CoyoteUndoState<RoomUndoAction>,
  elapsedMs: number,
): CoyoteUndoOutcome<RoomUndoAction> {
  return advanceCoyoteUndo(state, { kind: "elapse", elapsedMs });
}

export function undoRoomUndo(
  state: CoyoteUndoState<RoomUndoAction>,
): CoyoteUndoOutcome<RoomUndoAction> {
  return advanceCoyoteUndo(state, { kind: "undo" });
}

/** The action the undo bar is holding; null once it committed or was undone. */
export function armedRoomUndoAction(state: CoyoteUndoState<RoomUndoAction>): RoomUndoAction | null {
  return state.status === "armed" ? state.action : null;
}
