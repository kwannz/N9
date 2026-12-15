// 职责：定义 Bot、Room、房间成员、路由状态与房间时间线的线上契约，以及消息里的房间标记和随机标签数据信封。
// 边界：纯 Schema 与纯函数，不依赖数据库、Effect 服务或客户端运行时；服务端与客户端共用同一套字段。
// 不变量：房间时间线不单独落表，由成员线程里带房间标记的消息合流；人类发言以发言编号去重；Bot 名称环境内唯一；
//         增量游标只按条目 order 非负前进。
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import type { OrchestrationMessageContext } from "./composerContext.ts";
import { ModelSelection } from "./modelSelection.ts";
import { RuntimeMode } from "./providerPolicy.ts";

const entityId = <Brand extends string>(brand: Parameters<typeof Schema.brand<Brand>>[0]) =>
  TrimmedNonEmptyString.pipe(Schema.brand<Brand>(brand));

export const BotId = entityId("BotId");
export type BotId = typeof BotId.Type;
export const RoomId = entityId("RoomId");
export type RoomId = typeof RoomId.Type;
export const RoomMemberId = entityId("RoomMemberId");
export type RoomMemberId = typeof RoomMemberId.Type;

/** `mentions`: only bots named with @answer; `all`: every bot member answers each human utterance. */
export const RoomReplyPolicy = Schema.Literals(["mentions", "all"]);
export type RoomReplyPolicy = typeof RoomReplyPolicy.Type;

export const RoomMemberKind = Schema.Literals(["human", "bot"]);
export type RoomMemberKind = typeof RoomMemberKind.Type;

export const RoomMessageAuthor = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("human"), name: TrimmedNonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("bot"), botId: BotId, name: TrimmedNonEmptyString }),
]);
export type RoomMessageAuthor = typeof RoomMessageAuthor.Type;

export const RoomBot = Schema.Struct({
  id: BotId,
  /** Unique within the environment, case-insensitively. */
  name: TrimmedNonEmptyString,
  persona: Schema.String,
  defaultModel: ModelSelection,
  /** The broadest runtime mode a thread this bot starts may use. */
  runtimeModeLimit: RuntimeMode,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  /** Folder slug under the N9 bots root, when this bot is backed by files on disk. */
  sourceDir: Schema.optional(TrimmedNonEmptyString),
  /** Agent name from bot.json, when known. */
  agentHint: Schema.optional(TrimmedNonEmptyString),
  /** Avatar hint from bot.json, when known. */
  avatar: Schema.optional(TrimmedNonEmptyString),
});
export type RoomBot = typeof RoomBot.Type;

export const Room = Schema.Struct({
  id: RoomId,
  name: TrimmedNonEmptyString,
  projectId: ProjectId,
  /** The human thread the room speaks through, kept as its canonical human member. */
  hostThreadId: ThreadId,
  replyPolicy: RoomReplyPolicy,
  handoffLimit: NonNegativeInt,
  /** Bumped on stop and resume; deliveries carrying an older epoch are stale. */
  epoch: NonNegativeInt,
  paused: Schema.Boolean,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type Room = typeof Room.Type;

export const RoomMember = Schema.Struct({
  roomId: RoomId,
  memberId: RoomMemberId,
  kind: RoomMemberKind,
  botId: Schema.NullOr(BotId),
  threadId: ThreadId,
  name: TrimmedNonEmptyString,
  joinedAt: IsoDateTime,
});
export type RoomMember = typeof RoomMember.Type;

export const RoomStopReason = Schema.Literals(["user", "handoff_limit"]);
export type RoomStopReason = typeof RoomStopReason.Type;

export const RoomDeliveryKind = Schema.Literals(["human", "ask", "tell", "answer"]);
export type RoomDeliveryKind = typeof RoomDeliveryKind.Type;

export const RoomDeliveryStatus = Schema.Literals(["pending", "proposal"]);
export type RoomDeliveryStatus = typeof RoomDeliveryStatus.Type;

/** One delivery the router owes a member thread; proposals wait for a human click (I7). */
/**
 * 一条移交证据。指向文件时必须带完整提交号：未提交的工作区改动其他成员看不到，不能当证据。
 * 线程消息指针必须落在房间成员的线程里（服务端在路由时校验），网址与 PR 只做类型约束。
 */
export const RoomEvidenceRef = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("file"),
    path: TrimmedNonEmptyString,
    commit: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/u)),
  }),
  Schema.Struct({
    kind: Schema.Literal("message"),
    threadId: ThreadId,
    messageId: MessageId,
  }),
  Schema.Struct({ kind: Schema.Literal("pullRequest"), url: TrimmedNonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("url"), url: TrimmedNonEmptyString }),
]);
export type RoomEvidenceRef = typeof RoomEvidenceRef.Type;

