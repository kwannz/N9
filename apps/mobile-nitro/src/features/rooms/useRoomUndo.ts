/**
 * 职责：Nitro 端房间删成员/删置顶/停房的 4s 撤回：先本地隐藏，4s 到点才发一次真 RPC。
 * 边界：只持计时器与三个写命令；状态转移全在 `@n9tools/shared/coyoteUndo` 的通用状态机里。
 * 核心不变量：undo 之后没有任何 RPC；一次 arm 至多提交一次；卸载即撤销计时器。
 */
import { errorDisplayMessage } from "@n9tools/client-runtime/errors";
import { runAtomCommand } from "@n9tools/client-runtime/state/runtime";
import { RoomMemberId, type EnvironmentId, type RoomId } from "@n9tools/contracts";
import {
  advanceCoyoteUndo,
  idleCoyoteUndo,
  type CoyoteUndoState,
} from "@n9tools/shared/coyoteUndo";
import * as Cause from "effect/Cause";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { showAlert } from "../../ui/uikit.ts";
import { roomContextEnvironment, roomEnvironment } from "./roomAtoms.ts";

const ROOM_UNDO_GRACE_MS = 4_000;

export type RoomUndoAction =
  | { readonly kind: "removeMember"; readonly id: string }
  | { readonly kind: "removePin"; readonly id: string }
  | { readonly kind: "stop"; readonly id: string };

export interface RoomUndoController {
  /** The action the bar is holding; null once committed or undone. */
  readonly action: RoomUndoAction | null;
  readonly arm: (action: RoomUndoAction) => void;
  /** Restores the local view and sends nothing; the timer is dropped. Returns what it dropped. */
  readonly undo: () => RoomUndoAction | null;
}

export function useRoomUndo(props: {
  readonly environmentId: EnvironmentId;
  readonly roomId: RoomId;
}): RoomUndoController {
  const m = useMessages();
  const [state, setState] = useState<CoyoteUndoState<RoomUndoAction> | null>(null);
  // The same state the render reads, for the timer callback that must not capture a stale copy.
  const held = useRef<CoyoteUndoState<RoomUndoAction> | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const send = (environmentId: EnvironmentId, roomId: RoomId, action: RoomUndoAction) =>
    action.kind === "stop"
      ? runAtomCommand(appAtomRegistry, roomEnvironment.stop, {
          environmentId,
          input: { roomId },
        })
      : action.kind === "removeMember"
        ? runAtomCommand(appAtomRegistry, roomEnvironment.removeMember, {
            environmentId,
            input: { roomId, memberId: RoomMemberId.make(action.id) },
          })
        : runAtomCommand(appAtomRegistry, roomContextEnvironment.removePin, {
            environmentId,
            input: { roomId, pinId: action.id },
          });
  // 卸载收口要按最新一次的环境/房间提交，且弹不了 alert。
  const commitRef = useRef({ environmentId: props.environmentId, roomId: props.roomId, send });
  useEffect(() => {
    commitRef.current = { environmentId: props.environmentId, roomId: props.roomId, send };
  });

  const clearTimer = () => {
    if (timer.current === null) return;
    clearTimeout(timer.current);
    timer.current = null;
  };
  // 4s 宽限期计时器是外部资源：卸载时撤掉；还挂着的动作当场静默提交。
  useEffect(
    () => () => {
      if (timer.current !== null) {
        clearTimeout(timer.current);
        timer.current = null;
      }
      const current = held.current;
      if (current === null || current.status !== "armed") return;
      const elapsed = advanceCoyoteUndo(current, {
        kind: "elapse",
        elapsedMs: ROOM_UNDO_GRACE_MS,
      });
      held.current = null;
      if (elapsed.commit === null) return;
      const latest = commitRef.current;
      void latest.send(latest.environmentId, latest.roomId, elapsed.commit);
    },
    [],
  );

  const commit = async (action: RoomUndoAction) => {
    const result = await send(props.environmentId, props.roomId, action);
    if (result._tag === "Failure") {
      await showAlert(
        action.kind === "stop"
          ? m(msg("Could not stop the room"))
          : action.kind === "removeMember"
            ? m(msg("Could not remove the member"))
            : m(msg("Could not remove the pin")),
        errorDisplayMessage(Cause.squash(result.cause), m) ?? "",
      );
    }
  };

  const arm = (action: RoomUndoAction) => {
    // One bar at a time: a second destructive tap waits for this one to settle.
    if (held.current !== null) return;
    const outcome = advanceCoyoteUndo(idleCoyoteUndo<RoomUndoAction>(), {
      kind: "arm",
      action,
      graceMs: ROOM_UNDO_GRACE_MS,
    });
    held.current = outcome.state;
    setState(outcome.state);
    timer.current = setTimeout(() => {
      timer.current = null;
      const current = held.current;
      if (current === null) return;
      const elapsed = advanceCoyoteUndo(current, {
        kind: "elapse",
        elapsedMs: ROOM_UNDO_GRACE_MS,
      });
      held.current = null;
      setState(null);
      if (elapsed.commit !== null) void commit(elapsed.commit);
    }, ROOM_UNDO_GRACE_MS);
  };

  const undo = () => {
    // Undoing sends nothing: the RPC is only ever written by the elapsed grace period.
    const current = held.current;
    if (current === null) return null;
    held.current = null;
    clearTimer();
    setState(null);
    return current.status === "armed" ? current.action : null;
  };

  return {
    action: state !== null && state.status === "armed" ? state.action : null,
    arm,
    undo,
  };
}
