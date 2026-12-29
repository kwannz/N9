// 职责：房间时间线索引的纯规则与游标窗口：增量过滤、最新游标、回合归属与移除成员的可接受性判断。
// 边界：不查库、不派发；SQL 读取留在 RoomService，这里只固化可属性测试的全称规约。
// 不变量：游标严格大于；assistant 回复必须晚于提问投递事件；已移除作者的提议永远不可接受。
import type {
  BotId,
  RoomMemberId,
  RoomMessageAuthor,
  RoomPendingDelivery,
  RoomTimelineItem,
} from "@n9tools/contracts";

export interface RoomTimelineIndexRow {
  readonly messageId: string;
  readonly eventSequence: number;
}

export interface RoomTimelineMember {
  readonly memberId: RoomMemberId;
  readonly kind: "human" | "bot";
  readonly botId: BotId | null;
}

/** Strict cursor: a row exactly at `afterSequence` was already delivered. */
export function timelineRowsAfter<Row extends RoomTimelineIndexRow>(
  rows: ReadonlyArray<Row>,
  afterSequence: number,
): ReadonlyArray<Row> {
  return rows.filter((row) => row.eventSequence > afterSequence);
}

/** The highest message or post event sequence in a window; notices and proposals have synthetic orders. */
export function latestTimelineSequence(items: ReadonlyArray<RoomTimelineItem>, floor = 0): number {
  let latest = floor;
  for (const item of items) {
    if (item.type === "message" || item.type === "post") {
      latest = Math.max(latest, item.eventSequence);
    }
  }
  return latest;
}

/**
 * An assistant reply answers an ask only when its first event is strictly after the ask's delivery
 * event. Legacy rows without an indexed sequence fall back to the stored timestamps.
 */
export function isCausalAnswer(input: {
  readonly answerEventSequence: number | null;
  readonly askDeliveredSequence: number | null;
  readonly answerCreatedAt: string;
  readonly askCreatedAt: string;
}): boolean {
  if (input.askDeliveredSequence !== null) {
    return (
      input.answerEventSequence !== null && input.answerEventSequence > input.askDeliveredSequence
    );
  }
  return input.answerCreatedAt > input.askCreatedAt;
}

/**
 * Only one room may consume an assistant reply. An unowned run is safe only when the thread has
 * exactly one room; a shared thread with no owner matches no room instead of broadcasting.
 */
export function membershipsForObservedRun<Row>(
  memberships: ReadonlyArray<Row>,
  ownerRoomId: string | null,
  roomIdOf: (row: Row) => string,
): ReadonlyArray<Row> {
  if (ownerRoomId === null) return memberships.length === 1 ? memberships : [];
  return memberships.filter((row) => roomIdOf(row) === ownerRoomId);
}

/** A proposal may only wake a member when both its author and routing sender still belong. */
export function isProposalAcceptable(
  entry: Pick<RoomPendingDelivery, "author" | "senderMemberId">,
  members: ReadonlyArray<RoomTimelineMember>,
): boolean {
  const author: RoomMessageAuthor = entry.author;
  const authorPresent =
    author.kind === "human" ||
    members.some((member) => {
      if (member.kind !== "bot") return false;
      if ("instanceId" in author && author.instanceId !== undefined) {
        return member.memberId === (author.instanceId as string);
      }
      return member.botId !== null && author.botId !== undefined && member.botId === author.botId;
    });
  if (!authorPresent) return false;
  return (
    entry.senderMemberId === undefined ||
    members.some((member) => member.memberId === entry.senderMemberId)
  );
}
