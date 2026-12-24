// 职责：成员会话页与左侧成员列表共用的“唤醒”按钮：调用 rooms.wakeMember 并在成功后刷新房间快照。
// 边界：只发唤醒命令；忙碌/归档/停止/未绑定状态由纯判定与权限原子禁用并说明原因。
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

import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { memberWakeBlock } from "./memberWake";
import { roomEnvironment } from "./roomAtoms";
import { roomCommandFailureLocalized } from "./roomCommandResult";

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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const block = memberWakeBlock({
    room: props.room,
    member: props.member,
    paused: props.paused,
    pending: props.pending,
    sessionStatus: props.sessionStatus,
  });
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
          : block === "queued"
            ? m(msg("This member already has queued work. Wait for it to finish before waking it."))
            : block === "running"
              ? m(msg("This member is already running. Wait for it to finish before waking it."))
              : block === "not_bot"
                ? m(msg("Only bot members can be woken."))
                : permitted
                  ? null
                  : m(msg("You do not have permission to wake members."));
  const disabledReason = blockedReason;

  const wake = async () => {
    if (disabledReason !== null || busy) return;
    setBusy(true);
    setError(null);
    const result = await wakeMember({
      environmentId: props.environmentId,
      input: { roomId: props.roomId, memberId: props.member.memberId },
    });
    setBusy(false);
    if (result._tag === "Success") {
      const threadId =
        typeof (result.value as { readonly threadId?: unknown } | undefined)?.threadId === "string"
          ? (result.value as { readonly threadId: string }).threadId
          : null;
      setError(null);
      props.onWoken?.(threadId);
      return;
    }
    setError(roomCommandFailureLocalized(result, m));
  };

  return (
    <span className="inline-flex min-w-0 flex-col items-start gap-1">
      <Button
        type="button"
        size={props.size ?? "compact"}
        variant={props.variant ?? "outline"}
        disabled={disabledReason !== null || busy}
        title={disabledReason ?? error ?? undefined}
        data-wake-member={props.member.memberId}
        onClick={() => void wake()}
      >
        {busy ? <T>Waking…</T> : <T>Wake</T>}
      </Button>
      {props.showHint === true && disabledReason !== null ? (
        <span role="status" className="text-muted-foreground text-xs">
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
