// 职责：从成员设置里直接调整房间权限上限，保留房间现有的编排配置。
// 边界：只调用 rooms.updateOrchestration；是否生效与封顶由服务端决定。
import type { EnvironmentId, Room, RuntimeMode } from "@n9tools/contracts";
import { roomOrchestration } from "@n9tools/client-runtime/state/rooms";
import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";

import { useAtomCommand } from "../../state/use-atom-command";
import { roomEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";

export type RoomCeilingTarget = Pick<Room, "id" | "replyPolicy" | "handoffLimit"> &
  Partial<Pick<Room, "orchestration">>;

export function useRoomCeilingUpdate(environmentId: EnvironmentId, room: RoomCeilingTarget) {
  const update = useAtomCommand(roomEnvironment.updateOrchestration, { reportFailure: false });
  const allowed = useAtomValue(roomEnvironment.updateOrchestration.permissionAtom(environmentId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (runtimeModeCeiling: RuntimeMode) => {
    if (!allowed || busy) return;
    setBusy(true);
    setError(null);
    const result = await update({
      environmentId,
      input: { roomId: room.id, orchestration: roomOrchestration(room), runtimeModeCeiling },
    });
    setBusy(false);
    setError(roomCommandFailure(result));
  };
  return { allowed, busy, error, save };
}
