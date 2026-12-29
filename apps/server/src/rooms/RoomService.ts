// 职责：Bot 与 Room 的后端服务：持久化 Bot、房间与成员，单写者串行路由人类发言和 bot 工具调用，维护纪元、移交计数、水位、待投队列、滚动摘要、置顶记事、bot 记事与会话轮换。
// 边界：只读写 bots/rooms/room_members/room_route_state/room_summaries/room_pins/bot_notes/room_member_sessions 与编排投影；消息投递统一走 ThreadManagementService.dispatch，不直接写事件或投影。
// 不变量：每个房间同一时刻只有一个写者；投递使用确定性 id 与命令回执保证至多重放；暂停或纪元过期后不再唤醒任何成员；摘要或置顶失败不改路由状态；编辑记事只改正文，不新增同文条目。
import {
  BotId,
  CommandId,
  MessageId,
  RoomError,
  RoomId,
  RoomMemberId,
  ThreadId,
  type RoomAddMemberInput,
  type RoomAskInput,
  type RoomBot,
  type RoomContextOverview,
  type RoomCreateBotInput,
  type RoomCreateInput,
  type RoomFolderInput,
  botPausedSkipReason,
  type RoomListBotsResult,
  type RoomOpenDirectChatInput,
  directRoomId,
  type RoomMember,
  RoomMessageAuthor,
  type RoomPendingDelivery,
  type RoomPin,
  type RoomPinBoard,
  type RoomPostMessageInput,
  type RoomPostMessageResult,
  type RoomRunHeartbeatNowInput,
  type RoomSummary,
  type RoomTellInput,
  type RoomTimeline,
  type RoomToolResult,
  type RoomUpdateBotInput,
  type RoomUpdateMemberHeartbeatInput,
  type RoomSummonInput,
  type RoomSummonResult,
  ModelSelection,
  ProjectId,
  ROOM_DEFAULT_HANDOFF_LIMIT,
  RoomMemberThread,
  type RuntimeMode,
  botMayUseFolder,
  isRuntimeModeAbove,
  roomFolderIds,
} from "@n9tools/contracts";
import { resolveProjectSettings } from "@n9tools/shared/projectSettings";
import { threadToolOverridesEqual } from "@n9tools/shared/agentTools";
import { resolveProjectDefaultProviderModelSelection } from "@n9tools/shared/providerSelection";
import { resolveNewThreadModelSelection } from "@n9tools/shared/usageLimits";
import {
  OrchestrationV2ConversationMessage,
  RoomOpenAsk,
  RoomOpenTell,
  RoomPendingDelivery as RoomPendingDeliverySchema,
  RoomTellHandoff,
  RoomHumanUtterance,
  RoomErrorCode,
  RoomBotNote,
  RoomMemberHeartbeat,
  roomContextBlockRecord,
  roomEnvelopePayload,
  roomEnvelopeText,
  roomMarkerOf,
  roomMarkerRecord,
  type RoomWorkLedger,
} from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as KeyedLock from "@n9tools/shared/KeyedLock";
import type { OrchestrationMessageContext, ThreadToolOverrides } from "@n9tools/contracts";
import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
// oxlint-disable effecttsgo/node-builtin-import -- handoff evidence checks run the real git binary in the project worktree and resolve the fallback bots path.
import * as NodeChildProcess from "node:child_process";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  acceptProposal,
  applyAnswer,
  applyAskExpiry,
  applyAskNudge,
  applyBotDelivery,
  applyHeartbeat,
  applyHumanUtterance,
  commitDelivery,
  demoteToProposal,
  emptyRoomRouteState,
  fnv1aHex,
  humanRecipients,
  nextPendingForMember,
  parseRoomMentions,
  requiresProposal,
  resolveMemberByName,
  resumeRoom,
  roomDeliveryId,
  roomDeliveryScope,
  stopRoom,
  type RoomRouteMember,
  type RoomRouteState,
} from "./roomRouter.ts";
import {
  memberThreadIds,
  projectRoomTimeline,
  tailRoomTimeline,
  type RoomPostRow,
  type RoomTimelineRow,
} from "./roomProjection.ts";
import { deriveWorkLedger } from "./workLedger.ts";
import {
  askDeadlineAction,
  askDeadlineMs,
  deriveMemberHealth,
  dueHeartbeatSlot,
  heartbeatText,
  isNoReply,
  nextHeartbeatAt,
  ROOM_ASK_DEFAULT_DEADLINE_MS,
} from "./roomHeartbeat.ts";
import {
  decodeBotToolOverrides,
  ensureBotControlTables,
  mergeBotToolOverrides,
  readSyncedToolOverrides,
  saveBotPaused,
  saveBotToolOverrides,
  saveSyncedToolOverrides,
} from "./botControls.ts";
import { botIdsAboveThread } from "./botRuntimePolicy.ts";
import { QUEUE_RELEASE_COMMAND, readRestartHeldThreads } from "./restartHeldQueue.ts";
import {
  appendBotNote,
  BOT_NOTE_MAX_CHARS,
  BOT_NOTES_MAX_TOTAL_BYTES,
  deleteBotNote,
  readBotNotes,
} from "./botNotes.ts";
import {
  atomicWriteBotFile,
  botsDirIn,
  createN9BotFilesOnDisk,
  createN9BotFileSyncState,
  N9_BOT_WORKSPACE_FILE_MAX_BYTES,
  type N9BotWorkspaceFile,
  normalizeN9BotNoteText,
  readN9BotWorkspaceFile,
  reconcileBotMemoryNotes,
  resolveDefaultN9BotsRootDir,
  syncN9BotsFromDisk,
  updateN9BotFilesOnDisk,
  withN9BotMetadata,
  writeN9BotMemoryFile,
} from "./n9BotFiles.ts";
import {
  readMemberSessionCounters,
  recordDelivery,
  recordRotation,
  rotationDecision,
  saveMemberSessionCounters,
  type RoomMemberSessionCounters,
} from "./sessionRotation.ts";
import {
  renderRoomContextBlock,
  containsSecretFilePath,
  type RoomContextFolder,
  utf8Bytes,
  type RoomContextPointer,
} from "./roomContextBlock.ts";
import {
  appendRoomPin,
  checkRoomPinCapacity,
  readRoomPins,
  ROOM_PIN_MAX_COUNT,
  ROOM_PIN_MAX_TEXT_BYTES,
  ROOM_PINS_MAX_BYTES,
  type RoomPinRejection,
} from "./roomPins.ts";
import {
  claimSummaryRebuild,
  planRoomSummaryRefresh,
  readRoomSummary,
  refreshRoomSummary,
  roomSummaryMessageIdsHash,
  roomSummaryMetadataHash,
  saveRoomSummary,
  summaryMatchesInputs,
  type RoomSummaryDigest,
  type RoomSummaryMatchInput,
  type RoomSummaryMessage,
  type RoomSummaryRefreshInput,
  type StoredRoomSummary,
} from "./roomSummary.ts";
import {
  isCausalAnswer,
  isProposalAcceptable,
  latestTimelineSequence,
  membershipsForObservedRun,
} from "./roomTimelineIndex.ts";

const modelSelectionDecode = Schema.decodeUnknownOption(ModelSelection);
const handoffDecode = Schema.decodeUnknownOption(RoomTellHandoff);

const BOT_NAME = /^[\p{L}\p{N}_-]{1,40}$/u;
/** `@everyone` addresses the room; a bot with this name could never be addressed individually. */
const RESERVED_BOT_NAMES = new Set(["everyone"]);
const DEFAULT_TIMELINE_LIMIT = 200;
const RECOVERY_LOOKBACK_MESSAGES = 20;