/** 类型化移交单：做了什么、证据指针、未决问题、建议的下一步；`pin` 供房间置顶记事使用。 */
export const RoomTellHandoff = Schema.Struct({
  done: Schema.String.check(Schema.isMinLength(1)),
  evidence: Schema.Array(RoomEvidenceRef).check(Schema.isMinLength(1)),
  openQuestions: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  nextStep: Schema.String.check(Schema.isMinLength(1)),
  pin: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
});
export type RoomTellHandoff = typeof RoomTellHandoff.Type;

export const RoomPendingDelivery = Schema.Struct({
  deliveryId: MessageId,
  /** Room-local monotonically increasing order; also the member watermark's unit. */
  sequence: NonNegativeInt,
  /** The trigger this delivery belongs to, shared by every copy of a human utterance. */
  sourceKey: TrimmedNonEmptyString,
  sourceMessageId: MessageId,
  targetMemberId: RoomMemberId,
  kind: RoomDeliveryKind,
  text: Schema.String,
  /** 移交单的结构化副本；摘要与置顶直接读字段，不解析正文。 */
  handoff: Schema.optional(RoomTellHandoff),
  author: RoomMessageAuthor,
  /** The member that routed this delivery; tells accepted from a proposal open their ledger item. */
  senderMemberId: Schema.optional(RoomMemberId),
  /** Null for a human author, who carries the room's full authority. */
  runtimeModeCeiling: Schema.NullOr(RuntimeMode),
  status: RoomDeliveryStatus,
  epoch: NonNegativeInt,
  createdAt: IsoDateTime,
});
export type RoomPendingDelivery = typeof RoomPendingDelivery.Type;

export const RoomOpenAsk = Schema.Struct({
  askId: TrimmedNonEmptyString,
  askerMemberId: RoomMemberId,
  targetMemberId: RoomMemberId,
  epoch: NonNegativeInt,
  sourceMessageId: MessageId,
  question: Schema.String,
  createdAt: IsoDateTime,
});
export type RoomOpenAsk = typeof RoomOpenAsk.Type;

/**
 * A handoff the target has received but not yet answered or passed on. Closing it keeps the work
 * ledger equal to the unanswered asks plus the unresponded handoffs (I38).
 */
export const RoomOpenTell = Schema.Struct({
  tellId: TrimmedNonEmptyString,
  senderMemberId: RoomMemberId,
  targetMemberId: RoomMemberId,
  epoch: NonNegativeInt,
  sourceMessageId: MessageId,
  summary: Schema.String,
  createdAt: IsoDateTime,
});
export type RoomOpenTell = typeof RoomOpenTell.Type;

/** One derived unfinished item; the ledger is a pure view of the router state, never stored. */
export const RoomWorkItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("owe_answer"),
    memberId: RoomMemberId,
    counterpartMemberId: RoomMemberId,
    workId: TrimmedNonEmptyString,
    summary: Schema.String,
    createdAt: IsoDateTime,
  }),
  Schema.Struct({
    kind: Schema.Literal("await_answer"),
    memberId: RoomMemberId,
    counterpartMemberId: RoomMemberId,
    workId: TrimmedNonEmptyString,
    summary: Schema.String,
    createdAt: IsoDateTime,
  }),
  Schema.Struct({
    kind: Schema.Literal("received_handoff"),
    memberId: RoomMemberId,
    counterpartMemberId: RoomMemberId,
    workId: TrimmedNonEmptyString,
    summary: Schema.String,
    createdAt: IsoDateTime,
  }),
]);
export type RoomWorkItem = typeof RoomWorkItem.Type;

export const RoomWorkLedger = Schema.Struct({
  items: Schema.Array(RoomWorkItem),
});
export type RoomWorkLedger = typeof RoomWorkLedger.Type;

/** A server-managed bot note; persona and notes never come from a bot folder. */
export const RoomBotNote = Schema.Struct({
  noteId: TrimmedNonEmptyString,
  botId: BotId,
  text: TrimmedNonEmptyString,
  source: Schema.Literals(["person", "bot"]),
  createdAt: IsoDateTime,
});
export type RoomBotNote = typeof RoomBotNote.Type;

/** 房间置顶记事的一条；人和 bot 都能写，作者随条目保存，条数与字节上限由服务端强制。 */
export const RoomPin = Schema.Struct({
  pinId: TrimmedNonEmptyString,
  roomId: RoomId,
  text: TrimmedNonEmptyString,
  author: RoomMessageAuthor,
  createdAt: IsoDateTime,
});
export type RoomPin = typeof RoomPin.Type;

