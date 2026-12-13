// 职责：Nitro 移动端房间视图的纯逻辑：合流时间线的去重与稳定排序，以及输入框 @ 候选的过滤。
// 边界：只处理契约里的房间成员与时间线条目；不发请求、不读时钟、不依赖渲染层。
// 不变量：同一消息、同一人类发言与同一提议至多出现一次；被移除成员的提议不显示；候选只含现存 bot。
import type { RoomMember, RoomTimelineItem } from "@t4tools/contracts";

/** 一次渲染的条目上限：房间很长时只画最新的一段，避免长列表拖慢首屏。 */
export const ROOM_TIMELINE_RENDER_LIMIT = 300;

export interface RoomTimelineSnapshot {
  readonly members: ReadonlyArray<RoomMember>;
  readonly items: ReadonlyArray<RoomTimelineItem>;
}

const typeRank = (item: RoomTimelineItem): number =>
  item.type === "message" ? 0 : item.type === "notice" ? 1 : 2;

const itemSequence = (item: RoomTimelineItem): number =>
  item.type === "message" ? item.eventSequence : item.order;

const itemIdentity = (item: RoomTimelineItem): string =>
  item.type === "message"
    ? item.messageId
    : item.type === "proposal"
      ? item.delivery.deliveryId
      : `notice:${item.kind}`;

const compareTimelineItems = (left: RoomTimelineItem, right: RoomTimelineItem): number =>
  left.order - right.order ||
  typeRank(left) - typeRank(right) ||
  itemSequence(left) - itemSequence(right) ||
  itemIdentity(left).localeCompare(itemIdentity(right));

/** The timeline as the phone should paint it: one copy of each item, in global order, newest tail. */
export function mergeRoomTimeline(
  snapshot: RoomTimelineSnapshot,
  limit = ROOM_TIMELINE_RENDER_LIMIT,
): ReadonlyArray<RoomTimelineItem> {
  const memberIds = new Set(snapshot.members.map((member) => member.memberId));
  const seenMessages = new Set<string>();
  const seenUtterances = new Set<number>();
  const seenNotices = new Set<string>();
  const seenProposals = new Set<string>();
  const unique: RoomTimelineItem[] = [];
  for (const item of snapshot.items) {
    if (item.type === "message") {
      if (seenMessages.has(item.messageId)) continue;
      if (item.utteranceNumber !== undefined) {
        if (seenUtterances.has(item.utteranceNumber)) continue;
        seenUtterances.add(item.utteranceNumber);
      }
      seenMessages.add(item.messageId);
      unique.push(item);
      continue;
    }
    if (item.type === "notice") {
      if (seenNotices.has(item.kind)) continue;
      seenNotices.add(item.kind);
      unique.push(item);
      continue;
    }
    if (!memberIds.has(item.delivery.targetMemberId)) continue;
    if (seenProposals.has(item.delivery.deliveryId)) continue;
    seenProposals.add(item.delivery.deliveryId);
    unique.push(item);
  }
  unique.sort(compareTimelineItems);
  return unique.length <= limit ? unique : unique.slice(unique.length - limit);
}

export interface RoomMentionCandidate {
  readonly kind: "bot" | "everyone";
  readonly name: string;
  readonly memberId: string | null;
}

const TRAILING_PUNCTUATION = /[.,;:!?)\]}>'"，。；：！？）】》]+$/u;

/** The bots a human can name in the room, plus `@everyone`; the human host is not a target. */
export function mentionCandidates(
  members: ReadonlyArray<RoomMember>,
  query: string,
): ReadonlyArray<RoomMentionCandidate> {
  const normalized = query.replace(TRAILING_PUNCTUATION, "").trim().toLowerCase();
  const candidates: Array<RoomMentionCandidate & { readonly prefix: boolean }> = [];
  if (normalized.length === 0 || "everyone".startsWith(normalized)) {
    candidates.push({ kind: "everyone", name: "everyone", memberId: null, prefix: true });
  }
  const seen = new Set<string>();
  for (const member of members) {
    if (member.kind !== "bot") continue;
    const name = member.name.trim();
    const key = name.toLowerCase();
    if (name.length === 0 || seen.has(key)) continue;
    seen.add(key);
    if (normalized.length > 0 && !key.includes(normalized)) continue;
    candidates.push({
      kind: "bot",
      name,
      memberId: member.memberId,
      prefix: key.startsWith(normalized),
    });
  }
  candidates.sort(
    (left, right) =>
      Number(right.kind === "everyone") - Number(left.kind === "everyone") ||
      Number(right.prefix) - Number(left.prefix) ||
      left.name.localeCompare(right.name),
  );
  return candidates.map(({ prefix: _prefix, ...candidate }) => candidate);
}
