// 职责：定义 Bot、Room、房间成员、路由状态与房间时间线的线上契约，以及消息里的房间标记和随机标签数据信封。
// 边界：纯 Schema 与纯函数，不依赖数据库、Effect 服务或客户端运行时；服务端与客户端共用同一套字段。
// 不变量：房间时间线不单独落表，由成员线程里带房间标记的消息合流；人类发言以发言编号去重；Bot 名称环境内唯一；
//         增量游标只按条目 order 非负前进。
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { BotTemplateId, BotTemplateVersionNumber } from "./botTemplate.ts";
import type { OrchestrationMessageContext } from "./composerContext.ts";
import { ModelSelection } from "./modelSelection.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import {
  MemberFolderAccess,
  RoomFolderAccessMode,
  RoomFolderMount,
  RoomMemberCapability,
  RoomMemberInstanceId,
  RoomMemberOverrides,
  RoomMemberStatus,
  RoomOrchestrationPolicy,
  RoomReplyPolicy,
} from "./roomAccess.ts";

export { RoomReplyPolicy };

const entityId = <Brand extends string>(brand: Parameters<typeof Schema.brand<Brand>>[0]) =>
  TrimmedNonEmptyString.pipe(Schema.brand<Brand>(brand));

export const BotId = entityId("BotId");
export type BotId = typeof BotId.Type;
export const RoomId = entityId("RoomId");
export type RoomId = typeof RoomId.Type;
export const RoomMemberId = entityId("RoomMemberId");
export type RoomMemberId = typeof RoomMemberId.Type;

/** Handoff cap a room gets when no one chose one, e.g. a room created by summoning a bot. */
export const ROOM_DEFAULT_HANDOFF_LIMIT = 8;

/** `mentions`: only bots named with @answer; `all`: every bot member answers each human utterance. */
export const RoomMemberKind = Schema.Literals(["human", "bot"]);
export type RoomMemberKind = typeof RoomMemberKind.Type;

export const RoomMessageAuthor = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("human"), name: TrimmedNonEmptyString }),
  Schema.Struct({
    kind: Schema.Literal("bot"),
    instanceId: RoomMemberInstanceId,
    templateId: BotTemplateId,
    name: TrimmedNonEmptyString,
    legacyBotId: Schema.optional(BotId),
    /** Retained optional during pre-cutover so legacy readers accessing `author.botId` stay type-safe. */
    botId: Schema.optional(BotId),
  }),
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
  /**
   * An admin bot may work in any project folder of the environment; any other bot only in the
   * folders of the room it acts in. Set by a person only, never by bot.json.
   */
  admin: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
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

/** Whether a room is bound to one project or is legacy data from the 0/1/N-folder era. */
export const RoomProjectBinding = Schema.Literals(["project", "legacy"]);
export type RoomProjectBinding = typeof RoomProjectBinding.Type;

