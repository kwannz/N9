// 职责：房间界面的纯逻辑：合流时间线的去重与稳定排序，以及输入框 @ 候选的定位、过滤与补全。
// 边界：只处理契约里的房间成员与时间线条目；不发请求、不读时钟、不依赖 React。
// 不变量：同一消息、同一人类发言与同一提议至多出现一次；被移除成员发出或接收的提议、以及
//         与当前 epoch 不符的过期提议都不显示；候选只含现存 bot。
import type { RoomMember, RoomTimelineItem } from "@t4tools/contracts";

/** 一次渲染的条目上限：房间很长时只画最新的一段，避免长列表拖慢首屏。 */
const ROOM_TIMELINE_RENDER_LIMIT = 300;

export interface RoomTimelineSnapshot {
  readonly members: ReadonlyArray<RoomMember>;
  readonly items: ReadonlyArray<RoomTimelineItem>;
  /** The room's current epoch; a proposal from an older epoch can no longer be accepted. */
  readonly epoch?: number | undefined;
}

const typeRank = (item: RoomTimelineItem): number =>
  item.type === "message" ? 0 : item.type === "notice" ? 1 : 2;

const itemSequence = (item: RoomTimelineItem): number =>
  item.type === "message" ? item.eventSequence : item.order;

// Two human utterances posted back to back can share an event sequence (nothing dispatched in
// between). Their utterance numbers are the only authoritative order; a bot message has none.
const itemUtterance = (item: RoomTimelineItem): number =>
  item.type === "message" && item.utteranceNumber !== undefined
    ? item.utteranceNumber
    : Number.MAX_SAFE_INTEGER;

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
  itemUtterance(left) - itemUtterance(right) ||
  itemIdentity(left).localeCompare(itemIdentity(right));

/**
 * The room timeline as the page should paint it: one copy of every item, in global order, ending
 * with the newest `limit` items. The server already projects this shape; sorting here keeps a
 * refetch that lands out of order, or two overlapping fetches, from jumping rows around.
 */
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
    // A member removed while its proposal was waiting must not be approvable from the room, on
    // either side: the target would be woken, and the removed sender's ask could never resolve.
    if (!memberIds.has(item.delivery.targetMemberId)) continue;
    const senderMemberId = item.delivery.senderMemberId;
    if (senderMemberId !== undefined) {
      if (!memberIds.has(senderMemberId)) continue;
    } else if (item.delivery.author.kind === "bot") {
      const authorBotId = item.delivery.author.botId;
      if (!snapshot.members.some((member) => member.botId === authorBotId)) continue;
    }
    // Stop and resume bump the epoch; the server refuses every older proposal as stale.
    if (snapshot.epoch !== undefined && item.delivery.epoch !== snapshot.epoch) continue;
    if (seenProposals.has(item.delivery.deliveryId)) continue;
    seenProposals.add(item.delivery.deliveryId);
    unique.push(item);
  }
  unique.sort(compareTimelineItems);
  return unique.length <= limit ? unique : unique.slice(unique.length - limit);
}

export interface RoomMentionToken {
  /** The index of the `@` that opens the token. */
  readonly start: number;
  /** The caret position that closes the token. */
  readonly end: number;
  /** What has been typed after the `@`, which may be empty. */
  readonly query: string;
}

const ALPHANUMERIC = /[A-Za-z0-9]/u;
const WHITESPACE = /\s/u;

/** The `@token` whose body contains `caret`, so the candidate list follows the caret. */
export function mentionTokenAt(text: string, caret: number): RoomMentionToken | null {
  if (!Number.isInteger(caret) || caret < 0 || caret > text.length) return null;
  let start = caret;
  while (start > 0) {
    const character = text[start - 1]!;
    if (character === "@" || WHITESPACE.test(character)) break;
    start -= 1;
  }
  if (start === 0 || text[start - 1] !== "@") return null;
  const at = start - 1;
  // 邮箱之类的 @ 不是点名：前面紧贴着字母或数字时不算。
  if (at > 0 && ALPHANUMERIC.test(text[at - 1]!)) return null;
  const query = text.slice(start, caret);
  if (query.includes("@")) return null;
  return { start: at, end: caret, query };
}

const TRAILING_PUNCTUATION = /[.,;:!?)\]}>'"，。；：！？）】》]+$/u;

export interface RoomMentionCandidate {
  readonly kind: "bot" | "everyone";
  readonly name: string;
  /** Null for `@everyone`, which names the whole room rather than one member. */
  readonly memberId: string | null;
}

/**
 * The people a human can address from a room's composer: every bot member, in name order, plus
 * `@everyone`. The human host is not a target; a removed member is gone from `members` already,
 * and a repeated name is listed once.
 */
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

/** Writes the picked name over the token and puts the caret after the separating space. */
export function completeMention(
  text: string,
  token: RoomMentionToken,
  name: string,
): { readonly text: string; readonly caret: number } {
  const before = text.slice(0, token.start);
  const after = text.slice(token.end);
  const needsSpace = !WHITESPACE.test(after[0] ?? "");
  const inserted = `@${name}${needsSpace ? " " : ""}`;
  return { text: `${before}${inserted}${after}`, caret: before.length + inserted.length };
}