interface BotRow {
  readonly bot_id: string;
  readonly name: string;
  readonly name_key: string;
  readonly persona: string;
  readonly default_model_json: string;
  readonly runtime_mode_limit: string;
  readonly admin: number;
  /** From bot_controls; null when the bot has no row there. */
  readonly paused: number | null;
  readonly tool_overrides_json: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface RoomRow {
  readonly room_id: string;
  readonly name: string;
  readonly project_id: string;
  readonly host_thread_id: string;
  readonly folders_json: string;
  readonly reply_policy: string;
  readonly handoff_limit: number;
  readonly epoch: number;
  readonly paused: number;
  readonly archived_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface MemberRow {
  readonly room_id: string;
  readonly member_id: string;
  readonly kind: string;
  readonly bot_id: string | null;
  readonly thread_id: string;
  readonly threads_json: string | null;
  readonly name: string;
  readonly bot_name: string | null;
  readonly joined_at: string;
  readonly thread_runtime_mode: string | null;
  /** Absent until F014 adds the column. */
  readonly heartbeat_json?: string | null;
}

interface SummaryMetaRow {
  readonly message_id: string;
  readonly thread_id: string;
  readonly run_id: string | null;
  readonly role: string;
  readonly event_sequence: number;
  readonly created_at: string;
  readonly streaming: number;
  readonly packed: string | null;
}

interface SummaryProjectedMeta {
  readonly messageId: string;
  readonly order: number;
  readonly eventSequence: number;
  readonly role: "user" | "assistant";
  readonly threadId: ThreadId;
  readonly createdAt: string;
  readonly utteranceNumber: number | null;
  readonly authorKind: "human" | "bot";
  readonly text: string;
  readonly author: RoomSummaryMessage["author"];
  readonly handoff?: RoomTellHandoff;
  readonly hasHandoff: boolean;
}

interface BotNoteRow {
  readonly note_id: string;
  readonly bot_id: string;
  readonly text: string;
  readonly source: "person" | "bot";
  readonly created_at: string;
}

interface RotationRow {
  readonly member_id: string;
  readonly rotation_count: number;
  readonly last_rotation_at: string | null;
}

interface RouteStateRow {
  readonly room_id: string;
  readonly epoch: number;
  readonly last_sequence: number;
  readonly human_utterance_count: number;
  readonly handoff_count: number;
  readonly handoff_limit: number;
  readonly paused: number;
  readonly stop_reason: string | null;
  readonly watermarks_json: string;
  readonly pending_json: string;
  readonly open_asks_json: string;
  readonly open_tells_json: string;
  readonly human_utterances_json: string;
  readonly delivered_json: string;
  readonly command_receipts_json: string;
  readonly updated_at: string;
}

interface RoomListRow extends RoomRow {
  readonly route_room_id: string | null;
  readonly route_epoch: number | null;
  readonly route_last_sequence: number | null;
  readonly route_human_utterance_count: number | null;
  readonly route_handoff_count: number | null;
  readonly route_handoff_limit: number | null;
  readonly route_paused: number | null;
  readonly route_stop_reason: string | null;
  readonly route_watermarks_json: string | null;
  readonly route_pending_json: string | null;
  readonly route_open_asks_json: string | null;
  readonly route_open_tells_json: string | null;
  readonly route_human_utterances_json: string | null;
  readonly route_delivered_json: string | null;
  readonly route_command_receipts_json: string | null;
  readonly route_updated_at: string | null;
}

interface ProjectRow {
  readonly project_id: string;
  readonly title: string;
  readonly workspace_root: string;
}

/** Where one delivery lands: an existing or about-to-be-created thread of its target's folder. */
type DeliveryPlacement =
  | { readonly kind: "drop" }
  | {
      readonly kind: "thread";
      readonly projectId: ProjectId;
      readonly threadId: ThreadId;
      readonly runtimeMode: RuntimeMode;
      /** Missing from room_member_threads (new thread, or a row older than per-folder threads). */
      readonly record: boolean;
      readonly create: {
        readonly title: string;
        readonly modelSelection: ModelSelection;
        readonly branch: string | null;
        readonly worktreePath: string | null;
      } | null;
    };

/** The project of the member's current thread; rows older than per-folder threads mean home. */
const currentFolderOf = (
  room: Pick<RoomSummary["room"], "projectId">,
  member: Pick<RoomMember, "threadId" | "threads">,
): ProjectId =>
  member.threads.find((thread) => thread.threadId === member.threadId)?.projectId ?? room.projectId;

const folderKey = (value: string): string => value.normalize("NFC").trim().toLowerCase();

/** Id first, then title (NFC, case-insensitive), then workspace root; the first rule that hits wins. */
const matchFolder = (rows: ReadonlyArray<ProjectRow>, raw: string): ReadonlyArray<ProjectRow> => {
  const byId = rows.filter((row) => row.project_id === raw);
  if (byId.length > 0) return byId;
  const key = folderKey(raw);
  const byName = rows.filter((row) => folderKey(row.title) === key);
  if (byName.length > 0) return byName;
  return rows.filter((row) => row.workspace_root === raw);
};

const folderLabel = (row: ProjectRow): string => `${row.title} (${row.project_id})`;

/** A dropped delivery was never received, so the ask or handoff it opened closes with it. */
const withoutPendingEntry = (state: RoomRouteState, deliveryId: string): RoomRouteState => ({
  ...state,
  pending: state.pending.filter((entry) => entry.deliveryId !== deliveryId),
  openAsks: state.openAsks.filter((ask) => ask.askId !== deliveryId),
  openTells: state.openTells.filter((tell) => tell.tellId !== deliveryId),
});

interface LoadedRoom {
  readonly room: RoomSummary["room"];
  readonly members: ReadonlyArray<RoomMember>;
  readonly routeMembers: ReadonlyArray<RoomRouteMember>;
  readonly state: RoomRouteState;
}

type UnknownDecoder<A> = (value: unknown) => Option.Option<A>;
const pendingArray = Schema.decodeUnknownOption(
  Schema.Array(RoomPendingDeliverySchema),
) as UnknownDecoder<ReadonlyArray<RoomPendingDelivery>>;
const openAskArray = Schema.decodeUnknownOption(Schema.Array(RoomOpenAsk)) as UnknownDecoder<
  ReadonlyArray<import("@n9tools/contracts").RoomOpenAsk>
>;
const openTellArray = Schema.decodeUnknownOption(Schema.Array(RoomOpenTell)) as UnknownDecoder<
  ReadonlyArray<import("@n9tools/contracts").RoomOpenTell>
>;
const utteranceArray = Schema.decodeUnknownOption(
  Schema.Array(RoomHumanUtterance),
) as UnknownDecoder<ReadonlyArray<import("@n9tools/contracts").RoomHumanUtterance>>;
const stringArray = Schema.decodeUnknownOption(Schema.Array(Schema.String)) as UnknownDecoder<
  ReadonlyArray<string>
>;
const numberRecord = Schema.decodeUnknownOption(
  Schema.Record(Schema.String, Schema.Number),
) as UnknownDecoder<Readonly<Record<string, number>>>;
function json(value: unknown): string {
  return JSON.stringify(value);
}

const projectIdArray = Schema.decodeUnknownOption(Schema.Array(ProjectId)) as UnknownDecoder<
  ReadonlyArray<ProjectId>
>;
const memberThreadArray = Schema.decodeUnknownOption(
  Schema.Array(RoomMemberThread),
) as UnknownDecoder<ReadonlyArray<RoomMemberThread>>;

/** The home folder always leads, even if a hand-edited row dropped it. */
function decodeFolders(raw: string, home: string): ReadonlyArray<ProjectId> {
  const homeId = ProjectId.make(home);
  const stored = Option.getOrElse(projectIdArray(parseJson(raw)), () => []);
  return [homeId, ...stored.filter((folder) => folder !== homeId)];
}

function decodeMemberThreads(raw: string | null): ReadonlyArray<RoomMemberThread> {
  if (raw === null) return [];
  return Option.getOrElse(memberThreadArray(parseJson(raw)), () => []);
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function decodeArray<A>(
  decoder: (value: unknown) => Option.Option<ReadonlyArray<A>>,
  raw: string,
): ReadonlyArray<A> {
  return Option.getOrElse(decoder(parseJson(raw)), () => []);
}

function decodeRecord(
  decoder: (value: unknown) => Option.Option<Readonly<Record<string, number>>>,
  raw: string,
): Readonly<Record<string, number>> {
  return Option.getOrElse(decoder(parseJson(raw)), () => ({}));
}

const heartbeatDecode = Schema.decodeUnknownOption(RoomMemberHeartbeat);
const messageAuthorDecode = Schema.decodeUnknownOption(RoomMessageAuthor);

/** A status post is a short note, about as long as a bot note. */
const ROOM_POST_MAX_LENGTH = 2_000;

function decodeHeartbeat(raw: string | null | undefined): RoomMemberHeartbeat | undefined {
  if (raw === null || raw === undefined) return undefined;
  return Option.getOrUndefined(heartbeatDecode(parseJson(raw)));
}

const isoAfter = (iso: string, ms: number): string =>
  DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(iso), { milliseconds: ms }));

/** Heartbeat slots follow the server's own wall clock. */
const serverLocal = (now: DateTime.DateTime) => DateTime.setZone(now, DateTime.zoneMakeLocal());

function decodeModelSelection(raw: string): ModelSelection {
  const parsed = parseJson(raw);
  const decoded = parsed === undefined ? Option.none() : modelSelectionDecode(parsed);
  if (Option.isNone(decoded)) throw new Error("Stored bot model selection is unreadable.");
  return decoded.value;
}

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const isTerminalRunStatus = (status: string): boolean =>
  status === "completed" ||
  status === "failed" ||
  status === "cancelled" ||
  status === "interrupted" ||
  status === "rolled_back";

const busyRunStatuses = new Set(["preparing", "queued", "starting", "running", "waiting"]);

export interface RoomAssistantObservation {
  readonly type: "assistant_message";
  readonly threadId: ThreadId;
  /** The run that produced the text; resolves the owning room on a shared member thread. */
  readonly runId?: string | null;
  readonly text: string;
}

export interface RoomRunTerminalObservation {
  readonly type: "run_terminal";
  readonly threadId: ThreadId;
  readonly runId?: string | null;
}

export interface RoomServiceShape {
  readonly listBots: () => Effect.Effect<RoomListBotsResult, RoomError>;
  readonly createBot: (input: RoomCreateBotInput) => Effect.Effect<RoomBot, RoomError>;
  readonly updateBot: (input: RoomUpdateBotInput) => Effect.Effect<RoomBot, RoomError>;
  readonly setBotPaused: (input: {
    readonly botId: BotId;
    readonly paused: boolean;
  }) => Effect.Effect<RoomBot, RoomError>;
  readonly setBotToolOverrides: (input: {
    readonly botId: BotId;
    readonly toolOverrides: ThreadToolOverrides;
  }) => Effect.Effect<RoomBot, RoomError>;
  /**
   * Runs `send`, which starts a run in this thread outside a room. A bot member's thread refuses
   * with `paused` while the bot is paused and, unless `joinRunning`, with `conflict` while it is
   * busy: a run queued there would start later without the pause check. Any other thread just sends.
   */
  readonly startInMemberThread: <A, E, R>(input: {
    readonly threadId: ThreadId;
    /** For a message that may steer the bot's running turn. */
    readonly joinRunning?: boolean;
    readonly send: Effect.Effect<A, E, R>;
  }) => Effect.Effect<A, E | RoomError, R>;
  /** Why a timed post would only pile up: every bot it would wake is paused. Null when one is not. */
  readonly pausedRecipientsReason: (input: {
    readonly roomId: RoomId;
    readonly text: string;
  }) => Effect.Effect<string | null, RoomError>;
  readonly createRoom: (input: RoomCreateInput) => Effect.Effect<RoomSummary, RoomError>;
  /** One room per project and bot, whatever calls at once: made, restored or refilled as needed. */
  readonly openDirectChat: (
    input: RoomOpenDirectChatInput,
  ) => Effect.Effect<RoomSummary, RoomError>;
  readonly listRooms: () => Effect.Effect<ReadonlyArray<RoomSummary>, RoomError>;
  readonly getRoom: (roomId: RoomId) => Effect.Effect<RoomSummary, RoomError>;
  readonly addMember: (input: RoomAddMemberInput) => Effect.Effect<RoomSummary, RoomError>;
  /** Lets the room's non-admin bots work in one more project folder. */
  readonly addFolder: (input: RoomFolderInput) => Effect.Effect<RoomSummary, RoomError>;
  /** The home folder stays; a folder with queued work is refused until the room drains. */
  readonly removeFolder: (input: RoomFolderInput) => Effect.Effect<RoomSummary, RoomError>;
  readonly summon: (input: RoomSummonInput) => Effect.Effect<RoomSummonResult, RoomError>;
  readonly removeMember: (
    input: import("@n9tools/contracts").RoomRemoveMemberInput,
  ) => Effect.Effect<RoomSummary, RoomError>;
  readonly postHumanMessage: (
    input: RoomPostMessageInput,
  ) => Effect.Effect<RoomPostMessageResult, RoomError>;
  readonly stop: (roomId: RoomId) => Effect.Effect<RoomSummary, RoomError>;
  readonly resume: (roomId: RoomId) => Effect.Effect<RoomSummary, RoomError>;
  readonly archive: (roomId: RoomId) => Effect.Effect<RoomSummary, RoomError>;
  readonly unarchive: (roomId: RoomId) => Effect.Effect<RoomSummary, RoomError>;
  readonly deleteRoom: (roomId: RoomId) => Effect.Effect<{ readonly roomId: RoomId }, RoomError>;
  readonly acceptPending: (
    input: import("@n9tools/contracts").RoomAcceptPendingInput,
  ) => Effect.Effect<RoomSummary, RoomError>;
  readonly timeline: (
    input: import("@n9tools/contracts").RoomTimelineInput,
  ) => Effect.Effect<RoomTimeline, RoomError>;
  readonly ask: (
    input: RoomAskInput & { readonly threadId: ThreadId },
  ) => Effect.Effect<RoomToolResult, RoomError>;
  readonly tell: (
    input: RoomTellInput & { readonly threadId: ThreadId },
  ) => Effect.Effect<RoomToolResult, RoomError>;
  readonly isMemberThread: (threadId: ThreadId) => Effect.Effect<boolean, RoomError>;
  /** The derived unfinished work for every member; never stored separately from routing state. */
  readonly workLedger: (roomId: RoomId) => Effect.Effect<RoomWorkLedger, RoomError>;
  /** Read-only view for the context panel: stored summary, pin board, work ledger and rotations. */
  readonly context: (roomId: RoomId) => Effect.Effect<RoomContextOverview, RoomError>;
  /** Independent metrics helper; keeps extra fields out of the RoomContextOverview contract. */
  readonly contextBlockMetrics: (
    roomId: RoomId,
  ) => Effect.Effect<
    { readonly contextBlockBytes: number; readonly droppedItems: number },
    RoomError
  >;
  /** Force a deterministic summary rebuild under the room lock. */
  readonly rebuildSummary: (roomId: RoomId) => Effect.Effect<StoredRoomSummary | null, RoomError>;
  /** Rotate one bot member now and use a fresh provider context on its next delivery. */
  readonly rotateMemberSession: (
    input: { readonly roomId: RoomId; readonly memberId: RoomMemberId } | RoomId,
    memberId?: RoomMemberId,
  ) => Effect.Effect<RoomMemberSessionCounters, RoomError>;
  readonly addPin: (input: {
    readonly roomId: RoomId;
    readonly text: string;
  }) => Effect.Effect<RoomPinBoard, RoomError>;
  readonly removePin: (input: {
    readonly roomId: RoomId;
    readonly pinId: string;
  }) => Effect.Effect<RoomPinBoard, RoomError>;
  readonly listBotNotes: (botId: BotId) => Effect.Effect<ReadonlyArray<RoomBotNote>, RoomError>;
  readonly addBotNote: (input: {
    readonly botId: BotId;
    readonly text: string;
    readonly source: "person" | "bot";
  }) => Effect.Effect<RoomBotNote, RoomError>;
  readonly updateBotNote: (input: {
    readonly botId: BotId;
    readonly noteId: string;
    readonly text: string;
  }) => Effect.Effect<RoomBotNote, RoomError>;
  readonly removeBotNote: (input: {
    readonly botId: BotId;
    readonly noteId: string;
  }) => Effect.Effect<boolean, RoomError>;
  readonly replaceBotNotes: (input: {
    readonly botId: BotId;
    readonly texts: ReadonlyArray<string>;
  }) => Effect.Effect<ReadonlyArray<RoomBotNote>, RoomError>;
  /** A file in the bot's own folder, or null when it is missing or not a plain text file. */
  readonly readBotFile: (input: {
    readonly botId: BotId;
    readonly fileName: N9BotWorkspaceFile;
  }) => Effect.Effect<string | null, RoomError>;
  readonly writeBotFile: (input: {
    readonly botId: BotId;
    readonly fileName: N9BotWorkspaceFile;
    readonly content: string;
  }) => Effect.Effect<void, RoomError>;
  /** Every bot member of an open room with its live status. */
  readonly listBotMembers: () => Effect.Effect<
    ReadonlyArray<{ readonly summary: RoomSummary; readonly member: RoomMember }>,
    RoomError
  >;
  readonly observeMemberMessage: (
    input: RoomAssistantObservation | RoomRunTerminalObservation,
  ) => Effect.Effect<void, RoomError>;
  /** Only bot members carry one; turning it off keeps the preset and focus for later. */
  readonly updateMemberHeartbeat: (
    input: RoomUpdateMemberHeartbeatInput,
  ) => Effect.Effect<RoomSummary, RoomError>;
  /** One heartbeat for a bot member now, ignoring its slots; for testing a bot's check-in. */
  readonly runHeartbeatNow: (
    input: RoomRunHeartbeatNowInput,
  ) => Effect.Effect<RoomSummary, RoomError>;
  /** A bot's status update on the timeline. It wakes nobody and is allowed while stopped. */
  readonly post: (input: {
    readonly room: string;
    readonly text: string;
    readonly threadId: ThreadId;
  }) => Effect.Effect<{ readonly roomId: RoomId; readonly messageId: MessageId }, RoomError>;
  /** Due heartbeats and ask deadlines in running rooms; a shared scheduler calls it every tick. */
  readonly runDueWork: () => Effect.Effect<void, RoomError>;
  readonly start: () => Effect.Effect<void, RoomError, Scope.Scope>;
}

export class RoomService extends Context.Service<RoomService, RoomServiceShape>()(
  "n9/rooms/RoomService",
) {}

const fail = (code: RoomErrorCode, message: string) =>
  Effect.fail(new RoomError({ code, message }));

const isRoomError = Schema.is(RoomError);

const toRoomError = (operation: string) => (_cause: unknown) =>
  new RoomError({ code: "internal", message: `The room store could not ${operation}.` });

/** 移交单的确定性正文：时间线与上下文块都读这一份，结构化字段另存在条目上。 */
const handoffText = (handoff: RoomTellHandoff): string =>
  [
    `Done: ${handoff.done}`,
    `Evidence: ${handoff.evidence
      .map((evidence) =>
        evidence.kind === "file"
          ? `${evidence.path} @ ${evidence.commit}`
          : evidence.kind === "message"
            ? `message ${evidence.messageId} in ${evidence.threadId}`
            : evidence.url,
      )
      .join("; ")}`,
    `Open questions: ${handoff.openQuestions.length === 0 ? "None." : handoff.openQuestions.join("; ")}`,
    `Next step: ${handoff.nextStep}`,
    ...(handoff.pin === undefined ? [] : [`Pin: ${handoff.pin}`]),
  ].join("\n");

const make = Effect.fn("RoomService.make")(function* (options: ResolvedRoomServiceOptions) {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const random = yield* SecureRandom.SecureRandom;
  const locks = yield* KeyedLock.make<string>();
  const serviceScope = yield* Effect.scope;
  const botsRootDir = options.botsRootDir;
  const n9Files = createN9BotFileSyncState();
  // 不合格的移交单按（房间，线程）计纠正次数；进程内足够，条数有界。
  const tellCorrections = new Map<string, number>();
  const pendingSessionRotations = new Set<string>();
  const sessionKeyOf = (roomId: string, memberId: string): string => `${roomId}\u0000${memberId}`;
  const countTellCorrection = (key: string): number => {
    const corrections = (tellCorrections.get(key) ?? 0) + 1;
    tellCorrections.set(key, corrections);
    if (tellCorrections.size > 500) tellCorrections.clear();
    return corrections;
  };
  // Missing commits stay uncached: a fetch during the conversation may make the same evidence valid.
  const verifiedCommits = new Map<string, "exists" | "unavailable">();

  /**
   * A file handoff proves a committed tree. Without a project worktree there is nothing to ask git,
   * so the already-validated 40-hex form is the best available guarantee.
   */
  const commitExists = Effect.fn("RoomService.commitExists")(function* (
    projectId: string,
    commit: string,
  ) {
    if (!/^[0-9a-f]{40}$/u.test(commit)) return false;
    const rows = yield* sql<{ readonly workspace_root: string }>`
      SELECT workspace_root FROM projection_projects
      WHERE project_id = ${projectId} AND deleted_at IS NULL
      LIMIT 1
    `.pipe(Effect.orElseSucceed(() => []));
    const root = rows[0]?.workspace_root;
    if (root === undefined) return true;
    const key = `${root}\u0000${commit}`;
    if (verifiedCommits.has(key)) return true;
    const outcome = yield* Effect.promise(
      () =>
        new Promise<"exists" | "missing" | "unavailable">((resolve) => {
          NodeChildProcess.execFile(
            "git",
            ["-C", root, "cat-file", "-e", `${commit}^{commit}`],
            { timeout: 2_000 },
            (error, _stdout, stderr) => {
              if (error === null) return resolve("exists");
              const message = String(stderr);
              if (
                /not a git repository|No such file or directory|ENOENT|spawn git/i.test(message)
              ) {
                return resolve("unavailable");
              }
              if (/Not a valid object name|could not get object info|bad object/i.test(message)) {
                return resolve("missing");
              }
              resolve("unavailable");
            },
          );
        }),
    );
    if (outcome !== "missing") {
      if (verifiedCommits.size > 512) verifiedCommits.clear();
      verifiedCommits.set(key, outcome);
    }
    return outcome !== "missing";
  });

  yield* ensureBotControlTables.pipe(Effect.mapError(toRoomError("prepare bot controls")));

  const archivedFailure = fail("invalid_request", "The room is archived. Restore it first.");
  const lockRoom = <A, E, R>(roomId: string, effect: Effect.Effect<A, E, R>) =>
    locks.withLock(`room:${roomId}`, effect);
  const lockBots = <A, E, R>(effect: Effect.Effect<A, E, R>) => locks.withLock("bots", effect);
  /**
   * Covers a bot's pause, mode limit and switches from the check to the run's start, so a change
   * that returned is seen by every later start. Taken last, after "bots" or a room, never before.
   */
  const lockBotRuns = <A, E, R>(botId: BotId, effect: Effect.Effect<A, E, R>) =>
    locks.withLock(`bot-runs:${botId}`, effect);
  // Repositories in this folder declare SqlClient so they stay testable; the service supplies it.
  const provideSql = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
    effect.pipe(Effect.provideService(SqlClient.SqlClient, sql));

  const syncBotsFromDisk = Effect.fn("RoomService.syncN9BotsFromDisk")(function* () {
    if (botsRootDir === null) return;
    const now = yield* nowIso;
    yield* provideSql(syncN9BotsFromDisk({ botsRootDir, state: n9Files, now })).pipe(
      Effect.mapError(toRoomError("sync N9 bots from disk")),
    );
  });

  const syncBotNotesToDisk = Effect.fn("RoomService.syncBotNotesToDisk")(function* (botId: BotId) {
    if (botsRootDir === null) return;
    const metadata = n9Files.metadata.get(botId);
    if (metadata === undefined) return;
    const notes = yield* provideSql(readBotNotes({ botId })).pipe(
      Effect.mapError(toRoomError("read bot notes for disk sync")),
    );
    yield* writeN9BotMemoryFile({
      botsRootDir,
      state: n9Files,
      sourceDir: metadata.sourceDir,
      notesNewestFirst: notes.toReversed().map((note) => note.text),
    });
  });

  const selectBots = sql`
    SELECT b.*, c.paused, c.tool_overrides_json
    FROM bots b LEFT JOIN bot_controls c ON c.bot_id = b.bot_id
  `;
  const readBotRow = (botId: string) =>
    sql<BotRow>`${selectBots} WHERE b.bot_id = ${botId}`.pipe(
      Effect.mapError(toRoomError("read a bot")),
      Effect.map((rows) => rows[0]),
    );

  const botOfRow = (row: BotRow): RoomBot =>
    withN9BotMetadata(
      {
        id: BotId.make(row.bot_id),
        name: row.name,
        persona: row.persona,
        defaultModel: decodeModelSelection(row.default_model_json),
        runtimeModeLimit: row.runtime_mode_limit as RuntimeMode,
        admin: row.admin !== 0,
        paused: (row.paused ?? 0) !== 0,
        toolOverrides: decodeBotToolOverrides(row.tool_overrides_json),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      },
      n9Files,
    );

  const loadBot = Effect.fn("RoomService.loadBot")(function* (botId: BotId) {
    const row = yield* readBotRow(botId);
    if (row === undefined) return yield* fail("not_found", `Bot ${botId} was not found.`);
    return botOfRow(row);
  });

  const readRoomRow = (roomId: string) =>
    sql<RoomRow>`SELECT * FROM rooms WHERE room_id = ${roomId}`.pipe(
      Effect.mapError(toRoomError("read a room")),
      Effect.map((rows) => rows[0]),
    );

  const roomOfRow = (row: RoomRow): RoomSummary["room"] => ({
    id: RoomId.make(row.room_id),
    name: row.name,
    projectId: ProjectId.make(row.project_id),
    folders: decodeFolders(row.folders_json, row.project_id),
    hostThreadId: ThreadId.make(row.host_thread_id),
    replyPolicy: row.reply_policy as RoomSummary["room"]["replyPolicy"],
    handoffLimit: row.handoff_limit,
    epoch: row.epoch,
    paused: row.paused !== 0,
    archivedAt: row.archived_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

  const routeRowOfListRow = (row: RoomListRow): RouteStateRow | undefined => {
    if (row.route_room_id === null) return undefined;
    return {
      room_id: row.route_room_id,
      epoch: row.route_epoch ?? 0,
      last_sequence: row.route_last_sequence ?? 0,
      human_utterance_count: row.route_human_utterance_count ?? 0,
      handoff_count: row.route_handoff_count ?? 0,
      handoff_limit: row.route_handoff_limit ?? row.handoff_limit,
      paused: row.route_paused ?? 0,
      stop_reason: row.route_stop_reason,
      watermarks_json: row.route_watermarks_json ?? "{}",
      pending_json: row.route_pending_json ?? "[]",
      open_asks_json: row.route_open_asks_json ?? "[]",
      open_tells_json: row.route_open_tells_json ?? "[]",
      human_utterances_json: row.route_human_utterances_json ?? "[]",
      delivered_json: row.route_delivered_json ?? "[]",
      command_receipts_json: row.route_command_receipts_json ?? "{}",
      updated_at: row.route_updated_at ?? row.updated_at,
    };
  };

  const readMembers = (roomId: string) =>
    sql<MemberRow>`
      SELECT m.*, b.name AS bot_name,
             json_extract(pt.payload_json, '$.runtimeMode') AS thread_runtime_mode,
             (
               SELECT json_group_array(json_object('projectId', t.project_id, 'threadId', t.thread_id))
               FROM room_member_threads t
               WHERE t.room_id = m.room_id AND t.member_id = m.member_id
             ) AS threads_json
      FROM room_members m
      LEFT JOIN bots b ON b.bot_id = m.bot_id
      LEFT JOIN orchestration_v2_projection_threads pt ON pt.thread_id = m.thread_id
      WHERE m.room_id = ${roomId}
      ORDER BY m.joined_at, m.member_id
    `.pipe(Effect.mapError(toRoomError("read room members")));

  const memberOfRow = (row: MemberRow): RoomMember => {
    const heartbeat = row.kind === "bot" ? decodeHeartbeat(row.heartbeat_json) : undefined;
    return {
      roomId: RoomId.make(row.room_id),
      memberId: RoomMemberId.make(row.member_id),
      kind: row.kind as RoomMember["kind"],
      botId: row.bot_id === null ? null : BotId.make(row.bot_id),
      threadId: ThreadId.make(row.thread_id),
      threads: decodeMemberThreads(row.threads_json),
      name: row.bot_name ?? row.name,
      joinedAt: row.joined_at,
      ...(heartbeat === undefined ? {} : { heartbeat }),
    };
  };

  const readRouteRow = (roomId: string) =>
    sql<RouteStateRow>`SELECT * FROM room_route_state WHERE room_id = ${roomId}`.pipe(
      Effect.mapError(toRoomError("read room routing state")),
      Effect.map((rows) => rows[0]),
    );

  const routeStateOfRow = (row: RouteStateRow): RoomRouteState => ({
    roomId: row.room_id,
    epoch: row.epoch,
    lastSequence: row.last_sequence,
    humanUtteranceCount: row.human_utterance_count,
    handoffCount: row.handoff_count,
    handoffLimit: row.handoff_limit,
    paused: row.paused !== 0,
    stopReason: row.stop_reason as RoomRouteState["stopReason"],
    watermarks: decodeRecord(numberRecord, row.watermarks_json),
    pending: decodeArray(pendingArray, row.pending_json),
    openAsks: decodeArray(openAskArray, row.open_asks_json),
    openTells: decodeArray(openTellArray, row.open_tells_json),
    humanUtterances: decodeArray(utteranceArray, row.human_utterances_json),
    delivered: decodeArray(stringArray, row.delivered_json),
    commandReceipts: decodeRecord(numberRecord, row.command_receipts_json),
  });

  const insertRouteState = (state: RoomRouteState, updatedAt: string) =>
    sql`
      INSERT INTO room_route_state (
        room_id, epoch, last_sequence, human_utterance_count, handoff_count, handoff_limit,
        paused, stop_reason, watermarks_json, pending_json, open_asks_json, open_tells_json,
        human_utterances_json, delivered_json, command_receipts_json, updated_at
      ) VALUES (
        ${state.roomId}, ${state.epoch}, ${state.lastSequence}, ${state.humanUtteranceCount},
        ${state.handoffCount}, ${state.handoffLimit}, ${state.paused ? 1 : 0},
        ${state.stopReason}, ${json(state.watermarks)}, ${json(state.pending)},
        ${json(state.openAsks)}, ${json(state.openTells)}, ${json(state.humanUtterances)},
        ${json(state.delivered)}, ${json(state.commandReceipts)}, ${updatedAt}
      )
    `.pipe(Effect.mapError(toRoomError("create room routing state")));

  const saveRouteState = Effect.fn("RoomService.saveRouteState")(function* (
    state: RoomRouteState,
    updatedAt: string,
  ) {
    // 缺失的状态行按当前状态补建；只做 UPDATE 会让恢复出来的空状态永远落不了库。
    yield* sql
      .withTransaction(
        Effect.andThen(
          sql`
          INSERT INTO room_route_state (
            room_id, epoch, last_sequence, human_utterance_count, handoff_count, handoff_limit,
            paused, stop_reason, watermarks_json, pending_json, open_asks_json, open_tells_json,
            human_utterances_json, delivered_json, command_receipts_json, updated_at
          ) VALUES (
            ${state.roomId}, ${state.epoch}, ${state.lastSequence}, ${state.humanUtteranceCount},
            ${state.handoffCount}, ${state.handoffLimit}, ${state.paused ? 1 : 0},
            ${state.stopReason}, ${json(state.watermarks)}, ${json(state.pending)},
            ${json(state.openAsks)}, ${json(state.openTells)}, ${json(state.humanUtterances)},
            ${json(state.delivered)}, ${json(state.commandReceipts)}, ${updatedAt}
          )
          ON CONFLICT(room_id) DO UPDATE SET
            epoch = excluded.epoch,
            last_sequence = excluded.last_sequence,
            human_utterance_count = excluded.human_utterance_count,
            handoff_count = excluded.handoff_count,
            handoff_limit = excluded.handoff_limit,
            paused = excluded.paused,
            stop_reason = excluded.stop_reason,
            watermarks_json = excluded.watermarks_json,
            pending_json = excluded.pending_json,
            open_asks_json = excluded.open_asks_json,
            open_tells_json = excluded.open_tells_json,
            human_utterances_json = excluded.human_utterances_json,
            delivered_json = excluded.delivered_json,
            command_receipts_json = excluded.command_receipts_json,
            updated_at = excluded.updated_at
        `.pipe(Effect.mapError(toRoomError("save room routing state"))),
          sql`
          UPDATE rooms SET paused = ${state.paused ? 1 : 0}, epoch = ${state.epoch}, updated_at = ${updatedAt}
          WHERE room_id = ${state.roomId}
        `.pipe(Effect.mapError(toRoomError("sync a room's route state"))),
        ),
      )
      .pipe(
        // BEGIN/COMMIT 的 SqlError 也要落回服务契约里的 RoomError。
        Effect.mapError((cause) =>
          isRoomError(cause)
            ? cause
            : new RoomError({
                code: "internal",
                message: "The room store could not save room routing state.",
              }),
        ),
      );
  });

  const threadShell = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.mapError(toRoomError("read a member thread")),
      Effect.orElseSucceed(() => null),
    );

  /** Live (not deleted) projects; every id when `ids` is omitted. */
  const readProjects = (ids?: ReadonlyArray<string>) =>
    (ids === undefined
      ? sql<ProjectRow>`
          SELECT project_id, title, workspace_root FROM projection_projects
          WHERE deleted_at IS NULL
          ORDER BY title, project_id
        `
      : ids.length === 0
        ? Effect.succeed([] as ReadonlyArray<ProjectRow>)
        : sql<ProjectRow>`
            SELECT project_id, title, workspace_root FROM projection_projects
            WHERE deleted_at IS NULL AND project_id IN ${sql.in([...ids])}
          `
    ).pipe(Effect.mapError(toRoomError("read project folders")));

  /** Reads the deletion tombstone, so a home row the projection has not written yet stays live. */
  const homeDeleted = (room: LoadedRoom["room"]) =>
    sql<{ readonly project_id: string }>`
      SELECT project_id FROM projection_projects
      WHERE project_id = ${room.projectId} AND deleted_at IS NOT NULL
      LIMIT 1
    `.pipe(
      Effect.mapError(toRoomError("read a room's home folder")),
      Effect.map((rows) => rows.length > 0),
    );

  /** The room's live folders as project rows, home first. */
  const readRoomFolders = Effect.fn("RoomService.readRoomFolders")(function* (
    room: LoadedRoom["room"],
  ) {
    const ids = roomFolderIds(room);
    const rows = yield* readProjects(ids);
    const byId = new Map(rows.map((row) => [row.project_id, row]));
    return ids.flatMap((id) => {
      const row = byId.get(id);
      return row === undefined ? [] : [row];
    });
  });

  /**
   * Resolves the folder a bot named for one request against the folders that bot may use: any
   * live project for an admin bot, otherwise the room's folders. Errors list what it may use.
   */
  const resolveFolder = Effect.fn("RoomService.resolveFolder")(function* (
    loaded: LoadedRoom,
    bot: RoomBot,
    raw: string,
  ) {
    const roomFolders = yield* readRoomFolders(loaded.room);
    const candidates = bot.admin ? yield* readProjects() : roomFolders;
    const allowed = bot.admin
      ? `${bot.name} is an admin bot and may use any folder. This room's folders: ${roomFolders.map(folderLabel).join(", ")}.`
      : `Folders ${bot.name} may use: ${roomFolders.map(folderLabel).join(", ")}.`;
    const matches = matchFolder(candidates, raw);
    if (matches.length === 1) return ProjectId.make(matches[0]!.project_id);
    if (matches.length > 1) {
      return yield* fail(
        "conflict",
        `Two folders are named ${raw}. Name the folder by id: ${matches.map(folderLabel).join(", ")}.`,
      );
    }
    const elsewhere = bot.admin ? [] : matchFolder(yield* readProjects(), raw);
    if (elsewhere.length > 0) {
      return yield* fail(
        "folder_not_allowed",
        `${bot.name} may not work in ${raw}: it is not one of this room's folders. ${allowed}`,
      );
    }
    return yield* fail("not_found", `No folder named ${raw} was found. ${allowed}`);
  });

  const loadMembers = Effect.fn("RoomService.loadMembers")(function* (roomId: string) {
    const rows = yield* readMembers(roomId);
    const resolved = yield* Effect.forEach(
      rows,
      (row) => {
        if (row.thread_runtime_mode !== null) {
          return Effect.succeed({
            row,
            runtimeMode: row.thread_runtime_mode as RoomRouteMember["runtimeMode"],
          });
        }
        // 测试替身或尚未投影的线程没有 runtime mode 列；退回线程壳保持既有语义。
        return threadShell(ThreadId.make(row.thread_id)).pipe(
          Effect.map((shell) => ({ row, runtimeMode: shell?.runtimeMode ?? null })),
        );
      },
      { concurrency: 8 },
    );
    const members: Array<RoomMember> = [];
    const routeMembers: Array<RoomRouteMember> = [];
    for (const { row, runtimeMode } of resolved) {
      const member = memberOfRow(row);
      members.push(member);
      if (runtimeMode === null) continue;
      routeMembers.push({
        memberId: member.memberId,
        botId: member.botId,
        name: member.name,
        threadId: member.threadId,
        kind: member.kind,
        runtimeMode,
      });
    }
    return { members, routeMembers };
  });

  const loadRoom = Effect.fn("RoomService.loadRoom")(function* (roomId: RoomId) {
    const roomRow = yield* readRoomRow(roomId);
    if (roomRow === undefined) return yield* fail("not_found", `Room ${roomId} was not found.`);
    const routeRow = yield* readRouteRow(roomId);
    const room = roomOfRow(roomRow);
    const { members, routeMembers } = yield* loadMembers(roomId);
    const state =
      routeRow === undefined
        ? emptyRoomRouteState(roomId, room.handoffLimit)
        : routeStateOfRow(routeRow);
    const scoped: RoomRouteState = { ...state, deliveryScope: roomDeliveryScope(room) };
    return { room, members, routeMembers, state: scoped } satisfies LoadedRoom;
  });

  const summaryOf = (loaded: LoadedRoom): RoomSummary => ({
    room: { ...loaded.room, paused: loaded.state.paused, epoch: loaded.state.epoch },
    members: loaded.members,
    state: {
      roomId: loaded.room.id,
      epoch: loaded.state.epoch,
      lastSequence: loaded.state.lastSequence,
      humanUtteranceCount: loaded.state.humanUtteranceCount,
      handoffCount: loaded.state.handoffCount,
      handoffLimit: loaded.state.handoffLimit,
      paused: loaded.state.paused,
      stopReason: loaded.state.stopReason,
      watermarks: loaded.state.watermarks as RoomSummary["state"]["watermarks"],
      pending: loaded.state.pending,
      openAsks: loaded.state.openAsks,
      humanUtterances: loaded.state.humanUtterances,
    },
  });

  /** A member works serially: any of its folder threads being busy keeps the whole member busy. */
  const memberReady = (member: RoomMember) =>
    threadsReady(memberThreadIds(member), member.threadId);

  const threadsReady = Effect.fn("RoomService.threadsReady")(function* (
    threadIds: ReadonlyArray<ThreadId>,
    currentThreadId: ThreadId,
  ) {
    for (const threadId of threadIds) {
      const records = yield* threads
        .getThreadRecords(threadId, ["runs", "runtimeRequests"])
        .pipe(Effect.option);
      if (Option.isNone(records)) {
        if (threadId === currentThreadId) return false;
        continue;
      }
      if (
        records.value.runs.some((run) => busyRunStatuses.has(run.status)) ||
        records.value.runtimeRequests.some((request) => request.status === "pending")
      ) {
        return false;
      }
    }
    return true;
  });

  /**
   * Status posts for a timeline read. Like human utterances they take the event high-water mark,
   * so a cursor read includes posts at the cursor; clients drop repeats by message id.
   */
  const readRoomPosts = Effect.fn("RoomService.readRoomPosts")(function* (
    roomId: RoomId,
    options: {
      readonly afterSequence?: number;
      readonly limit?: number;
      readonly ceiling?: number;
    },
  ) {
    const ceiling = options.ceiling ?? Number.MAX_SAFE_INTEGER;
    type PostRow = {
      readonly message_id: string;
      readonly author_json: string;
      readonly text: string;
      readonly event_sequence: number;
      readonly created_at: string;
    };
    const rows = yield* (
      options.afterSequence === undefined
        ? sql<PostRow>`
            SELECT message_id, author_json, text, event_sequence, created_at
            FROM room_posts
            WHERE room_id = ${roomId}
            ORDER BY event_sequence DESC, message_id DESC
            LIMIT ${options.limit ?? -1}
          `
        : sql<PostRow>`
            SELECT message_id, author_json, text, event_sequence, created_at
            FROM room_posts
            WHERE room_id = ${roomId}
              AND event_sequence >= ${options.afterSequence}
              AND event_sequence <= ${ceiling}
            ORDER BY event_sequence ASC, message_id ASC
            LIMIT ${options.limit ?? -1}
          `
    ).pipe(Effect.mapError(toRoomError("read room posts")));
    return rows.flatMap((row): RoomPostRow[] => {
      const author = messageAuthorDecode(parseJson(row.author_json));
      if (Option.isNone(author)) return [];
      return [
        {
          messageId: MessageId.make(row.message_id),
          author: author.value,
          text: row.text,
          eventSequence: row.event_sequence,
          createdAt: row.created_at,
        },
      ];
    });
  });

  /** The room timeline plus each delivered tell's structured handoff, read from its marker. */
  const readRoomTimeline = Effect.fn("RoomService.readRoomTimeline")(function* (
    loaded: LoadedRoom,
    options: {
      readonly afterSequence?: number;
      readonly limit?: number;
    } = {},
  ) {
    const threadIds = loaded.members.flatMap(memberThreadIds);
    const afterSequence = options.afterSequence;
    const rows =
      threadIds.length === 0
        ? []
        : yield* (
            afterSequence === undefined
              ? sql<{
                  readonly payload_json: string;
                  readonly event_sequence: number;
                }>`
                  SELECT payload_json, event_sequence FROM (
                    SELECT
                      m.payload_json AS payload_json,
                      i.event_sequence AS event_sequence,
                      i.message_id AS message_id
                    FROM room_timeline_messages i
                    JOIN orchestration_v2_projection_messages m ON m.message_id = i.message_id
                    WHERE i.room_id = ${loaded.room.id}
                      AND i.thread_id IN ${sql.in(threadIds)}
                    ORDER BY i.event_sequence DESC, i.message_id DESC
                    LIMIT ${options.limit ?? -1}
                  )
                  ORDER BY event_sequence, message_id
                `
              : sql<{
                  readonly payload_json: string;
                  readonly event_sequence: number;
                }>`
                  SELECT payload_json, event_sequence FROM (
                    SELECT
                      m.payload_json AS payload_json,
                      i.event_sequence AS event_sequence,
                      i.message_id AS message_id
                    FROM room_timeline_messages i
                    JOIN orchestration_v2_projection_messages m ON m.message_id = i.message_id
                    WHERE i.room_id = ${loaded.room.id}
                      AND i.thread_id IN ${sql.in(threadIds)}
                      AND i.event_sequence > ${afterSequence}
                    ORDER BY i.event_sequence ASC, i.message_id ASC
                    LIMIT ${options.limit ?? -1}
                  )
                  ORDER BY event_sequence, message_id
                `
          ).pipe(Effect.mapError(toRoomError("read room messages")));
    const decoded = rows.flatMap((row): RoomTimelineRow[] => {
      const message = decodeProjectionMessage(row.payload_json);
      if (message === null) return [];
      return [{ message, eventSequence: row.event_sequence }];
    });
    const handoffs = new Map<string, RoomTellHandoff>();
    for (const { message } of decoded) {
      const handoff = roomMarkerOf(message.context)?.handoff;
      if (handoff !== undefined) handoffs.set(message.id, handoff);
    }
    const ringUtteranceNumbers = new Set(
      loaded.state.humanUtterances.map((utterance) => utterance.utteranceNumber),
    );
    // A bot delivery source can have one copy per member; a cursor window must know which
    // sources were already emitted at or below its boundary or it repeats the later copy.
    const seenBotSourceIds = new Set<string>();
    if (afterSequence !== undefined) {
      const candidates = [
        ...new Set(
          decoded.flatMap(({ message }) => {
            if (message.role === "assistant") return [];
            const marker = roomMarkerOf(message.context);
            if (
              marker === null ||
              marker.roomId !== loaded.room.id ||
              marker.kind === "human" ||
              marker.sourceMessageId === undefined
            ) {
              return [];
            }
            return [marker.sourceMessageId];
          }),
        ),
      ];
      if (candidates.length > 0) {
        const priorSources = yield* sql<{ readonly source_message_id: string }>`
          SELECT DISTINCT source_message_id
          FROM room_timeline_messages
          WHERE room_id = ${loaded.room.id}
            AND source_message_id IN ${sql.in(candidates)}
            AND event_sequence <= ${afterSequence}
            AND role <> 'assistant'
        `.pipe(Effect.mapError(toRoomError("read prior bot delivery sources")));
        for (const prior of priorSources) {
          if (prior.source_message_id !== null) seenBotSourceIds.add(prior.source_message_id);
        }
      }
    }
    // A cursor response carries only utterances above the cursor; the full read keeps the ring.
    const state =
      afterSequence === undefined
        ? loaded.state
        : {
            ...loaded.state,
            humanUtterances: loaded.state.humanUtterances.filter(
              (utterance) => utterance.eventSequence >= afterSequence,
            ),
          };
    // The index only contains rows owned by this room, so the window's own run ids are enough
    // to admit assistant replies whose dispatch row fell outside a cursor window.
    const runIds = new Set(
      decoded.flatMap(({ message }) => (message.runId === null ? [] : [message.runId])),
    );
    const posts = yield* readRoomPosts(loaded.room.id, {
      ...options,
      // A truncated cursor page must not move the cursor past the messages it left out.
      ...(afterSequence !== undefined &&
      options.limit !== undefined &&
      rows.length >= options.limit &&
      rows.length > 0
        ? { ceiling: rows[rows.length - 1]!.event_sequence }
        : {}),
    });
    const items = projectRoomTimeline({
      room: loaded.room,
      members: loaded.members,
      state,
      rows: decoded,
      runIds,
      ringUtteranceNumbers,
      seenBotSourceIds,
      posts,
    });
    return {
      items,
      handoffs,
      latestSequence: latestTimelineSequence(items, afterSequence ?? 0),
    };
  });

  const recordOf = (value: unknown): Record<string, unknown> | null =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  const stringOf = (value: unknown): string | null => (typeof value === "string" ? value : null);

  /** 结构化摘要输入：窄列聚合查询取全量元数据与文本，再切出最近 200 条原文节选窗。 */
  const loadSummaryDigest = Effect.fn("RoomService.loadSummaryDigest")(function* (
    loaded: LoadedRoom,
  ): Effect.fn.Return<RoomSummaryDigest, RoomError> {
    const threadIds = loaded.members.flatMap(memberThreadIds);
    const memberByThread = new Map(
      loaded.members.flatMap((member) =>
        memberThreadIds(member).map((threadId) => [threadId, member] as const),
      ),
    );
    const projected: Array<SummaryProjectedMeta> = [];
    for (const utterance of loaded.state.humanUtterances) {
      projected.push({
        messageId: utterance.messageId,
        order: utterance.eventSequence,
        eventSequence: utterance.eventSequence,
        role: "user",
        threadId: loaded.room.hostThreadId,
        createdAt: utterance.createdAt,
        utteranceNumber: utterance.utteranceNumber,
        authorKind: "human",
        text: utterance.text,
        author: { kind: "human", name: utterance.authorName },
        hasHandoff: false,
      });
    }
    const ringUtteranceNumbers = new Set(
      loaded.state.humanUtterances.map((utterance) => utterance.utteranceNumber),
    );
    const renderedHumanCopies = new Set<number>();
    const seenBotSources = new Set<string>();
    if (threadIds.length > 0) {
      const rows = yield* sql<SummaryMetaRow>`
        SELECT
          i.message_id,
          i.thread_id,
          i.run_id,
          i.role,
          i.event_sequence,
          i.created_at,
          m.streaming,
          json_extract(
            m.payload_json,
            '$.id',
            '$.role',
            '$.runId',
            '$.createdAt',
            '$.text',
            '$.context.records[0]'
          ) AS packed
        FROM room_timeline_messages i
        JOIN orchestration_v2_projection_messages m ON m.message_id = i.message_id
        WHERE i.room_id = ${loaded.room.id}
          AND i.thread_id IN ${sql.in(threadIds)}
        ORDER BY i.event_sequence, i.message_id
      `.pipe(Effect.mapError(toRoomError("read the room summary aggregate")));
      for (const row of rows) {
        const packed = parseJson(row.packed ?? "null");
        if (!Array.isArray(packed) || packed.length < 6) continue;
        const messageId = stringOf(packed[0]);
        const payloadRole = stringOf(packed[1]);
        if (messageId === null || (payloadRole !== "user" && payloadRole !== "assistant")) {
          continue;
        }
        const payloadRunId = stringOf(packed[2]);
        const createdAt = stringOf(packed[3]) ?? row.created_at;
        const rawText = stringOf(packed[4]) ?? "";
        const markerRecord = recordOf(packed[5]);
        const threadId = ThreadId.make(row.thread_id);
        if (payloadRole === "assistant") {
          if (row.streaming !== 0 || payloadRunId === null || isNoReply(rawText)) continue;
          const member = memberByThread.get(threadId);
          if (member === undefined) continue;
          projected.push({
            messageId,
            order: row.event_sequence,
            eventSequence: row.event_sequence,
            role: "assistant",
            threadId,
            createdAt,
            utteranceNumber: null,
            authorKind: member.kind,
            text: rawText,
            author:
              member.kind === "bot" && member.botId !== null
                ? { kind: "bot", botId: member.botId, name: member.name }
                : { kind: "human", name: member.name },
            hasHandoff: false,
          });
          continue;
        }
        if (stringOf(markerRecord?.["kind"]) !== "n9-room") continue;
        const markerPayload = recordOf(markerRecord?.["payload"]);
        if (markerPayload === null) continue;
        if (stringOf(markerPayload["roomId"]) !== loaded.room.id) continue;
        const markerAuthor = recordOf(markerPayload["author"]);
        if (markerAuthor === null) continue;
        const markerAuthorKind = stringOf(markerAuthor["kind"]);
        const markerAuthorName = stringOf(markerAuthor["name"]);
        if (markerAuthorKind === null || markerAuthorName === null) continue;
        const rawHandoff = markerPayload["handoff"];
        let handoff: RoomTellHandoff | undefined;
        if (rawHandoff !== undefined) {
          const decoded = handoffDecode(rawHandoff);
          if (Option.isNone(decoded)) continue;
          handoff = decoded.value;
        }
        const target = memberByThread.get(threadId);
        if (target === undefined) continue;
        const deliveryKind = stringOf(markerPayload["kind"]);
        if (deliveryKind === "human") {
          const utteranceNumberRaw = markerPayload["utteranceNumber"];
          const utteranceNumber =
            typeof utteranceNumberRaw === "number" ? utteranceNumberRaw : null;
          if (
            utteranceNumber === null ||
            markerAuthorKind !== "human" ||
            target.kind !== "bot" ||
            ringUtteranceNumbers.has(utteranceNumber) ||
            renderedHumanCopies.has(utteranceNumber) ||
            messageId !==
              roomDeliveryId(
                roomDeliveryScope(loaded.room),
                `human:${utteranceNumber}`,
                target.memberId,
              )
          ) {
            continue;
          }
          renderedHumanCopies.add(utteranceNumber);
          const prefix = `[Room ${loaded.room.name}] ${markerAuthorName}: `;
          projected.push({
            messageId,
            order: row.event_sequence,
            eventSequence: row.event_sequence,
            role: "user",
            threadId,
            createdAt,
            utteranceNumber,
            authorKind: "human",
            text: rawText.startsWith(prefix) ? rawText.slice(prefix.length) : rawText,
            author: { kind: "human", name: markerAuthorName },
            ...(handoff === undefined ? {} : { handoff }),
            hasHandoff: handoff !== undefined,
          });
          continue;
        }
        if (markerAuthorKind !== "bot" || target.kind !== "bot") continue;
        if (deliveryKind !== "ask" && deliveryKind !== "tell" && deliveryKind !== "answer")
          continue;
        const markerBotId = stringOf(markerAuthor["botId"]);
        if (markerBotId === null) continue;
        const author =
          loaded.members.find(
            (member) =>
              member.kind === "bot" &&
              member.botId !== null &&
              markerBotId !== null &&
              member.botId === markerBotId,
          ) ??
          loaded.members.find(
            (member) => member.kind === "bot" && member.name === markerAuthorName,
          );
        if (author === undefined || author.memberId === target.memberId) continue;
        const sourceKey = stringOf(markerPayload["sourceMessageId"]) ?? messageId;
        if (seenBotSources.has(sourceKey)) continue;
        seenBotSources.add(sourceKey);
        projected.push({
          messageId,
          order: row.event_sequence,
          eventSequence: row.event_sequence,
          role: "user",
          threadId,
          createdAt,
          utteranceNumber: null,
          authorKind: "bot",
          text: roomEnvelopePayload(rawText),
          author: {
            kind: "bot",
            botId: author.botId ?? BotId.make(author.memberId),
            name: author.name,
          },
          ...(handoff === undefined ? {} : { handoff }),
          hasHandoff: handoff !== undefined,
        });
      }
    }
    const utteranceRank = (meta: SummaryProjectedMeta): number =>
      meta.utteranceNumber ?? Number.MAX_SAFE_INTEGER;
    projected.sort(
      (left, right) =>
        left.order - right.order ||
        utteranceRank(left) - utteranceRank(right) ||
        left.messageId.localeCompare(right.messageId),
    );
    const messageFromMeta = (meta: SummaryProjectedMeta): RoomSummaryMessage => ({
      messageId: meta.messageId,
      threadId: meta.threadId,
      author: meta.author,
      role: meta.role,
      text: meta.text,
      createdAt: meta.createdAt,
      ...(meta.handoff === undefined ? {} : { handoff: meta.handoff }),
    });
    const messageIdsOrdered = projected.map((meta) => meta.messageId);
    const visible = projected.filter((meta) => !containsSecretFilePath(meta.text));
    const visibleMessageIds = new Set(visible.map((meta) => meta.messageId));
    const threadByMessageId = new Map<string, string>();
    for (const meta of visible) threadByMessageId.set(meta.messageId, meta.threadId);
    const latestHumanMeta = visible.findLast((meta) => meta.authorKind === "human") ?? null;
    const handoffMessages = visible.flatMap((meta) =>
      meta.handoff === undefined ? [] : [{ ...messageFromMeta(meta), handoff: meta.handoff }],
    );
    const excerptMessages = visible.slice(-200).map((meta) => messageFromMeta(meta));
    return {
      messageCount: projected.length,
      firstMessageId: messageIdsOrdered[0] ?? null,
      lastMessageId: messageIdsOrdered.at(-1) ?? null,
      messageIdsOrdered,
      coveredMessageBytes: projected.reduce((sum, meta) => sum + utf8Bytes(meta.text), 0),
      coveredMessageIdsHash: roomSummaryMessageIdsHash(messageIdsOrdered),
      latestHuman: latestHumanMeta === null ? null : messageFromMeta(latestHumanMeta),
      handoffMessages: handoffMessages as RoomSummaryDigest["handoffMessages"],
      excerptMessages,
      messageIds: new Set(messageIdsOrdered),
      visibleMessageIds,
      threadByMessageId,
    };
  });

  const summaryMatchInputOf = (
    loaded: LoadedRoom,
    pins: ReadonlyArray<RoomPin>,
    ledger: RoomWorkLedger,
    timelineFingerprint: RoomSummaryMatchInput["timelineFingerprint"],
  ): RoomSummaryMatchInput => ({
    timelineFingerprint,
    room: {
      roomId: loaded.room.id,
      roomName: loaded.room.name,
      replyPolicy: loaded.room.replyPolicy,
      handoffLimit: loaded.room.handoffLimit,
    },
    members: loaded.members.map((candidate) => ({
      memberId: candidate.memberId,
      name: candidate.name,
      kind: candidate.kind,
    })),
    status: {
      epoch: loaded.state.epoch,
      paused: loaded.state.paused,
      stopReason: loaded.state.stopReason,
    },
    ledger,
    openAsks: loaded.state.openAsks,
    openTells: loaded.state.openTells,
    pins,
  });

  /** Count + high-water event sequence; equal values mean the summary's message window is unchanged. */
  const timelineFingerprintFor = Effect.fn("RoomService.timelineFingerprintFor")(function* (
    loaded: LoadedRoom,
  ) {
    const [row] = yield* sql<{
      readonly message_count: number;
      readonly max_sequence: number;
    }>`
      SELECT COUNT(*) AS message_count, COALESCE(MAX(event_sequence), 0) AS max_sequence
      FROM room_timeline_messages
      WHERE room_id = ${loaded.room.id}
    `.pipe(Effect.mapError(toRoomError("read the room timeline watermark")));
    return {
      messageCount: Number(row?.message_count ?? 0),
      maxSequence: Number(row?.max_sequence ?? 0),
      humanCount: loaded.state.humanUtterances.length,
      lastHumanMessageId:
        loaded.state.humanUtterances[loaded.state.humanUtterances.length - 1]?.messageId ?? null,
    };
  });

  const summaryRefreshInputOf = (
    loaded: LoadedRoom,
    pins: ReadonlyArray<RoomPin>,
    ledger: RoomWorkLedger,
    digest: RoomSummaryDigest,
    timelineFingerprint: RoomSummaryMatchInput["timelineFingerprint"],
    generatedAt: string,
    force: boolean,
  ): RoomSummaryRefreshInput => ({
    room: {
      roomId: loaded.room.id,
      roomName: loaded.room.name,
      replyPolicy: loaded.room.replyPolicy,
      handoffLimit: loaded.room.handoffLimit,
    },
    members: loaded.members.map((candidate) => ({
      memberId: candidate.memberId,
      name: candidate.name,
      kind: candidate.kind,
    })),
    status: {
      epoch: loaded.state.epoch,
      paused: loaded.state.paused,
      stopReason: loaded.state.stopReason,
    },
    ledger,
    openAsks: loaded.state.openAsks,
    openTells: loaded.state.openTells,
    messages: [],
    digest,
    pins,
    timelineFingerprint,
    generatedAt,
    ...(force ? { force: true } : {}),
  });

  /**
   * Rebuilds the room's rolling summary from the current state. Delivery blocks and mutations
   * (member removal, pin edits, stop) share this so stored text never outlives its state.
   */
  const refreshSummaryForRoom = Effect.fn("RoomService.refreshSummaryForRoom")(function* (
    loaded: LoadedRoom,
    pins: ReadonlyArray<RoomPin>,
    ledger: RoomWorkLedger,
    options: { readonly force?: boolean } = {},
  ) {
    const fingerprint = yield* timelineFingerprintFor(loaded);
    const previous = yield* provideSql(readRoomSummary({ roomId: loaded.room.id })).pipe(
      Effect.mapError(toRoomError("read the room summary")),
      Effect.orElseSucceed(() => null),
    );
    // Dispatch is the hot path: an unchanged revision reuses the stored row without touching
    // any message payload. Mutations that can change text without moving the watermark force it.
    if (
      previous !== null &&
      options.force !== true &&
      summaryMatchesInputs(previous, summaryMatchInputOf(loaded, pins, ledger, fingerprint))
    ) {
      return previous;
    }
    const digest = yield* loadSummaryDigest(loaded);
    return yield* provideSql(
      refreshRoomSummary(
        summaryRefreshInputOf(
          loaded,
          pins,
          ledger,
          digest,
          fingerprint,
          yield* nowIso,
          options.force === true,
        ),
      ),
    );
  });

  // One in-flight rebuild per room; scope-bound fibers release this slot on completion/failure.
  const inFlightSummaryRebuilds = new Set<string>();
  const scheduleSummaryRebuild = Effect.fn("RoomService.scheduleSummaryRebuild")(function* (
    roomId: RoomId,
  ) {
    const shouldStart = yield* Effect.sync(() =>
      claimSummaryRebuild(inFlightSummaryRebuilds, roomId),
    );
    if (!shouldStart) return;
    yield* Effect.gen(function* () {
      const snapshot = yield* loadRoom(roomId).pipe(Effect.option);
      if (Option.isNone(snapshot)) return;
      const loaded = snapshot.value;
      const pins = yield* provideSql(readRoomPins({ roomId })).pipe(
        Effect.mapError(toRoomError("read room pins")),
        Effect.orElseSucceed(() => []),
      );
      const ledger = deriveWorkLedger(loaded.state);
      const fingerprint = yield* timelineFingerprintFor(loaded);
      const previous = yield* provideSql(readRoomSummary({ roomId })).pipe(
        Effect.mapError(toRoomError("read the room summary")),
        Effect.orElseSucceed(() => null),
      );
      const matchInput = summaryMatchInputOf(loaded, pins, ledger, fingerprint);
      if (previous !== null && summaryMatchesInputs(previous, matchInput)) return;
      const digest = yield* loadSummaryDigest(loaded);
      const generatedAt = yield* nowIso;
      const refreshInput = summaryRefreshInputOf(
        loaded,
        pins,
        ledger,
        digest,
        fingerprint,
        generatedAt,
        false,
      );
      const plan = planRoomSummaryRefresh(previous, refreshInput, digest);
      const plannedSummary = plan.built;
      if (plannedSummary === null) return;
      const preparedMetaHash = roomSummaryMetadataHash(matchInput);
      // Heavy digest/plan work happened outside the lock; hold it only for the final freshness
      // check plus write so a stale rebuild can never overwrite newer state (M1/async single-flight).
      yield* locks.withLock(
        `room:${roomId}`,
        Effect.gen(function* () {
          const current = yield* loadRoom(roomId).pipe(Effect.option);
          if (Option.isNone(current)) return;
          const currentPins = yield* provideSql(readRoomPins({ roomId })).pipe(
            Effect.mapError(toRoomError("read room pins")),
            Effect.orElseSucceed(() => []),
          );
          const currentLedger = deriveWorkLedger(current.value.state);
          const currentFingerprint = yield* timelineFingerprintFor(current.value);
          const currentMatch = summaryMatchInputOf(
            current.value,
            currentPins,
            currentLedger,
            currentFingerprint,
          );
          if (
            currentFingerprint.messageCount !== fingerprint.messageCount ||
            currentFingerprint.maxSequence !== fingerprint.maxSequence ||
            currentFingerprint.humanCount !== fingerprint.humanCount ||
            currentFingerprint.lastHumanMessageId !== fingerprint.lastHumanMessageId ||
            roomSummaryMetadataHash(currentMatch) !== preparedMetaHash
          ) {
            return;
          }
          const currentSummary = yield* provideSql(readRoomSummary({ roomId })).pipe(
            Effect.mapError(toRoomError("read the room summary")),
            Effect.orElseSucceed(() => null),
          );
          if (
            (currentSummary?.generatedAt ?? null) !== (previous?.generatedAt ?? null) ||
            (currentSummary?.summaryInputsHash ?? null) !== (previous?.summaryInputsHash ?? null) ||
            (currentSummary?.watermark.messageCount ?? null) !==
              (previous?.watermark.messageCount ?? null)
          ) {
            return;
          }
          yield* provideSql(
            saveRoomSummary({
              summary: plannedSummary,
              generatedAt,
              force: plan.forceSave,
            }),
          );
        }),
      );
    }).pipe(
      Effect.ensuring(Effect.sync(() => inFlightSummaryRebuilds.delete(roomId))),
      Effect.ignore,
      Effect.forkIn(serviceScope),
      Effect.asVoid,
    );
  });

  /** Mutations and tool calls prepare the summary before draining; delivery only reuses it. */
  const ensureSummaryBeforeDelivery = Effect.fn("RoomService.ensureSummaryBeforeDelivery")(
    function* (loaded: LoadedRoom, options: { readonly force?: boolean } = {}) {
      const pins = yield* provideSql(readRoomPins({ roomId: loaded.room.id })).pipe(
        Effect.mapError(toRoomError("read room pins")),
        Effect.orElseSucceed(() => []),
      );
      yield* refreshSummaryForRoom(loaded, pins, deriveWorkLedger(loaded.state), options).pipe(
        Effect.ignore,
      );
    },
  );

  /**
   * Generates the deterministic context block for one delivery from stored state. Pointers name
   * delivery ids, which are the message ids of the room's member threads (I41).
   */
  const buildRoomContextBlock = Effect.fn("RoomService.buildRoomContextBlock")(function* (
    loaded: LoadedRoom,
    member: RoomMember,
    entry: RoomPendingDelivery,
    pins: ReadonlyArray<RoomPin>,
    summary: StoredRoomSummary | null,
    currentFolder: ProjectId = currentFolderOf(loaded.room, member),
  ) {
    const roomFolderRows = yield* readRoomFolders(loaded.room);
    // An admin bot may be working outside the room's folders; it still needs to see where it is.
    const outsideRows = roomFolderRows.some((row) => row.project_id === currentFolder)
      ? []
      : yield* readProjects([currentFolder]);
    const folders: ReadonlyArray<RoomContextFolder> = [...roomFolderRows, ...outsideRows].map(
      (row) => ({
        projectId: row.project_id,
        name: row.title,
        home: row.project_id === loaded.room.projectId,
        current: row.project_id === currentFolder,
      }),
    );
    const botResult =
      member.botId === null ? null : yield* loadBot(member.botId).pipe(Effect.option);
    const bot = botResult !== null && Option.isSome(botResult) ? botResult.value : null;
    const notes =
      member.botId === null
        ? []
        : yield* provideSql(readBotNotes({ botId: member.botId })).pipe(
            Effect.mapError(toRoomError("read bot notes")),
          );
    const ledger = deriveWorkLedger(loaded.state);
    const nameOf = (memberId: string) =>
      loaded.members.find((candidate) => candidate.memberId === memberId)?.name ?? memberId;
    // A missing summary never blocks delivery; the caller schedules a background rebuild (I40).
    // Only delivered deliveries have a message in a member thread; pending ones must not be
    // offered as pointers (I41).
    const delivered = new Set(loaded.state.delivered);
    const deliveredAsks = loaded.state.openAsks.filter((ask) => delivered.has(ask.askId));
    const deliveredTells = loaded.state.openTells.filter((tell) => delivered.has(tell.tellId));
    const pointers: ReadonlyArray<RoomContextPointer> = [
      ...deliveredAsks.map((ask) => ({
        messageId: ask.askId,
        author: nameOf(ask.askerMemberId),
        kind: "ask",
        text: ask.question,
      })),
      ...deliveredTells.map((tell) => ({
        messageId: tell.tellId,
        author: nameOf(tell.senderMemberId),
        kind: "tell",
        text: tell.summary,
      })),
    ];
    const roomMessageIds = new Set<string>([
      entry.deliveryId,
      entry.sourceMessageId,
      ...loaded.state.humanUtterances.map((utterance) => utterance.messageId),
      ...deliveredAsks.map((ask) => ask.askId),
      ...deliveredTells.map((tell) => tell.tellId),
    ]);
    return renderRoomContextBlock({
      identity: {
        roomId: loaded.room.id,
        roomName: loaded.room.name,
        replyPolicy: loaded.room.replyPolicy,
        handoffLimit: loaded.room.handoffLimit,
        epoch: loaded.state.epoch,
        paused: loaded.state.paused,
        botId: bot === null ? member.memberId : bot.id,
        botName: member.name,
        persona: bot === null ? "" : bot.persona,
        runtimeModeLimit: bot === null ? "full-access" : bot.runtimeModeLimit,
        memberId: member.memberId,
        members: loaded.members.map((candidate) => ({
          memberId: candidate.memberId,
          name: candidate.name,
          kind: candidate.kind,
        })),
        folders,
        admin: bot?.admin === true,
      },
      ledger,
      notes,
      conclusions: [],
      pointers,
      pins,
      summary: summary === null ? null : { text: summary.text, watermark: summary.watermark },
      roomMessageIds,
    });
  });

  const contextFor = (
    loaded: LoadedRoom,
    entry: RoomPendingDelivery,
    block: ReturnType<typeof renderRoomContextBlock>,
  ) => {
    const utteranceNumber =
      entry.kind === "human" && entry.sourceKey.startsWith("human:")
        ? Number(entry.sourceKey.slice("human:".length))
        : undefined;
    return {
      version: 1 as const,
      records: [
        roomMarkerRecord(
          {
            roomId: loaded.room.id,
            epoch: entry.epoch,
            kind: entry.kind,
            ...(utteranceNumber === undefined || Number.isNaN(utteranceNumber)
              ? {}
              : { utteranceNumber }),
            author: entry.author,
            sourceMessageId: entry.sourceMessageId,
            ...(entry.handoff === undefined ? {} : { handoff: entry.handoff }),
          },
          loaded.room.name,
        ),
        roomContextBlockRecord(
          {
            roomId: loaded.room.id,
            text: block.text,
            fixedBytes: block.fixedBytes,
            incrementalBytes: block.incrementalBytes,
            identityText: block.identityText,
            blockHash: block.blockHash,
          },
          loaded.room.name,
        ),
      ],
    };
  };

  /** Usage plus completed compactions since the last rotation; unreadable state never blocks delivery. */
  const rotationSignals = Effect.fn("RoomService.rotationSignals")(function* (
    threadId: ThreadId,
    lastRotationAt: string | null,
  ) {
    const records = yield* threads
      .getThreadRecords(threadId, ["providerThreads", "turnItems"], {
        turnItemTypes: ["compaction"],
        turnItemStatuses: ["completed"],
      })
      .pipe(Effect.option);
    if (Option.isNone(records)) return { usage: null, observedCompaction: false };
    const rotatedAt = lastRotationAt === null ? null : Date.parse(lastRotationAt);
    const providerThreads = records.value.providerThreads ?? [];
    // The current provider thread is the most recently written one: a provider switch creates a new
    // row with no usage yet, and falling back to an older row's usage would freeze the count
    // triggers forever. A null usage on the current row lets wakes/bytes decide instead.
    const newest = providerThreads.toSorted(
      (left, right) =>
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt) ||
        (right.lastRunOrdinal ?? 0) - (left.lastRunOrdinal ?? 0),
    )[0];
    // Usage measured before the last rotation describes the replaced session; counting it again
    // would rotate twice in a row. The new provider thread's snapshot is what decides next time.
    const thread =
      newest !== undefined &&
      (rotatedAt === null || DateTime.toEpochMillis(newest.updatedAt) > rotatedAt)
        ? newest
        : undefined;
    const usage =
      thread?.contextUsage === undefined || thread.contextUsage === null
        ? null
        : {
            usedTokens: thread.contextUsage.usedTokens,
            maxTokens: thread.contextUsage.maxTokens ?? null,
            autoCompactThreshold: thread.contextUsage.autoCompactThreshold ?? null,
          };
    const observedCompaction = (records.value.turnItems ?? []).some(
      (item) =>
        item.type === "compaction" &&
        item.completedAt !== null &&
        (rotatedAt === null || DateTime.toEpochMillis(item.completedAt) > rotatedAt),
    );
    return { usage, observedCompaction };
  });

  /**
   * Decides which of the target's folder threads a delivery lands in. A folder the bot may no
   * longer use (admin revoked, folder removed or its project deleted while queued) falls back to
   * home when the sender named none, and drops the delivery when the sender named it explicitly.
   */
  const placeDelivery = Effect.fn("RoomService.placeDelivery")(function* (
    loaded: LoadedRoom,
    member: RoomMember,
    entry: RoomPendingDelivery,
  ) {
    const current = currentFolderOf(loaded.room, member);
    const bot =
      member.botId === null
        ? null
        : Option.getOrNull(yield* loadBot(member.botId).pipe(Effect.option));
    let folder = entry.projectId ?? current;
    const usable =
      folder === loaded.room.projectId ||
      ((bot === null || botMayUseFolder(bot, loaded.room, folder)) &&
        (yield* readProjects([folder])).length > 0);
    if (!usable) {
      if (entry.projectId !== undefined) return { kind: "drop" } satisfies DeliveryPlacement;
      folder = loaded.room.projectId;
    }
    if (folder === loaded.room.projectId && (yield* homeDeleted(loaded.room))) {
      return { kind: "drop" } satisfies DeliveryPlacement;
    }
    const row = member.threads.find((thread) => thread.projectId === folder);
    const knownThreadId = row?.threadId ?? (folder === current ? member.threadId : undefined);
    if (knownThreadId !== undefined) {
      const shell = yield* threadShell(knownThreadId);
      // A shell that has not been projected yet is still the member's thread; only a deleted
      // one is replaced.
      if (shell === null || shell.deletedAt === null) {
        const runtimeMode =
          shell?.runtimeMode ??
          loaded.routeMembers.find((candidate) => candidate.threadId === knownThreadId)
            ?.runtimeMode;
        if (runtimeMode !== undefined) {
          return {
            kind: "thread",
            projectId: folder,
            threadId: knownThreadId,
            runtimeMode,
            record: row?.threadId !== knownThreadId,
            create: null,
          } satisfies DeliveryPlacement;
        }
      }
    }
    // Keyed by the delivery, so a retried dispatch after a crash finds the thread it already made.
    const threadId = ThreadId.make(
      `thread:room-member-${fnv1aHex(`${loaded.room.id}\u0000${member.memberId}\u0000${folder}\u0000${entry.deliveryId}`)}`,
    );
    const hostShell = yield* threadShell(loaded.room.hostThreadId);
    const limit = bot?.runtimeModeLimit ?? hostShell?.runtimeMode ?? "approval-required";
    const runtimeMode =
      hostShell !== null && isRuntimeModeAbove(limit, hostShell.runtimeMode)
        ? hostShell.runtimeMode
        : limit;
    const existing = yield* threadShell(threadId);
    if (existing !== null && existing.deletedAt === null) {
      return {
        kind: "thread",
        projectId: folder,
        threadId,
        runtimeMode: existing.runtimeMode,
        record: true,
        create: null,
      } satisfies DeliveryPlacement;
    }
    const currentShell = yield* threadShell(member.threadId);
    const modelSelection = currentShell?.modelSelection ?? bot?.defaultModel;
    if (modelSelection === undefined) return { kind: "drop" } satisfies DeliveryPlacement;
    const projectTitle = (yield* readProjects([folder]))[0]?.title ?? folder;
    const home = folder === loaded.room.projectId;
    return {
      kind: "thread",
      projectId: folder,
      threadId,
      runtimeMode,
      record: true,
      create: {
        title: `${member.name} · ${loaded.room.name} · ${projectTitle}`,
        modelSelection,
        branch: home ? (hostShell?.branch ?? null) : null,
        worktreePath: home ? (hostShell?.worktreePath ?? null) : null,
      },
    } satisfies DeliveryPlacement;
  });

  const lowerThreadMode = Effect.fn("RoomService.lowerThreadMode")(function* (
    threadId: ThreadId,
    bot: RoomBot,
  ) {
    const shell = yield* threadShell(threadId);
    if (shell !== null && isRuntimeModeAbove(shell.runtimeMode, bot.runtimeModeLimit)) {
      yield* threads
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make(`bot-mode-limit:${yield* random.uuidV4()}`),
          threadId,
          runtimeMode: bot.runtimeModeLimit,
        })
        .pipe(Effect.mapError(toRoomError("lower a member thread's mode")));
    }
    return shell;
  });

