import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@n9tools/client-runtime/errors";
import type { EnvironmentId, RoomId } from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import type { AsyncResult } from "effect/reactivity";
import { msg, useGT, useMessages } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { useAtomCommand } from "../../state/use-atom-command";
import { roomEnvironment } from "./roomAtoms";
import type { RoomUndoController } from "./useRoomUndo";

/** Archive, restore and delete for one environment's rooms; failures go to `onError`. */
export function useRoomLifecycle(props: {
  readonly environmentId: EnvironmentId;
  readonly onError: (message: string | null) => void;
  /** The room's pending undoable action: archive and delete supersede it unless they fail. */
  readonly pending?: Pick<RoomUndoController, "undo" | "arm">;
}) {
  const gt = useGT();
  const m = useMessages();
  const canManage = useAtomValue(roomEnvironment.archive.permissionAtom(props.environmentId));
  const archive = useAtomCommand(roomEnvironment.archive, { reportFailure: false });
  const unarchive = useAtomCommand(roomEnvironment.unarchive, { reportFailure: false });
  const remove = useAtomCommand(roomEnvironment.delete, { reportFailure: false });

  const settled = (result: AsyncResult.AsyncResult<unknown, unknown>) => {
    if (result._tag !== "Failure") return true;
    props.onError(
      errorDisplayMessage(Cause.squash(result.cause), m) ?? m(msg("The room request failed.")),
    );
    return false;
  };
  const run = async (
    command: typeof archive | typeof unarchive | typeof remove,
    roomId: RoomId,
  ): Promise<boolean> => {
    if (!canManage) return false;
    props.onError(null);
    const dropped = command === unarchive ? null : (props.pending?.undo() ?? null);
    const succeeded = settled(
      await command({ environmentId: props.environmentId, input: { roomId } }),
    );
    // The room stays, so the dropped action is still wanted; `arm` keeps a newer one instead.
    if (!succeeded && dropped !== null) props.pending?.arm(dropped);
    return succeeded;
  };

  return {
    canManage,
    archive: (roomId: RoomId) => run(archive, roomId),
    restore: (roomId: RoomId) => run(unarchive, roomId),
    confirmDelete: (
      room: { readonly id: RoomId; readonly name: string },
      onDeleted?: () => void,
    ) => {
      if (!canManage) return;
      Dialog.confirm({
        title: gt`Delete room "${{ name: room.name }}"?`,
        message: gt`The room is removed for good. Its threads are kept as ordinary threads.`,
        confirmText: gt`Delete`,
        destructive: true,
        onConfirm: () => {
          void run(remove, room.id).then((deleted) => {
            if (deleted) onDeleted?.();
          });
        },
      });
    },
  };
}