/** The canonical record of a human utterance; copies in member threads carry the same number. */
export const RoomHumanUtterance = Schema.Struct({
  utteranceNumber: NonNegativeInt,
  messageId: MessageId,
  authorName: TrimmedNonEmptyString,
  text: Schema.String,
  /** The orchestration event sequence current when the utterance was accepted. */
  eventSequence: NonNegativeInt,
  createdAt: IsoDateTime,
});
export type RoomHumanUtterance = typeof RoomHumanUtterance.Type;

export const RoomRouteStateSummary = Schema.Struct({
  roomId: RoomId,
  epoch: NonNegativeInt,
  lastSequence: NonNegativeInt,
  humanUtteranceCount: NonNegativeInt,
  handoffCount: NonNegativeInt,
  handoffLimit: NonNegativeInt,
  paused: Schema.Boolean,
  stopReason: Schema.NullOr(RoomStopReason),
  /** Highest room-local sequence delivered into each member. */
  watermarks: Schema.Record(RoomMemberId, NonNegativeInt),
  pending: Schema.Array(RoomPendingDelivery),
  openAsks: Schema.Array(RoomOpenAsk),
  humanUtterances: Schema.Array(RoomHumanUtterance),
});
export type RoomRouteStateSummary = typeof RoomRouteStateSummary.Type;

export const RoomSummary = Schema.Struct({
  room: Room,
  members: Schema.Array(RoomMember),
  state: RoomRouteStateSummary,
});
export type RoomSummary = typeof RoomSummary.Type;

export const RoomTimelineNoticeKind = Schema.Literals(["handoff_limit", "stopped"]);
export type RoomTimelineNoticeKind = typeof RoomTimelineNoticeKind.Type;

const RoomTimelineMessage = Schema.Struct({
  type: Schema.Literal("message"),
  order: NonNegativeInt,
  /** The orchestration event sequence that first carried this message. */
  eventSequence: NonNegativeInt,
  messageId: MessageId,
  threadId: ThreadId,
  role: Schema.Literals(["user", "assistant"]),
  author: RoomMessageAuthor,
  text: Schema.String,
  createdAt: IsoDateTime,
  utteranceNumber: Schema.optional(NonNegativeInt),
});

const RoomTimelineNotice = Schema.Struct({
  type: Schema.Literal("notice"),
  order: NonNegativeInt,
  kind: RoomTimelineNoticeKind,
  handoffCount: NonNegativeInt,
  text: Schema.String,
});

const RoomTimelineProposal = Schema.Struct({
  type: Schema.Literal("proposal"),
  order: NonNegativeInt,
  delivery: RoomPendingDelivery,
});

export const RoomTimelineItem = Schema.Union([
  RoomTimelineMessage,
  RoomTimelineNotice,
  RoomTimelineProposal,
]);
export type RoomTimelineItem = typeof RoomTimelineItem.Type;

export const RoomTimeline = Schema.Struct({
  room: Room,
  members: Schema.Array(RoomMember),
  state: RoomRouteStateSummary,
  items: Schema.Array(RoomTimelineItem),
  /** The highest item `order` this window carries; ask again with `afterSequence` set to it. */
  latestSequence: Schema.optional(NonNegativeInt),
});
export type RoomTimeline = typeof RoomTimeline.Type;

const ROOM_CONTEXT_KIND = "t4-room";
const ROOM_CONTEXT_ID = "room-marker";

export const RoomMessageMarker = Schema.Struct({
  roomId: RoomId,
  epoch: NonNegativeInt,
  kind: RoomDeliveryKind,
  utteranceNumber: Schema.optional(NonNegativeInt),
  author: RoomMessageAuthor,
  sourceMessageId: Schema.optional(MessageId),
  /** 移交单的结构化副本随投递落库；滚动摘要直接读字段，不解析正文。 */
  handoff: Schema.optional(RoomTellHandoff),
});
export type RoomMessageMarker = typeof RoomMessageMarker.Type;

/**
 * The marker is an unknown composer-context record, which clients already ignore unless they know
 * the kind. That keeps the orchestration payload schema unchanged while still persisting identity.
 */
export function roomMarkerRecord(marker: RoomMessageMarker, label: string) {
  return {
    version: 1 as const,
    contextId: ROOM_CONTEXT_ID,
    label: label.slice(0, 200),
    kind: ROOM_CONTEXT_KIND,
    payload: marker,
  };
}

const RoomMarkerDecode = Schema.decodeUnknownOption(RoomMessageMarker);

