// 职责：房间界面的纯逻辑：合流时间线的去重与稳定排序、游标增量的合入、乐观发言的合入、末尾条目的滚动键，以及输入框 @ 候选的定位、过滤与补全。
// 边界：只处理契约里的房间成员与时间线条目；不发请求、不读时钟、不依赖 React。
// 不变量：同一消息、同一人类发言与同一提议至多出现一次；空增量也要合并（清掉已消失的瞬态卡片）；
//         被移除成员发出或接收的提议、以及与当前 epoch 不符的过期提议都不显示；候选只含现存 bot。
import {
  MessageId,
  ThreadId,
  type RoomId,
  type RoomMember,
  type RoomMemberId,
  type RoomMemberInstanceId,
  type RoomMessageAuthor,
  type RoomTellHandoff,
  type RoomTimelineItem,
} from "@n9tools/contracts";
import {
  roomTimelineAfterSequence,
  roomTimelineItemIdentity,
  mergeRoomTimelineIncrement,
} from "@n9tools/client-runtime/state/rooms";

/** 一次渲染的条目上限：房间很长时只画最新的一段，避免长列表拖慢首屏。 */
const ROOM_TIMELINE_RENDER_LIMIT = 300;

export interface RoomTimelineSnapshot {
  readonly members: ReadonlyArray<RoomMember>;
  readonly items: ReadonlyArray<RoomTimelineItem>;
  /** The room's current epoch; a proposal from an older epoch can no longer be accepted. */
  readonly epoch?: number | undefined;
}

// Same as the server's type name order: message, notice, post, proposal.
const typeRank = (item: RoomTimelineItem): number =>
  item.type === "message" ? 0 : item.type === "notice" ? 1 : item.type === "post" ? 2 : 3;

const itemSequence = (item: RoomTimelineItem): number =>
  item.type === "message" || item.type === "post" ? item.eventSequence : item.order;

// Two human utterances posted back to back can share an event sequence (nothing dispatched in
// between). Their utterance numbers are the only authoritative order; a bot message has none.
const itemUtterance = (item: RoomTimelineItem): number =>
  item.type === "message" && item.utteranceNumber !== undefined
    ? item.utteranceNumber
    : Number.MAX_SAFE_INTEGER;

