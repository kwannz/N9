/**
 * 职责：Nitro 端房间时间线纯逻辑：去重稳定排序、按成员与 epoch 过滤提议、移交单摘要、乐观发言合并。
 * 边界：只处理契约值与字符串；不发请求、不读时钟、不依赖 React 或渲染层。
 * 核心不变量：同一消息/发言/提议至多一次；提议的收发双方与 epoch 都指向当前房间；裁剪只丢最旧一端。
 */
import {
  MessageId,
  type RoomMember,
  type RoomTellHandoff,
  type RoomTimelineItem,
  type ThreadId,
} from "@n9tools/contracts";
import { roomTimelineItemIdentity } from "@n9tools/client-runtime/state/rooms";

/** 一次渲染的条目上限：房间很长时只画最新的一段，避免长列表拖慢首屏。 */
export const ROOM_TIMELINE_RENDER_LIMIT = 300;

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
 * The timeline as the phone should paint it: one copy of every item, in global order, ending with
 * the newest `limit` items.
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
      // Expired asks are history, one per ask; the stop notices are a single row each.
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

/** A handoff read back from its deterministic text, for messages that ship no structured copy. */
export interface ParsedHandoff {
  readonly done: string;
  readonly evidence: ReadonlyArray<string>;
  readonly openQuestions: ReadonlyArray<string>;
  readonly nextStep: string;
  readonly pin: string | null;
}

const HANDOFF_LINE = /^(Done|Evidence|Open questions|Next step|Pin): (.*)$/u;

/**
 * Server `handoffText` writes five fixed lines; a message with the first and the next-step line is
 * a handoff. Anything else stays ordinary text, so a chatty message is never folded by accident.
 */
export function parseHandoffText(text: string): ParsedHandoff | null {
  const fields = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = HANDOFF_LINE.exec(line);
    if (match === null) {
      if (line.trim().length > 0) return null;
      continue;
    }
    fields.set(match[1]!, match[2]!);
  }
  const done = fields.get("Done");
  const nextStep = fields.get("Next step");
  if (done === undefined || nextStep === undefined) return null;
  const evidence = fields.get("Evidence") ?? "";
  const openQuestions = fields.get("Open questions") ?? "";
  const pin = fields.get("Pin");
  return {
    done,
    evidence:
      evidence.length === 0 || evidence === "None." ? [] : evidence.split("; ").filter(Boolean),
    openQuestions:
      openQuestions.length === 0 || openQuestions === "None."
        ? []
        : openQuestions.split("; ").filter(Boolean),
    nextStep,
    pin: pin === undefined || pin.length === 0 ? null : pin,
  };
}

export interface HandoffFoldSummary {
  /** The first line of `done`: what the collapsed row says happened. */
  readonly headline: string;
  readonly evidenceCount: number;
  readonly openQuestionCount: number;
}

/** The collapsed header of a handoff, shared by structured deliveries and parsed text. */
export function handoffFoldSummary(handoff: {
  readonly done: string;
  readonly evidence: ReadonlyArray<unknown>;
  readonly openQuestions: ReadonlyArray<string>;
}): HandoffFoldSummary {
  return {
    headline: handoff.done.split("\n")[0]?.trim() ?? "",
    evidenceCount: handoff.evidence.length,
    openQuestionCount: handoff.openQuestions.length,
  };
}

/** A structured handoff kept as the flat lines the expanded card prints. */
export function handoffLines(handoff: RoomTellHandoff | ParsedHandoff): ReadonlyArray<string> {
  const evidence = handoff.evidence.map((entry) =>
    typeof entry === "string"
      ? entry
      : entry.kind === "file"
        ? `${entry.path} @ ${entry.commit}`
        : entry.kind === "workspace_file"
          ? `${entry.path}${entry.line === undefined ? "" : `:${entry.line}`}`
          : entry.kind === "message"
            ? `${entry.messageId} in ${entry.threadId}`
            : entry.url,
  );
  return [
    handoff.done,
    ...evidence.map((line) => `Evidence: ${line}`),
    ...handoff.openQuestions.map((question) => `Open question: ${question}`),
    `Next step: ${handoff.nextStep}`,
    ...(handoff.pin === null || handoff.pin === undefined ? [] : [`Pin: ${handoff.pin}`]),
  ];
}

/** A human message this device posted but has not seen round-trip through the timeline yet. */
export interface RoomOptimisticMessage {
  readonly commandId: string;
  readonly text: string;
  readonly authorName: string;
  readonly threadId: ThreadId;
  readonly createdAt: string;
  /** The server's utterance number once the post succeeded; the real message then replaces it. */
  readonly utteranceNumber?: number | undefined;
}

const optimisticMessageId = (commandId: string): MessageId =>
  MessageId.make(`room:optimistic:${commandId}`);

/**
 * Appends the optimistic messages the committed timeline does not hold yet. An entry leaves once
 * the committed window carries its utterance number (or, before the result lands, its message id),
 * so a successful post is never painted twice and a failed one keeps showing until it is removed.
 */
export function withOptimisticRoomMessages(
  items: ReadonlyArray<RoomTimelineItem>,
  optimistic: ReadonlyArray<RoomOptimisticMessage>,
  limit = ROOM_TIMELINE_RENDER_LIMIT,
): ReadonlyArray<RoomTimelineItem> {
  if (optimistic.length === 0) return items;
  const committedIds = new Set<string>();
  const committedUtterances = new Set<number>();
  let newestOrder = 0;
  for (const item of items) {
    newestOrder = Math.max(newestOrder, item.order);
    if (item.type !== "message") continue;
    committedIds.add(item.messageId);
    if (item.utteranceNumber !== undefined) committedUtterances.add(item.utteranceNumber);
  }
  // One entry per command: a retry updates the same command id instead of painting twice.
  const byCommand = new Map<string, RoomOptimisticMessage>();
  for (const message of optimistic) byCommand.set(message.commandId, message);
  const pending = [...byCommand.values()].filter((message) =>
    message.utteranceNumber === undefined
      ? !committedIds.has(optimisticMessageId(message.commandId))
      : !committedUtterances.has(message.utteranceNumber),
  );
  if (pending.length === 0) return items;
  const appended: ReadonlyArray<RoomTimelineItem> = pending.map((message, index) => ({
    type: "message",
    order: newestOrder + index + 1,
    eventSequence: 0,
    messageId: optimisticMessageId(message.commandId),
    threadId: message.threadId,
    role: "user",
    author: { kind: "human", name: message.authorName },
    text: message.text,
    createdAt: message.createdAt,
  }));
  const all = [...items, ...appended];
  return all.length <= limit ? all : all.slice(all.length - limit);
}

/**
 * What the composer holds after a failed post: the sent text comes back when nothing new was
 * typed, and joins whatever is there otherwise. A failed message is never dropped on the floor.
 */
export function restoreFailedRoomDraft(currentDraft: string, sentText: string): string {
  if (currentDraft.trim().length === 0) return sentText;
  if (currentDraft.trim() === sentText.trim()) return currentDraft;
  return `${currentDraft}\n${sentText}`;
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