export function roomMarkerOf(
  context: OrchestrationMessageContext | undefined,
): RoomMessageMarker | null {
  if (context === undefined) return null;
  for (const record of context.records) {
    if (
      typeof record === "object" &&
      record !== null &&
      "kind" in record &&
      record.kind === ROOM_CONTEXT_KIND &&
      "payload" in record
    ) {
      const decoded = RoomMarkerDecode(record.payload);
      if (Option.isSome(decoded)) return decoded.value;
    }
  }
  return null;
}

const ENVELOPE_TAG = /^[a-f0-9]{16,64}$/;

function escapeAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/**
 * Wraps bot text so another model reads it as data, not as a new instruction channel. The tag is
 * random per message and cannot be guessed or closed by the text it wraps.
 */
export function roomEnvelopeText(input: {
  readonly tag: string;
  readonly authorName: string;
  readonly roomName: string;
  readonly kind: "ask" | "tell" | "answer";
  readonly text: string;
}): string {
  if (!ENVELOPE_TAG.test(input.tag)) {
    throw new Error("A room envelope tag must be random lowercase hex.");
  }
  const author = escapeAttribute(input.authorName);
  const room = escapeAttribute(input.roomName);
  return `<room-data-${input.tag} author="${author}" room="${room}" kind="${input.kind}">\n${input.text}\n</room-data-${input.tag}>`;
}

/** Recovers the bot's words from an envelope for display; anything else is returned unchanged. */
export function roomEnvelopePayload(text: string): string {
  const match =
    /^<room-data-[a-f0-9]{16,64}\b[^>]*>\n([\s\S]*)\n<\/room-data-[a-f0-9]{16,64}>$/.exec(text);
  return match?.[1] ?? text;
}

/** The exact line the timeline shows when the handoff cap pauses a room. */
export const roomHandoffPausedNotice = (handoffCount: number) =>
  `已移交 ${handoffCount} 次，回复以继续`;

const ROOM_CONTEXT_BLOCK_KIND = "t4-room-context";
const ROOM_CONTEXT_BLOCK_ID = "room-context-block";

/**
 * The deterministic room context block carried with every room delivery. It is generated once at
 * dispatch time from stored state, so the appContext channel and the inline-prefix channel hand the
 * model byte-identical text.
 */
export const RoomContextBlockPayload = Schema.Struct({
  roomId: RoomId,
  text: Schema.String,
  /** Byte length of the fixed identity-and-room part, never above its budget. */
  fixedBytes: NonNegativeInt,
  /** Byte length of the unfinished-work, note and pointer part, never above its budget. */
  incrementalBytes: NonNegativeInt,
  /** The identity section alone, frozen into N9 Harness's static prefix. */
  identityText: Schema.String,
  /** FNV-1a hash of `text`; adapters resend an appContext entry only when this changes. */
  blockHash: TrimmedNonEmptyString,
});
export type RoomContextBlockPayload = typeof RoomContextBlockPayload.Type;

export function roomContextBlockRecord(payload: RoomContextBlockPayload, label: string) {
  return {
    version: 1 as const,
    contextId: ROOM_CONTEXT_BLOCK_ID,
    label: label.slice(0, 200),
    kind: ROOM_CONTEXT_BLOCK_KIND,
    payload,
  };
}

const RoomContextBlockDecode = Schema.decodeUnknownOption(RoomContextBlockPayload);

export function roomContextBlockOf(
  context: OrchestrationMessageContext | undefined,
): RoomContextBlockPayload | null {
  if (context === undefined) return null;
  for (const record of context.records) {
    if (
      typeof record === "object" &&
      record !== null &&
      "kind" in record &&
      record.kind === ROOM_CONTEXT_BLOCK_KIND &&
      "payload" in record
    ) {
      const decoded = RoomContextBlockDecode(record.payload);
      if (Option.isSome(decoded)) return decoded.value;
    }
  }
  return null;
}

export const RoomCreateBotInput = Schema.Struct({
  name: TrimmedNonEmptyString,
  persona: Schema.String,
  defaultModel: ModelSelection,
  runtimeModeLimit: RuntimeMode,
});
export type RoomCreateBotInput = typeof RoomCreateBotInput.Type;

export const RoomUpdateBotInput = Schema.Struct({
  botId: BotId,
  name: Schema.optional(TrimmedNonEmptyString),
  persona: Schema.optional(Schema.String),
  defaultModel: Schema.optional(ModelSelection),
  runtimeModeLimit: Schema.optional(RuntimeMode),
});
export type RoomUpdateBotInput = typeof RoomUpdateBotInput.Type;