const compareTimelineItems = (left: RoomTimelineItem, right: RoomTimelineItem): number =>
  left.order - right.order ||
  typeRank(left) - typeRank(right) ||
  itemSequence(left) - itemSequence(right) ||
  itemUtterance(left) - itemUtterance(right) ||
  roomTimelineItemIdentity(left).localeCompare(roomTimelineItemIdentity(right));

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
    if (item.type === "post") {
      if (seenMessages.has(item.messageId)) continue;
      seenMessages.add(item.messageId);
      unique.push(item);
      continue;
    }
    if (item.type === "notice") {
      const identity = roomTimelineItemIdentity(item);
      if (seenNotices.has(identity)) continue;
      seenNotices.add(identity);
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

const timelineTailIdentity = (item: RoomTimelineItem): string =>
  item.type === "message"
    ? `message:${item.messageId}:${item.eventSequence}`
    : item.type === "proposal"
      ? `proposal:${item.delivery.deliveryId}`
      : roomTimelineItemIdentity(item);

/**
 * What the scroll effect follows: the last item's real identity and order, not how many items the
 * list has. A refresh that swaps a message for its edit keeps the key, and a new arrival moves it.
 */
export function roomTimelineTailKey(items: ReadonlyArray<RoomTimelineItem>): string {
  const last = items[items.length - 1];
  return last === undefined ? "empty" : `${timelineTailIdentity(last)}:${last.order}`;
}

/** One human utterance that only exists locally until the server timeline carries it. */
export interface OptimisticRoomMessage {
  readonly roomId: RoomId;
  readonly localId: string;
  readonly threadId: string;
  readonly author: RoomMessageAuthor;
  readonly text: string;
  readonly createdAt: string;
  /** Only messages delivered after this order may confirm the optimistic post. */
  readonly afterOrder?: number | undefined;
  /** 同 eventSequence 连续发言的基线上界；推送的 utteranceNumber 必须更大。 */
  readonly afterUtteranceNumber?: number | undefined;
  /** 服务端确认的发言编号；存在时按编号精确 1:1 匹配。 */
  readonly utteranceNumber?: number | undefined;
  /** RPC succeeded; keep visible until the server timeline carries or rolls past this post. */
  readonly settled?: boolean | undefined;
}

export type RoomCoyoteAction =
  | {
      readonly kind: "removeMember";
      readonly roomId: RoomId;
      readonly memberId: RoomMemberId;
      readonly instanceId: RoomMemberInstanceId;
      readonly name: string;
    }
  | { readonly kind: "stop"; readonly roomId: RoomId };

export type RoomCoyoteTarget =
  | {
      readonly kind: "removeMember";
      readonly roomId: RoomId;
      readonly memberId: RoomMemberId;
      readonly instanceId: RoomMemberInstanceId;
    }
  | { readonly kind: "stop"; readonly roomId: RoomId };

export function roomCoyoteTarget(action: RoomCoyoteAction): RoomCoyoteTarget {
  return action.kind === "removeMember"
    ? {
        kind: action.kind,
        roomId: action.roomId,
        memberId: action.memberId,
        instanceId: action.instanceId,
      }
    : { kind: action.kind, roomId: action.roomId };
}

const OPTIMISTIC_MESSAGE_PREFIX = "optimistic:";

/** 服务端单页窗口的条数上限；滑窗滚过旧消息后，已结算的乐观消息不再回魂。 */
const ROOM_SERVER_MESSAGE_WINDOW = 200;

const optimisticMessageId = (localId: string): MessageId =>
  MessageId.make(`${OPTIMISTIC_MESSAGE_PREFIX}${localId}`);

const itemDeliversOptimisticMessage = (
  item: RoomTimelineItem,
  message: OptimisticRoomMessage,
): boolean => {
  if (
    item.type !== "message" ||
    item.messageId === optimisticMessageId(message.localId) ||
    item.threadId !== message.threadId ||
    item.author.name !== message.author.name ||
    item.text !== message.text
  ) {
    return false;
  }
  if (message.utteranceNumber !== undefined && item.utteranceNumber !== undefined) {
    return item.utteranceNumber === message.utteranceNumber;
  }
  if (
    message.utteranceNumber === undefined &&
    item.utteranceNumber !== undefined &&
    message.afterUtteranceNumber !== undefined
  ) {
    return (
      item.utteranceNumber > message.afterUtteranceNumber &&
      (message.afterOrder === undefined || item.order >= message.afterOrder)
    );
  }
  return message.afterOrder === undefined || item.order > message.afterOrder;
};

const partitionRoomOptimisticMessages = (
  optimistic: ReadonlyArray<OptimisticRoomMessage>,
  items: ReadonlyArray<RoomTimelineItem>,
  roomId: RoomId,
): {
  readonly pending: ReadonlyArray<OptimisticRoomMessage>;
  readonly deliveredLocalIds: ReadonlySet<string>;
} => {
  const usedMessageIds = new Set<string>();
  const deliveredLocalIds = new Set<string>();
  const pending: OptimisticRoomMessage[] = [];
  let minItemOrder = Infinity;
  let minUtteranceNumber = Infinity;
  for (const item of items) {
    minItemOrder = Math.min(minItemOrder, item.order);
    if (item.type === "message" && item.utteranceNumber !== undefined) {
      minUtteranceNumber = Math.min(minUtteranceNumber, item.utteranceNumber);
    }
  }
  const windowFull = items.length >= ROOM_SERVER_MESSAGE_WINDOW;
  const rolledOut = (message: OptimisticRoomMessage): boolean => {
    if (message.utteranceNumber !== undefined) {
      if (minUtteranceNumber !== Infinity) {
        if (minUtteranceNumber > message.utteranceNumber) return true;
        return (
          message.afterOrder !== undefined &&
          Number.isFinite(message.afterOrder) &&
          minItemOrder > message.afterOrder
        );
      }
      // 窗口内全无人类发言（Bot/notice/proposal）时按最旧条目序号判断是否滚出。
      return (
        minItemOrder !== Infinity &&
        (message.afterOrder === undefined ||
          !Number.isFinite(message.afterOrder) ||
          minItemOrder > message.afterOrder)
      );
    }
    if (message.afterOrder === undefined || !Number.isFinite(message.afterOrder)) return true;
    if (minItemOrder > message.afterOrder) return true;
    return (
      minItemOrder >= message.afterOrder &&
      message.afterUtteranceNumber !== undefined &&
      Number.isFinite(message.afterUtteranceNumber) &&
      minUtteranceNumber !== Infinity &&
      minUtteranceNumber > message.afterUtteranceNumber
    );
  };
  for (const message of optimistic) {
    if (message.roomId !== roomId) continue;
    const match = items.find(
      (item) =>
        item.type === "message" &&
        !usedMessageIds.has(item.messageId) &&
        itemDeliversOptimisticMessage(item, message),
    );
    if (match === undefined || match.type !== "message") {
      // 服务端窗口含 notice/proposal，按全量条目数判断滑窗是否已滚过；在途请求绝不误吞。
      if (message.settled === true && windowFull && rolledOut(message)) {
        deliveredLocalIds.add(message.localId);
        continue;
      }
      pending.push(message);
      continue;
    }
    usedMessageIds.add(match.messageId);
    deliveredLocalIds.add(message.localId);
  }
  return { pending, deliveredLocalIds };
};

/** Drops optimistic posts once the server timeline carries the same utterance, keyed by localId. */
export function reclaimDeliveredOptimisticMessages(
  optimistic: ReadonlyArray<OptimisticRoomMessage>,
  items: ReadonlyArray<RoomTimelineItem>,
  roomId: RoomId,
): ReadonlyArray<OptimisticRoomMessage> {
  if (optimistic.length === 0) return optimistic;
  const { deliveredLocalIds } = partitionRoomOptimisticMessages(optimistic, items, roomId);
  if (deliveredLocalIds.size === 0) return optimistic;
  const remaining = optimistic.filter(
    (message) => message.roomId !== roomId || !deliveredLocalIds.has(message.localId),
  );
  return remaining.length === optimistic.length ? optimistic : remaining;
}

/**
 * Marks a successfully posted message as settled, then reclaims anything already delivered.
 * The settled post stays visible until the server timeline carries it or rolls past it.
 */
export function settleOptimisticRoomMessage(
  optimistic: ReadonlyArray<OptimisticRoomMessage>,
  localId: string,
  items: ReadonlyArray<RoomTimelineItem>,
  roomId: RoomId,
  utteranceNumber?: number | undefined,
): ReadonlyArray<OptimisticRoomMessage> {
  let changed = false;
  const marked = optimistic.map((message) => {
    if (message.roomId !== roomId || message.localId !== localId) return message;
    if (
      message.settled === true &&
      (utteranceNumber === undefined || message.utteranceNumber === utteranceNumber)
    ) {
      return message;
    }
    changed = true;
    return {
      ...message,
      settled: true,
      ...(utteranceNumber === undefined ? {} : { utteranceNumber }),
    };
  });
  return reclaimDeliveredOptimisticMessages(changed ? marked : optimistic, items, roomId);
}

/** Drops a failed optimistic post immediately, after reclaiming any delivered posts. */
export function failOptimisticRoomMessage(
  optimistic: ReadonlyArray<OptimisticRoomMessage>,
  localId: string,
  items: ReadonlyArray<RoomTimelineItem>,
  roomId: RoomId,
): ReadonlyArray<OptimisticRoomMessage> {
  const reclaimed = reclaimDeliveredOptimisticMessages(optimistic, items, roomId);
  const remaining = reclaimed.filter(
    (message) => message.roomId !== roomId || message.localId !== localId,
  );
  return remaining.length === reclaimed.length ? reclaimed : remaining;
}

/**
 * The server timeline plus the utterances still in flight, upserted by message id and ordered
 * after the newest real message. A message the server has since delivered replaces its optimistic
 * twin by author, thread and text, so the row does not flicker or appear twice.
 */
export function mergeRoomOptimisticMessages(
  items: ReadonlyArray<RoomTimelineItem>,
  optimistic: ReadonlyArray<OptimisticRoomMessage>,
  roomId: RoomId,
  limit = ROOM_TIMELINE_RENDER_LIMIT,
): ReadonlyArray<RoomTimelineItem> {
  if (optimistic.length === 0) return items;
  const { pending } = partitionRoomOptimisticMessages(optimistic, items, roomId);
  if (pending.length === 0) return items;
  // The cursor is the persisted message sequence; orders may include synthetic proposal numbers.
  let maxOrder = roomTimelineAfterSequence(items) ?? 0;
  let maxSequence = maxOrder;
  for (const item of items) {
    maxOrder = Math.max(maxOrder, item.order);
    if (item.type === "message") maxSequence = Math.max(maxSequence, item.eventSequence);
  }
  const increment: RoomTimelineItem[] = pending.map((message, index) => ({
    type: "message",
    order: maxOrder + index + 1,
    eventSequence: Math.max(maxSequence, maxOrder + index + 1),
    messageId: optimisticMessageId(message.localId),
    threadId: ThreadId.make(message.threadId),
    role: "user",
    author: message.author,
    text: message.text,
    createdAt: message.createdAt,
  }));
  // The transient tail is what the window already carries; the increment only appends messages.
  const transients = items.filter((item) => item.type !== "message");
  return mergeRoomTimelineIncrement(items, [...transients, ...increment], limit);
}

/** What a handoff capsule says without opening it: evidence, open asks and the first commit. */
export interface HandoffCapsuleFacts {
  readonly evidenceCount: number;
  readonly openAskCount: number;
  readonly sha7: string | null;
}

export function handoffCapsuleFacts(handoff: RoomTellHandoff): HandoffCapsuleFacts {
  const file = handoff.evidence.find((evidence) => evidence.kind === "file");
  return {
    evidenceCount: handoff.evidence.length,
    openAskCount: handoff.openQuestions.length,
    sha7: file === undefined ? null : file.commit.slice(0, 7),
  };
}

export interface RoomMentionToken {
  /** The index of the `@` that opens the token. */
  readonly start: number;
  /** The caret position that closes the token. */
  readonly end: number;
  /** What has been typed after the `@`, which may be empty. */
  readonly query: string;
}

// Mirrors apps/server/src/rooms/roomRouter.ts: an @ after these characters is part of a word or email.
const MENTION_PREFIX_CHARACTER = /[A-Za-z0-9._+-]/u;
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
  // 邮箱、路径或标识符里的 @ 不是点名：与服务端前导边界 [A-Za-z0-9._+-] 保持一致。
  if (at > 0 && MENTION_PREFIX_CHARACTER.test(text[at - 1]!.normalize("NFC"))) return null;
  const query = text.slice(start, caret).normalize("NFC");
  if (query.includes("@")) return null;
  return { start: at, end: caret, query };
}

const TRAILING_PUNCTUATION =
  /[.,;:!?)\]}>'"\uff0c\u3002\uff1b\uff1a\uff01\uff1f\uff09\u3011\u300b\u3001\u201d\u2019\u2026\u2014\uff5e]+$/u;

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
  const normalized = query.normalize("NFC").replace(TRAILING_PUNCTUATION, "").trim().toLowerCase();
  const candidates: Array<RoomMentionCandidate & { readonly prefix: boolean }> = [];
  if (normalized.length === 0 || "everyone".startsWith(normalized)) {
    candidates.push({ kind: "everyone", name: "everyone", memberId: null, prefix: true });
  }
  const seen = new Set<string>();
  for (const member of members) {
    if (member.kind !== "bot") continue;
    const name = member.name.normalize("NFC").trim();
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
  const inserted = `@${name.normalize("NFC")}${needsSpace ? " " : ""}`;
  return { text: `${before}${inserted}${after}`, caret: before.length + inserted.length };
}
