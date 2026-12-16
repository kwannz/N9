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

/** Archive, restore and delete for one environment's rooms; failures go to `onError`. */
export function useRoomLifecycle(props: {
  readonly environmentId: EnvironmentId;
  readonly onError: (message: string | null) => void;
  /** Drops the room's pending undoable actions; archive and delete supersede them. */
  readonly discardPending?: () => void;
}) {
  const m = useMessages();
  const canManage = useAtomValue(roomEnvironment.archive.permissionAtom(props.environmentId));

  const run = async (
    send: () => Promise<AsyncResult.AsyncResult<unknown, unknown>>,
    supersedesPending = false,
  ): Promise<boolean> => {
    if (!canManage) return false;
    props.onError(null);
    if (supersedesPending) props.discardPending?.();
    const result = await send();
    if (result._tag !== "Failure") return true;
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
