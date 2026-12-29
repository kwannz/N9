// 职责：直接唤醒按钮的纯状态判定与最近唤醒线程线索：房间绑定/归档/停止/群引擎、成员忙碌或已有待投任务时给出阻断原因。
// 边界：只读契约与派生的会话状态，不发 RPC；具体文案由组件本地化。
import {
  roomProjectBinding,
  type Room,
  type RoomMember,
  type RoomPendingDelivery,
} from "@n9tools/contracts";
import type { RoomMemberWorkStatus } from "@n9tools/client-runtime/state/rooms";

export type MemberWakeBlock =
  | "archived"
  | "legacy"
  | "stopped"
  | "group_engine"
  | "not_bot"
  | "queued"
  | "running"
  | "stalled"
  | "needs_attention";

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
    | "orchestration"
  >;
  readonly member: Pick<RoomMember, "kind" | "memberId">;
  readonly paused?: boolean | undefined;
  readonly pending?: ReadonlyArray<Pick<RoomPendingDelivery, "targetMemberId">> | undefined;
  readonly sessionStatus?: RoomMemberWorkStatus | null | undefined;
}): MemberWakeBlock | null {
  if (input.room.archivedAt !== null) return "archived";
  if (roomProjectBinding(input.room) !== "project") return "legacy";
  if (input.room.orchestration?.mode === "group_engine") return "group_engine";
  if (input.paused === true || input.room.paused === true) return "stopped";
  if (input.member.kind !== "bot") return "not_bot";
  if (input.pending?.some((entry) => entry.targetMemberId === input.member.memberId) === true) {
    return "queued";
  }
  if (input.sessionStatus === "working") return "running";
  if (input.sessionStatus === "stalled") return "stalled";
  if (input.sessionStatus === "needs_attention") return "needs_attention";
  return null;
}

export const WOKEN_THREAD_TTL_MS = 2 * 60 * 1000;

interface RecentWokenThread {
  readonly threadId: string;
  readonly expiresAt: number;
}

const recentWokenThreads = new Map<string, RecentWokenThread>();

function scopeKey(key: {
  readonly environmentId: string;
  readonly roomId: string;
  readonly memberId: string;
}): string {
  return `${key.environmentId}\u0000${key.roomId}\u0000${key.memberId}`;
}

function pruneExpiredWokenThreads(now: number): void {
  for (const [key, entry] of recentWokenThreads) {
    if (entry.expiresAt <= now) recentWokenThreads.delete(key);
  }
}

export function rememberWokenThread(
  key: { readonly environmentId: string; readonly roomId: string; readonly memberId: string },
  threadId: string | null,
  now: number = Date.now(),
): void {
  pruneExpiredWokenThreads(now);
  if (threadId === null) {
    recentWokenThreads.delete(scopeKey(key));
    return;
  }
  recentWokenThreads.set(scopeKey(key), { threadId, expiresAt: now + WOKEN_THREAD_TTL_MS });
}

export function isRecentWokenThread(
  key: { readonly environmentId: string; readonly roomId: string; readonly memberId: string },
  threadId: string,
  now: number = Date.now(),
): boolean {
  pruneExpiredWokenThreads(now);
  return recentWokenThreads.get(scopeKey(key))?.threadId === threadId;
}