export const Room = Schema.Struct({
  id: RoomId,
  name: TrimmedNonEmptyString,
  /** The home folder: the host thread lives here and it can never leave `folders`. */
  projectId: ProjectId,
  /**
   * Every project folder the room manages, home first. Non-admin bots may only work in these.
   * Older servers omit it; read it through `roomFolderIds`.
   */
  folders: Schema.Array(ProjectId).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  /**
   * The human thread the room speaks through, kept as its canonical human member.
   * Zero-folder rooms synthesize `room-host:<roomId>` here instead of a real thread.
   */
  hostThreadId: ThreadId,
  replyPolicy: RoomReplyPolicy,
  handoffLimit: NonNegativeInt,
  /** Bumped on stop and resume; deliveries carrying an older epoch are stale. */
  epoch: NonNegativeInt,
  paused: Schema.Boolean,
  /** Set while the room is archived: stopped, out of the default list, restorable. */
  archivedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** Phase 2 mounted folders with explicit read-only / read-write access. */
  mountedFolders: Schema.optional(Schema.Array(RoomFolderMount)),
  /** Mandatory room-wide runtime mode ceiling; new rooms default to `full-access`, while older rows fall back to `approval-required`. */
  runtimeModeCeiling: Schema.optional(RuntimeMode),
  /** Current runtime mode of the room's host thread when the server can resolve it. */
  hostThreadRuntimeMode: Schema.optional(RuntimeMode),
  /** Room orchestration mode (router or group_engine). */
  orchestration: Schema.optional(RoomOrchestrationPolicy),
  /**
   * When true (default), bots inside the same room may hand off to another authorized bot within
   * the room's `runtimeModeCeiling` without unconditionally downgrading to a human proposal.
   */
  allowHandoffWithinCeiling: Schema.optional(Schema.Boolean),
  /** Bumped on structural membership/folder/epoch/orchestration changes, never on rename. */
  routeGeneration: Schema.optional(NonNegativeInt),
  /** Bumped on rename and UI metadata updates without disturbing routeGeneration. */
  metadataVersion: Schema.optional(NonNegativeInt),
  /** True when the room has zero mounted project folders (chat-only room). */
  isZeroFolder: Schema.optional(Schema.Boolean),
  /** True when the host thread is backed by a real thread; zero-folder rooms have none. */
  hasHostThread: Schema.optional(Schema.Boolean),
  /**
   * Explicit storage state: `project` rooms have one mounted project and a real host thread;
   * `legacy` rooms predate project binding and are read-only until bound. Older servers omit it.
   */
  projectBinding: Schema.optional(RoomProjectBinding),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type Room = typeof Room.Type;

const SYNTHETIC_HOST_THREAD_PREFIX = "room-host:";

/** Whether a thread id is the synthetic placeholder older servers use for zero-folder rooms. */
export function isSyntheticRoomHostThreadId(threadId: string | null | undefined): boolean {
  return typeof threadId === "string" && threadId.startsWith(SYNTHETIC_HOST_THREAD_PREFIX);
}

/** Whether the room's host thread is real and can be opened in a thread view. */
export function roomHasRealHostThread(room: {
  readonly hostThreadId?: string | null | undefined;
  readonly hasHostThread?: boolean | null | undefined;
}): boolean {
  if (room.hasHostThread === false || room.hostThreadId == null) return false;
  return !isSyntheticRoomHostThreadId(room.hostThreadId);
}

/** The room's binding state, deriving it from the old shape when an older server omits it. */
export function roomProjectBinding(room: {
  readonly projectBinding?: "project" | "legacy" | undefined;
  readonly folders?: ReadonlyArray<string> | undefined;
  readonly hostThreadId?: string | null | undefined;
  readonly hasHostThread?: boolean | null | undefined;
  readonly isZeroFolder?: boolean | null | undefined;
}): "project" | "legacy" {
  if (room.projectBinding === "project" || room.projectBinding === "legacy") {
    return room.projectBinding;
  }
  if (room.isZeroFolder === true) return "legacy";
  return roomHasRealHostThread(room) && (room.folders?.length ?? 0) === 1 ? "project" : "legacy";
}

/** The room's folders, home first, tolerating servers that predate multi-folder rooms. */
export function roomFolderIds(room: Pick<Room, "projectId" | "folders">): ReadonlyArray<ProjectId> {
  return room.folders.includes(room.projectId)
    ? [room.projectId, ...room.folders.filter((folder) => folder !== room.projectId)]
    : [room.projectId, ...room.folders];
}

/** Whether a bot may work in a folder of this room: admins anywhere, others only in the room's folders. */
export function botMayUseFolder(
  bot: Pick<RoomBot, "admin">,
  room: Pick<Room, "projectId" | "folders">,
  projectId: ProjectId,
): boolean {
  return bot.admin || roomFolderIds(room).includes(projectId);
}

/** One working thread a member owns in one folder; created on first use and reused after. */
export const RoomMemberThread = Schema.Struct({
  projectId: ProjectId,
  threadId: ThreadId,
});
export type RoomMemberThread = typeof RoomMemberThread.Type;

/** Daytime slots in the server's local time; a missed slot is skipped, never caught up. */
export const RoomHeartbeatPreset = Schema.Literals([
  "every-4h",
  "every-2h",
  "twice-daily",
  "mornings",
]);
export type RoomHeartbeatPreset = typeof RoomHeartbeatPreset.Type;

export const ROOM_HEARTBEAT_FOCUS_MAX_LENGTH = 500;

/** A bot member's periodic look-around: it is woken in each slot while the room is running. */
export const RoomMemberHeartbeat = Schema.Struct({
  enabled: Schema.Boolean,
  preset: RoomHeartbeatPreset,
  weekdaysOnly: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** What the bot should look at first; empty means a general look around. */
  focus: Schema.optional(Schema.String.check(Schema.isMaxLength(ROOM_HEARTBEAT_FOCUS_MAX_LENGTH))),
});
export type RoomMemberHeartbeat = typeof RoomMemberHeartbeat.Type;

/**
 * Derived, never stored: `stalled` is a run with no provider activity past the stall threshold,
 * `crashed` is a member whose latest run failed.
 */
export const RoomMemberHealth = Schema.Literals([
  "idle",
  "working",
  "waiting",
  "stalled",
  "crashed",
]);
export type RoomMemberHealth = typeof RoomMemberHealth.Type;

export const RoomMember = Schema.Struct({
  roomId: RoomId,
  memberId: RoomMemberId,
  kind: RoomMemberKind,
  botId: Schema.NullOr(BotId),
  /** The member's current thread: deliveries that name no folder land here. */
  threadId: ThreadId,
  /** Every thread the member owns, one per folder it has worked in (includes `threadId`). */
  threads: Schema.Array(RoomMemberThread).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  name: TrimmedNonEmptyString,
  joinedAt: IsoDateTime,
  heartbeat: Schema.optional(RoomMemberHeartbeat),
  /** Derived per read; room lists and timelines include it, mutation results omit it. */
  nextHeartbeatAt: Schema.optional(IsoDateTime),
  /** Derived per read, on room lists and timelines; mutation results omit it. */
  health: Schema.optional(RoomMemberHealth),
  lastActivityAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  /** Phase 2 isolated member instance metadata (optional during pre-UI cutover). */
  instanceId: Schema.optional(RoomMemberInstanceId),
  templateId: Schema.optional(BotTemplateId),
  pinnedVersion: Schema.optional(BotTemplateVersionNumber),
  status: Schema.optional(RoomMemberStatus),
  folderAccess: Schema.optional(MemberFolderAccess),
  capabilities: Schema.optional(Schema.Array(RoomMemberCapability)),
  overrides: Schema.optional(RoomMemberOverrides),
  /** Effective default model resolved from the pinned baseline and member overrides. */
  defaultModel: Schema.optional(ModelSelection),
  /** Pinned baseline default model, independent of member overrides. */
  baselineDefaultModel: Schema.optional(ModelSelection),
  /** Pinned baseline runtime mode limit, independent of member overrides. */
  baselineRuntimeModeLimit: Schema.optional(RuntimeMode),
  /** `template_member` rows carry null; `bot_member` rows reference a Bot entity. */
  origin: Schema.optional(Schema.Literals(["template_member", "bot_member"])),
  sourceBotId: Schema.optional(Schema.NullOr(BotId)),
});
export type RoomMember = typeof RoomMember.Type;

export const RoomStopReason = Schema.Literals(["user", "handoff_limit"]);
export type RoomStopReason = typeof RoomStopReason.Type;

/**
 * `heartbeat`, `nudge`, `ask_expired` and `wake` are server-authored: they never count as handoffs and
 * carry no other bot's words.
 */
export const RoomDeliveryKind = Schema.Literals([
  "human",
  "ask",
  "tell",
  "answer",
  "heartbeat",
  "nudge",
  "ask_expired",
  "wake",
]);
export type RoomDeliveryKind = typeof RoomDeliveryKind.Type;

export const RoomDeliveryStatus = Schema.Literals(["pending", "proposal"]);
export type RoomDeliveryStatus = typeof RoomDeliveryStatus.Type;

/** One delivery the router owes a member thread; proposals wait for a human click (I7). */
/**
 * 一条移交证据。指向已提交文件时带完整 40 位提交号；指向未提交工作区文件时使用 `workspace_file`
 * （由服务端校验路径位于房间绑定项目目录内）；线程消息指针必须落在房间成员的线程里。
 */
export const RoomEvidenceRef = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("file"),
    path: TrimmedNonEmptyString,
    commit: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/u)),
  }),
  Schema.Struct({
    kind: Schema.Literal("workspace_file"),
    path: TrimmedNonEmptyString,
    line: Schema.optional(PositiveInt),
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

/** 类型化移交单：做了什么、证据指针（允许空数组用于调研/方案拆解交接）、未决问题、建议的下一步；`pin` 供房间置顶记事使用。 */
export const RoomTellHandoff = Schema.Struct({
  done: Schema.String.check(Schema.isMinLength(1)),
  evidence: Schema.Array(RoomEvidenceRef),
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
  /** The folder the target works in for this delivery; absent means the target's current thread. */
  projectId: Schema.optional(ProjectId),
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
  /** Past it the asker is told the ask expired; absent means the default deadline from createdAt. */
  deadlineAt: Schema.optional(IsoDateTime),
  /** The askee was reminded once already. */
  nudged: Schema.optional(Schema.Boolean),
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
  /** The host thread current when the utterance was accepted; absent means the room's host thread. */
  threadId: Schema.optional(ThreadId),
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

export const RoomTimelineNoticeKind = Schema.Literals(["handoff_limit", "stopped", "ask_expired"]);
export type RoomTimelineNoticeKind = typeof RoomTimelineNoticeKind.Type;

export const RoomTimelineRunSummary = Schema.Struct({
  runId: TrimmedNonEmptyString,
  durationMs: Schema.optional(NonNegativeInt),
  toolCallCount: NonNegativeInt,
  thinkingDurationMs: Schema.optional(NonNegativeInt),
  modifiedFiles: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type RoomTimelineRunSummary = typeof RoomTimelineRunSummary.Type;

export const RoomTimelineMessage = Schema.Struct({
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
  /** False when the message's thread is synthetic (no real host thread to open). */
  openable: Schema.optional(Schema.Boolean),
  /** Lightweight per-run work summary attached to completed assistant replies (no tool stdout). */
  runSummary: Schema.optional(RoomTimelineRunSummary),
});
export type RoomTimelineMessage = typeof RoomTimelineMessage.Type;

const RoomTimelineNotice = Schema.Struct({
  type: Schema.Literal("notice"),
  order: NonNegativeInt,
  kind: RoomTimelineNoticeKind,
  handoffCount: NonNegativeInt,
  text: Schema.String,
});

/** A bot's status update: information only, it woke nobody and expects no reply. */
const RoomTimelinePost = Schema.Struct({
  type: Schema.Literal("post"),
  order: NonNegativeInt,
  eventSequence: NonNegativeInt,
  messageId: MessageId,
  author: RoomMessageAuthor,
  text: Schema.String,
  createdAt: IsoDateTime,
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
  RoomTimelinePost,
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

const ROOM_CONTEXT_KIND = "n9-room";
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

const ROOM_CONTEXT_BLOCK_KIND = "n9-room-context";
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
  /** The identity section alone. Stored blocks and older clients require it. */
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
  /** Defaults to false. */
  admin: Schema.optional(Schema.Boolean),
});
export type RoomCreateBotInput = typeof RoomCreateBotInput.Type;

export const RoomUpdateBotInput = Schema.Struct({
  botId: BotId,
  name: Schema.optional(TrimmedNonEmptyString),
  persona: Schema.optional(Schema.String),
  defaultModel: Schema.optional(ModelSelection),
  runtimeModeLimit: Schema.optional(RuntimeMode),
  admin: Schema.optional(Schema.Boolean),
});
export type RoomUpdateBotInput = typeof RoomUpdateBotInput.Type;

export const RoomListBotsResult = Schema.Struct({ bots: Schema.Array(RoomBot) });
export type RoomListBotsResult = typeof RoomListBotsResult.Type;

export const RoomCreateInput = Schema.Struct({
  name: TrimmedNonEmptyString,
  /**
   * The project this room belongs to. Required by current servers; kept optional on the wire so
   * older clients still decode and get a clear validation error instead.
   */
  projectId: Schema.optional(ProjectId),
  /** Deprecated single-folder compatibility form; must be absent, empty, or just `projectId`. */
  folders: Schema.optional(Schema.Array(ProjectId)),
  /** Explicit single mount; must be absent, empty, or the one project named by `projectId`. */
  mountedFolders: Schema.optional(
    Schema.Array(
      Schema.Struct({
        projectId: ProjectId,
        access: RoomFolderAccessMode,
      }),
    ),
  ),
  /**
   * The human thread the room speaks through; it is the room's canonical human member.
   * Must live in `projectId`; omit to create a fresh host thread in that project.
   */
  hostThreadId: Schema.optional(ThreadId),
  replyPolicy: RoomReplyPolicy,
  handoffLimit: NonNegativeInt,
  /** Room-wide runtime mode ceiling; defaults to `full-access` when creating a room. */
  runtimeModeCeiling: Schema.optional(RuntimeMode),
  /** Room orchestration policy; defaults to router mode using replyPolicy and handoffLimit. */
  orchestration: Schema.optional(RoomOrchestrationPolicy),
  /** Allow authorized room bots to hand off within `runtimeModeCeiling` without proposal downgrade; defaults to true. */
  allowHandoffWithinCeiling: Schema.optional(Schema.Boolean),
  /** Human display name in the room; defaults to the host thread's title. */
  hostName: Schema.optional(TrimmedNonEmptyString),
  /**
   * Model for the host thread created in `projectId`. Falls back to the project/global
   * default model settings.
   */
  modelSelection: Schema.optional(ModelSelection),
  /** Idempotency key for room creation. */
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type RoomCreateInput = typeof RoomCreateInput.Type;

/** Converts a legacy room (0/1/N folders) into a room bound to one project. */
export const RoomBindProjectInput = Schema.Struct({
  roomId: RoomId,
  projectId: ProjectId,
  /** Access mode for the bound project; defaults to the existing mount's access or read-write. */
  access: Schema.optional(RoomFolderAccessMode),
  /** Model for the host thread created when the legacy room has no reusable host. */
  modelSelection: Schema.optional(ModelSelection),
  /** Idempotency key for binding. */
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type RoomBindProjectInput = typeof RoomBindProjectInput.Type;

export const RoomBindProjectResult = RoomSummary;
export type RoomBindProjectResult = typeof RoomBindProjectResult.Type;

export const RoomAddMemberInput = Schema.Struct({
  roomId: RoomId,
  botId: BotId,
  /** Omit to let the server create a fresh member thread in the room's project. */
  threadId: Schema.optional(ThreadId),
  modelSelection: Schema.optional(ModelSelection),
});
export type RoomAddMemberInput = typeof RoomAddMemberInput.Type;

/** Mounting a folder never creates or changes a host thread, so it needs no default model. */
export const RoomFolderInput = Schema.Struct({
  roomId: RoomId,
  projectId: ProjectId,
  /** Folder access mode when adding a mount; defaults to `read-write`. */
  access: Schema.optional(RoomFolderAccessMode),
  /** Idempotency key for folder mount/unmount. */
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type RoomFolderInput = typeof RoomFolderInput.Type;

/**
 * Speak to bots from an ordinary thread. Every bot the text @mentions joins the thread's room
 * (created on first use, hosted by this thread), then the text is posted there.
 */
export const RoomSummonInput = Schema.Struct({
  threadId: ThreadId,
  text: Schema.String.check(Schema.isMinLength(1)),
  /** Retrying with the same id returns the first result instead of speaking twice. */
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type RoomSummonInput = typeof RoomSummonInput.Type;

export const RoomUpdateMemberHeartbeatInput = Schema.Struct({
  roomId: RoomId,
  memberId: RoomMemberId,
  heartbeat: RoomMemberHeartbeat,
});
export type RoomUpdateMemberHeartbeatInput = typeof RoomUpdateMemberHeartbeatInput.Type;

/** Delivers one heartbeat to a bot member now, whatever its schedule says. */
export const RoomRunHeartbeatNowInput = Schema.Struct({
  roomId: RoomId,
  memberId: RoomMemberId,
});
export type RoomRunHeartbeatNowInput = typeof RoomRunHeartbeatNowInput.Type;

/**
 * @deprecated Kept temporarily for backward compatibility with older clients; send a room or
 * member message directly instead of waking a member.
 */
export const RoomWakeMemberInput = Schema.Struct({
  roomId: RoomId,
  memberId: RoomMemberId,
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type RoomWakeMemberInput = typeof RoomWakeMemberInput.Type;

export const RoomWakeMemberResult = Schema.Struct({
  roomId: RoomId,
  memberId: RoomMemberId,
  threadId: ThreadId,
});
export type RoomWakeMemberResult = typeof RoomWakeMemberResult.Type;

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
  /** Refuse a stopped or archived room with a `paused` error instead of resuming it. */
  ifRunning: Schema.optional(Schema.Boolean),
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

export const RoomSummonResult = Schema.Struct({
  room: RoomSummary,
  post: RoomPostMessageResult,
});
export type RoomSummonResult = typeof RoomSummonResult.Type;

export const RoomStopInput = Schema.Struct({ roomId: RoomId });
export type RoomStopInput = typeof RoomStopInput.Type;

export const RoomResumeInput = Schema.Struct({ roomId: RoomId });
export type RoomResumeInput = typeof RoomResumeInput.Type;

/** Archive and unarchive: archiving stops the room; unarchiving restores it to the list stopped. */
export const RoomArchiveInput = Schema.Struct({ roomId: RoomId });
export type RoomArchiveInput = typeof RoomArchiveInput.Type;

/** Deletes the room and its routing state; member threads remain as read-only tombstoned records. */
export const RoomDeleteInput = Schema.Struct({
  roomId: RoomId,
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type RoomDeleteInput = typeof RoomDeleteInput.Type;

export const RoomDeleteResult = Schema.Struct({ roomId: RoomId });
export type RoomDeleteResult = typeof RoomDeleteResult.Type;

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
  /** Minutes the target has to answer before the ask expires; the room default when omitted. */
  deadlineMinutes: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(1440)),
  ),
  /**
   * Folder (project id or name) the target works in for this request; omit for the target's
   * current folder. Naming yourself as target with a different folder moves your work there.
   */
  folder: Schema.optional(TrimmedNonEmptyString),
});
export type RoomAskInput = typeof RoomAskInput.Type;

export const RoomTellInput = Schema.Struct({
  /** Room name or id. */
  room: TrimmedNonEmptyString,
  /** Target bot member's name. */
  target: TrimmedNonEmptyString,
  handoff: RoomTellHandoff,
  /**
   * Folder (project id or name) the target works in for this request; omit for the target's
   * current folder. Naming yourself as target with a different folder moves your work there.
   */
  folder: Schema.optional(TrimmedNonEmptyString),
});
export type RoomTellInput = typeof RoomTellInput.Type;

export const RoomErrorCode = Schema.Literals([
  "not_found",
  "unknown_target",
  "conflict",
  "forbidden",
  "invalid_request",
  "paused",
  "stale",
  "limit",
  "mode_ceiling",
  /** The bot named a folder it may not work in; the message lists the folders it may use. */
  "folder_not_allowed",
  /** The room's host thread model needs a provider disabled for its project. */
  "provider_disabled",
  /** The room's host thread model names a provider that is missing or cannot run. */
  "provider_unavailable",
  /** The room's host thread model is not advertised by its provider. */
  "model_unavailable",
  /** The room's host thread model options were rejected by its provider descriptor. */
  "invalid_model_options",
  /** No explicit or configured default model exists for a room with mounted folders. */
  "default_model_missing",
  "internal",
]);
export type RoomErrorCode = typeof RoomErrorCode.Type;

export class RoomError extends Schema.TaggedError<RoomError>()("RoomError", {
  code: RoomErrorCode,
  message: Schema.String,
}) {}
