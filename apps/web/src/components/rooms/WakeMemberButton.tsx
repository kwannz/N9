// 职责：成员会话页头部与左侧成员列表共用的“唤醒”按钮：调用 rooms.wakeMember、生成并复用 commandId，成功后刷新房间快照。
// 边界：只发唤醒命令；忙碌/归档/停止/群引擎/未绑定状态由纯判定与权限原子禁用并说明原因。
import {
  type EnvironmentId,
  type Room,
  type RoomId,
  type RoomMember,
  type RoomPendingDelivery,
} from "@n9tools/contracts";
import type { RoomMemberWorkStatus } from "@n9tools/client-runtime/state/rooms";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useMessages } from "gt-react";
import { useState } from "react";

import type { MessageResolver } from "../../i18n/messages";
import { randomUUID } from "../../lib/utils";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { memberWakeBlock, rememberWokenThread } from "./memberWake";
import { roomEnvironment } from "./roomAtoms";
import { roomCommandFailureLocalized } from "./roomCommandResult";

function localizeWakeFailure(message: string, resolve: MessageResolver): string {
  if (message === "The room is archived. Restore it first.") {
    return resolve(msg("This room is archived. Restore it before waking a member."));
  }
  if (
    message === "This room is not bound to a project yet. Bind it to a project before continuing."
  ) {
    return resolve(
      msg("This room is not bound to a project yet. Bind it to a project before waking a member."),
    );
  }
  if (message === "This room is stopped. Resume it first.") {
    return resolve(msg("This room is stopped. Resume it before waking a member."));
  }
  if (message === "Direct wake is not supported in group_engine mode.") {
    return resolve(msg("Direct wake is not available in group engine rooms."));
  }
  if (message === "That member was removed from this room.") {
    return resolve(msg("That member was removed from this room."));
  }
  if (message === "That member is not in this room.") {
    return resolve(msg("That member is not in this room."));
  }
  if (message === "Only bot members can be woken.") {
    return resolve(msg("Only bot members can be woken."));
  }
  if (message === "This member already has queued work. Wait for it to finish before waking it.") {
    return resolve(
      msg("This member already has queued work. Wait for it to finish before waking it."),
    );
  }
  if (message === "This member is already running. Wait for it to finish before waking it.") {
    return resolve(msg("This member is already running. Wait for it to finish before waking it."));
  }
  if (message === "This member has no available folder or default model to wake in.") {
    return resolve(msg("This member has no available folder or default model to wake in."));
  }
  if (message === "This wake command is already being processed.") {
    return resolve(
      msg("This wake command is already being processed. Wait a moment and try again."),
    );
  }
  if (message.startsWith("commandId '")) {
    return resolve(msg("The wake command conflicted with another command. Try again."));
  }
  if (message === "The stored wake receipt could not be read.") {
    return resolve(msg("The wake receipt could not be read. Try again."));
  }
  return message;
}

