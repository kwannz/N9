// 职责：直接唤醒按钮的纯状态判定：房间绑定/归档/停止、成员忙碌或已有待投任务时给出阻断原因。
// 边界：只读契约与派生的会话状态，不发 RPC；具体文案由组件本地化。
import {
  roomProjectBinding,
  type Room,
  type RoomMember,
  type RoomPendingDelivery,
} from "@n9tools/contracts";
import type { RoomMemberWorkStatus } from "@n9tools/client-runtime/state/rooms";

export type MemberWakeBlock = "archived" | "legacy" | "stopped" | "not_bot" | "queued" | "running";

export function memberWakeBlock(input: {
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
  readonly member: Pick<RoomMember, "kind" | "memberId">;
  readonly paused?: boolean | undefined;
  readonly pending?: ReadonlyArray<Pick<RoomPendingDelivery, "targetMemberId">> | undefined;
  readonly sessionStatus?: RoomMemberWorkStatus | null | undefined;
}): MemberWakeBlock | null {
  if (input.room.archivedAt !== null) return "archived";
  if (roomProjectBinding(input.room) !== "project") return "legacy";
  if (input.paused === true || input.room.paused === true) return "stopped";
  if (input.member.kind !== "bot") return "not_bot";
  if (input.pending?.some((entry) => entry.targetMemberId === input.member.memberId) === true) {
    return "queued";
  }
  if (
    input.sessionStatus === "working" ||
    input.sessionStatus === "stalled" ||
    input.sessionStatus === "needs_attention"
  ) {
    return "running";
  }
  return null;
}