  /**
   * Brings a member thread down to the bot's mode limit and hands it the switches that changed.
   * Call it under `lockBotRuns`, right before a run starts there. It never raises a thread's mode.
   */
  const alignMemberThread = Effect.fn("RoomService.alignMemberThread")(function* (
    threadId: ThreadId,
    bot: RoomBot,
  ) {
    const shell = yield* lowerThreadMode(threadId, bot);
    if (shell === null) return;
    const synced = yield* provideSql(readSyncedToolOverrides(threadId)).pipe(
      Effect.mapError(toRoomError("read a member thread's switches")),
    );
    if (threadToolOverridesEqual(synced, bot.toolOverrides)) return;
    const toolOverrides = mergeBotToolOverrides({
      thread: shell.toolOverrides,
      synced,
      bot: bot.toolOverrides,
    });
    if (!threadToolOverridesEqual(toolOverrides, shell.toolOverrides)) {
      yield* threads
        .dispatch({
          type: "thread.tool-overrides.set",
          commandId: CommandId.make(`bot-tools:${yield* random.uuidV4()}`),
          threadId,
          toolOverrides,
        })
        .pipe(Effect.mapError(toRoomError("update a member thread's switches")));
    }
    yield* provideSql(saveSyncedToolOverrides(threadId, bot.toolOverrides)).pipe(
      Effect.mapError(toRoomError("record a member thread's switches")),
    );
  });