export function WakeMemberButton(props: {
  readonly environmentId: EnvironmentId;
  readonly roomId: RoomId;
  readonly room: Pick<
    Room,
    | "projectId"
    | "folders"
    | "mountedFolders"
    | "isZeroFolder"
    | "archivedAt"
    | "projectBinding"
    | "paused"
    | "orchestration"
  >;
  readonly paused: boolean;
  readonly pending?: ReadonlyArray<Pick<RoomPendingDelivery, "targetMemberId">> | undefined;
  readonly member: Pick<RoomMember, "memberId" | "kind" | "name">;
  readonly sessionStatus?: RoomMemberWorkStatus | null | undefined;
  readonly size?: "compact" | "sm";
  readonly variant?: "outline" | "ghost";
  readonly showHint?: boolean;
  readonly onWoken?: ((threadId: string | null) => void) | undefined;
}) {
  const m = useMessages();
  const permitted = useAtomValue(roomEnvironment.wakeMember.permissionAtom(props.environmentId));
  const wakeMember = useAtomCommand(roomEnvironment.wakeMember, { reportFailure: false });
  const block = memberWakeBlock({
    room: props.room,
    member: props.member,
    paused: props.paused,
    pending: props.pending,
    sessionStatus: props.sessionStatus,
  });
  const scopeKey = [
    props.environmentId,
    props.roomId,
    props.member.memberId,
    props.sessionStatus ?? "none",
    block ?? "ready",
    permitted ? "allowed" : "denied",
  ].join("\u0000");
  const [storedState, setStoredState] = useState<{
    readonly key: string;
    readonly busy: boolean;
    readonly error: string | null;
    readonly commandId: string | null;
  }>({ key: "", busy: false, error: null, commandId: null });
  const state =
    storedState.key === scopeKey
      ? storedState
      : { key: scopeKey, busy: false, error: null, commandId: null };
  const blockedReason =
    block === "archived"
      ? m(msg("This room is archived. Restore it before waking a member."))
      : block === "legacy"
        ? m(
            msg(
              "This room is not bound to a project yet. Bind it to a project before waking a member.",
            ),
          )
        : block === "stopped"
          ? m(msg("This room is stopped. Resume it before waking a member."))
          : block === "group_engine"
            ? m(msg("Direct wake is not available in group engine rooms."))
            : block === "queued"
              ? m(
                  msg(
                    "This member already has queued work. Wait for it to finish before waking it.",
                  ),
                )
              : block === "running"
                ? m(msg("This member is already running. Wait for it to finish before waking it."))
                : block === "stalled"
                  ? m(
                      msg(
                        "This member's run is stalled. Wait for it to finish or stop it before waking it.",
                      ),
                    )
                  : block === "needs_attention"
                    ? m(
                        msg(
                          "This member is waiting for your attention. Respond in its thread before waking it.",
                        ),
                      )
                    : block === "not_bot"
                      ? m(msg("Only bot members can be woken."))
                      : permitted
                        ? null
                        : m(msg("You do not have permission to wake members."));
  const disabledReason = blockedReason;

  const wake = async () => {
    if (disabledReason !== null || state.busy) return;
    const commandId = state.commandId ?? randomUUID();
    setStoredState({ key: scopeKey, busy: true, error: null, commandId });
    const result = await wakeMember({
      environmentId: props.environmentId,
      input: { roomId: props.roomId, memberId: props.member.memberId, commandId },
    });
    const errorMessage =
      result._tag === "Success"
        ? null
        : localizeWakeFailure(
            roomCommandFailureLocalized(result, m) ?? m(msg("The room request failed.")),
            m,
          );
    setStoredState((current) =>
      current.key === scopeKey
        ? {
            key: scopeKey,
            busy: false,
            error: errorMessage ?? current.error,
            commandId: result._tag === "Success" ? null : commandId,
          }
        : current,
    );
    if (result._tag !== "Success") return;
    const threadId =
      typeof (result.value as { readonly threadId?: unknown } | undefined)?.threadId === "string"
        ? (result.value as { readonly threadId: string }).threadId
        : null;
    rememberWokenThread(
      {
        environmentId: props.environmentId,
        roomId: props.roomId,
        memberId: props.member.memberId,
      },
      threadId,
    );
    props.onWoken?.(threadId);
  };

  const error = state.error;
  return (
    <span className="inline-flex min-w-0 flex-col items-start gap-1">
      <Button
        type="button"
        size={props.size ?? "compact"}
        variant={props.variant ?? "outline"}
        disabled={disabledReason !== null || state.busy}
        title={disabledReason ?? error ?? undefined}
        data-wake-member={props.member.memberId}
        onClick={() => void wake()}
      >
        {state.busy ? <T>Waking…</T> : <T>Wake</T>}
      </Button>
      {props.showHint === true && disabledReason !== null ? (
        <span data-wake-block-reason className="text-muted-foreground text-xs">
          {disabledReason}
        </span>
      ) : null}
      {props.showHint === true && error !== null ? (
        <span role="alert" className="text-destructive text-xs">
          {error}
        </span>
      ) : null}
    </span>
  );
}