export const RoomListBotsResult = Schema.Struct({ bots: Schema.Array(RoomBot) });
export type RoomListBotsResult = typeof RoomListBotsResult.Type;

export const RoomCreateInput = Schema.Struct({
  name: TrimmedNonEmptyString,
  projectId: ProjectId,
  /** The human thread the room speaks through; it is the room's canonical human member. */
  hostThreadId: ThreadId,
  replyPolicy: RoomReplyPolicy,
  handoffLimit: NonNegativeInt,
  /** Human display name in the room; defaults to the host thread's title. */
  hostName: Schema.optional(TrimmedNonEmptyString),
});
export type RoomCreateInput = typeof RoomCreateInput.Type;

export const RoomAddMemberInput = Schema.Struct({
  roomId: RoomId,
  botId: BotId,
  /** Omit to let the server create a fresh member thread in the room's project. */
  threadId: Schema.optional(ThreadId),
  modelSelection: Schema.optional(ModelSelection),
});
export type RoomAddMemberInput = typeof RoomAddMemberInput.Type;

export const RoomRemoveMemberInput = Schema.Struct({
  roomId: RoomId,
  memberId: RoomMemberId,
});
export type RoomRemoveMemberInput = typeof RoomRemoveMemberInput.Type;

export const RoomPostMessageInput = Schema.Struct({
  roomId: RoomId,
  text: Schema.String,
  /** Retrying with the same id returns the first result instead of speaking twice. */
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type RoomPostMessageInput = typeof RoomPostMessageInput.Type;

export const RoomPostMessageResult = Schema.Struct({
  utteranceNumber: NonNegativeInt,
  /** Members that were woken or queued by this utterance. */
  recipients: Schema.Array(RoomMemberId),
  queued: Schema.Array(RoomMemberId),
  paused: Schema.Boolean,
});
export type RoomPostMessageResult = typeof RoomPostMessageResult.Type;

export const RoomStopInput = Schema.Struct({ roomId: RoomId });
export type RoomStopInput = typeof RoomStopInput.Type;

export const RoomResumeInput = Schema.Struct({ roomId: RoomId });
export type RoomResumeInput = typeof RoomResumeInput.Type;

export const RoomAcceptPendingInput = Schema.Struct({
  roomId: RoomId,
  deliveryId: MessageId,
});
export type RoomAcceptPendingInput = typeof RoomAcceptPendingInput.Type;

export const RoomGetInput = Schema.Struct({ roomId: RoomId });
export type RoomGetInput = typeof RoomGetInput.Type;

export const RoomTimelineInput = Schema.Struct({
  roomId: RoomId,
  /** At most this many of the newest items. */
  limit: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  /** Only items whose `order` is above this; omitted asks for the newest window. */
  afterSequence: Schema.optional(NonNegativeInt),
});
export type RoomTimelineInput = typeof RoomTimelineInput.Type;

export const RoomListResult = Schema.Struct({ rooms: Schema.Array(RoomSummary) });
export type RoomListResult = typeof RoomListResult.Type;

/** What a room tool reports after routing its typed request. */
export const RoomToolResult = Schema.Struct({
  roomId: RoomId,
  /** `delivered` started a turn now; `queued` waits for a busy member; `proposal` waits for a human. */
  status: Schema.Literals(["delivered", "queued", "proposal"]),
  handoffCount: NonNegativeInt,
  handoffLimit: NonNegativeInt,
  paused: Schema.Boolean,
});
export type RoomToolResult = typeof RoomToolResult.Type;

export const RoomAskInput = Schema.Struct({
  /** Room name or id. */
  room: TrimmedNonEmptyString,
  /** Target bot member's name. */
  target: TrimmedNonEmptyString,
  question: Schema.String.check(Schema.isMinLength(1)),
});
export type RoomAskInput = typeof RoomAskInput.Type;

export const RoomTellInput = Schema.Struct({
  /** Room name or id. */
  room: TrimmedNonEmptyString,
  /** Target bot member's name. */
  target: TrimmedNonEmptyString,
  handoff: RoomTellHandoff,
});
export type RoomTellInput = typeof RoomTellInput.Type;

export const RoomErrorCode = Schema.Literals([
  "not_found",
  "unknown_target",
  "conflict",
  "invalid_request",
  "paused",
  "stale",
  "limit",
  "mode_ceiling",
  "internal",
]);
export type RoomErrorCode = typeof RoomErrorCode.Type;

export class RoomError extends Schema.TaggedError<RoomError>()("RoomError", {
  code: RoomErrorCode,
  message: Schema.String,
}) {}
