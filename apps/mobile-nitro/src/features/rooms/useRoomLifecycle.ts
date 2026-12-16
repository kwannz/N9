import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@n9tools/client-runtime/errors";
import { runAtomCommand } from "@n9tools/client-runtime/state/runtime";
import type { EnvironmentId, RoomId } from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import type { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { confirmAlert } from "../../ui/uikit.ts";
import { roomEnvironment } from "./roomAtoms.ts";
import type { RoomUndoController } from "./useRoomUndo.ts";

/** Archive, restore and delete for one environment's rooms; failures go to `onError`. */
export function useRoomLifecycle(props: {
  readonly environmentId: EnvironmentId;
  readonly onError: (message: string | null) => void;
  /** The room's pending undoable action: archive and delete supersede it unless they fail. */
  readonly pending?: Pick<RoomUndoController, "undo" | "arm">;
}) {
  const m = useMessages();
  const canManage = useAtomValue(roomEnvironment.archive.permissionAtom(props.environmentId));

  const run = async (
    send: () => Promise<AsyncResult.AsyncResult<unknown, unknown>>,
    supersedesPending = false,
  ): Promise<boolean> => {
    if (!canManage) return false;
    props.onError(null);
    const dropped = supersedesPending ? (props.pending?.undo() ?? null) : null;
    const result = await send();
    if (result._tag !== "Failure") return true;
    // The room stays, so the dropped action is still wanted; `arm` keeps a newer one instead.
    if (dropped !== null) props.pending?.arm(dropped);
    props.onError(
      errorDisplayMessage(Cause.squash(result.cause), m) ?? m(msg("The room request failed.")),
    );
    return false;
  };

  const target = (roomId: RoomId) => ({ environmentId: props.environmentId, input: { roomId } });

  return {
    canManage,
    archive: (roomId: RoomId) =>
      run(() => runAtomCommand(appAtomRegistry, roomEnvironment.archive, target(roomId)), true),
    restore: (roomId: RoomId) =>
      run(() => runAtomCommand(appAtomRegistry, roomEnvironment.unarchive, target(roomId))),
    confirmDelete: async (
      room: { readonly id: RoomId; readonly name: string },
      onDeleted?: () => void,
    ) => {
      if (!canManage) return;
      const confirmed = await confirmAlert({
        title: m(msg`Delete room "${{ name: room.name }}"?`),
        message: m(msg("The room is removed for good. Its threads are kept as ordinary threads.")),
        confirmTitle: m(msg("Delete")),
        destructive: true,
      });
      if (
        confirmed &&
        (await run(
          () => runAtomCommand(appAtomRegistry, roomEnvironment.delete, target(room.id)),
          true,
        ))
      )
        onDeleted?.();
    },
  };
}