  /** Delivers one entry into its placed thread; returns the member with that thread as current. */
  const dispatchEntry = Effect.fn("RoomService.dispatchEntry")(function* (
    loaded: LoadedRoom,
    member: RoomMember,
    entry: RoomPendingDelivery,
    placement: Extract<DeliveryPlacement, { readonly kind: "thread" }>,
    bot: RoomBot | null,
  ) {
    const targetThreadId = placement.threadId;
    if (placement.create !== null) {
      yield* threads
        .dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "server",
          commandId: CommandId.make(`room-member-thread:${entry.deliveryId}`),
          threadId: targetThreadId,
          projectId: placement.projectId,
          title: placement.create.title,
          titleRenamed: true,
          modelSelection: placement.create.modelSelection,
          runtimeMode: placement.runtimeMode,
          interactionMode: "default",
          branch: placement.create.branch,
          worktreePath: placement.create.worktreePath,
        })
        .pipe(Effect.mapError(toRoomError("create a member's folder thread")));
    }
    if (placement.record) {
      // Before the message: the timeline trigger admits a member's messages through this table.
      yield* sql`
        INSERT OR REPLACE INTO room_member_threads (room_id, member_id, project_id, thread_id, created_at)
        VALUES (${loaded.room.id}, ${member.memberId}, ${placement.projectId}, ${targetThreadId}, ${yield* nowIso})
      `.pipe(Effect.mapError(toRoomError("record a member's folder thread")));
    }
    if (bot !== null) yield* alignMemberThread(targetThreadId, bot);
    const author = entry.author;
    const authorMember =
      author.kind === "bot"
        ? loaded.members.find(
            (candidate) => candidate.kind === "bot" && candidate.botId === author.botId,
          )
        : undefined;
    const pins = yield* provideSql(readRoomPins({ roomId: loaded.room.id })).pipe(
      Effect.mapError(toRoomError("read room pins")),
      Effect.orElseSucceed(() => []),
    );
    const summary = yield* provideSql(readRoomSummary({ roomId: loaded.room.id })).pipe(
      Effect.mapError(toRoomError("read the room summary")),
      Effect.orElseSucceed(() => null),
    );
    const summaryInputs = summaryMatchInputOf(
      loaded,
      pins,
      deriveWorkLedger(loaded.state),
      yield* timelineFingerprintFor(loaded),
    );
    if (summary === null || !summaryMatchesInputs(summary, summaryInputs)) {
      // The delivery keeps the last good summary and a detached fiber catches up outside the room
      // lock; the hot path never reads the whole timeline, including the null first-build case.
      yield* scheduleSummaryRebuild(loaded.room.id);
    }
    const block = yield* buildRoomContextBlock(
      loaded,
      member,
      entry,
      pins,
      summary,
      placement.projectId,
    );
    const countersEffect = readMemberSessionCounters({
      roomId: loaded.room.id,
      memberId: member.memberId,
    });
    const counters = yield* provideSql(countersEffect).pipe(
      Effect.mapError(toRoomError("read member session counters")),
    );
    const signals = yield* rotationSignals(targetThreadId, counters.lastRotationAt);
    // Draining only starts a delivery for a ready member, so a rotation always lands on a turn boundary.
    const decision = rotationDecision({
      turnActive: false,
      usage: signals.usage,
      observedCompaction: signals.observedCompaction,
      counters,
    });
    const rotationKey = sessionKeyOf(loaded.room.id, member.memberId);
    const forcedRotation = yield* Effect.sync(() => pendingSessionRotations.has(rotationKey));
    const shouldRotate = decision.rotate || forcedRotation;
    const dispatched = yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`room:${entry.deliveryId}`),
        threadId: targetThreadId,
        messageId: MessageId.make(entry.deliveryId),
        text: entry.text,
        attachments: [],
        context: contextFor(loaded, entry, block) as unknown as OrchestrationMessageContext,
        dispatchMode: { type: "start_immediately" },
        ...(shouldRotate ? { freshContext: true } : {}),
        createdBy: entry.author.kind === "human" ? "user" : "agent",
        creationSource: "server",
        ...(authorMember === undefined ? {} : { senderThreadId: authorMember.threadId }),
      })
      .pipe(Effect.mapError(toRoomError("deliver a room message")));
    if (forcedRotation) {
      yield* Effect.sync(() => pendingSessionRotations.delete(rotationKey));
    }
    // Register the run immediately so a fast assistant reply on a shared thread resolves to this
    // room even before the projection/event trigger has settled.
    const messageEvent = dispatched.storedEvents.find(
      (stored) =>
        stored.event.type === "message.updated" && stored.event.payload.id === entry.deliveryId,
    );
    if (messageEvent?.event.type === "message.updated") {
      const runId = messageEvent.event.payload.runId;
      if (runId !== null) {
        yield* sql`
          INSERT OR IGNORE INTO room_timeline_run_owners (thread_id, run_id, room_id, created_at)
          VALUES (${targetThreadId}, ${runId}, ${loaded.room.id}, ${DateTime.formatIso(messageEvent.event.payload.createdAt)})
        `.pipe(Effect.mapError(toRoomError("register a room run")));
        yield* sql`
          INSERT INTO room_timeline_messages (
            room_id, message_id, thread_id, run_id, role, source_message_id, event_sequence, created_at
          ) VALUES (
            ${loaded.room.id}, ${entry.deliveryId}, ${targetThreadId}, ${runId}, 'user',
            ${entry.sourceMessageId}, ${messageEvent.sequence},
            ${DateTime.formatIso(messageEvent.event.payload.createdAt)}
          )
          ON CONFLICT(room_id, message_id) DO UPDATE SET
            event_sequence = MIN(room_timeline_messages.event_sequence, excluded.event_sequence),
            run_id = COALESCE(excluded.run_id, room_timeline_messages.run_id),
            source_message_id = COALESCE(excluded.source_message_id, room_timeline_messages.source_message_id)
        `.pipe(Effect.mapError(toRoomError("index a room delivery")));
      }
    }
    // A rotation happens now, not when the entry was queued: recording the enqueue time would make a
    // compaction that completed during the member's turn look newer than the rotation and rotate
    // every remaining queued entry again.
    const deliveredAt = yield* nowIso;
    const nextCounters = decision.rotate
      ? recordRotation(counters, deliveredAt)
      : recordDelivery(counters, utf8Bytes(entry.text) + block.bytes);
    // A rotation that reached delivery must not fail the delivery if its bookkeeping cannot persist.
    yield* provideSql(
      saveMemberSessionCounters({
        roomId: loaded.room.id,
        memberId: member.memberId,
        counters: nextCounters,
        updatedAt: deliveredAt,
      }),
    ).pipe(Effect.ignore);
    if (targetThreadId !== member.threadId) {
      yield* sql`
        UPDATE room_members SET thread_id = ${targetThreadId}
        WHERE room_id = ${loaded.room.id} AND member_id = ${member.memberId}
      `.pipe(Effect.mapError(toRoomError("move a member to its folder thread")));
    }
    return {
      ...member,
      threadId: targetThreadId,
      threads: [
        ...member.threads.filter((thread) => thread.projectId !== placement.projectId),
        { projectId: placement.projectId, threadId: targetThreadId },
      ],
    } satisfies RoomMember;
  });

  // Set by the first due work, which waits for restart recovery to be over.
  let restartSettled = false;

  /**
   * A restart leaves a message the bot had not begun waiting for a person to send it on. A room has
   * nobody at that thread: the member would count as busy for good, and all later messages wait.
   */
  const releaseRestartHeldQueues = Effect.fn("RoomService.releaseRestartHeldQueues")(function* (
    loaded: LoadedRoom,
  ) {
    if (!restartSettled) return;
    for (const member of loaded.members) {
      const botId = member.botId;
      if (botId === null) continue;
      yield* lockBotRuns(
        botId,
        Effect.gen(function* () {
          const held = yield* provideSql(readRestartHeldThreads(memberThreadIds(member))).pipe(
            Effect.mapError(toRoomError("read held queues")),
          );
          if (held.length === 0 || (yield* loadBot(botId)).paused) return;
          for (const threadId of held) {
            yield* threads
              .dispatch({
                type: "queue.resume",
                commandId: CommandId.make(`${QUEUE_RELEASE_COMMAND}${yield* random.uuidV4()}`),
                threadId,
              })
              .pipe(Effect.mapError(toRoomError("send on a held message")));
          }
        }),
      ).pipe(
        Effect.catch((error) =>
          Effect.logWarning("A member's queue stays held after the restart", {
            roomId: loaded.room.id,
            memberId: member.memberId,
            message: error.message,
          }),
        ),
      );
    }
  });

  /**
   * Drains ready members in sequence order. A failed dispatch leaves its entry pending, so a
   * restart retries it with the same deterministic message and command ids. The queue is stored
   * before anything is sent and a caller that hangs up cannot stop it halfway: a sent entry the
   * store never heard of would give its id to the next message, which then counts as a repeat.
   */
  const drainRoom = Effect.fn("RoomService.drainRoom")(function* (
    loaded: LoadedRoom,
    updatedAt: string,
    only?: ReadonlySet<RoomMemberId>,
  ) {
    let state = loaded.state;
    if (state.paused) return state;
    yield* releaseRestartHeldQueues(loaded);
    if (state.pending.length > 0) yield* saveRouteState(state, updatedAt);
    const publicByMember = new Map(loaded.members.map((member) => [member.memberId, member]));
    let progressed = true;
    const skipped = new Set<string>();
    while (progressed) {
      progressed = false;
      for (const routeMember of loaded.routeMembers) {
        if (routeMember.kind === "human") continue;
        if (skipped.has(routeMember.memberId)) continue;
        if (only !== undefined && !only.has(routeMember.memberId)) continue;
        let entry = nextPendingForMember(state, routeMember.memberId);
        while (entry !== null) {
          const publicMember = publicByMember.get(routeMember.memberId);
          if (publicMember === undefined) break;
          const pendingEntry = entry;
          const attempt = Effect.gen(function* () {
            const bot =
              publicMember.botId === null
                ? null
                : Option.getOrNull(yield* loadBot(publicMember.botId).pipe(Effect.option));
            if (bot?.paused === true) return "blocked" as const;
            const placement = yield* placeDelivery(loaded, publicMember, pendingEntry);
            if (placement.kind === "drop") return "drop" as const;
            // The thread is lowered to the bot's limit before the run starts.
            const runtimeMode =
              bot !== null && isRuntimeModeAbove(placement.runtimeMode, bot.runtimeModeLimit)
                ? bot.runtimeModeLimit
                : placement.runtimeMode;
            // I7 is checked against the modes now, not only at enqueue: a target that moved to a
            // broader mode while the delivery waited must wait for a human click instead. The mode
            // is the placed thread's, or the mode a thread about to be created will get.
            const senderMemberId = pendingEntry.senderMemberId;
            const sender =
              senderMemberId === undefined
                ? undefined
                : loaded.routeMembers.find((candidate) => candidate.memberId === senderMemberId);
            if (requiresProposal(pendingEntry, runtimeMode, sender?.runtimeMode ?? null)) {
              return "proposal" as const;
            }
            if (!(yield* memberReady(publicMember))) return "blocked" as const;
            return yield* dispatchEntry(loaded, publicMember, pendingEntry, placement, bot).pipe(
              Effect.tapError((error) =>
                Effect.logWarning("Room delivery stays queued", {
                  roomId: loaded.room.id,
                  message: error.message,
                }),
              ),
              Effect.orElseSucceed(() => "blocked" as const),
            );
          });
          const outcome = yield* publicMember.botId === null
            ? attempt
            : lockBotRuns(publicMember.botId, attempt);
          if (outcome === "blocked") {
            skipped.add(routeMember.memberId);
            break;
          }
          if (outcome === "drop" || outcome === "proposal") {
            state =
              outcome === "drop"
                ? withoutPendingEntry(state, pendingEntry.deliveryId)
                : demoteToProposal(state, pendingEntry.deliveryId);
            progressed = true;
            entry = nextPendingForMember(state, routeMember.memberId);
            continue;
          }
          publicByMember.set(routeMember.memberId, outcome);
          state = commitDelivery(state, entry);
          progressed = true;
          if (state.paused) break;
          entry = nextPendingForMember(state, routeMember.memberId);
        }
        if (state.paused) break;
      }
      if (state.paused) break;
    }
    yield* saveRouteState(state, updatedAt);
    // Pausing clears open asks/tells; rebuild the stored summary so it stops listing them.
    if (state.paused && !loaded.state.paused) {
      const pins = yield* provideSql(readRoomPins({ roomId: loaded.room.id })).pipe(
        Effect.mapError(toRoomError("read room pins")),
        Effect.orElseSucceed(() => []),
      );
      yield* refreshSummaryForRoom({ ...loaded, state }, pins, deriveWorkLedger(state), {
        force: true,
      }).pipe(Effect.ignore);
    }
    return state;
  }, Effect.uninterruptible);

  const memberByName = (members: ReadonlyArray<RoomRouteMember>, name: string) =>
    resolveMemberByName(members, name);

  const envelopeTag = Effect.map(random.uuidV4(), (uuid) => uuid.replaceAll("-", ""));

  const pinFailure = (rejection: RoomPinRejection) => {
    const message =
      rejection === "empty"
        ? "A pin needs some text."
        : rejection === "too_long"
          ? `A pin is limited to ${ROOM_PIN_MAX_TEXT_BYTES} bytes.`
          : "The room's pin board is full. Remove a pin before adding another.";
    return fail(
      rejection === "empty" || rejection === "too_long" ? "invalid_request" : "limit",
      message,
    );
  };

  /** Capacity is checked under the room lock before routing, so a rejected pin changes nothing. */
  const assertRoomPinFits = Effect.fn("RoomService.assertRoomPinFits")(function* (
    roomId: RoomId,
    text: string,
  ) {
    const pins = yield* provideSql(readRoomPins({ roomId })).pipe(
      Effect.mapError(toRoomError("read room pins")),
    );
    const rejection = checkRoomPinCapacity(pins, text);
    if (rejection !== null) return yield* pinFailure(rejection);
  });

  const appendNewRoomPin = Effect.fn("RoomService.appendNewRoomPin")(function* (input: {
    readonly roomId: RoomId;
    readonly text: string;
    readonly author: RoomMessageAuthor;
    readonly createdAt: string;
  }) {
    const appended = yield* provideSql(
      appendRoomPin({
        pinId: `pin:${yield* random.uuidV4()}`,
        roomId: input.roomId,
        text: input.text,
        author: input.author,
        createdAt: input.createdAt,
      }),
    ).pipe(Effect.mapError(toRoomError("pin a room note")));
    if (!appended.ok) return yield* pinFailure(appended.reason);
  });

  /**
   * Rooms a thread belongs to and the member and folder it is there for. Membership is any of a
   * member's folder threads; room_members.thread_id is only the current one.
   */
  const membershipsOfThread = (threadId: ThreadId) =>
    sql<{
      readonly room_id: string;
      readonly member_id: string;
      readonly project_id: string;
      readonly name: string;
    }>`
      SELECT t.room_id, t.member_id, t.project_id, r.name
      FROM room_member_threads t
      JOIN rooms r ON r.room_id = t.room_id
      WHERE t.thread_id = ${threadId}
      UNION
      SELECT m.room_id, m.member_id, r.project_id, r.name
      FROM room_members m
      JOIN rooms r ON r.room_id = m.room_id
      WHERE m.thread_id = ${threadId}
        AND NOT EXISTS (
          SELECT 1 FROM room_member_threads t
          WHERE t.room_id = m.room_id AND t.member_id = m.member_id AND t.thread_id = m.thread_id
        )
    `.pipe(Effect.mapError(toRoomError("read this thread's rooms")));

  const roomTool = Effect.fn("RoomService.roomTool")(function* (
    input: (RoomAskInput | RoomTellInput) & { readonly threadId: ThreadId },
    tool: "ask" | "tell",
  ) {
    const memberships = yield* membershipsOfThread(input.threadId);
    const wanted = input.room.trim().toLowerCase();
    const byId = memberships.find((membership) => membership.room_id === input.room);
    const byName = memberships.filter((membership) => membership.name.toLowerCase() === wanted);
    const membership = byId ?? (byName.length === 1 ? byName[0] : undefined);
    if (membership === undefined) {
      return yield* fail(
        byName.length > 1 ? "conflict" : "not_found",
        byName.length > 1
          ? "Two rooms have that name. Name the room by id."
          : "This thread is not a member of that room.",
      );
    }
    const roomId = RoomId.make(membership.room_id);
    return yield* lockRoom(
      roomId,
      Effect.gen(function* () {
        const loaded = yield* loadRoom(roomId);
        if (loaded.room.archivedAt !== null) return yield* archivedFailure;
        // Any of the member's folder threads speaks for it, not only its current one.
        const author = loaded.routeMembers.find(
          (member) => member.memberId === membership.member_id,
        );
        if (author === undefined) {
          return yield* fail("not_found", "This thread is not an active member of that room.");
        }
        // The host thread is the room's human voice: its deliveries carry no bot identity and the
        // timeline drops them, so letting the tool through would wake a bot invisibly.
        if (author.kind === "human") {
          return yield* fail(
            "invalid_request",
            "The room's host thread speaks through room messages, not room tools. Post in the room instead.",
          );
        }
        const target = memberByName(loaded.routeMembers, input.target);
        if (target === null || target.kind !== "bot") {
          return yield* fail("unknown_target", `No bot named ${input.target} is in this room.`);
        }
        const self = target.memberId === author.memberId;
        const selfRefusal = () =>
          fail("invalid_request", "A bot cannot ask or hand off to itself.");
        if (self && (tool === "ask" || input.folder === undefined)) return yield* selfRefusal();
        // The bot doing the work must be allowed in the folder; the asker needs no permission.
        const projectId =
          input.folder === undefined || target.botId === null
            ? undefined
            : yield* resolveFolder(loaded, yield* loadBot(target.botId), input.folder);
        const callerFolder = ProjectId.make(membership.project_id);
        // Telling yourself with another folder moves your work there; same folder is a self-loop.
        if (self && projectId === callerFolder) return yield* selfRefusal();
        const correctionKey = `${roomId}:${input.threadId}`;
        let handoff: RoomTellHandoff | undefined;
        if (tool === "tell") {
          const decoded = handoffDecode((input as RoomTellInput).handoff);
          if (Option.isNone(decoded)) {
            const corrections = countTellCorrection(correctionKey);
            return yield* fail(
              "invalid_request",
              `Correction ${corrections}: a handoff must include done, nextStep and at least one evidence pointer.`,
            );
          }
          handoff = decoded.value;
        }
        if (handoff !== undefined) {
          const memberThreads = new Set(loaded.members.flatMap(memberThreadIds));
          const outside = handoff.evidence.filter(
            (evidence) => evidence.kind === "message" && !memberThreads.has(evidence.threadId),
          );
          let problem: string | null =
            outside.length === 0
              ? null
              : "a handoff's evidence pointers must name messages in this room's member threads. Every other member can only read what the room timeline shows.";
          if (problem === null) {
            for (const evidence of handoff.evidence) {
              if (evidence.kind !== "file") continue;
              if (!(yield* commitExists(callerFolder, evidence.commit))) {
                problem = `commit ${evidence.commit} for ${evidence.path} does not exist in this project's repository. Commit the evidence before handing it off.`;
                break;
              }
            }
          }
          if (problem !== null) {
            const corrections = countTellCorrection(correctionKey);
            return yield* fail("invalid_request", `Correction ${corrections}: ${problem}`);
          }
          tellCorrections.delete(correctionKey);
        }
        const text = tool === "ask" ? (input as RoomAskInput).question : handoffText(handoff!);
        const createdAt = yield* nowIso;
        const tag = yield* envelopeTag;
        const envelope = roomEnvelopeText({
          tag,
          authorName: author.name,
          roomName: loaded.room.name,
          kind: tool,
          text,
        });
        const sourceKey = yield* random.uuidV4();
        const sourceMessageId = MessageId.make(`room:${sourceKey}`);
        const routed = applyBotDelivery(loaded.state, {
          tool,
          sourceKey,
          sourceMessageId,
          target,
          author: {
            kind: "bot",
            botId: author.botId ?? BotId.make(author.memberId),
            name: author.name,
          },
          authorMemberId: author.memberId,
          authorRuntimeMode: author.runtimeMode,
          text,
          envelopeText: envelope,
          ...(handoff === undefined ? {} : { handoff }),
          createdAt,
          epoch: loaded.state.epoch,
          projectId,
          allowSelf: self,
          ...(tool === "ask"
            ? {
                deadlineAt: isoAfter(
                  createdAt,
                  (input as RoomAskInput).deadlineMinutes === undefined
                    ? ROOM_ASK_DEFAULT_DEADLINE_MS
                    : (input as RoomAskInput).deadlineMinutes! * 60_000,
                ),
              }
            : {}),
        });
        if (routed.refusal === "paused") {
          return yield* fail("paused", "This room is paused. Reply in the room to continue.");
        }
        if (routed.refusal === "stale") {
          return yield* fail("stale", "The room moved on before this call arrived.");
        }
        if (routed.refusal === "limit") {
          // applyBotDelivery answered with a paused state; the refusal must persist it or the room
          // keeps reporting paused=false and the same limit rejects every retry. Pausing also
          // clears open work, so rebuild the stored summary that still lists it.
          yield* saveRouteState(routed.state, createdAt);
          yield* sql`
            UPDATE rooms SET paused = 1, epoch = ${routed.state.epoch}, updated_at = ${createdAt}
            WHERE room_id = ${roomId}
          `.pipe(Effect.mapError(toRoomError("pause a room")));
          const pausedPins = yield* provideSql(readRoomPins({ roomId })).pipe(
            Effect.mapError(toRoomError("read room pins")),
            Effect.orElseSucceed(() => []),
          );
          yield* refreshSummaryForRoom(
            { ...loaded, state: routed.state },
            pausedPins,
            deriveWorkLedger(routed.state),
            { force: true },
          ).pipe(Effect.ignore);
          return yield* fail("limit", "This room reached its handoff limit. Reply to continue.");
        }
        if (routed.refusal === "duplicate") {
          return yield* fail("conflict", "This delivery was already routed.");
        }
        if (routed.refusal === "busy") {
          return yield* fail(
            "limit",
            `${target.name} has too many messages waiting already. Continue without them, or ask someone else.`,
          );
        }
        if (routed.refusal !== null) {
          return yield* fail("invalid_request", "The room could not route this call.");
        }
        if (handoff?.pin !== undefined) {
          const pinned = routed.state.pending.find(
            (entry) =>
              entry.sourceKey === `${tool}:${sourceKey}` &&
              entry.targetMemberId === target.memberId,
          );
          if (pinned === undefined) {
            return yield* fail("internal", "The handoff pin could not be attached.");
          }
          // A proposal's pin waits for the human click; its capacity is still checked now.
          yield* assertRoomPinFits(roomId, handoff.pin);
          if (pinned.status === "pending") {
            yield* appendNewRoomPin({
              roomId,
              text: handoff.pin,
              author: pinned.author,
              createdAt,
            });
          }
        }
        yield* ensureSummaryBeforeDelivery({ ...loaded, state: routed.state });
        const drained = yield* drainRoom(
          { ...loaded, state: routed.state },
          createdAt,
          new Set([target.memberId]),
        );
        const entry = drained.pending.find(
          (candidate) =>
            candidate.targetMemberId === target.memberId &&
            candidate.sourceKey === `${tool}:${sourceKey}`,
        );
        return {
          roomId,
          status:
            entry === undefined ? "delivered" : entry.status === "proposal" ? "proposal" : "queued",
          handoffCount: drained.handoffCount,
          handoffLimit: drained.handoffLimit,
          paused: drained.paused,
        } satisfies RoomToolResult;
      }),
    );
  });

  const listBots = () =>
    lockBots(
      Effect.gen(function* () {
        yield* syncBotsFromDisk();
        const rows = yield* sql<BotRow>`${selectBots} ORDER BY b.name_key`.pipe(
          Effect.mapError(toRoomError("list bots")),
        );
        return { bots: rows.map(botOfRow) };
      }),
    );

  const createBot = (input: RoomCreateBotInput) =>
    lockBots(
      Effect.gen(function* () {
        yield* syncBotsFromDisk();
        const name = input.name.trim();
        if (!BOT_NAME.test(name)) {
          return yield* fail(
            "invalid_request",
            "Bot names use Unicode letters, numbers, underscores or dashes, up to 40 characters.",
          );
        }
        if (RESERVED_BOT_NAMES.has(name.toLowerCase())) {
          return yield* fail(
            "invalid_request",
            `@${name} addresses the whole room, so a bot cannot use that name.`,
          );
        }
        const existing = yield* sql<{ readonly bot_id: string }>`
          SELECT bot_id FROM bots WHERE name_key = ${name.toLowerCase()}
        `.pipe(Effect.mapError(toRoomError("check a bot name")));
        if (existing.length > 0) {
          return yield* fail("conflict", `A bot named ${name} already exists.`);
        }
        const now = yield* nowIso;
        const botId = BotId.make(`bot:${yield* random.uuidV4()}`);
        const admin = input.admin ?? false;
        yield* sql`
          INSERT INTO bots (
            bot_id, name, name_key, persona, default_model_json, runtime_mode_limit, admin, created_at, updated_at
          ) VALUES (
            ${botId}, ${name}, ${name.toLowerCase()}, ${input.persona},
            ${json(input.defaultModel)}, ${input.runtimeModeLimit}, ${admin ? 1 : 0}, ${now}, ${now}
          )
        `.pipe(Effect.mapError(toRoomError("create a bot")));
        if (botsRootDir !== null) {
          yield* createN9BotFilesOnDisk({
            botsRootDir,
            state: n9Files,
            botId,
            name,
            persona: input.persona,
            defaultModel: input.defaultModel,
          });
        }
        return withN9BotMetadata(
          {
            id: botId,
            name,
            persona: input.persona,
            defaultModel: input.defaultModel,
            runtimeModeLimit: input.runtimeModeLimit,
            admin,
            paused: false,
            toolOverrides: {},
            createdAt: now,
            updatedAt: now,
          } satisfies RoomBot,
          n9Files,
        );
      }),
    );

  /**
   * Revoking admin would strand work queued for this bot in folders outside a room's folders, so
   * it is refused like removing a folder with work queued there. Older epochs never deliver.
   */
  const assertNoWorkOutsideRoomFolders = Effect.fn("RoomService.assertNoWorkOutsideRoomFolders")(
    function* (bot: RoomBot) {
      const memberships = yield* sql<{ readonly room_id: string; readonly member_id: string }>`
        SELECT room_id, member_id FROM room_members WHERE bot_id = ${bot.id}
      `.pipe(Effect.mapError(toRoomError("read a bot's rooms")));
      for (const membership of memberships) {
        const roomRow = yield* readRoomRow(membership.room_id);
        const routeRow = yield* readRouteRow(membership.room_id);
        if (roomRow === undefined || routeRow === undefined) continue;
        const room = roomOfRow(roomRow);
        const state = routeStateOfRow(routeRow);
        const stranded = state.pending.some(
          (entry) =>
            entry.epoch === state.epoch &&
            entry.targetMemberId === membership.member_id &&
            entry.projectId !== undefined &&
            !botMayUseFolder({ admin: false }, room, entry.projectId),
        );
        if (stranded) {
          return yield* fail(
            "conflict",
            `${bot.name} still has work queued outside ${room.name}'s folders. Stop the room or wait for it to finish first.`,
          );
        }
      }
    },
  );

  /**
   * Brings member threads down to their bot's limit: all of one bot's, or one thread. The
   * orchestrator refuses while the change would end a running turn, so this also runs when a turn
   * starts or ends and when someone raises a thread. Until it lands `layerWithinBotLimit` holds
   * every new turn to the limit.
   */
  const lowerThreadModes = Effect.fn("RoomService.lowerThreadModes")(function* (
    target: { readonly botId: BotId } | { readonly threadId: ThreadId },
  ) {
    // The bot's own threads now; a fork or delegated child once it runs or changes its mode.
    const rows = yield* (
      "botId" in target
        ? sql<{ readonly bot_id: string; readonly thread_id: string }>`
            SELECT bot_id, thread_id FROM room_members WHERE bot_id = ${target.botId}
            UNION
            SELECT m.bot_id, t.thread_id FROM room_member_threads t
            JOIN room_members m ON m.room_id = t.room_id AND m.member_id = t.member_id
            WHERE m.bot_id = ${target.botId}
          `
        : sql<{ readonly bot_id: string; readonly thread_id: string }>`
            SELECT bot_id, ${target.threadId} AS thread_id
            FROM (${botIdsAboveThread(sql, target.threadId)})
          `
    ).pipe(Effect.mapError(toRoomError("read bot threads")));
    for (const row of rows) {
      const botId = BotId.make(row.bot_id);
      const threadId = ThreadId.make(row.thread_id);
      yield* lockBotRuns(
        botId,
        Effect.flatMap(loadBot(botId), (bot) => lowerThreadMode(threadId, bot)),
      ).pipe(
        Effect.catch((error) =>
          Effect.logInfo("A bot's thread keeps its mode for now", {
            threadId,
            message: error.message,
          }),
        ),
      );
    }
  });

  const updateBot = (input: RoomUpdateBotInput) =>
    saveBot(input).pipe(
      Effect.tap((bot) =>
        input.runtimeModeLimit === undefined ? Effect.void : lowerThreadModes({ botId: bot.id }),
      ),
    );

  const saveBot = (input: RoomUpdateBotInput) =>
    lockBots(
      Effect.gen(function* () {
        yield* syncBotsFromDisk();
        const current = yield* loadBot(input.botId);
        const name = input.name === undefined ? current.name : input.name.trim();
        if (!BOT_NAME.test(name)) {
          return yield* fail(
            "invalid_request",
            "Bot names use Unicode letters, numbers, underscores or dashes, up to 40 characters.",
          );
        }
        if (RESERVED_BOT_NAMES.has(name.toLowerCase())) {
          return yield* fail(
            "invalid_request",
            `@${name} addresses the whole room, so a bot cannot use that name.`,
          );
        }
        if (name.toLowerCase() !== current.name.toLowerCase()) {
          const taken = yield* sql<{ readonly bot_id: string }>`
            SELECT bot_id FROM bots WHERE name_key = ${name.toLowerCase()} AND bot_id <> ${input.botId}
          `.pipe(Effect.mapError(toRoomError("check a bot name")));
          if (taken.length > 0) {
            return yield* fail("conflict", `A bot named ${name} already exists.`);
          }
        }
        const now = yield* nowIso;
        const persona = input.persona ?? current.persona;
        const defaultModel = input.defaultModel ?? current.defaultModel;
        const runtimeModeLimit = input.runtimeModeLimit ?? current.runtimeModeLimit;
        const admin = input.admin ?? current.admin;
        if (current.admin && !admin) yield* assertNoWorkOutsideRoomFolders(current);
        yield* lockBotRuns(
          input.botId,
          sql`
          UPDATE bots SET
            name = ${name},
            name_key = ${name.toLowerCase()},
            persona = ${persona},
            default_model_json = ${json(defaultModel)},
            runtime_mode_limit = ${runtimeModeLimit},
            admin = ${admin ? 1 : 0},
            updated_at = ${now}
          WHERE bot_id = ${input.botId}
        `,
        ).pipe(Effect.mapError(toRoomError("update a bot")));
        if (botsRootDir !== null) {
          const metadata = n9Files.metadata.get(input.botId);
          if (metadata !== undefined) {
            yield* updateN9BotFilesOnDisk({
              botsRootDir,
              state: n9Files,
              sourceDir: metadata.sourceDir,
              botId: input.botId,
              name,
              persona,
              nameChanged: name !== current.name,
              personaChanged: input.persona !== undefined && persona !== current.persona,
              ...(metadata.agentHint === undefined ? {} : { agentHint: metadata.agentHint }),
              ...(metadata.avatar === undefined ? {} : { avatar: metadata.avatar }),
            });
          }
        }
        return withN9BotMetadata(
          {
            ...current,
            name,
            persona,
            defaultModel,
            runtimeModeLimit,
            admin,
            updatedAt: now,
          } satisfies RoomBot,
          n9Files,
        );
      }),
    );

  const roomsOfBot = (botId: BotId) =>
    sql<{ readonly room_id: string }>`
      SELECT m.room_id FROM room_members m
      JOIN rooms r ON r.room_id = m.room_id
      WHERE m.bot_id = ${botId} AND r.archived_at IS NULL
      ORDER BY m.room_id
    `.pipe(Effect.mapError(toRoomError("read a bot's rooms")));

  /** Resuming delivers what waited, in order; a run already going when it pauses finishes. */
  const setBotPaused = Effect.fn("RoomService.setBotPaused")(function* (input: {
    readonly botId: BotId;
    readonly paused: boolean;
  }) {
    const bot = yield* lockBotRuns(
      input.botId,
      Effect.gen(function* () {
        yield* loadBot(input.botId);
        yield* provideSql(saveBotPaused(input.botId, input.paused)).pipe(
          Effect.mapError(toRoomError("pause or resume a bot")),
        );
        return yield* loadBot(input.botId);
      }),
    );
    if (input.paused) return bot;
    for (const row of yield* roomsOfBot(input.botId)) {
      const roomId = RoomId.make(row.room_id);
      yield* lockRoom(
        roomId,
        Effect.gen(function* () {
          yield* drainRoom(yield* loadRoom(roomId), yield* nowIso);
        }),
      ).pipe(logUnlessInterrupted("Room could not deliver to a resumed bot", { roomId }));
    }
    return bot;
  });

  /** Member threads take the change over right before their next run. */
  const setBotToolOverrides = Effect.fn("RoomService.setBotToolOverrides")(function* (input: {
    readonly botId: BotId;
    readonly toolOverrides: ThreadToolOverrides;
  }) {
    return yield* lockBotRuns(
      input.botId,
      Effect.gen(function* () {
        yield* loadBot(input.botId);
        yield* provideSql(saveBotToolOverrides(input.botId, input.toolOverrides)).pipe(
          Effect.mapError(toRoomError("save a bot's switches")),
        );
        return yield* loadBot(input.botId);
      }),
    );
  });

  const startInMemberThread = Effect.fn("RoomService.startInMemberThread")(function* <
    A,
    E,
    R,
  >(input: {
    readonly threadId: ThreadId;
    readonly joinRunning?: boolean;
    readonly send: Effect.Effect<A, E, R>;
  }): Effect.fn.Return<A, E | RoomError, R> {
    const owners = yield* sql<{ readonly bot_id: string }>`
        SELECT DISTINCT m.bot_id FROM room_members m
        LEFT JOIN room_member_threads t ON t.room_id = m.room_id AND t.member_id = m.member_id
        WHERE m.bot_id IS NOT NULL AND (m.thread_id = ${input.threadId} OR t.thread_id = ${input.threadId})
        ORDER BY m.bot_id
      `.pipe(Effect.mapError(toRoomError("read a thread's bot")));
    if (owners.length === 0) return yield* input.send;
    const botIds = owners.map((row) => BotId.make(row.bot_id));
    const start = Effect.gen(function* () {
      const bots = yield* Effect.forEach(botIds, loadBot);
      const paused = bots.find((bot) => bot.paused);
      if (paused !== undefined) return yield* fail("paused", botPausedSkipReason([paused.name]));
      if (input.joinRunning === true) return yield* input.send;
      if (!(yield* threadsReady([input.threadId], input.threadId))) {
        return yield* fail("conflict", `${bots[0]!.name} is busy. Try again when it is idle.`);
      }
      for (const bot of bots) yield* alignMemberThread(input.threadId, bot);
      return yield* input.send;
    });
    // Always in id order, so two starts sharing bots cannot wait on each other.
    return yield* botIds.reduceRight<Effect.Effect<A, E | RoomError, R>>(
      (inner, botId) => lockBotRuns(botId, inner),
      start,
    );
  });

  const pausedRecipientsReason = Effect.fn("RoomService.pausedRecipientsReason")(function* (input: {
    readonly roomId: RoomId;
    readonly text: string;
  }) {
    const { room, routeMembers } = yield* loadRoom(input.roomId);
    const mentions = parseRoomMentions(
      input.text,
      routeMembers.filter((member) => member.kind === "bot"),
    );
    const recipients = new Set(humanRecipients(room.replyPolicy, mentions, routeMembers));
    const names: Array<string> = [];
    for (const member of routeMembers) {
      if (member.botId === null || !recipients.has(member.memberId)) continue;
      if (!(yield* loadBot(member.botId)).paused) return null;
      names.push(member.name);
    }
    return names.length === 0 ? null : botPausedSkipReason(names);
  });

  const insertMemberThread = (row: {
    readonly roomId: string;
    readonly memberId: string;
    readonly projectId: string;
    readonly threadId: string;
    readonly createdAt: string;
  }) =>
    sql`
      INSERT INTO room_member_threads (room_id, member_id, project_id, thread_id, created_at)
      VALUES (${row.roomId}, ${row.memberId}, ${row.projectId}, ${row.threadId}, ${row.createdAt})
    `.pipe(Effect.mapError(toRoomError("record a member thread")));

  const projectExists = (projectId: ProjectId) =>
    sql<{ readonly project_id: string }>`
      SELECT project_id FROM projection_projects
      WHERE project_id = ${projectId} AND deleted_at IS NULL
      LIMIT 1
    `.pipe(
      Effect.mapError(toRoomError("read a project")),
      Effect.map((rows) => rows.length > 0),
    );

  const writeFolders = (roomId: RoomId, folders: ReadonlyArray<ProjectId>, now: string) =>
    sql`
      UPDATE rooms SET folders_json = ${json(folders)}, updated_at = ${now} WHERE room_id = ${roomId}
    `.pipe(Effect.mapError(toRoomError("update a room's folders")));

  const addFolder = (input: RoomFolderInput) =>
    lockRoom(
      input.roomId,
      Effect.gen(function* () {
        const loaded = yield* loadRoom(input.roomId);
        if (loaded.room.archivedAt !== null) return yield* archivedFailure;
        if (loaded.room.folders.includes(input.projectId)) return summaryOf(loaded);
        if (!(yield* projectExists(input.projectId))) {
          return yield* fail("not_found", "That project folder was not found.");
        }
        yield* writeFolders(input.roomId, [...loaded.room.folders, input.projectId], yield* nowIso);
        return yield* getRoom(input.roomId);
      }),
    );

  const removeFolder = (input: RoomFolderInput) =>
    lockRoom(
      input.roomId,
      Effect.gen(function* () {
        const loaded = yield* loadRoom(input.roomId);
        if (input.projectId === loaded.room.projectId) {
          return yield* fail("invalid_request", "A room's home folder cannot be removed.");
        }
        if (!loaded.room.folders.includes(input.projectId)) return summaryOf(loaded);
        // Stopping bumps the epoch, so only current-epoch entries can still be delivered there.
        const queuedThere = loaded.state.pending.some(
          (entry) => entry.projectId === input.projectId && entry.epoch === loaded.state.epoch,
        );
        if (queuedThere) {
          return yield* fail(
            "conflict",
            "Work is still queued for that folder. Stop the room or wait for it to finish first.",
          );
        }
        yield* writeFolders(
          input.roomId,
          loaded.room.folders.filter((folder) => folder !== input.projectId),
          yield* nowIso,
        );
        // A non-admin bot working in the removed folder goes back home. Its threads there stay
        // listed, so history remains and re-adding the folder reuses them.
        for (const member of loaded.members) {
          if (member.botId === null) continue;
          if (currentFolderOf(loaded.room, member) !== input.projectId) continue;
          const bot = yield* loadBot(member.botId).pipe(Effect.option);
          if (Option.isSome(bot) && bot.value.admin) continue;
          const home = member.threads.find((thread) => thread.projectId === loaded.room.projectId);
          if (home === undefined) continue;
          yield* sql`
            UPDATE room_members SET thread_id = ${home.threadId}
            WHERE room_id = ${input.roomId} AND member_id = ${member.memberId}
          `.pipe(Effect.mapError(toRoomError("move a member back to its home folder")));
        }
        return yield* getRoom(input.roomId);
      }),
    );

  const readAllBots = sql<BotRow>`${selectBots} ORDER BY b.name_key`.pipe(
    Effect.mapError(toRoomError("list bots")),
    Effect.map((rows) => rows.map(botOfRow)),
  );

  /**
   * Speaks to bots from an ordinary thread: the thread hosts a room (created on first use), every
   * @mentioned bot joins it, then the text is posted. The command id keeps retries to one post.
   */
  const summon = Effect.fn("RoomService.summon")(function* (input: RoomSummonInput) {
    return yield* locks.withLock(
      `summon:${input.threadId}`,
      Effect.gen(function* () {
        const shell = yield* threadShell(input.threadId);
        if (shell === null || shell.deletedAt !== null) {
          return yield* fail("not_found", "That thread was not found.");
        }
        const botThreads = yield* sql<{ readonly room_id: string }>`
          SELECT t.room_id FROM room_member_threads t
          JOIN room_members m ON m.room_id = t.room_id AND m.member_id = t.member_id
          WHERE t.thread_id = ${input.threadId} AND m.kind = 'bot'
          LIMIT 1
        `.pipe(Effect.mapError(toRoomError("check the thread's rooms")));
        if (botThreads.length > 0) {
          return yield* fail("invalid_request", "Summon bots from your own thread, not a bot's.");
        }
        const bots = yield* lockBots(Effect.andThen(syncBotsFromDisk(), readAllBots));
        const mentioned = new Set(parseRoomMentions(input.text, bots).names);
        const summoned = bots.filter((bot) =>
          mentioned.has(bot.name.normalize("NFC").toLowerCase()),
        );
        const [hosted] = yield* sql<{ readonly room_id: string }>`
          SELECT room_id FROM rooms WHERE host_thread_id = ${input.threadId}
          ORDER BY created_at DESC, room_id DESC
          LIMIT 1
        `.pipe(Effect.mapError(toRoomError("find the thread's room")));
        let existing = hosted === undefined ? null : yield* loadRoom(RoomId.make(hosted.room_id));
        // Addressing a bot in the thread asks for the room back: restore and resume it.
        if (existing !== null && existing.room.archivedAt !== null) {
          yield* unarchive(existing.room.id);
          yield* resume(existing.room.id);
          existing = yield* loadRoom(existing.room.id);
        }
        if (
          summoned.length === 0 &&
          (existing === null || !existing.members.some((member) => member.kind === "bot"))
        ) {
          return yield* fail("invalid_request", "Name a bot with @ to summon it.");
        }
        const room =
          existing?.room ??
          (yield* createRoom({
            name: shell.title.trim().length > 0 ? shell.title : "Room",
            projectId: shell.projectId,
            hostThreadId: input.threadId,
            replyPolicy: "mentions",
            handoffLimit: ROOM_DEFAULT_HANDOFF_LIMIT,
          })).room;
        const memberIds = new Set(existing?.members.map((member) => member.memberId) ?? []);
        for (const bot of summoned) {
          if (memberIds.has(RoomMemberId.make(`bot:${bot.id}`))) continue;
          yield* addMember({ roomId: room.id, botId: bot.id });
        }
        const post = yield* postHumanMessage({
          roomId: room.id,
          text: input.text,
          ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
        });
        return { room: yield* getRoom(room.id), post } satisfies RoomSummonResult;
      }),
    );
  });

  /** Model and mode a new thread in this project gets when nobody chose them. */
  const newThreadDefaults = Effect.fn("RoomService.newThreadDefaults")(function* (
    projectId: ProjectId,
  ) {
    const [project] = yield* sql<{ readonly default_model_selection_json: string | null }>`
      SELECT default_model_selection_json FROM projection_projects
      WHERE project_id = ${projectId} AND deleted_at IS NULL
      LIMIT 1
    `.pipe(Effect.mapError(toRoomError("read a project")));
    if (project === undefined)
      return yield* fail("not_found", "That project folder was not found.");
    const legacyModel =
      project.default_model_selection_json === null
        ? null
        : Option.getOrNull(modelSelectionDecode(parseJson(project.default_model_selection_json)));
    const current = yield* serverSettings.getSettings.pipe(
      Effect.mapError(toRoomError("read settings")),
    );
    const resolved = resolveProjectSettings(current, projectId, {
      defaultModelSelection: legacyModel,
    }).settings;
    const providers = yield* providerRegistry.getProviders;
    const modelSelection = resolveNewThreadModelSelection({
      defaultSelection:
        resolved.defaultModelSelection ??
        resolveProjectDefaultProviderModelSelection(providers, current, projectId),
      fallbackSelection: resolved.fallbackModelSelection,
      providers,
      settings: resolved,
      projectId,
      now: DateTime.toEpochMillis(yield* DateTime.now),
    }).selection;
    return { modelSelection, runtimeMode: resolved.defaultRuntimeMode };
  });

  /** A standalone room's host thread: the room speaks through it like any thread-hosted room. */
  const createHostThread = Effect.fn("RoomService.createHostThread")(function* (
    projectId: ProjectId,
    name: string,
  ) {
    const defaults = yield* newThreadDefaults(projectId);
    if (defaults.modelSelection === null) {
      return yield* fail(
        "invalid_request",
        "No agent on this machine can run yet. Add or sign in to one in Settings > Providers, then try again.",
      );
    }
    const threadId = ThreadId.make(`thread:${yield* random.uuidV4()}`);
    yield* threads
      .dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "server",
        commandId: CommandId.make(`room-host:${yield* random.uuidV4()}`),
        threadId,
        projectId,
        title: name,
        titleRenamed: true,
        modelSelection: defaults.modelSelection,
        runtimeMode: defaults.runtimeMode,
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      })
      .pipe(Effect.mapError(toRoomError("create the room's host thread")));
    return threadId;
  });

  const createRoom = Effect.fn("RoomService.createRoom")(function* (
    input: RoomCreateInput,
    fixedId?: RoomId,
  ) {
    const name = input.name.trim();
    if (name.length === 0) return yield* fail("invalid_request", "A room needs a name.");
    for (const folder of input.folders ?? []) {
      if (folder !== input.projectId && !(yield* projectExists(folder))) {
        return yield* fail("not_found", `The project folder ${folder} was not found.`);
      }
    }
    let hostThreadId: ThreadId;
    let createdHostThreadId: ThreadId | null = null;
    let hostTitle: string;
    if (input.hostThreadId === undefined) {
      hostThreadId = yield* createHostThread(input.projectId, name);
      createdHostThreadId = hostThreadId;
      hostTitle = "You";
    } else {
      hostThreadId = input.hostThreadId;
      const hostShell = yield* threadShell(hostThreadId);
      if (hostShell === null || hostShell.projectId !== input.projectId) {
        return yield* fail("not_found", "The room's host thread was not found in that project.");
      }
      if (hostShell.deletedAt !== null) {
        return yield* fail("invalid_request", "The room's host thread is deleted.");
      }
      hostTitle = hostShell.title;
    }
    const now = yield* nowIso;
    const roomId = fixedId ?? RoomId.make(`room:${yield* random.uuidV4()}`);
    const memberId = RoomMemberId.make(`human:${hostThreadId}`);
    const state = emptyRoomRouteState(roomId, input.handoffLimit);
    const folders = [...new Set([input.projectId, ...(input.folders ?? [])])];
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
              INSERT INTO rooms (
                room_id, name, project_id, folders_json, host_thread_id, reply_policy, handoff_limit, epoch, paused, created_at, updated_at
              ) VALUES (
                ${roomId}, ${name}, ${input.projectId}, ${json(folders)}, ${hostThreadId}, ${input.replyPolicy},
                ${input.handoffLimit}, 0, 0, ${now}, ${now}
              )
            `.pipe(Effect.mapError(toRoomError("create a room")));
          yield* sql`
              INSERT INTO room_members (room_id, member_id, kind, bot_id, thread_id, name, joined_at)
              VALUES (
                ${roomId}, ${memberId}, 'human', NULL, ${hostThreadId},
                ${input.hostName ?? hostTitle}, ${now}
              )
            `.pipe(Effect.mapError(toRoomError("add the room's host")));
          yield* insertMemberThread({
            roomId,
            memberId,
            projectId: input.projectId,
            threadId: hostThreadId,
            createdAt: now,
          });
          yield* insertRouteState(state, now);
        }),
      )
      .pipe(
        Effect.mapError(toRoomError("create a room")),
        Effect.tapError(() =>
          createdHostThreadId === null
            ? Effect.void
            : Effect.gen(function* () {
                yield* threads
                  .dispatch({
                    type: "thread.delete",
                    commandId: CommandId.make(`room-host-cleanup:${yield* random.uuidV4()}`),
                    threadId: createdHostThreadId,
                  })
                  .pipe(Effect.catchCause(() => Effect.void));
              }),
        ),
      );
    return yield* getRoom(roomId);
  });

  /** A direct chat from before they had a fixed id: this bot alone, in this folder alone. */
  const findEarlierDirectChat = Effect.fn("RoomService.findEarlierDirectChat")(function* (
    projectId: ProjectId,
    bot: RoomBot,
  ) {
    const rows = yield* sql<RoomRow>`
      SELECT r.* FROM rooms r
      WHERE r.project_id = ${projectId} AND r.reply_policy = 'all' AND r.name = ${bot.name}
        AND 1 = (SELECT COUNT(*) FROM room_members m WHERE m.room_id = r.room_id AND m.kind = 'bot')
        AND EXISTS (SELECT 1 FROM room_members m WHERE m.room_id = r.room_id AND m.bot_id = ${bot.id})
      ORDER BY r.archived_at IS NOT NULL, r.created_at, r.room_id
    `.pipe(Effect.mapError(toRoomError("find a direct chat")));
    return rows.map(roomOfRow).find((room) => roomFolderIds(room).length === 1)?.id ?? null;
  });

  const openDirectChat = Effect.fn("RoomService.openDirectChat")(function* (
    input: RoomOpenDirectChatInput,
  ) {
    const fixedId = directRoomId(input.projectId, input.botId);
    return yield* locks.withLock(
      `direct:${fixedId}`,
      Effect.gen(function* () {
        const bot = yield* loadBot(input.botId);
        const existingId =
          (yield* readRoomRow(fixedId)) === undefined
            ? yield* findEarlierDirectChat(input.projectId, bot)
            : fixedId;
        if (existingId === null) {
          const { room } = yield* createRoom(
            {
              name: bot.name,
              projectId: input.projectId,
              replyPolicy: "all",
              handoffLimit: ROOM_DEFAULT_HANDOFF_LIMIT,
            },
            fixedId,
          );
          return yield* addMember({ roomId: fixedId, botId: bot.id }).pipe(
            Effect.onError(() =>
              Effect.gen(function* () {
                yield* deleteRoom(fixedId);
                yield* threads.dispatch({
                  type: "thread.delete",
                  commandId: CommandId.make(`room-host-cleanup:${yield* random.uuidV4()}`),
                  threadId: room.hostThreadId,
                });
              }).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Could not clean up a direct chat", { roomId: fixedId, cause }),
                ),
              ),
            ),
          );
        }
        // Asking for the chat asks for it back, as summoning a bot from the host thread does.
        if ((yield* loadRoom(existingId)).room.archivedAt !== null) {
          yield* unarchive(existingId);
          yield* resume(existingId);
        }
        const hasBot = Effect.map(loadRoom(existingId), ({ members }) =>
          members.some((member) => member.botId === bot.id),
        );
        if (!(yield* hasBot)) {
          yield* addMember({ roomId: existingId, botId: bot.id }).pipe(
            // Someone else may have added it back meanwhile.
            Effect.catchTags({
              RoomError: (error) =>
                Effect.flatMap(hasBot, (added) => (added ? Effect.void : Effect.fail(error))),
            }),
          );
        }
        return yield* getRoom(existingId);
      }),
    );
  });

  const listRooms = Effect.fn("RoomService.listRooms")(function* () {
    const roomRows = yield* sql<RoomListRow>`
        SELECT
          rooms.*,
          room_route_state.room_id AS route_room_id,
          room_route_state.epoch AS route_epoch,
          room_route_state.last_sequence AS route_last_sequence,
          room_route_state.human_utterance_count AS route_human_utterance_count,
          room_route_state.handoff_count AS route_handoff_count,
          room_route_state.handoff_limit AS route_handoff_limit,
          room_route_state.paused AS route_paused,
          room_route_state.stop_reason AS route_stop_reason,
          room_route_state.watermarks_json AS route_watermarks_json,
          room_route_state.pending_json AS route_pending_json,
          room_route_state.open_asks_json AS route_open_asks_json,
          room_route_state.open_tells_json AS route_open_tells_json,
          room_route_state.human_utterances_json AS route_human_utterances_json,
          room_route_state.delivered_json AS route_delivered_json,
          room_route_state.command_receipts_json AS route_command_receipts_json,
          room_route_state.updated_at AS route_updated_at
        FROM rooms
        LEFT JOIN room_route_state ON room_route_state.room_id = rooms.room_id
        ORDER BY rooms.created_at DESC
      `.pipe(Effect.mapError(toRoomError("list rooms")));
    if (roomRows.length === 0) return [];
    const roomIds = roomRows.map((row) => row.room_id);
    const memberRows = yield* sql<MemberRow>`
        SELECT m.*, b.name AS bot_name, NULL AS thread_runtime_mode,
             (
               SELECT json_group_array(json_object('projectId', t.project_id, 'threadId', t.thread_id))
               FROM room_member_threads t
               WHERE t.room_id = m.room_id AND t.member_id = m.member_id
             ) AS threads_json
        FROM room_members m
        LEFT JOIN bots b ON b.bot_id = m.bot_id
        WHERE m.room_id IN ${sql.in(roomIds)}
        ORDER BY m.joined_at ASC, m.member_id ASC
      `.pipe(Effect.mapError(toRoomError("list room members")));
    const membersByRoom = new Map<string, Array<RoomMember>>();
    for (const row of memberRows) {
      const member = memberOfRow(row);
      const existing = membersByRoom.get(row.room_id);
      if (existing === undefined) membersByRoom.set(row.room_id, [member]);
      else existing.push(member);
    }
    return roomRows.map((row) => {
      const room = roomOfRow(row);
      const routeRow = routeRowOfListRow(row);
      const state =
        routeRow === undefined
          ? emptyRoomRouteState(room.id, room.handoffLimit)
          : routeStateOfRow(routeRow);
      return summaryOf({
        room,
        members: membersByRoom.get(row.room_id) ?? [],
        routeMembers: [],
        state,
      });
    });
  });

  const getRoom = (roomId: RoomId) => loadRoom(roomId).pipe(Effect.map(summaryOf));

  const addMember = (input: RoomAddMemberInput) =>
    lockRoom(
      input.roomId,
      Effect.gen(function* () {
        const loaded = yield* loadRoom(input.roomId);
        if (loaded.room.archivedAt !== null) return yield* archivedFailure;
        const bot = yield* loadBot(input.botId);
        const memberId = RoomMemberId.make(`bot:${bot.id}`);
        if (loaded.members.some((member) => member.memberId === memberId)) {
          return yield* fail("conflict", `${bot.name} is already in this room.`);
        }
        const requestedThreadId = input.threadId;
        if (
          requestedThreadId !== undefined &&
          loaded.members.some((member) => memberThreadIds(member).includes(requestedThreadId))
        ) {
          return yield* fail("conflict", "That thread already belongs to another member.");
        }
        const now = yield* nowIso;
        let threadId: ThreadId;
        let createdThreadId: ThreadId | null = null;
        if (input.threadId === undefined) {
          const host = loaded.members.find((member) => member.kind === "human");
          if (host === undefined) {
            return yield* fail("not_found", "The room's host thread was not found.");
          }
          const hostShell = yield* threadShell(host.threadId);
          if (hostShell === null) {
            return yield* fail("not_found", "The room's host thread was not found.");
          }
          const runtimeMode = isRuntimeModeAbove(bot.runtimeModeLimit, hostShell.runtimeMode)
            ? hostShell.runtimeMode
            : bot.runtimeModeLimit;
          const modelSelection = input.modelSelection ?? bot.defaultModel;
          const newThreadId = ThreadId.make(`thread:${yield* random.uuidV4()}`);
          const commandId = CommandId.make(`room-member:${yield* random.uuidV4()}`);
          yield* threads
            .dispatch({
              type: "thread.create",
              createdBy: "user",
              creationSource: "server",
              commandId,
              threadId: newThreadId,
              projectId: loaded.room.projectId,
              title: `${bot.name} · ${loaded.room.name}`,
              titleRenamed: true,
              modelSelection,
              runtimeMode,
              interactionMode: "default",
              branch: hostShell.branch ?? null,
              worktreePath: hostShell.worktreePath ?? null,
            })
            .pipe(Effect.mapError(toRoomError("create a member thread")));
          threadId = newThreadId;
          createdThreadId = newThreadId;
        } else {
          const shell = yield* threadShell(input.threadId);
          if (shell === null || shell.projectId !== loaded.room.projectId) {
            return yield* fail(
              "not_found",
              "A bot member's thread must live in the room's project.",
            );
          }
          if (shell.deletedAt !== null) {
            return yield* fail("invalid_request", "That member thread is deleted.");
          }
          const host = loaded.members.find((member) => member.kind === "human");
          const hostShell = host === undefined ? null : yield* threadShell(host.threadId);
          if (hostShell !== null && isRuntimeModeAbove(shell.runtimeMode, hostShell.runtimeMode)) {
            return yield* fail(
              "mode_ceiling",
              "The member thread runs in a broader mode than the room's host thread. Lower its mode first.",
            );
          }
          threadId = input.threadId;
        }
        yield* sql`
          INSERT INTO room_members (room_id, member_id, kind, bot_id, thread_id, name, joined_at)
          VALUES (${input.roomId}, ${memberId}, 'bot', ${bot.id}, ${threadId}, ${bot.name}, ${now})
        `.pipe(
          Effect.andThen(
            insertMemberThread({
              roomId: input.roomId,
              memberId,
              projectId: loaded.room.projectId,
              threadId,
              createdAt: now,
            }),
          ),
          Effect.mapError(toRoomError("add a room member")),
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              if (createdThreadId !== null) {
                yield* threads
                  .dispatch({
                    type: "thread.delete",
                    commandId: CommandId.make(`room-member-cleanup:${yield* random.uuidV4()}`),
                    threadId: createdThreadId,
                  })
                  .pipe(Effect.catchCause(() => Effect.void));
              }
              return yield* Effect.failCause(cause);
            }),
          ),
        );
        return yield* getRoom(input.roomId);
      }),
    );

  const removeMember = (input: import("@n9tools/contracts").RoomRemoveMemberInput) =>
    lockRoom(
      input.roomId,
      Effect.gen(function* () {
        const loaded = yield* loadRoom(input.roomId);
        const member = loaded.members.find((candidate) => candidate.memberId === input.memberId);
        if (member === undefined) {
          return yield* fail("not_found", "That member is not in this room.");
        }
        if (member.kind === "human") {
          return yield* fail("invalid_request", "The room's host cannot be removed.");
        }
        const now = yield* nowIso;
        const memberThreadIds = [
          ...new Set([member.threadId, ...member.threads.map((thread) => thread.threadId)]),
        ];
        yield* sql`
          DELETE FROM room_members WHERE room_id = ${input.roomId} AND member_id = ${input.memberId}
        `.pipe(Effect.mapError(toRoomError("remove a room member")));
        yield* sql`
          DELETE FROM room_member_threads
          WHERE room_id = ${input.roomId} AND member_id = ${input.memberId}
        `.pipe(Effect.mapError(toRoomError("remove a room member's threads")));
        // The timeline index is derived; drop this thread's rows so a removed member cannot keep
        // appearing in reads or keep answering through a stale run owner.
        yield* sql`
          DELETE FROM room_timeline_messages
          WHERE room_id = ${input.roomId} AND thread_id IN ${sql.in(memberThreadIds)}
        `.pipe(Effect.mapError(toRoomError("remove a room member's timeline rows")));
        yield* sql`
          DELETE FROM room_timeline_run_owners
          WHERE room_id = ${input.roomId} AND thread_id IN ${sql.in(memberThreadIds)}
        `.pipe(Effect.mapError(toRoomError("remove a room member's run owners")));
        const removedBotId = member.botId;
        const nextState: RoomRouteState = {
          ...loaded.state,
          // Drop the member's outgoing proposals too: a removed member cannot keep waiting on a
          // human click, and accepting one would wake the target on a non-member's behalf.
          pending: loaded.state.pending.filter(
            (entry) =>
              entry.targetMemberId !== input.memberId &&
              entry.senderMemberId !== input.memberId &&
              !(
                removedBotId !== null &&
                entry.author.kind === "bot" &&
                entry.author.botId === removedBotId
              ),
          ),
          openAsks: loaded.state.openAsks.filter(
            (ask) => ask.askerMemberId !== input.memberId && ask.targetMemberId !== input.memberId,
          ),
          openTells: loaded.state.openTells.filter(
            (tell) =>
              tell.senderMemberId !== input.memberId && tell.targetMemberId !== input.memberId,
          ),
        };
        // Whoever still waits for this member's answer is told that none will come.
        let settled = nextState;
        for (const ask of loaded.state.openAsks) {
          if (ask.targetMemberId !== input.memberId || ask.askerMemberId === input.memberId) {
            continue;
          }
          settled = applyAskExpiry(
            { ...settled, openAsks: [...settled.openAsks, ask] },
            {
              askId: ask.askId,
              askerPresent: loaded.routeMembers.some(
                (candidate) => candidate.memberId === ask.askerMemberId,
              ),
              author: { kind: "human", name: member.name },
              text: `[Room ${loaded.room.name}] ${member.name} left the room before answering your question. Continue without it, or ask someone else.`,
              createdAt: now,
            },
          ).state;
        }
        yield* saveRouteState(settled, now);
        // The member's thread left the timeline; rebuild so stored pointers and counts cannot
        // outlive it (I40/I41).
        const after = yield* loadRoom(input.roomId);
        const pins = yield* provideSql(readRoomPins({ roomId: input.roomId })).pipe(
          Effect.mapError(toRoomError("read room pins")),
          Effect.orElseSucceed(() => []),
        );
        yield* refreshSummaryForRoom(after, pins, deriveWorkLedger(after.state), {
          force: true,
        }).pipe(Effect.ignore);
        yield* drainRoom(after, now);
        return yield* getRoom(input.roomId);
      }),
    );

  const postHumanMessage = (input: RoomPostMessageInput) =>
    lockRoom(
      input.roomId,
      Effect.gen(function* () {
        const loaded = yield* loadRoom(input.roomId);
        if (loaded.room.archivedAt !== null) {
          return yield* input.ifRunning === true
            ? fail("paused", "The room is archived.")
            : archivedFailure;
        }
        const receipt =
          input.commandId !== undefined &&
          Object.hasOwn(loaded.state.commandReceipts, input.commandId)
            ? loaded.state.commandReceipts[input.commandId]
            : undefined;
        if (receipt !== undefined) {
          return {
            utteranceNumber: receipt,
            recipients: [],
            queued: [],
            paused: loaded.state.paused,
          } satisfies RoomPostMessageResult;
        }
        // A person's post resumes a stopped room; an automated one must not.
        if (input.ifRunning === true && loaded.state.paused) {
          return yield* fail("paused", "The room is stopped.");
        }
        if (yield* homeDeleted(loaded.room)) {
          return yield* fail(
            "invalid_request",
            "This room's home folder was deleted. Archive or delete the room.",
          );
        }
        const createdAt = yield* nowIso;
        const mentioned = parseRoomMentions(
          input.text,
          loaded.routeMembers.filter((member) => member.kind === "bot"),
        );
        const recipientIds = humanRecipients(
          loaded.room.replyPolicy,
          mentioned,
          loaded.routeMembers,
        );
        const recipients = loaded.routeMembers.filter((member) =>
          recipientIds.includes(member.memberId),
        );
        const messageId = MessageId.make(`room:${yield* random.uuidV4()}`);
        const eventSequence = yield* currentEventSequence;
        const routed = applyHumanUtterance(loaded.state, {
          roomName: loaded.room.name,
          text: input.text,
          authorName: loaded.members.find((member) => member.kind === "human")?.name ?? "User",
          messageId,
          recipients,
          eventSequence,
          createdAt,
          ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
        });
        if (routed.refusal === "duplicate") {
          return {
            utteranceNumber: routed.state.humanUtteranceCount,
            recipients: [],
            queued: [],
            paused: routed.state.paused,
          } satisfies RoomPostMessageResult;
        }
        if (routed.refusal === "limit") {
          return yield* fail(
            "limit",
            "Too many messages are already waiting for every bot this would reach. Wait for them to catch up, then post again.",
          );
        }
        yield* ensureSummaryBeforeDelivery({ ...loaded, state: routed.state });
        const drained = yield* drainRoom({ ...loaded, state: routed.state }, createdAt);
        const queued = drained.pending
          .filter((entry) => entry.kind === "human" && entry.epoch === drained.epoch)
          .map((entry) => entry.targetMemberId);
        return {
          utteranceNumber: drained.humanUtteranceCount,
          recipients: recipientIds.filter((memberId) =>
            routed.state.pending.some(
              (entry) =>
                entry.targetMemberId === memberId &&
                entry.sourceKey === `human:${routed.state.humanUtteranceCount}`,
            ),
          ),
          queued,
          paused: drained.paused,
        } satisfies RoomPostMessageResult;
      }),
    );

  const archive = Effect.fn("RoomService.archive")(function* (roomId: RoomId) {
    const stopped = yield* stop(roomId);
    if (stopped.room.archivedAt !== null) return stopped;
    yield* sql`
        UPDATE rooms SET archived_at = ${yield* nowIso} WHERE room_id = ${roomId}
      `.pipe(Effect.mapError(toRoomError("archive a room")));
    return yield* getRoom(roomId);
  });

  // A restored room stays stopped; the person resumes it when they want bots to act again.
  const unarchive = (roomId: RoomId) =>
    lockRoom(
      roomId,
      Effect.gen(function* () {
        yield* loadRoom(roomId);
        yield* sql`UPDATE rooms SET archived_at = NULL WHERE room_id = ${roomId}`.pipe(
          Effect.mapError(toRoomError("restore a room")),
        );
        return yield* getRoom(roomId);
      }),
    );

  // Threads are the work's history, so they stay; only the room and its derived state go.
  const deleteRoom = (roomId: RoomId) =>
    lockRoom(
      roomId,
      Effect.gen(function* () {
        yield* loadRoom(roomId);
        const now = yield* nowIso;
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`
                UPDATE scheduled_tasks
                SET enabled = 0, next_run_at = NULL, updated_at = ${now}
                WHERE room_id = ${roomId} AND enabled = 1
              `;
              for (const table of [
                "room_timeline_run_owners",
                "room_timeline_messages",
                "room_posts",
                "room_summaries",
                "room_pins",
                "room_member_sessions",
                "room_member_threads",
                "room_members",
                "room_route_state",
                "rooms",
              ]) {
                yield* sql`DELETE FROM ${sql(table)} WHERE room_id = ${roomId}`;
              }
            }),
          )
          .pipe(Effect.mapError(toRoomError("delete a room")));
        return { roomId };
      }),
    );

  const stop = (roomId: RoomId) =>
    lockRoom(
      roomId,
      Effect.gen(function* () {
        const loaded = yield* loadRoom(roomId);
        const now = yield* nowIso;
        const next = stopRoom(loaded.state);
        yield* saveRouteState(next, now);
        // Stop closes every open item; the stored summary must stop listing them too.
        const pins = yield* provideSql(readRoomPins({ roomId })).pipe(
          Effect.mapError(toRoomError("read room pins")),
          Effect.orElseSucceed(() => []),
        );
        yield* refreshSummaryForRoom({ ...loaded, state: next }, pins, deriveWorkLedger(next), {
          force: true,
        }).pipe(Effect.ignore);
        return yield* getRoom(roomId);
      }),
    );

  const resume = (roomId: RoomId) =>
    lockRoom(
      roomId,
      Effect.gen(function* () {
        const loaded = yield* loadRoom(roomId);
        if (loaded.room.archivedAt !== null) return yield* archivedFailure;
        const now = yield* nowIso;
        const next = resumeRoom(loaded.state);
        // Resume changes the stored summary's status line even when no new message arrived.
        yield* ensureSummaryBeforeDelivery({ ...loaded, state: next }, { force: true });
        yield* drainRoom({ ...loaded, state: next }, now);
        return yield* getRoom(roomId);
      }),
    );

  const acceptPending = (input: import("@n9tools/contracts").RoomAcceptPendingInput) =>
    lockRoom(
      input.roomId,
      Effect.gen(function* () {
        const loaded = yield* loadRoom(input.roomId);
        if (loaded.room.archivedAt !== null) return yield* archivedFailure;
        const proposal = loaded.state.pending.find(
          (entry) => entry.deliveryId === input.deliveryId && entry.status === "proposal",
        );
        // A proposal written before member removal may still sit in an older state row. Refuse it
        // and persist the pruned queue so a retry cannot wake a target on a non-member's behalf.
        if (proposal !== undefined && !isProposalAcceptable(proposal, loaded.members)) {
          const pruned: RoomRouteState = {
            ...loaded.state,
            pending: loaded.state.pending.filter((entry) => entry.deliveryId !== input.deliveryId),
          };
          yield* saveRouteState(pruned, yield* nowIso);
          return yield* fail("not_found", "That proposal's author is no longer in this room.");
        }
        const accepted = acceptProposal(
          loaded.state,
          input.deliveryId,
          isoAfter(yield* nowIso, ROOM_ASK_DEFAULT_DEADLINE_MS),
        );
        if (accepted.refusal !== null) {
          if (accepted.refusal === "limit") {
            return yield* fail(
              "limit",
              "This room reached its unfinished-work limit. Reply to continue.",
            );
          }
          return yield* fail(
            accepted.refusal === "stale" ? "stale" : "not_found",
            "That proposal is no longer waiting.",
          );
        }
        const now = yield* nowIso;
        const pinText = proposal?.kind === "tell" ? proposal.handoff?.pin : undefined;
        if (pinText !== undefined && proposal !== undefined) {
          yield* assertRoomPinFits(input.roomId, pinText);
          yield* appendNewRoomPin({
            roomId: input.roomId,
            text: pinText,
            author: proposal.author,
            createdAt: now,
          });
        }
        yield* saveRouteState(accepted.state, now);
        yield* ensureSummaryBeforeDelivery({ ...loaded, state: accepted.state });
        yield* drainRoom({ ...loaded, state: accepted.state }, now);
        return yield* getRoom(input.roomId);
      }),
    );

  const timeline = Effect.fn("RoomService.timeline")(function* (
    input: import("@n9tools/contracts").RoomTimelineInput,
  ) {
    const loaded = yield* loadRoom(input.roomId);
    // A cursor caller gets every row above it by default; a window caller gets the newest page.
    const limit =
      input.limit ?? (input.afterSequence === undefined ? DEFAULT_TIMELINE_LIMIT : undefined);
    const { items, latestSequence } = yield* readRoomTimeline(loaded, {
      ...(input.afterSequence === undefined ? {} : { afterSequence: input.afterSequence }),
      ...(limit === undefined ? {} : { limit }),
    });
    return {
      room: loaded.room,
      members: yield* membersWithStatus(loaded),
      state: summaryOf(loaded).state,
      // Cursor pages are already bounded oldest-first; tailing them would skip the oldest rows.
      items:
        limit === undefined || input.afterSequence !== undefined
          ? items
          : tailRoomTimeline(items, limit),
      latestSequence,
    } satisfies RoomTimeline;
  });

  /** Health, last activity and next heartbeat, derived per read for the open room only. */
  const membersWithStatus = Effect.fn("RoomService.membersWithStatus")(function* (
    loaded: Pick<LoadedRoom, "members">,
  ) {
    const nowUtc = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(nowUtc);
    const threadIds = loaded.members
      .filter((member) => member.kind === "bot")
      .flatMap(memberThreadIds);
    if (threadIds.length === 0) return loaded.members;
    const runs = yield* sql<{
      readonly thread_id: string;
      readonly status: string;
      readonly requested_at: string;
    }>`
      SELECT r.thread_id, r.status, r.requested_at
      FROM orchestration_v2_projection_runs r
      WHERE r.thread_id IN ${sql.in(threadIds)}
        AND r.ordinal = (
          SELECT MAX(latest.ordinal) FROM orchestration_v2_projection_runs latest
          WHERE latest.thread_id = r.thread_id
        )
    `.pipe(Effect.mapError(toRoomError("read member runs")));
    const activity = yield* sql<{ readonly stream_id: string; readonly occurred_at: string }>`
      SELECT e.stream_id, e.occurred_at
      FROM orchestration_events e
      JOIN (
        SELECT stream_id, MAX(sequence) AS sequence FROM orchestration_events
        WHERE stream_id IN ${sql.in(threadIds)}
        GROUP BY stream_id
      ) latest ON latest.sequence = e.sequence
    `.pipe(Effect.mapError(toRoomError("read member activity")));
    const awaiting = yield* sql<{ readonly thread_id: string }>`
      SELECT DISTINCT thread_id FROM orchestration_v2_projection_runtime_requests
      WHERE thread_id IN ${sql.in(threadIds)} AND status = 'pending'
    `.pipe(Effect.mapError(toRoomError("read member approvals")));
    const awaitingThreads = new Set(awaiting.map((row) => row.thread_id));
    const runByThread = new Map(runs.map((run) => [run.thread_id, run]));
    const activityByThread = new Map(activity.map((row) => [row.stream_id, row.occurred_at]));
    const now = serverLocal(nowUtc);
    return loaded.members.map((member): RoomMember => {
      if (member.kind !== "bot") return member;
      const memberThreads = memberThreadIds(member);
      const memberRuns = memberThreads.flatMap((threadId) => {
        const run = runByThread.get(threadId);
        return run === undefined ? [] : [run];
      });
      const latestRun = memberRuns.toSorted((left, right) =>
        right.requested_at.localeCompare(left.requested_at),
      )[0];
      const busyRun = memberRuns.find((run) => busyRunStatuses.has(run.status));
      const lastActivityAt =
        memberThreads
          .flatMap((threadId) => {
            const at = activityByThread.get(threadId);
            return at === undefined ? [] : [at];
          })
          .toSorted()
          .at(-1) ?? null;
      const lastActivity =
        lastActivityAt === null ? null : Option.getOrNull(DateTime.make(lastActivityAt));
      const lastActivityMs = lastActivity === null ? null : DateTime.toEpochMillis(lastActivity);
      // A run waiting on a person or in a queue is not expected to show provider activity.
      const stallable =
        busyRun !== undefined && busyRun.status !== "waiting" && busyRun.status !== "queued";
      const next = member.heartbeat === undefined ? null : nextHeartbeatAt(member.heartbeat, now);
      return {
        ...member,
        health: deriveMemberHealth({
          busy: busyRun !== undefined,
          awaitingApproval: memberThreads.some((threadId) => awaitingThreads.has(threadId)),
          latestRunFailed: latestRun?.status === "failed",
          lastActivityMs: stallable ? lastActivityMs : null,
          nowMs,
        }),
        lastActivityAt: lastActivity === null ? null : DateTime.formatIso(lastActivity),
        ...(next === null ? {} : { nextHeartbeatAt: DateTime.formatIso(next) }),
      };
    });
  });

  const updateMemberHeartbeat = (input: RoomUpdateMemberHeartbeatInput) =>
    lockRoom(
      input.roomId,
      Effect.gen(function* () {
        const loaded = yield* loadRoom(input.roomId);
        if (loaded.room.archivedAt !== null) return yield* archivedFailure;
        const member = loaded.members.find((candidate) => candidate.memberId === input.memberId);
        if (member === undefined) {
          return yield* fail("not_found", "That member is not in this room.");
        }
        if (member.kind !== "bot") {
          return yield* fail("invalid_request", "Only a bot member has a heartbeat.");
        }
        const focus = input.heartbeat.focus?.trim() ?? "";
        const heartbeat: RoomMemberHeartbeat = {
          enabled: input.heartbeat.enabled,
          preset: input.heartbeat.preset,
          weekdaysOnly: input.heartbeat.weekdaysOnly,
          ...(focus.length === 0 ? {} : { focus }),
        };
        yield* sql`
          UPDATE room_members SET heartbeat_json = ${json(heartbeat)}
          WHERE room_id = ${input.roomId} AND member_id = ${input.memberId}
        `.pipe(Effect.mapError(toRoomError("save a member's heartbeat")));
        return yield* getRoom(input.roomId);
      }),
    );

  const runHeartbeatNow = (input: RoomRunHeartbeatNowInput) =>
    lockRoom(
      input.roomId,
      Effect.gen(function* () {
        const loaded = yield* loadRoom(input.roomId);
        if (loaded.room.archivedAt !== null) return yield* archivedFailure;
        const member = loaded.members.find((candidate) => candidate.memberId === input.memberId);
        if (member === undefined) {
          return yield* fail("not_found", "That member is not in this room.");
        }
        if (member.kind !== "bot") {
          return yield* fail("invalid_request", "Only a bot member has a heartbeat.");
        }
        if (member.botId !== null && (yield* loadBot(member.botId)).paused) {
          return yield* fail("paused", `${member.name} is paused. Resume it first.`);
        }
        const createdAt = yield* nowIso;
        const routed = applyHeartbeat(loaded.state, {
          memberId: member.memberId,
          slotKey: `now:${yield* random.uuidV4()}`,
          text: heartbeatText({ roomName: loaded.room.name, focus: member.heartbeat?.focus }),
          author: {
            kind: "human",
            name: loaded.members.find((candidate) => candidate.kind === "human")?.name ?? "User",
          },
          createdAt,
        });
        if (routed.refusal === "paused") {
          return yield* fail("paused", "This room is stopped. Resume it first.");
        }
        if (routed.refusal === "busy") {
          return yield* fail(
            "conflict",
            "This bot already has work queued. Try again when it is idle.",
          );
        }
        if (routed.refusal !== null) {
          return yield* fail("limit", "The room could not queue a heartbeat now.");
        }
        const next = { ...loaded, state: routed.state };
        yield* ensureSummaryBeforeDelivery(next);
        yield* drainRoom(next, createdAt);
        return yield* getRoom(input.roomId);
      }),
    );

  let postCounter = 0;
  const post = Effect.fn("RoomService.post")(function* (input: {
    readonly room: string;
    readonly text: string;
    readonly threadId: ThreadId;
  }) {
    const text = input.text.trim();
    if (text.length === 0) return yield* fail("invalid_request", "A status post needs text.");
    if (text.length > ROOM_POST_MAX_LENGTH) {
      return yield* fail(
        "invalid_request",
        `A status post is at most ${ROOM_POST_MAX_LENGTH} characters. Shorten it.`,
      );
    }
    const memberships = yield* membershipsOfThread(input.threadId);
    const wanted = input.room.trim().toLowerCase();
    const byId = memberships.find((membership) => membership.room_id === input.room.trim());
    const byName = memberships.filter((membership) => membership.name.toLowerCase() === wanted);
    const membership = byId ?? (byName.length === 1 ? byName[0] : undefined);
    if (membership === undefined) {
      return yield* fail(
        byName.length > 1 ? "conflict" : "not_found",
        byName.length > 1
          ? "Two rooms have that name. Name the room by id."
          : "This thread is not a member of that room.",
      );
    }
    const roomId = RoomId.make(membership.room_id);
    return yield* lockRoom(
      roomId,
      Effect.gen(function* () {
        const loaded = yield* loadRoom(roomId);
        if (loaded.room.archivedAt !== null) return yield* archivedFailure;
        const author = loaded.routeMembers.find(
          (member) => member.memberId === membership.member_id,
        );
        if (author === undefined) {
          return yield* fail("not_found", "This thread is not an active member of that room.");
        }
        if (author.kind === "human") {
          return yield* fail(
            "invalid_request",
            "The room's host thread speaks through room messages, not room tools. Post in the room instead.",
          );
        }
        // Information only: no delivery, no handoff count, no drain, so no member wakes.
        // Posts often share an event sequence; a time-ordered id keeps them in posting order.
        const createdAt = yield* DateTime.now;
        postCounter = (postCounter + 1) % 1_000_000;
        const stamp = `${String(DateTime.toEpochMillis(createdAt)).padStart(15, "0")}.${String(postCounter).padStart(6, "0")}`;
        const messageId = MessageId.make(`room:post:${stamp}:${yield* random.uuidV4()}`);
        const eventSequence = yield* currentEventSequence;
        yield* sql`
          INSERT INTO room_posts (
            room_id, message_id, member_id, author_json, text, event_sequence, created_at
          ) VALUES (
            ${roomId}, ${messageId}, ${author.memberId}, ${json(botAuthorOf(author))},
            ${text}, ${eventSequence}, ${DateTime.formatIso(createdAt)}
          )
        `.pipe(Effect.mapError(toRoomError("save a status post")));
        return { roomId, messageId };
      }),
    );
  });

  const botAuthorOf = (member: RoomRouteMember): RoomMessageAuthor => ({
    kind: "bot",
    botId: member.botId ?? BotId.make(member.memberId),
    name: member.name,
  });

  /**
   * Asks still open when this server started. The restart killed any turn answering them, and
   * orchestration marks those runs interrupted only after rooms start, so due work reminds them.
   */
  const asksOpenAtStart = new Set<string>();

  /**
   * One minute's due work for a running room: ask reminders and expiries first, then heartbeat
   * slots. A member that is busy or has anything queued is skipped, never stacked.
   */
  const runDueWorkInRoom = Effect.fn("RoomService.runDueWorkInRoom")(function* (
    roomId: RoomId,
    now: DateTime.Utc,
  ) {
    const nowMs = DateTime.toEpochMillis(now);
    const loaded = yield* loadRoom(roomId);
    if (loaded.room.archivedAt !== null || loaded.state.paused) return;
    if (yield* homeDeleted(loaded.room)) return;
    const createdAt = DateTime.formatIso(now);
    const pausedBots = new Set(
      (yield* sql<{ readonly bot_id: string }>`
        SELECT bot_id FROM bot_controls WHERE paused = 1
      `.pipe(Effect.mapError(toRoomError("read paused bots")))).map((row) => row.bot_id),
    );
    // Reminders and heartbeats for a paused bot are skipped, not saved up for its return.
    const memberAwake = (member: RoomMember) =>
      member.botId !== null && pausedBots.has(member.botId)
        ? Effect.succeed(false)
        : memberReady(member);
    const publicMember = (memberId: RoomMemberId) =>
      loaded.members.find((member) => member.memberId === memberId);
    let state = loaded.state;
    for (const ask of loaded.state.openAsks) {
      if (!asksOpenAtStart.has(ask.askId) || ask.nudged === true) continue;
      const asker = loaded.routeMembers.find((member) => member.memberId === ask.askerMemberId);
      const target = publicMember(ask.targetMemberId);
      if (asker === undefined || target === undefined) {
        asksOpenAtStart.delete(ask.askId);
        continue;
      }
      if (!(yield* memberAwake(target))) continue;
      const routed = applyAskNudge(state, {
        askId: ask.askId,
        author: botAuthorOf(asker),
        text: `[Room ${loaded.room.name}] N9 restarted before you answered ${asker.name}'s question in this room. Answer it now; your next reply is routed back to them.`,
        createdAt,
      });
      asksOpenAtStart.delete(ask.askId);
      if (routed.refusal === null) state = routed.state;
    }
    for (const ask of state.openAsks) {
      const action = askDeadlineAction(ask, nowMs);
      if (action === null) continue;
      const asker = loaded.routeMembers.find((member) => member.memberId === ask.askerMemberId);
      const askee = loaded.routeMembers.find((member) => member.memberId === ask.targetMemberId);
      if (action === "expire") {
        const minutes = Math.round((askDeadlineMs(ask) - Date.parse(ask.createdAt)) / 60_000);
        const askeeName = askee?.name ?? "the other bot";
        state = applyAskExpiry(state, {
          askId: ask.askId,
          askerPresent: asker !== undefined && askee !== undefined,
          author: askee === undefined ? { kind: "human", name: askeeName } : botAuthorOf(askee),
          text: `[Room ${loaded.room.name}] Your question to ${askeeName} expired: no answer within ${minutes} minutes. Continue without it, or ask again.`,
          createdAt,
        }).state;
        continue;
      }
      if (asker === undefined || askee === undefined) continue;
      const routed = applyAskNudge(state, {
        askId: ask.askId,
        author: botAuthorOf(asker),
        text: `[Room ${loaded.room.name}] Reminder: ${asker.name} is still waiting for your answer to their question in this room. Your next reply is routed back to them.`,
        createdAt,
      });
      if (routed.refusal !== null) continue;
      const target = publicMember(askee.memberId);
      if (target === undefined || !(yield* memberAwake(target))) continue;
      state = routed.state;
    }
    const local = serverLocal(now);
    const hostName = loaded.members.find((member) => member.kind === "human")?.name ?? "User";
    for (const member of loaded.members) {
      if (member.kind !== "bot" || member.heartbeat === undefined) continue;
      const slot = dueHeartbeatSlot(member.heartbeat, local);
      if (slot === null) continue;
      if (!loaded.routeMembers.some((candidate) => candidate.memberId === member.memberId)) {
        continue;
      }
      const routed = applyHeartbeat(state, {
        memberId: member.memberId,
        slotKey: slot.key,
        text: heartbeatText({ roomName: loaded.room.name, focus: member.heartbeat.focus }),
        author: { kind: "human", name: hostName },
        createdAt,
      });
      if (routed.refusal !== null) continue;
      if (!(yield* memberAwake(member))) continue;
      state = routed.state;
    }
    if (state === loaded.state) return;
    const next = { ...loaded, state };
    yield* ensureSummaryBeforeDelivery(next);
    yield* drainRoom(next, createdAt);
  });

  let lastDueMinute = -1;
  const runDueWork = Effect.fn("RoomService.runDueWork")(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    restartSettled = true;
    // Slots and deadlines are minute-grained; the scheduler ticks far more often.
    const minute = Math.floor(nowMs / 60_000);
    if (minute === lastDueMinute) return;
    lastDueMinute = minute;
    const rows = yield* sql<{ readonly room_id: string }>`
      SELECT r.room_id FROM rooms r
      WHERE r.archived_at IS NULL AND r.paused = 0 AND (
        EXISTS (
          SELECT 1 FROM room_members m
          WHERE m.room_id = r.room_id AND m.heartbeat_json IS NOT NULL
        )
        OR EXISTS (
          SELECT 1 FROM room_route_state s
          WHERE s.room_id = r.room_id AND s.open_asks_json <> '[]'
        )
      )
    `.pipe(Effect.mapError(toRoomError("list rooms with due work")));
    for (const row of rows) {
      const roomId = RoomId.make(row.room_id);
      yield* lockRoom(roomId, runDueWorkInRoom(roomId, now)).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Room due work failed", { roomId, message: error.message }),
        ),
        Effect.ignore,
      );
    }
    const held = yield* sql<{ readonly room_id: string }>`
      SELECT DISTINCT r.room_id FROM rooms r
      JOIN room_members m ON m.room_id = r.room_id AND m.bot_id IS NOT NULL
      LEFT JOIN room_member_threads t ON t.room_id = m.room_id AND t.member_id = m.member_id
      JOIN orchestration_v2_projection_runs run
        ON run.thread_id IN (m.thread_id, t.thread_id) AND run.status = 'queued'
        AND json_extract(run.payload_json, '$.queueHeld') IS 1
      WHERE r.archived_at IS NULL AND r.paused = 0
    `.pipe(Effect.mapError(toRoomError("list rooms with held queues")));
    for (const row of held) {
      const roomId = RoomId.make(row.room_id);
      yield* lockRoom(
        roomId,
        Effect.gen(function* () {
          yield* drainRoom(yield* loadRoom(roomId), DateTime.formatIso(now));
        }),
      ).pipe(logUnlessInterrupted("Room could not send on a held message", { roomId }));
    }
  });

  const ask = (input: RoomAskInput & { readonly threadId: ThreadId }) => roomTool(input, "ask");
  const tell = (input: RoomTellInput & { readonly threadId: ThreadId }) => roomTool(input, "tell");

  const isMemberThread = (threadId: ThreadId) =>
    membershipsOfThread(threadId).pipe(Effect.map((rows) => rows.length > 0));

  const workLedger = (roomId: RoomId) =>
    loadRoom(roomId).pipe(Effect.map((loaded) => deriveWorkLedger(loaded.state)));

  const readPinBoard = (roomId: RoomId): Effect.Effect<RoomPinBoard, RoomError> =>
    provideSql(readRoomPins({ roomId })).pipe(
      Effect.mapError(toRoomError("read room pins")),
      Effect.map((pins) => ({
        pins,
        limits: {
          maxCount: ROOM_PIN_MAX_COUNT,
          maxTextBytes: ROOM_PIN_MAX_TEXT_BYTES,
          maxBytes: ROOM_PINS_MAX_BYTES,
        },
      })),
    );

  /**
   * Read-only assembly for the context panel (P65). The summary is P64's stored row, so opening the
   * panel costs one bounded read regardless of how many messages the room has accumulated.
   */
  const context = Effect.fn("RoomService.context")(function* (roomId: RoomId) {
    const loaded = yield* loadRoom(roomId);
    const stored = yield* provideSql(readRoomSummary({ roomId })).pipe(
      Effect.mapError(toRoomError("read the room summary")),
      Effect.orElseSucceed(() => null),
    );
    const summary =
      stored === null
        ? null
        : {
            roomId: RoomId.make(stored.roomId),
            text: stored.text,
            bytes: stored.bytes,
            coveredMessageBytes: stored.coveredMessageBytes,
            watermark: stored.watermark,
            pointers: stored.pointers,
            generatedAt: stored.generatedAt,
          };
    const pins = yield* readPinBoard(roomId);
    const rotationRows = yield* sql<RotationRow>`
      SELECT member_id, rotation_count, last_rotation_at
      FROM room_member_sessions
      WHERE room_id = ${roomId} AND rotation_count > 0 AND last_rotation_at IS NOT NULL
      ORDER BY last_rotation_at DESC, member_id
    `.pipe(Effect.mapError(toRoomError("read room session rotations")));
    const memberIds = new Set(loaded.members.map((member) => member.memberId));
    const { contextBlockBytes, droppedItems } = yield* contextBlockMetrics(roomId);
    return {
      summary,
      pins,
      ledger: deriveWorkLedger(loaded.state),
      // A removed member's counters may outlive the row; the panel never lists non-members.
      rotations: rotationRows.flatMap((row) =>
        row.last_rotation_at === null || !memberIds.has(RoomMemberId.make(row.member_id))
          ? []
          : [
              {
                memberId: RoomMemberId.make(row.member_id),
                rotationCount: row.rotation_count,
                lastRotationAt: row.last_rotation_at,
              },
            ],
      ),
      contextBlockBytes,
      droppedItems,
    } satisfies RoomContextOverview;
  });

  const contextBlockMetrics = Effect.fn("RoomService.contextBlockMetrics")(function* (
    roomId: RoomId,
  ) {
    const loaded = yield* loadRoom(roomId);
    const member =
      loaded.members.find((candidate) => candidate.kind === "bot") ?? loaded.members[0];
    if (member === undefined) return yield* fail("not_found", `Room ${roomId} has no member.`);
    const pins = yield* provideSql(readRoomPins({ roomId })).pipe(
      Effect.mapError(toRoomError("read room pins")),
      Effect.orElseSucceed(() => []),
    );
    const summary = yield* provideSql(readRoomSummary({ roomId })).pipe(
      Effect.mapError(toRoomError("read the room summary")),
      Effect.orElseSucceed(() => null),
    );
    const hostName = loaded.members.find((candidate) => candidate.kind === "human")?.name ?? "User";
    const previewEntry: RoomPendingDelivery = {
      deliveryId: MessageId.make(`room:context-preview:${member.memberId}`),
      sequence: 0,
      sourceKey: "context-preview",
      sourceMessageId: MessageId.make("room:context-preview"),
      targetMemberId: member.memberId,
      kind: "human",
      text: "",
      author: { kind: "human", name: hostName },
      runtimeModeCeiling: null,
      status: "pending",
      epoch: loaded.state.epoch,
      createdAt: yield* nowIso,
    };
    const block = yield* buildRoomContextBlock(loaded, member, previewEntry, pins, summary);
    return { contextBlockBytes: block.bytes, droppedItems: block.droppedItems };
  });

  const rebuildSummary = Effect.fn("RoomService.rebuildSummary")(function* (roomId: RoomId) {
    return yield* lockRoom(
      roomId,
      Effect.gen(function* () {
        const loaded = yield* loadRoom(roomId);
        const pins = yield* provideSql(readRoomPins({ roomId })).pipe(
          Effect.mapError(toRoomError("read room pins")),
          Effect.orElseSucceed(() => []),
        );
        yield* refreshSummaryForRoom(loaded, pins, deriveWorkLedger(loaded.state), {
          force: true,
        }).pipe(
          Effect.mapError((cause) =>
            isRoomError(cause) ? cause : toRoomError("rebuild the room summary")(cause),
          ),
        );
        return yield* provideSql(readRoomSummary({ roomId })).pipe(
          Effect.mapError(toRoomError("read the room summary")),
        );
      }),
    );
  });

  const rotateMemberSession = Effect.fn("RoomService.rotateMemberSession")(function* (
    input: { readonly roomId: RoomId; readonly memberId: RoomMemberId } | RoomId,
    maybeMemberId?: RoomMemberId,
  ) {
    const roomId = typeof input === "string" ? input : input.roomId;
    const memberId = typeof input === "string" ? maybeMemberId : input.memberId;
    if (memberId === undefined)
      return yield* fail("invalid_request", "A member is required to rotate its session.");
    return yield* lockRoom(
      roomId,
      Effect.gen(function* () {
        const loaded = yield* loadRoom(roomId);
        const member = loaded.members.find((candidate) => candidate.memberId === memberId);
        if (member === undefined) {
          return yield* fail("not_found", "That member is not in this room.");
        }
        if (member.kind !== "bot") {
          return yield* fail("invalid_request", "Only bot members have rotatable sessions.");
        }
        const counters = yield* provideSql(readMemberSessionCounters({ roomId, memberId })).pipe(
          Effect.mapError(toRoomError("read member session counters")),
        );
        const rotatedAt = yield* nowIso;
        const next = recordRotation(counters, rotatedAt);
        yield* provideSql(
          saveMemberSessionCounters({ roomId, memberId, counters: next, updatedAt: rotatedAt }),
        ).pipe(Effect.mapError(toRoomError("save member session counters")));
        yield* Effect.sync(() => pendingSessionRotations.add(sessionKeyOf(roomId, memberId)));
        return next;
      }),
    );
  });

  const addPin = Effect.fn("RoomService.addPin")(function* (input: {
    readonly roomId: RoomId;
    readonly text: string;
  }) {
    return yield* lockRoom(
      input.roomId,
      Effect.gen(function* () {
        const loaded = yield* loadRoom(input.roomId);
        const author = loaded.members.find((member) => member.kind === "human");
        yield* appendNewRoomPin({
          roomId: input.roomId,
          text: input.text,
          author: { kind: "human", name: author?.name ?? "User" },
          createdAt: yield* nowIso,
        });
        const pins = yield* provideSql(readRoomPins({ roomId: input.roomId })).pipe(
          Effect.mapError(toRoomError("read room pins")),
          Effect.orElseSucceed(() => []),
        );
        yield* refreshSummaryForRoom(loaded, pins, deriveWorkLedger(loaded.state)).pipe(
          Effect.ignore,
        );
        return yield* readPinBoard(input.roomId);
      }),
    );
  });

  const removePin = (input: { readonly roomId: RoomId; readonly pinId: string }) =>
    lockRoom(
      input.roomId,
      Effect.gen(function* () {
        const loaded = yield* loadRoom(input.roomId);
        yield* sql`
          DELETE FROM room_pins WHERE room_id = ${input.roomId} AND pin_id = ${input.pinId}
        `.pipe(Effect.mapError(toRoomError("remove a room pin")));
        const pins = yield* provideSql(readRoomPins({ roomId: input.roomId })).pipe(
          Effect.mapError(toRoomError("read room pins")),
          Effect.orElseSucceed(() => []),
        );
        yield* refreshSummaryForRoom(loaded, pins, deriveWorkLedger(loaded.state)).pipe(
          Effect.ignore,
        );
        return yield* readPinBoard(input.roomId);
      }),
    );

  const botNoteOfRow = (row: BotNoteRow): RoomBotNote => ({
    noteId: row.note_id,
    botId: row.bot_id as BotId,
    text: row.text,
    source: row.source,
    createdAt: row.created_at,
  });

  const listBotNotes = (botId: BotId) =>
    provideSql(readBotNotes({ botId })).pipe(Effect.mapError(toRoomError("read bot notes")));

  const syncBotsBeforeNoteMutation = Effect.fnUntraced(function* () {
    if (botsRootDir === null) return;
    // 首次写回前懒加载元数据；水位未变时只做 lstat 短路，磁盘变更先对齐再写入，避免外部删行被复活。
    yield* syncBotsFromDisk();
  });

  const addBotNote = Effect.fn("RoomService.addBotNote")(function* (input: {
    readonly botId: BotId;
    readonly text: string;
    readonly source: "person" | "bot";
  }) {
    return yield* lockBots(
      Effect.gen(function* () {
        yield* syncBotsBeforeNoteMutation();
        const text = normalizeN9BotNoteText(input.text);
        if (text === null) {
          return yield* fail("invalid_request", "A bot note needs some text.");
        }
        const createdAt = yield* nowIso;
        const appended = yield* provideSql(
          appendBotNote({
            noteId: `note:${yield* random.uuidV4()}`,
            botId: input.botId,
            text,
            source: input.source,
            createdAt,
          }),
        ).pipe(Effect.mapError(toRoomError("write a bot note")));
        if (appended.note.text === "") {
          return yield* fail("invalid_request", "A bot note needs some text.");
        }
        yield* syncBotNotesToDisk(input.botId);
        return appended.note;
      }),
    );
  });

  /**
   * Edits a note in place. Editing into text that another note already holds merges the two and
   * keeps the older row, so the bot's context block still sees exactly one copy.
   */
  const updateBotNote = Effect.fn("RoomService.updateBotNote")(function* (input: {
    readonly botId: BotId;
    readonly noteId: string;
    readonly text: string;
  }) {
    return yield* lockBots(
      Effect.gen(function* () {
        yield* syncBotsBeforeNoteMutation();
        const text = normalizeN9BotNoteText(input.text);
        if (text === null) return yield* fail("invalid_request", "A bot note needs some text.");
        const updated = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const rows = yield* sql<BotNoteRow>`
                SELECT note_id, bot_id, text, source, created_at
                FROM bot_notes WHERE bot_id = ${input.botId} AND note_id = ${input.noteId}
                LIMIT 1
              `;
              const existing = rows[0];
              if (existing === undefined) {
                return yield* fail("not_found", "That note is not on this bot.");
              }
              if (existing.text === text) return botNoteOfRow(existing);
              const duplicate = yield* sql<BotNoteRow>`
                SELECT note_id, bot_id, text, source, created_at
                FROM bot_notes
                WHERE bot_id = ${input.botId} AND text = ${text} AND note_id <> ${input.noteId}
                LIMIT 1
              `;
              const found = duplicate[0];
              if (found !== undefined) {
                yield* sql`
                  DELETE FROM bot_notes WHERE bot_id = ${input.botId} AND note_id = ${input.noteId}
                `;
                return botNoteOfRow(found);
              }
              yield* sql`
                UPDATE bot_notes SET text = ${text}
                WHERE bot_id = ${input.botId} AND note_id = ${input.noteId}
              `;
              return botNoteOfRow({ ...existing, text });
            }),
          )
          .pipe(
            Effect.mapError((cause) =>
              isRoomError(cause)
                ? cause
                : new RoomError({
                    code: "internal",
                    message: "The room store could not edit a bot note.",
                  }),
            ),
          );
        yield* syncBotNotesToDisk(input.botId);
        return updated;
      }),
    );
  });

  const removeBotNote = Effect.fn("RoomService.removeBotNote")(function* (input: {
    readonly botId: BotId;
    readonly noteId: string;
  }) {
    return yield* lockBots(
      Effect.gen(function* () {
        yield* syncBotsBeforeNoteMutation();
        const removed = yield* provideSql(deleteBotNote(input)).pipe(
          Effect.mapError(toRoomError("delete a bot note")),
        );
        if (removed) yield* syncBotNotesToDisk(input.botId);
        return removed;
      }),
    );
  });

  /** Makes the notes exactly these, newest first; kept ones keep their id and author. */
  const replaceBotNotes = Effect.fn("RoomService.replaceBotNotes")(function* (input: {
    readonly botId: BotId;
    readonly texts: ReadonlyArray<string>;
  }) {
    if (input.texts.some((text) => text.length > BOT_NOTE_MAX_CHARS)) {
      return yield* fail("limit", `A note is limited to ${BOT_NOTE_MAX_CHARS} characters.`);
    }
    const bytes = input.texts.reduce((sum, text) => sum + utf8Bytes(text), 0);
    if (bytes > BOT_NOTES_MAX_TOTAL_BYTES) {
      return yield* fail(
        "limit",
        `A bot's notes are limited to ${BOT_NOTES_MAX_TOTAL_BYTES} bytes.`,
      );
    }
    return yield* lockBots(
      Effect.gen(function* () {
        yield* syncBotsBeforeNoteMutation();
        yield* loadBot(input.botId);
        const now = yield* nowIso;
        yield* provideSql(
          sql.withTransaction(
            reconcileBotMemoryNotes({ botId: input.botId, memories: input.texts, now }),
          ),
        ).pipe(Effect.mapError(toRoomError("replace a bot's notes")));
        yield* syncBotNotesToDisk(input.botId);
        return yield* provideSql(readBotNotes({ botId: input.botId })).pipe(
          Effect.mapError(toRoomError("read bot notes")),
        );
      }),
    );
  });

  const botFolder = Effect.fn("RoomService.botFolder")(function* (botId: BotId) {
    yield* syncBotsFromDisk();
    yield* loadBot(botId);
    const sourceDir = n9Files.metadata.get(botId)?.sourceDir;
    return botsRootDir === null || sourceDir === undefined ? null : { botsRootDir, sourceDir };
  });

  const readBotFile = (input: { readonly botId: BotId; readonly fileName: N9BotWorkspaceFile }) =>
    lockBots(
      Effect.gen(function* () {
        const folder = yield* botFolder(input.botId);
        if (folder === null) return null;
        return yield* readN9BotWorkspaceFile(folder.botsRootDir, folder.sourceDir, input.fileName);
      }),
    );

  const writeBotFile = (input: {
    readonly botId: BotId;
    readonly fileName: N9BotWorkspaceFile;
    readonly content: string;
  }) =>
    lockBots(
      Effect.gen(function* () {
        if (utf8Bytes(input.content) > N9_BOT_WORKSPACE_FILE_MAX_BYTES) {
          return yield* fail(
            "limit",
            `${input.fileName} is limited to ${N9_BOT_WORKSPACE_FILE_MAX_BYTES} bytes.`,
          );
        }
        const folder = yield* botFolder(input.botId);
        const written =
          folder !== null &&
          (yield* atomicWriteBotFile(
            folder.botsRootDir,
            n9Files,
            folder.sourceDir,
            input.fileName,
            input.content,
          ));
        if (!written) {
          return yield* fail(
            "invalid_request",
            `${input.fileName} could not be saved in this bot's folder.`,
          );
        }
      }),
    );

  const listBotMembers = Effect.fn("RoomService.listBotMembers")(function* () {
    const open = (yield* listRooms()).filter((summary) => summary.room.archivedAt === null);
    const members = yield* membersWithStatus({
      members: open.flatMap((summary) => summary.members),
    });
    const summaries = new Map(open.map((summary) => [summary.room.id, summary]));
    return members.flatMap((member) => {
      const summary = summaries.get(member.roomId);
      return member.kind !== "bot" || summary === undefined ? [] : [{ summary, member }];
    });
  });

  // One stream serves every room, so a room or event that fails is logged and passed over.
  const logUnlessInterrupted =
    (message: string, annotations: Record<string, unknown>) =>
    <E, R>(effect: Effect.Effect<void, E, R>) =>
      effect.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) => Effect.logWarning(message, { ...annotations, cause }),
        ),
      );

  /** The asks and reminders a run was started with; empty for any other kind of run. */
  const questionsOfRun = Effect.fn("RoomService.questionsOfRun")(function* (
    roomId: RoomId,
    threadId: ThreadId,
    runId: string | null,
  ) {
    if (runId === null) return [];
    const rows = yield* sql<{ readonly message_id: string }>`
      SELECT i.message_id
      FROM room_timeline_messages i
      JOIN orchestration_v2_projection_messages m ON m.message_id = i.message_id
      WHERE i.room_id = ${roomId} AND i.thread_id = ${threadId} AND i.run_id = ${runId}
        AND i.role = 'user'
        AND json_extract(m.payload_json, '$.context.records[0].payload.kind') IN ('ask', 'nudge')
    `.pipe(Effect.mapError(toRoomError("read a run's questions")));
    return rows.map((row) => row.message_id);
  });

  /**
   * An ask can stay open after its run ended (interrupted, or its answer was skipped), so a run
   * that carries a question answers that one only. Other runs may answer any open ask.
   */
  const runMayAnswer = (
    room: LoadedRoom["room"],
    questions: ReadonlyArray<string>,
    ask: RoomRouteState["openAsks"][number],
  ) =>
    questions.length === 0 ||
    questions.includes(ask.askId) ||
    questions.includes(
      roomDeliveryId(roomDeliveryScope(room), `nudge:${ask.askId}`, ask.targetMemberId),
    );

  const observeMemberMessage: (
    input: RoomAssistantObservation | RoomRunTerminalObservation,
  ) => Effect.Effect<void, RoomError> = Effect.fn("RoomService.observeMemberMessage")(function* (
    input: RoomAssistantObservation | RoomRunTerminalObservation,
  ) {
    if (input.type === "run_terminal") yield* lowerThreadModes({ threadId: input.threadId });
    const membership = yield* membershipsOfThread(input.threadId);
    const runId = input.runId ?? null;
    // What a bot says on the way ("let me look") is not its answer: only a completed turn's last
    // words are. A run without a row keeps answering at once.
    if (runId !== null && membership.length > 0) {
      const [run] = yield* sql<{ readonly status: string }>`
        SELECT status FROM orchestration_v2_projection_runs WHERE run_id = ${runId}
      `.pipe(Effect.mapError(toRoomError("read a run's status")));
      if (input.type === "assistant_message") {
        if (run !== undefined && run.status !== "completed") return;
      } else if (run?.status === "completed") {
        const [last] = yield* sql<{ readonly payload_json: string }>`
          SELECT m.payload_json FROM orchestration_v2_projection_messages m
          LEFT JOIN room_timeline_messages i
            ON i.thread_id = m.thread_id AND i.run_id = m.run_id AND i.message_id = m.message_id
          WHERE m.run_id = ${runId} AND m.thread_id = ${input.threadId}
            AND m.role = 'assistant' AND m.streaming = 0
          -- Message ids are random and the clock can step back; the event sequence is the order.
          ORDER BY i.event_sequence DESC, m.created_at DESC, m.message_id DESC
          LIMIT 1
        `.pipe(Effect.mapError(toRoomError("read a run's last words")));
        const words = last === undefined ? null : decodeProjectionMessage(last.payload_json);
        if (words !== null) {
          yield* observeMemberMessage({
            type: "assistant_message",
            threadId: input.threadId,
            runId,
            text: words.text,
          });
        }
      }
    }
    // A thread can be a member of several rooms (uniqueness is per room). With a run id, only its
    // registered owner may consume the observation; broadcasting would leak one room's answer.
    const ownedRoomId =
      input.type === "run_terminal" || runId === null
        ? null
        : yield* sql<{ readonly room_id: string }>`
              SELECT room_id FROM room_timeline_run_owners
              WHERE thread_id = ${input.threadId} AND run_id = ${runId}
              LIMIT 1
            `.pipe(
            Effect.mapError(toRoomError("read a room run owner")),
            Effect.flatMap((owner) =>
              owner.length > 0
                ? Effect.succeed(owner[0]!.room_id)
                : sql<{ readonly room_id: string }>`
                      SELECT DISTINCT room_id FROM room_timeline_messages
                      WHERE thread_id = ${input.threadId} AND run_id = ${runId}
                    `.pipe(
                    Effect.mapError(toRoomError("read a room run owner fallback")),
                    // An ambiguous legacy fallback has no safe room; dropping beats guessing.
                    Effect.map((rows) => (rows.length === 1 ? rows[0]!.room_id : null)),
                  ),
            ),
          );
    const observedMembership =
      input.type === "run_terminal"
        ? membership
        : runId === null
          ? membershipsForObservedRun(membership, null, (row) => row.room_id)
          : ownedRoomId === null
            ? []
            : membershipsForObservedRun(membership, ownedRoomId, (row) => row.room_id);
    const observeInRoom = (roomId: RoomId, memberId: RoomMemberId) =>
      lockRoom(
        roomId,
        Effect.gen(function* () {
          const loaded = yield* loadRoom(roomId);
          if (input.type === "run_terminal") {
            const now = yield* nowIso;
            yield* drainRoom(loaded, now);
            return;
          }
          if (loaded.state.paused) return;
          // Only a delivery that actually reached the member can be answered: an ask or handoff
          // still queued behind a busy run does not treat that run's earlier output as the answer.
          const queued = new Set<string>(loaded.state.pending.map((entry) => entry.deliveryId));
          const questions = yield* questionsOfRun(roomId, input.threadId, runId);
          const ask = loaded.state.openAsks.find(
            (candidate) =>
              candidate.targetMemberId === memberId &&
              candidate.epoch === loaded.state.epoch &&
              !queued.has(candidate.askId) &&
              runMayAnswer(loaded.room, questions, candidate),
          );
          if (ask === undefined) {
            // A reply with no open ask still answers the member's oldest delivered handoff (I38).
            const answeredTell = loaded.state.openTells.find(
              (tell) =>
                tell.targetMemberId === memberId &&
                tell.epoch === loaded.state.epoch &&
                !queued.has(tell.tellId),
            );
            if (answeredTell !== undefined) {
              const closedState = {
                ...loaded.state,
                openTells: loaded.state.openTells.filter(
                  (tell) => tell.tellId !== answeredTell.tellId,
                ),
              };
              const now = yield* nowIso;
              yield* saveRouteState(closedState, now);
              const pins = yield* provideSql(readRoomPins({ roomId: loaded.room.id })).pipe(
                Effect.mapError(toRoomError("read room pins")),
                Effect.orElseSucceed(() => []),
              );
              yield* refreshSummaryForRoom(
                { ...loaded, state: closedState },
                pins,
                deriveWorkLedger(closedState),
                { force: true },
              ).pipe(Effect.ignore);
            }
            return;
          }
          const target = loaded.routeMembers.find((member) => member.memberId === memberId);
          const asker = loaded.routeMembers.find((member) => member.memberId === ask.askerMemberId);
          if (target === undefined || asker === undefined) return;
          const createdAt = yield* nowIso;
          const tag = yield* envelopeTag;
          const envelope = roomEnvelopeText({
            tag,
            authorName: target.name,
            roomName: loaded.room.name,
            kind: "answer",
            text: input.text,
          });
          const routed = applyAnswer(loaded.state, {
            askId: ask.askId,
            targetMemberId: memberId,
            asker,
            author: {
              kind: "bot",
              botId: target.botId ?? BotId.make(target.memberId),
              name: target.name,
            },
            authorRuntimeMode: target.runtimeMode,
            answerText: input.text,
            envelopeText: envelope,
            createdAt,
          });
          if (routed.refusal === "paused" || routed.refusal === "stale") {
            yield* saveRouteState(routed.state, createdAt);
            return;
          }
          if (routed.refusal === "limit") {
            yield* saveRouteState(routed.state, createdAt);
            yield* sql`
              UPDATE rooms SET paused = 1, epoch = ${routed.state.epoch}, updated_at = ${createdAt}
              WHERE room_id = ${roomId}
            `.pipe(Effect.mapError(toRoomError("pause a room")));
            return;
          }
          yield* ensureSummaryBeforeDelivery({ ...loaded, state: routed.state });
          yield* drainRoom(
            { ...loaded, state: routed.state },
            createdAt,
            new Set([asker.memberId]),
          );
        }),
      );
    for (const row of observedMembership) {
      const roomId = RoomId.make(row.room_id);
      yield* observeInRoom(roomId, RoomMemberId.make(row.member_id)).pipe(
        logUnlessInterrupted("Room could not take in a member's message", { roomId }),
      );
    }
  });

  const currentEventSequence = sql<{ readonly sequence: number | null }>`
    SELECT MAX(sequence) AS sequence FROM orchestration_events
  `.pipe(
    Effect.mapError(toRoomError("read the event high-water mark")),
    Effect.map((rows) => rows[0]?.sequence ?? 0),
    Effect.orElseSucceed(() => 0),
  );

  const recoverOpenAsks = Effect.fn("RoomService.recoverOpenAsks")(function* (loaded: LoadedRoom) {
    for (const ask of loaded.state.openAsks) {
      const target = loaded.members.find((member) => member.memberId === ask.targetMemberId);
      if (target === undefined) continue;
      const [delivery] = yield* sql<{ readonly event_sequence: number }>`
        SELECT event_sequence FROM room_timeline_messages
        WHERE room_id = ${loaded.room.id} AND message_id = ${ask.askId}
        LIMIT 1
      `.pipe(Effect.mapError(toRoomError("read a delivered ask's sequence")));
      // Legacy rows may predate F008; without a delivery sequence only a strictly newer
      // timestamp can be causal. Equal timestamps are not proof of delivery order.
      const askDeliveredSequence = delivery?.event_sequence ?? null;
      const rows = yield* sql<{
        readonly payload_json: string;
        readonly event_sequence: number | null;
        readonly run_id: string | null;
      }>`
        SELECT m.payload_json, i.event_sequence, m.run_id
        FROM orchestration_v2_projection_messages m
        LEFT JOIN room_timeline_messages i
          ON i.room_id = ${loaded.room.id} AND i.message_id = m.message_id
        LEFT JOIN room_timeline_run_owners owner
          ON owner.thread_id = m.thread_id AND owner.run_id = m.run_id
        LEFT JOIN orchestration_v2_projection_runs run ON run.run_id = m.run_id
        WHERE m.thread_id IN ${sql.in([...memberThreadIds(target)])}
          AND (run.run_id IS NULL OR run.status = 'completed')
          ${askDeliveredSequence === null ? sql`` : sql`AND i.event_sequence > ${askDeliveredSequence}`}
          AND m.role = 'assistant'
          AND m.streaming = 0
          AND (m.run_id IS NULL OR owner.room_id IS NULL OR owner.room_id = ${loaded.room.id})
        ORDER BY i.event_sequence DESC, m.created_at DESC, m.message_id DESC
        LIMIT ${RECOVERY_LOOKBACK_MESSAGES}
      `.pipe(Effect.mapError(toRoomError("read a member's recent answers")));
      for (const row of rows) {
        const message = decodeProjectionMessage(row.payload_json);
        if (message === null) continue;
        const answerEventSequence = row.event_sequence ?? null;
        if (
          !isCausalAnswer({
            answerEventSequence,
            askDeliveredSequence,
            answerCreatedAt: DateTime.formatIso(message.createdAt),
            askCreatedAt: ask.createdAt,
          })
        ) {
          continue;
        }
        const runId = row.run_id ?? message.runId;
        const questions = yield* questionsOfRun(loaded.room.id, message.threadId, runId);
        if (!runMayAnswer(loaded.room, questions, ask)) continue;
        yield* observeMemberMessage({
          type: "assistant_message",
          threadId: message.threadId,
          runId,
          text: message.text,
        });
        break;
      }
    }
  });

  const start = Effect.fn("RoomService.start")(function* () {
    yield* lockBots(syncBotsFromDisk());
    // A stop can land between saving a lower limit and lowering the threads.
    for (const bot of yield* readAllBots) yield* lowerThreadModes({ botId: bot.id });
    const roomRows = yield* sql<{ readonly room_id: string }>`SELECT room_id FROM rooms`.pipe(
      Effect.mapError(toRoomError("list rooms for recovery")),
    );
    for (const row of roomRows) {
      const loaded = yield* loadRoom(RoomId.make(row.room_id)).pipe(Effect.option);
      if (Option.isNone(loaded)) continue;
      yield* recoverOpenAsks(loaded.value).pipe(Effect.ignore);
      // Recovery routes answers and may pause the room; draining the pre-recovery snapshot would
      // save it back over that state (I20). Reload after every recovery pass.
      const recovered = yield* loadRoom(RoomId.make(row.room_id)).pipe(Effect.option);
      if (Option.isNone(recovered)) continue;
      const now = yield* nowIso;
      for (const ask of recovered.value.state.openAsks) asksOpenAtStart.add(ask.askId);
      yield* ensureSummaryBeforeDelivery(recovered.value).pipe(Effect.ignore);
      yield* drainRoom(recovered.value, now).pipe(Effect.ignore);
    }
    const afterSequence = yield* currentEventSequence;
    yield* threads.streamDomainEventsFrom(afterSequence).pipe(
      Stream.runForEach((event) => {
        const threadId = event.threadId;
        if (event.type === "message.updated") {
          const message = event.payload;
          if (message.role !== "assistant" || message.streaming) return Effect.void;
          return observeMemberMessage({
            type: "assistant_message",
            threadId,
            runId: message.runId,
            text: message.text,
          }).pipe(logUnlessInterrupted("Room event failed", { threadId, type: event.type }));
        }
        if (
          event.type === "thread.runtime-mode-updated" ||
          (event.type === "run.updated" && event.payload.status === "running")
        ) {
          return lowerThreadModes({ threadId }).pipe(
            logUnlessInterrupted("Room event failed", { threadId, type: event.type }),
          );
        }
        if (event.type === "run.updated" && isTerminalRunStatus(event.payload.status)) {
          return observeMemberMessage({
            type: "run_terminal",
            threadId,
            runId: event.payload.id,
          }).pipe(logUnlessInterrupted("Room event failed", { threadId, type: event.type }));
        }
        return Effect.void;
      }),
      Effect.catchCause((cause) =>
        Effect.logWarning("Room event stream stopped", { cause: String(cause) }),
      ),
      Effect.forkScoped,
    );
  });

  return RoomService.of({
    listBots,
    createBot,
    updateBot,
    setBotPaused,
    setBotToolOverrides,
    startInMemberThread,
    pausedRecipientsReason,
    createRoom,
    openDirectChat,
    listRooms,
    getRoom,
    addMember,
    removeMember,
    addFolder,
    removeFolder,
    summon,
    postHumanMessage,
    stop,
    resume,
    archive,
    unarchive,
    deleteRoom,
    acceptPending,
    timeline,
    ask,
    tell,
    isMemberThread,
    workLedger,
    context,
    contextBlockMetrics,
    rebuildSummary,
    rotateMemberSession,
    addPin,
    removePin,
    listBotNotes,
    addBotNote,
    updateBotNote,
    removeBotNote,
    replaceBotNotes,
    readBotFile,
    writeBotFile,
    listBotMembers,
    observeMemberMessage,
    updateMemberHeartbeat,
    runHeartbeatNow,
    post,
    runDueWork,
    start,
  });
});

