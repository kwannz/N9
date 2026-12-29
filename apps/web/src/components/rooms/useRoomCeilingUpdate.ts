// 职责：从成员设置里直接调整房间权限上限，不覆盖房间现有的编排配置。
// 边界：只调用 rooms.updateOrchestration（省略 orchestration）；是否生效与封顶由服务端决定。
import type { EnvironmentId, Room, RoomId, RuntimeMode } from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useMessages } from "gt-react";
import { useState } from "react";

import { useAtomCommand } from "../../state/use-atom-command";
import { roomEnvironment } from "./roomAtoms";
import { roomCommandFailureLocalized } from "./roomCommandResult";

export type RoomCeilingTarget = Pick<Room, "id">;

export function useRoomCeilingUpdate(environmentId: EnvironmentId, room: RoomCeilingTarget) {
  const m = useMessages();
  const update = useAtomCommand(roomEnvironment.updateOrchestration, { reportFailure: false });
  const allowed = useAtomValue(roomEnvironment.updateOrchestration.permissionAtom(environmentId));
  const [busyRoomId, setBusyRoomId] = useState<RoomId | null>(null);
  const [errorState, setErrorState] = useState<{
    readonly roomId: RoomId;
    readonly message: string;
  } | null>(null);
  const busy = busyRoomId === room.id;
  const error = errorState?.roomId === room.id ? errorState.message : null;
  const save = async (runtimeModeCeiling: RuntimeMode) => {
    if (!allowed || busy) return;
    const targetRoomId = room.id;
    setBusyRoomId(targetRoomId);
    setErrorState(null);
    const result = await update({
      environmentId,
      input: { roomId: targetRoomId, runtimeModeCeiling },
    });
    setBusyRoomId((current) => (current === targetRoomId ? null : current));
    const failure = roomCommandFailureLocalized(result, m);
    setErrorState(failure === null ? null : { roomId: targetRoomId, message: failure });
  };
  return { allowed, busy, error, save };
}