const projectionMessageDecode = Schema.decodeUnknownOption(OrchestrationV2ConversationMessage);

/** Stored payloads encode timestamps as ISO strings; the conversation schema wants DateTime. */
const dateTimeOf = (value: unknown): unknown => {
  if (typeof value !== "string") return value;
  return Option.getOrNull(DateTime.make(value));
};

const decodeProjectionMessage = (raw: string): OrchestrationV2ConversationMessage | null => {
  const parsed = parseJson(raw);
  if (parsed === undefined) return null;
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  return Option.getOrElse(
    projectionMessageDecode({
      ...record,
      createdAt: dateTimeOf(record["createdAt"]),
      updatedAt: dateTimeOf(record["updatedAt"]),
    }),
    () => null,
  );
};

interface ResolvedRoomServiceOptions {
  readonly botsRootDir: string | null;
}

export interface RoomServiceOptions {
  readonly botsRootDir?: string | null;
}

const resolveBotsRootDir = (
  value: string | null | undefined,
  options: { readonly baseDir?: string; readonly fallbackRootDir?: string } = {},
): string | null => {
  if (value === null) return null;
  if (value === undefined) return resolveDefaultN9BotsRootDir(options);
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
};

/** @public */
export const makeWithOptions = Effect.fn("RoomService.makeWithOptions")(function* (
  options: RoomServiceOptions = {},
) {
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const rootOptions: { readonly baseDir?: string; readonly fallbackRootDir?: string } =
    Option.isNone(config)
      ? {}
      : config.value.devUrl === undefined
        ? { baseDir: config.value.baseDir }
        : { fallbackRootDir: botsDirIn(config.value.stateDir) };
  return yield* make({ botsRootDir: resolveBotsRootDir(options.botsRootDir, rootOptions) });
});

export const layerWithOptions = (options: RoomServiceOptions = {}) =>
  Layer.effect(RoomService, makeWithOptions(options));

export const layer = layerWithOptions();
