// 职责：Bot 与 Room 的后端服务：持久化 Bot、房间与成员，单写者串行路由人类发言和 bot 工具调用，维护纪元、移交计数、水位、待投队列、滚动摘要、置顶记事、bot 记事与会话轮换。
// 边界：只读写 bots/rooms/room_members/room_route_state/room_summaries/room_pins/bot_notes/room_member_sessions 与编排投影；消息投递统一走 ThreadManagementService.dispatch，不直接写事件或投影。
// 不变量：每个房间同一时刻只有一个写者；投递使用确定性 id 与命令回执保证至多重放；暂停或纪元过期后不再唤醒任何成员；摘要或置顶失败不改路由状态；编辑记事只改正文，不新增同文条目。
import {
  BotId,
  BotTemplateId,
  BotTemplateSpec,
  BotTemplateVersionNumber,
  CommandId,
  MemberFolderAccess,
  MessageId,
  RoomError,
  RoomFolderAccessMode,
  RoomFolderMount,
  RoomId,
  RoomMemberCapability,
  RoomMemberId,
  RoomMemberInstanceId,
  RoomMemberOverrides,
  RoomMemberStatus,
  RoomOrchestrationPolicy,
  ThreadId,
  canonicalJsonDigest,
  effectiveInstanceFolders,
  effectiveInstanceFoldersForBoundProject,
  isSyntheticRoomHostThreadId,
  type RoomAddMemberInput,
  type RoomAskInput,
  type RoomBindProjectInput,
  type RoomBot,
  type RoomContextOverview,
  type RoomCreateBotInput,
  type RoomCreateInput,
  type RoomDeleteInput,
  type RoomFolderInput,
  type RoomListBotsResult,
  type RoomMember,
  RoomMessageAuthor,
  type RoomPendingDelivery,
  type RoomPin,
  type RoomPinBoard,
  type RoomPostMessageInput,
  type RoomPostMessageResult,
  type RoomRunHeartbeatNowInput,
  type RoomSetFolderAccessInput,
  type RoomSummary,
  type RoomTellInput,
  type RoomTimeline,
  type RoomToolResult,
  type RoomUpdateBotInput,
  type RoomUpdateMemberHeartbeatInput,
  type RoomUpdateOrchestrationInput,
  type RoomSummonInput,
  type RoomSummonResult,
  type RoomWakeMemberInput,
  RoomWakeMemberResult,
  ModelSelection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ROOM_DEFAULT_HANDOFF_LIMIT,
  RoomMemberThread,
  RuntimeMode,
  isRuntimeModeAbove,
  roomFolderIds,
} from "@n9tools/contracts";
import { withWorkspaceProviderModels } from "@n9tools/shared/model";
import { resolveProjectSettings } from "@n9tools/shared/projectSettings";
import {
  ROOM_DEFAULT_MODEL_MISSING_MESSAGE,
  resolveRoomDefaultModelSelectionResult,
  validateRoomModelSelection,
} from "@n9tools/shared/roomModelDefaults";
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
import type { OrchestrationMessageContext } from "@n9tools/contracts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
// oxlint-disable effecttsgo/node-builtin-import -- handoff evidence checks run git and realpath containment.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import {
  canonicalizeWithExistingAncestor,
  isRealPathWithinRoot,
  isUncOrNetworkPath,
  joinPhysical,
} from "./access/ThreadAccessPolicyPort.ts";
import * as McpGateway from "../mcp/McpGateway.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  captureThreadStopFence,
  executeThreadStop,
  persistThreadStopIntent,
  roomStopEffectId,
  ROOM_STOP_WAIT_TIMEOUT_MS,
  type RoomStopReceipt,
  type StopReceiptCarrier,
  type ThreadStopFence,
  type ThreadStopRecords,
  withStopReceipt,
} from "./RoomStop.ts";
import {
  DEFAULT_MEMBER_CAPABILITIES,
  decodePersistedStopFences,
  executeWithRoomReceipt,
  executeWithRoomReceiptDetailed,
  shouldReplayStopIsolatedSessions,
} from "./RoomMemberService.ts";
import { authorizeRoomAction } from "./access/RoomManagementGuard.ts";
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
  stopRoom,
  type RoomRouteMember,
  type RoomRouteState,
} from "./roomRouter.ts";
import {
  memberThreadIds,
  projectRoomTimeline,
  summarizeRunWork,
  tailRoomTimeline,
  type RoomPostRow,
  type RoomRunTurnItemMeta,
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
  wakeText,
} from "./roomHeartbeat.ts";
import {
  appendBotNote,
  deleteBotNote,
  readBotNotes,
  readInstanceNotePartitions,
} from "./botNotes.ts";
import {
  applyMemberOverridesToBaseline,
  memberThreadRuntimeCeiling,
  minRuntimeMode,
  resolveEffectiveMemberConfig,
  threadAllowsElevatedRuntimeMode,
  threadRuntimeModeTransition,
} from "./memberUpgrade.ts";
import { applyPendingThreadModelSelections } from "./modelPropagation.ts";
import { makeRoomThreadModeRaise } from "./RoomThreadModeRaise.ts";
import { RoomWriteLock, makeRoomWriteLock } from "./RoomWriteLock.ts";
import {
  collectAndTombstoneRoomDispatchThreads,
  listActiveRoomDispatchThreads,
  roomDispatchTombstoneInstanceId,
} from "./roomDispatchThreads.ts";
import {
  IsolatedSessionUnsupportedDriverError,
  IsolatedTurnSessionPort,
  type IsolatedTurnSessionPortShape,
  makeIsolatedTurnSessionPort,
} from "./round/IsolatedTurnSessionPort.ts";
import {
  type RoundActiveMember,
  type RoundContextMessage,
  RoomRoundError,
  makeRoomRoundEngine,
} from "./round/RoomRoundEngine.ts";
import { type RoomRoundSnapshot, cancelRoomRoundsInTransaction } from "./round/roomRoundStore.ts";
import { normalizeN9BotNoteText } from "./n9BotFiles.ts";
import { QUEUE_RELEASE_COMMAND, readRestartHeldThreads } from "./restartHeldQueue.ts";
import {
  readMemberSessionCounters,
  readPendingFreshContext,
  recordDelivery,
  recordRotation,
  rotationDecision,
  saveMemberSessionCounters,
  setPendingFreshContext,
  type RoomMemberSessionCounters,
} from "./sessionRotation.ts";
import {
  renderRoomContextBlock,
  containsSecretFilePath,
  type RoomContextFolder,
  utf8Bytes,
  type RoomContextPointer,
} from "./roomContextBlock.ts";
import { readRoomContextLedgerProjection } from "./kernel/roomTaskLedgerStore.ts";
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
const templateSpecDecode = Schema.decodeUnknownOption(BotTemplateSpec);
const overridesDecode = Schema.decodeUnknownOption(RoomMemberOverrides);
const folderAccessDecode = Schema.decodeUnknownOption(MemberFolderAccess);
const capabilitiesDecode = Schema.decodeUnknownOption(Schema.Array(RoomMemberCapability));
const orchestrationDecode = Schema.decodeUnknownOption(RoomOrchestrationPolicy);
const runtimeModeDecode = Schema.decodeUnknownOption(RuntimeMode);
const wakeMemberResultDecode = Schema.decodeUnknownOption(RoomWakeMemberResult);
const WAKE_RECEIPT_PENDING_JSON = JSON.stringify({ __n9WakeReceiptPending: 1 });
const isPendingWakeReceipt = (raw: string): boolean => {
  const parsed = parseJson(raw);
  return (
    typeof parsed === "object" &&
    parsed !== null &&
    (parsed as { readonly __n9WakeReceiptPending?: unknown }).__n9WakeReceiptPending === 1
  );
};
const wakeCommandLock = makeRoomWriteLock();

const ZERO_FOLDER_COMPAT_PROJECT_ID = ProjectId.make("__chat__");

const BOT_NAME = /^[\p{L}\p{N}_-]{1,40}$/u;
/** `@everyone` addresses the room; a bot with this name could never be addressed individually. */
const RESERVED_BOT_NAMES = new Set(["everyone"]);
const DEFAULT_TIMELINE_LIMIT = 200;
const RECOVERY_LOOKBACK_MESSAGES = 20;

interface BotRow {
  readonly template_id: string;
  readonly name: string;
  readonly name_key: string;
  readonly status: string;
  readonly head_version: number;
  readonly spec_json: string;
  readonly created_at: string;
  readonly updated_at: string;
}

interface RoomRow {
  readonly room_id: string;
  readonly name: string;
  readonly host_thread_id: string | null;
  readonly host_runtime_mode?: string | null;
  readonly human_name: string;
  readonly reply_policy: string;
  readonly handoff_limit: number;
  readonly runtime_mode_ceiling: string;
  readonly orchestration_json: string;
  readonly epoch: number;
  readonly route_generation: number;
  readonly metadata_version: number;
  readonly paused: number;
  readonly archived_at: string | null;
  readonly project_binding: string;
  readonly created_at: string;
  readonly updated_at: string;
}

interface RoomFolderRow {
  readonly room_id: string;
  readonly project_id: string;
  readonly access: string;
  readonly mounted_at: string;
  readonly sort_order: number;
}

interface MemberRow {
  readonly instance_id: string;
  readonly room_id: string;
  readonly template_id: string;
  readonly pinned_version: number;
  readonly status: string;
  readonly display_name: string;
  readonly baseline_json: string;
  readonly overrides_json: string;
  readonly folder_access_json: string;
  readonly capabilities_json: string;
  readonly current_thread_id: string | null;
  readonly heartbeat_json: string | null;
  readonly joined_at: string;
  readonly thread_runtime_mode: string | null;
  readonly threads_json: string | null;
  readonly source_bot_id: string | null;
}

interface SummaryMetaRow {
  readonly message_id: string;
  readonly thread_id: string;
  readonly run_id: string | null;
  readonly role: string;
  readonly event_sequence: number;
  readonly created_at: string;
  readonly streaming: number;
  readonly author_json: string | null;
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
      readonly bindingKind: "mounted" | "scratch";
      readonly scratchDir: string | null;
      /** Missing from room_instance_threads (new thread, or a row older than per-folder threads). */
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

const memberThreadArray = Schema.decodeUnknownOption(
  Schema.Array(RoomMemberThread),
) as UnknownDecoder<ReadonlyArray<RoomMemberThread>>;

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
const baselineSpecJsonDecode = Schema.decodeOption(Schema.fromJsonString(BotTemplateSpec));
const memberOverridesJsonDecode = Schema.decodeOption(Schema.fromJsonString(RoomMemberOverrides));
const memberFolderAccessJsonDecode = Schema.decodeOption(Schema.fromJsonString(MemberFolderAccess));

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
  readonly status?: string;
}

export interface RoomServiceShape {
  readonly listBots: () => Effect.Effect<RoomListBotsResult, RoomError>;
  readonly createBot: (input: RoomCreateBotInput) => Effect.Effect<RoomBot, RoomError>;
  readonly updateBot: (input: RoomUpdateBotInput) => Effect.Effect<RoomBot, RoomError>;
  readonly createRoom: (input: RoomCreateInput) => Effect.Effect<RoomSummary, RoomError>;
  readonly listRooms: () => Effect.Effect<ReadonlyArray<RoomSummary>, RoomError>;
  readonly getRoom: (roomId: RoomId) => Effect.Effect<RoomSummary, RoomError>;
  readonly addMember: (input: RoomAddMemberInput) => Effect.Effect<RoomSummary, RoomError>;
  /** Converts a legacy 0/1/N-folder room into a single-project bound room. */
  readonly bindProject: (input: RoomBindProjectInput) => Effect.Effect<RoomSummary, RoomError>;
  /** Always refused: a room belongs to one project; legacy rooms use bindProject instead. */
  readonly addFolder: (input: RoomFolderInput) => Effect.Effect<RoomSummary, RoomError>;
  /** Always refused for the same reason as addFolder. */
  readonly removeFolder: (input: RoomFolderInput) => Effect.Effect<RoomSummary, RoomError>;
  readonly setFolderAccess: (
    input: RoomSetFolderAccessInput,
  ) => Effect.Effect<RoomSummary, RoomError>;
  readonly updateOrchestration: (
    input: RoomUpdateOrchestrationInput,
  ) => Effect.Effect<RoomSummary, RoomError>;
  readonly summon: (input: RoomSummonInput) => Effect.Effect<RoomSummonResult, RoomError>;
  readonly removeMember: (
    input: import("@n9tools/contracts").RoomRemoveMemberInput,
  ) => Effect.Effect<StopReceiptCarrier<RoomSummary>, RoomError>;
  readonly postHumanMessage: (
    input: RoomPostMessageInput,
  ) => Effect.Effect<RoomPostMessageResult, RoomError>;
  readonly stop: (roomId: RoomId) => Effect.Effect<StopReceiptCarrier<RoomSummary>, RoomError>;
  readonly stopWithReceipt: (roomId: RoomId) => Effect.Effect<RoomStopReceipt, RoomError>;
  readonly resume: (roomId: RoomId) => Effect.Effect<RoomSummary, RoomError>;
  readonly archive: (roomId: RoomId) => Effect.Effect<StopReceiptCarrier<RoomSummary>, RoomError>;
  readonly unarchive: (roomId: RoomId) => Effect.Effect<RoomSummary, RoomError>;
  readonly deleteRoom: (
    input: RoomId | RoomDeleteInput,
  ) => Effect.Effect<StopReceiptCarrier<{ readonly roomId: RoomId }>, RoomError>;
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
  /**
   * @deprecated Kept temporarily for backward compatibility with older clients; send a room or
   * member message directly instead of waking a member.
   */
  readonly wakeMember: (
    input: RoomWakeMemberInput,
  ) => Effect.Effect<RoomWakeMemberResult, RoomError>;
  /** A bot's status update on the timeline. It wakes nobody and is allowed while stopped. */
  readonly post: (input: {
    readonly room: string;
    readonly text: string;
    readonly threadId: ThreadId;
  }) => Effect.Effect<{ readonly roomId: RoomId; readonly messageId: MessageId }, RoomError>;
  /** Read-only Wave 1 group-engine active/needs_user round snapshot for this room. */
  readonly getActiveRound: (roomId: RoomId) => Effect.Effect<RoomRoundSnapshot | null, RoomError>;
  /** Read-only Wave 1 group-engine round history for this room. */
  readonly listRounds: (
    roomId: RoomId,
    limit?: number,
  ) => Effect.Effect<ReadonlyArray<RoomRoundSnapshot>, RoomError>;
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
const DELIVERY_MARKER_READ_FAILURE_MESSAGE =
  "The room store could not read a room delivery marker.";
const isDeliveryMarkerReadFailure = (cause: Cause.Cause<unknown>): boolean => {
  const failure = Cause.findErrorOption(cause);
  if (Option.isNone(failure)) return false;
  const value = failure.value;
  return isRoomError(value) && value.message === DELIVERY_MARKER_READ_FAILURE_MESSAGE;
};

const toRoomError = (operation: string) => (_cause: unknown) =>
  new RoomError({ code: "internal", message: `The room store could not ${operation}.` });

const errorTag = (cause: unknown): string | undefined =>
  typeof cause === "object" && cause !== null && "_tag" in cause
    ? String((cause as { readonly _tag?: unknown })._tag)
    : undefined;

const causeMessage = (cause: unknown): string => {
  if (cause instanceof Error) return cause.message;
  if (typeof cause === "string") return cause;
  if (typeof cause === "object" && cause !== null && "message" in cause) {
    const message = (cause as { readonly message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return String(cause);
};

const nestedCause = (cause: unknown): unknown => {
  if (typeof cause !== "object" || cause === null || !("cause" in cause)) return undefined;
  const nested = (cause as { readonly cause?: unknown }).cause;
  return nested === cause ? undefined : nested;
};

const findThreadNotFound = (cause: unknown, depth = 0): string | null => {
  if (depth > 8) return null;
  if (errorTag(cause) === "ProjectionStoreThreadNotFoundError") {
    return causeMessage(cause);
  }
  const nested = nestedCause(cause);
  return nested === undefined ? null : findThreadNotFound(nested, depth + 1);
};

const formatCauseChain = (cause: unknown, depth = 0): string => {
  if (depth > 8) return "";
  const message = causeMessage(cause).trim();
  const nested = nestedCause(cause);
  const nestedText = nested === undefined ? "" : formatCauseChain(nested, depth + 1);
  if (nestedText.length === 0) return message;
  return message.length === 0 ? nestedText : `${message} (${nestedText})`;
};

const threadRecordCheckError = (threadId: ThreadId) => (cause: unknown) => {
  const missingReason = findThreadNotFound(cause);
  if (missingReason !== null) {
    return new RoomError({
      code: "invalid_request",
      message: `The room references thread ${threadId}, which no longer exists (${missingReason}). Delete the room or repair the missing thread before binding this legacy room to a project.`,
    });
  }
  const detail = formatCauseChain(cause);
  return new RoomError({
    code: "internal",
    message: `The room store could not check active work on thread ${threadId}: ${detail.length > 0 ? detail : String(cause)}`,
  });
};

const SECRETS_FILE_PATH_PATTERN = /(?:^|[\\/])secrets[\\/]files[\\/][0-9a-f]{32}(?:$|[\\/])/iu;
const WINDOWS_DRIVE_ABSOLUTE_PATTERN = /^[a-zA-Z]:\//u;
const WINDOWS_DRIVE_RELATIVE_PATTERN = /^[a-zA-Z]:(?!\/)/u;

const normalizeLexicalSegments = (raw: string): ReadonlyArray<string> | null => {
  const parts = raw.replaceAll("\\", "/").split("/");
  const stack: Array<string> = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (stack.length === 0) return null;
      stack.pop();
      continue;
    }
    stack.push(part);
  }
  return stack;
};

/** Validates a `workspace_file` handoff pointer stays inside the bound project root, including realpath/symlink checks. */
export const isSafeWorkspaceFileEvidencePath = (
  rawPath: string,
  workspaceRoot: string | undefined,
): boolean => {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || rawPath.includes("\0")) return false;
  if (SECRETS_FILE_PATH_PATTERN.test(trimmed)) return false;
  if (workspaceRoot === undefined) return false;
  const trimmedRoot = workspaceRoot.trim();
  if (trimmedRoot.length === 0 || trimmedRoot.includes("\0")) return false;

  if (NodePath.sep === "/" && (trimmed.includes("\\") || trimmedRoot.includes("\\"))) {
    return false;
  }

  const normalized = trimmed.replaceAll("\\", "/");
  const normalizedRoot = trimmedRoot.replaceAll("\\", "/");
  if (
    normalized.startsWith("~") ||
    normalizedRoot.startsWith("~") ||
    trimmed.startsWith("\\\\") ||
    normalized.startsWith("//") ||
    trimmedRoot.startsWith("\\\\") ||
    normalizedRoot.startsWith("//") ||
    isUncOrNetworkPath(trimmed) ||
    isUncOrNetworkPath(trimmedRoot) ||
    WINDOWS_DRIVE_RELATIVE_PATTERN.test(normalized) ||
    WINDOWS_DRIVE_RELATIVE_PATTERN.test(normalizedRoot)
  ) {
    return false;
  }

  const isPosixAbsolute = normalized.startsWith("/");
  const isWindowsAbsolute = WINDOWS_DRIVE_ABSOLUTE_PATTERN.test(normalized);
  const isAbsolute = isPosixAbsolute || isWindowsAbsolute;
  let rel: string;
  if (isAbsolute) {
    const rootIsPosix = normalizedRoot.startsWith("/");
    const rootIsWindows = WINDOWS_DRIVE_ABSOLUTE_PATTERN.test(normalizedRoot);
    if (isPosixAbsolute !== rootIsPosix || isWindowsAbsolute !== rootIsWindows) return false;
    if (
      isWindowsAbsolute &&
      normalized.slice(0, 3).toLowerCase() !== normalizedRoot.slice(0, 3).toLowerCase()
    ) {
      return false;
    }
    const rootSegments = normalizeLexicalSegments(normalizedRoot);
    const pathSegments = normalizeLexicalSegments(normalized);
    if (rootSegments === null || pathSegments === null) return false;
    if (pathSegments.length <= rootSegments.length) return false;
    for (let i = 0; i < rootSegments.length; i += 1) {
      const left = isWindowsAbsolute && i === 0 ? pathSegments[i]!.toLowerCase() : pathSegments[i];
      const right = isWindowsAbsolute && i === 0 ? rootSegments[i]!.toLowerCase() : rootSegments[i];
      if (left !== right) return false;
    }
    rel = pathSegments.slice(rootSegments.length).join("/");
  } else {
    const relativeSegments = normalizeLexicalSegments(normalized);
    if (relativeSegments === null || relativeSegments.length === 0) return false;
    rel = relativeSegments.join("/");
  }

  if (rel.length === 0 || rel.startsWith("~") || SECRETS_FILE_PATH_PATTERN.test(rel)) {
    return false;
  }

  if (NodePath.isAbsolute(trimmedRoot)) {
    const normalizedCandidate = NodePath.join(trimmedRoot, ...rel.split("/"));
    const rawCandidate = isAbsolute ? normalized : joinPhysical(trimmedRoot, normalized);
    if (
      !isRealPathWithinRoot(normalizedCandidate, trimmedRoot) ||
      !isRealPathWithinRoot(rawCandidate, trimmedRoot)
    ) {
      return false;
    }
    const canonicalRoot = canonicalizeWithExistingAncestor(trimmedRoot);
    const canonicalTarget = canonicalizeWithExistingAncestor(normalizedCandidate);
    const canonicalRawTarget = canonicalizeWithExistingAncestor(rawCandidate);
    if (canonicalRoot === null || canonicalTarget === null || canonicalRawTarget === null) {
      return false;
    }
    for (const target of [canonicalTarget, canonicalRawTarget]) {
      if (target === canonicalRoot) return false;
      const canonicalRel = NodePath.relative(canonicalRoot, target).replaceAll("\\", "/");
      if (
        canonicalRel.length === 0 ||
        canonicalRel === ".." ||
        canonicalRel.startsWith("../") ||
        NodePath.isAbsolute(canonicalRel) ||
        canonicalRel.startsWith("~") ||
        SECRETS_FILE_PATH_PATTERN.test(canonicalRel)
      ) {
        return false;
      }
    }
  }

  return true;
};

/** 移交单的确定性正文：时间线与上下文块都读这一份，结构化字段另存在条目上。 */
const handoffText = (handoff: RoomTellHandoff): string =>
  [
    `Done: ${handoff.done}`,
    `Evidence: ${
      handoff.evidence.length === 0
        ? "None."
        : handoff.evidence
            .map((evidence) =>
              evidence.kind === "file"
                ? `${evidence.path} @ ${evidence.commit}`
                : evidence.kind === "workspace_file"
                  ? `${evidence.path}${evidence.line === undefined ? "" : `:${evidence.line}`}`
                  : evidence.kind === "message"
                    ? `message ${evidence.messageId} in ${evidence.threadId}`
                    : evidence.url,
            )
            .join("; ")
    }`,
    `Open questions: ${handoff.openQuestions.length === 0 ? "None." : handoff.openQuestions.join("; ")}`,
    `Next step: ${handoff.nextStep}`,
    ...(handoff.pin === undefined ? [] : [`Pin: ${handoff.pin}`]),
  ].join("\n");

const make = Effect.fn("RoomService.make")(function* (options: ResolvedRoomServiceOptions) {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const maybeManagedFolders = yield* Effect.serviceOption(
    ManagedProjectFolders.ManagedProjectFolders,
  );
  const maybeProviderSessions = yield* Effect.serviceOption(
    ProviderSessionManager.ProviderSessionManagerV2,
  );
  const maybeMcpRegistry = yield* Effect.serviceOption(McpSessionRegistry.McpSessionRegistry);
  const maybeMcpGateway = yield* Effect.serviceOption(McpGateway.McpGateway);
  const maybeIsolatedSessions = yield* Effect.serviceOption(IsolatedTurnSessionPort);
  const maybeAdapterRegistry = yield* Effect.serviceOption(
    ProviderAdapterRegistry.ProviderAdapterRegistryV2,
  );
  const isolatedSessions: IsolatedTurnSessionPortShape = Option.isSome(maybeIsolatedSessions)
    ? maybeIsolatedSessions.value
    : Option.isSome(maybeAdapterRegistry)
      ? yield* makeIsolatedTurnSessionPort(maybeAdapterRegistry.value)
      : {
          runIsolatedTurn: (request) =>
            Effect.fail(
              new IsolatedSessionUnsupportedDriverError({
                driver: ProviderDriverKind.make(request.modelSelection.instanceId),
                instanceId: request.modelSelection.instanceId,
                detail:
                  "IsolatedTurnSessionPort is not configured with a certified provider adapter.",
              }),
            ),
          stopSessionsForRoom: () => Effect.succeed([]),
        };
  const roomWriteLock = Option.getOrElse(yield* Effect.serviceOption(RoomWriteLock), () =>
    makeRoomWriteLock(),
  );
  const threadModeRaise = yield* makeRoomThreadModeRaise(serverSettings);
  const random = yield* SecureRandom.SecureRandom;
  const locks = yield* KeyedLock.make<string>();
  const serviceScope = yield* Effect.scope;
  // 不合格的移交单按（房间，线程）计纠正次数；进程内足够，条数有界。
  const tellCorrections = new Map<string, number>();
  const pendingSessionRotations = new Set<string>();
  const sessionKeyOf = (roomId: string, memberId: string): string => `${roomId}\u0000${memberId}`;

  const isPendingSyntheticThreadId = (threadId: ThreadId | string): boolean =>
    (threadId as string).startsWith("pending:");

  const authorizeAction = (action: import("@n9tools/contracts").RoomActionName) =>
    authorizeRoomAction(action).pipe(
      Effect.mapError((err) => new RoomError({ code: "forbidden", message: err.message })),
    );

  const captureRoomThreadFences = Effect.fn("RoomService.captureRoomThreadFences")(function* (
    roomId: RoomId,
    epoch: number,
    routeGeneration: number,
    threadIds: ReadonlyArray<string>,
  ) {
    const fences: Array<ThreadStopFence> = [];
    const seen = new Set<string>();
    for (const rawId of threadIds) {
      if (isPendingSyntheticThreadId(rawId) || seen.has(rawId)) continue;
      seen.add(rawId);
      const threadId = ThreadId.make(rawId);
      const read = yield* threads
        .getThreadRecords(threadId, ["runs", "providerThreads", "providerTurns"])
        .pipe(
          Effect.map((records) => ({ records, captureUnknown: false as const })),
          Effect.catchCause(() => Effect.succeed({ records: null, captureUnknown: true as const })),
        );
      fences.push(
        captureThreadStopFence({
          threadId,
          records: read.records as unknown as ThreadStopRecords,
          captureUnknown: read.captureUnknown,
          roomId,
          epoch,
          routeGeneration,
        }),
      );
    }
    return fences;
  });

  const persistRoomStopFences = Effect.fn("RoomService.persistRoomStopFences")(function* (
    fences: ReadonlyArray<ThreadStopFence>,
    nowIso: string,
    reason: string | undefined,
  ) {
    for (const fence of fences) {
      yield* persistThreadStopIntent(sql, fence, {
        stopDelegatedTasks: true,
        reason,
        nowIso,
        forceAfterMs: options.stopWaitTimeoutMs,
      }).pipe(Effect.mapError((cause) => toRoomError("persist room stop intent")(cause)));
    }
  });

  const executeRoomStopFences = Effect.fn("RoomService.executeRoomStopFences")(function* (
    roomId: RoomId,
    fences: ReadonlyArray<ThreadStopFence>,
    reason: string | undefined,
    optionsOverride?: { readonly stopIsolatedSessions?: boolean },
  ) {
    const providerSessions = Option.getOrUndefined(
      Option.isSome(maybeProviderSessions)
        ? maybeProviderSessions
        : yield* Effect.serviceOption(ProviderSessionManager.ProviderSessionManagerV2),
    );
    const mcpRegistry = Option.getOrUndefined(
      Option.isSome(maybeMcpRegistry)
        ? maybeMcpRegistry
        : yield* Effect.serviceOption(McpSessionRegistry.McpSessionRegistry),
    );
    const gateway = Option.getOrUndefined(
      Option.isSome(maybeMcpGateway)
        ? maybeMcpGateway
        : yield* Effect.serviceOption(McpGateway.McpGateway),
    );
    const confirmedIsolatedSessions =
      optionsOverride?.stopIsolatedSessions === true
        ? yield* isolatedSessions.stopSessionsForRoom(roomId).pipe(Effect.orElseSucceed(() => []))
        : [];
    const confirmedThreads: Array<ThreadId> = [];
    const unconfirmed: Array<ThreadId> = [];
    for (const fence of fences) {
      const outcome = yield* executeThreadStop({
        fence,
        effectId: roomStopEffectId(fence),
        threads,
        providerSessions,
        mcpRegistry,
        gateway,
        stopDelegatedTasks: true,
        reason,
        waitTimeoutMs: options.stopWaitTimeoutMs,
      }).pipe(
        Effect.catchCause(() =>
          Effect.succeed({ status: "unconfirmed" as const, forced: false } as const),
        ),
      );
      if (
        outcome.status === "terminal" ||
        outcome.status === "stopped" ||
        outcome.status === "forced"
      ) {
        confirmedThreads.push(fence.threadId);
      } else {
        unconfirmed.push(fence.threadId);
      }
    }
    return {
      roomId,
      confirmedThreads,
      confirmedIsolatedSessions,
      unconfirmed,
    } satisfies RoomStopReceipt;
  });

  const threadShell = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.mapError(toRoomError("read a member thread")),
      Effect.orElseSucceed(() => null),
    );

  const readHostThreadRuntimeMode = Effect.fn("RoomService.readHostThreadRuntimeMode")(function* (
    roomId: RoomId,
  ) {
    const rows = yield* sql<{
      readonly host_thread_id: string | null;
      readonly host_runtime_mode: string | null;
    }>`
        SELECT r.host_thread_id, pt.runtime_mode AS host_runtime_mode
        FROM rooms r
        LEFT JOIN orchestration_v2_projection_threads pt
          ON pt.thread_id = r.host_thread_id AND pt.deleted_at IS NULL
        WHERE r.room_id = ${roomId}
        LIMIT 1
      `.pipe(Effect.orElseSucceed(() => []));
    const row = rows[0];
    const hostShell = row?.host_thread_id
      ? yield* threadShell(ThreadId.make(row.host_thread_id))
      : null;
    if (hostShell !== null && hostShell.deletedAt === null) return hostShell.runtimeMode;
    return Option.getOrElse(runtimeModeDecode(row?.host_runtime_mode ?? ""), () => {
      return "approval-required" as const;
    });
  });

  const readRoomRuntimeBounds = Effect.fn("RoomService.readRoomRuntimeBounds")(function* (
    roomId: RoomId,
  ) {
    return {
      hostThreadRuntimeMode: yield* readHostThreadRuntimeMode(roomId),
      orgCeiling: serverSettings.managedPolicy?.limits?.maxRuntimeMode,
    };
  });

  const clampRoomThreadsToCeiling = Effect.fn("RoomService.clampRoomThreadsToCeiling")(function* (
    roomId: RoomId,
    ceiling: RuntimeMode,
    onlyProjectId?: ProjectId,
  ) {
    const activeThreads =
      onlyProjectId === undefined
        ? yield* sql<{ readonly thread_id: string }>`
            SELECT rit.thread_id
            FROM room_instance_threads rit
            JOIN room_member_instances rmi ON rmi.instance_id = rit.instance_id
            WHERE rit.room_id = ${roomId}
              AND rit.binding_status = 'active'
              AND rmi.status <> 'removed'
          `.pipe(Effect.orElseSucceed(() => []))
        : yield* sql<{ readonly thread_id: string }>`
            SELECT rit.thread_id
            FROM room_instance_threads rit
            JOIN room_member_instances rmi ON rmi.instance_id = rit.instance_id
            WHERE rit.room_id = ${roomId}
              AND rit.project_id = ${onlyProjectId}
              AND rit.binding_status = 'active'
              AND rmi.status <> 'removed'
          `.pipe(Effect.orElseSucceed(() => []));
    const dispatchThreads = yield* (
      onlyProjectId === undefined
        ? sql<{ readonly thread_id: string }>`
            SELECT thread_id FROM room_dispatch_attempts
            WHERE room_id = ${roomId} AND thread_id IS NOT NULL AND live = 1
          `
        : sql<{ readonly thread_id: string }>`
            SELECT thread_id FROM room_dispatch_attempts
            WHERE room_id = ${roomId}
              AND project_id = ${onlyProjectId}
              AND thread_id IS NOT NULL
              AND live = 1
          `
    ).pipe(Effect.orElseSucceed(() => []));
    const threadIds = [
      ...new Set([
        ...activeThreads.map((row) => ThreadId.make(row.thread_id)),
        ...dispatchThreads.map((row) => ThreadId.make(row.thread_id)),
      ]),
    ];
    for (const threadId of threadIds) {
      const records = yield* threads.getThreadRecords(threadId, []).pipe(Effect.option);
      if (Option.isNone(records)) continue;
      const target = threadRuntimeModeTransition({
        currentRuntimeMode: records.value.thread.runtimeMode,
        previousCeiling: ceiling,
        nextCeiling: ceiling,
        elevated: true,
      });
      if (target === null) continue;
      yield* threads
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make(`room-clamp:${threadId}:${target}:${yield* random.uuidV4()}`),
          threadId,
          runtimeMode: target,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Room thread runtime mode clamp failed.", {
              threadId,
              target,
              cause,
            }),
          ),
        );
    }
  });

  const syncRoomThreadRuntimeModes = Effect.fn("RoomService.syncRoomThreadRuntimeModes")(function* (
    roomId: RoomId,
    previousRoomCeiling: RuntimeMode,
    nextRoomCeiling: RuntimeMode,
  ) {
    const roomRows = yield* sql<{
      readonly project_binding: string;
      readonly archived_at: string | null;
    }>`
        SELECT project_binding, archived_at FROM rooms WHERE room_id = ${roomId} LIMIT 1
      `.pipe(Effect.orElseSucceed(() => []));
    const roomRow = roomRows[0];
    if (
      roomRow === undefined ||
      roomRow.project_binding !== "project" ||
      roomRow.archived_at !== null
    ) {
      return;
    }
    const bounds = yield* readRoomRuntimeBounds(roomId);
    const boundedPreviousRoomCeiling = memberThreadRuntimeCeiling(
      previousRoomCeiling,
      bounds.hostThreadRuntimeMode,
      bounds.orgCeiling,
    );
    const boundedNextRoomCeiling = memberThreadRuntimeCeiling(
      nextRoomCeiling,
      bounds.hostThreadRuntimeMode,
      bounds.orgCeiling,
    );
    const folderRows = yield* sql<{
      readonly project_id: string;
      readonly access: string;
    }>`
        SELECT project_id, access FROM room_folders
        WHERE room_id = ${roomId}
        ORDER BY sort_order ASC, project_id ASC
      `.pipe(Effect.orElseSucceed(() => []));
    const mounts = folderRows.map((row) => ({
      projectId: ProjectId.make(row.project_id),
      access: row.access === "read-only" ? ("read-only" as const) : ("read-write" as const),
    }));
    const boundProjectId = mounts[0]?.projectId ?? null;
    const memberRows = yield* sql<{
      readonly thread_id: string;
      readonly project_id: string;
      readonly binding_kind: string;
      readonly baseline_json: string;
      readonly overrides_json: string;
      readonly folder_access_json: string;
    }>`
        SELECT rit.thread_id, rit.project_id, rit.binding_kind,
               rmi.baseline_json, rmi.overrides_json, rmi.folder_access_json
        FROM room_instance_threads rit
        JOIN room_member_instances rmi
          ON rmi.room_id = rit.room_id AND rmi.instance_id = rit.instance_id
        WHERE rit.room_id = ${roomId}
          AND rit.binding_status = 'active'
          AND rmi.status = 'active'
      `.pipe(Effect.orElseSucceed(() => []));
    const planned = new Map<
      string,
      {
        readonly threadId: ThreadId;
        readonly previousCeiling: RuntimeMode;
        readonly nextCeiling: RuntimeMode;
        readonly elevated: boolean;
      }
    >();
    for (const row of memberRows) {
      if (row.thread_id.startsWith("pending:")) continue;
      const baseline = baselineSpecJsonDecode(row.baseline_json);
      const overrides = memberOverridesJsonDecode(row.overrides_json);
      if (Option.isNone(baseline) || Option.isNone(overrides)) continue;
      const folderAccess = Option.getOrElse(
        memberFolderAccessJsonDecode(row.folder_access_json),
        (): MemberFolderAccess => ({ kind: "none" }),
      );
      const effectiveFolders =
        boundProjectId === null
          ? effectiveInstanceFolders(mounts, folderAccess)
          : effectiveInstanceFoldersForBoundProject(mounts, folderAccess, boundProjectId);
      const allowedByProject = new Map(
        effectiveFolders.map((entry) => [String(entry.projectId), entry.access]),
      );
      const elevated = threadAllowsElevatedRuntimeMode(
        row.binding_kind,
        allowedByProject.get(row.project_id),
      );
      const previousCeiling = resolveEffectiveMemberConfig(
        baseline.value,
        overrides.value,
        boundedPreviousRoomCeiling,
      ).effectiveRuntimeModeLimit;
      const nextCeiling = resolveEffectiveMemberConfig(
        baseline.value,
        overrides.value,
        boundedNextRoomCeiling,
      ).effectiveRuntimeModeLimit;
      planned.set(row.thread_id, {
        threadId: ThreadId.make(row.thread_id),
        previousCeiling,
        nextCeiling,
        elevated,
      });
    }
    const dispatchRows = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM room_dispatch_attempts
        WHERE room_id = ${roomId} AND thread_id IS NOT NULL AND live = 1
      `.pipe(Effect.orElseSucceed(() => []));
    for (const row of dispatchRows) {
      if (planned.has(row.thread_id) || row.thread_id.startsWith("pending:")) continue;
      planned.set(row.thread_id, {
        threadId: ThreadId.make(row.thread_id),
        previousCeiling: boundedNextRoomCeiling,
        nextCeiling: boundedNextRoomCeiling,
        elevated: true,
      });
    }
    for (const plan of planned.values()) {
      const records = yield* threads.getThreadRecords(plan.threadId, []).pipe(Effect.option);
      if (Option.isNone(records)) continue;
      const target = threadRuntimeModeTransition({
        currentRuntimeMode: records.value.thread.runtimeMode,
        previousCeiling: plan.previousCeiling,
        nextCeiling: plan.nextCeiling,
        elevated: plan.elevated,
      });
      if (target === null) continue;
      yield* threads
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make(
            `room-clamp:${plan.threadId}:${target}:${yield* random.uuidV4()}`,
          ),
          threadId: plan.threadId,
          runtimeMode: target,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Room thread runtime mode clamp failed.", {
              threadId: plan.threadId,
              target,
              cause,
            }).pipe(
              Effect.andThen(
                threadModeRaise.refused({
                  threadId: plan.threadId,
                  mode: records.value.thread.runtimeMode,
                  target,
                }),
              ),
            ),
          ),
        );
    }
  });

  /** Resolves pinned effective config from room_member_instances.(baseline_json, overrides_json) + room ceiling; never reads active template head. */
  const loadInstanceEffectiveConfig = Effect.fn("RoomService.loadInstanceEffectiveConfig")(
    function* (
      roomId: RoomId,
      instanceId: string,
      roomCeiling: RuntimeMode,
      bounds?: {
        readonly hostThreadRuntimeMode?: RuntimeMode | undefined;
        readonly orgCeiling?: RuntimeMode | undefined;
      },
    ) {
      const rows = yield* sql<{
        readonly baseline_json: string;
        readonly overrides_json: string;
        readonly folder_access_json: string;
      }>`
        SELECT baseline_json, overrides_json, folder_access_json
        FROM room_member_instances
        WHERE room_id = ${roomId} AND instance_id = ${instanceId}
        LIMIT 1
      `.pipe(Effect.mapError(toRoomError("read member instance config")));
      const row = rows[0];
      if (row === undefined) return null;
      const parsedSpec = baselineSpecJsonDecode(row.baseline_json);
      if (Option.isNone(parsedSpec)) return null;
      const overrides = Option.getOrElse(
        memberOverridesJsonDecode(row.overrides_json),
        (): RoomMemberOverrides => ({}),
      );
      const folderAccess = Option.getOrElse(
        memberFolderAccessJsonDecode(row.folder_access_json),
        (): MemberFolderAccess => ({ kind: "none" }),
      );
      const effectiveRoomCeiling = memberThreadRuntimeCeiling(
        roomCeiling,
        bounds?.hostThreadRuntimeMode,
        bounds?.orgCeiling,
      );
      return {
        effective: resolveEffectiveMemberConfig(parsedSpec.value, overrides, effectiveRoomCeiling),
        folderAccess,
      };
    },
  );

  const validateRoomModelForProject = Effect.fn("RoomService.validateRoomModelForProject")(
    function* (projectId: ProjectId, selection: ModelSelection | null) {
      const rows = yield* sql<{ readonly workspace_root: string }>`
        SELECT workspace_root FROM projection_projects
        WHERE project_id = ${projectId} AND deleted_at IS NULL
        LIMIT 1
      `.pipe(Effect.mapError(toRoomError("read a project")));
      const project = rows[0];
      if (project === undefined) {
        return yield* fail("not_found", "That project folder was not found.");
      }
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(toRoomError("read settings")),
      );
      const rawProviders = yield* providerRegistry.getProviders;
      const providers = withWorkspaceProviderModels(rawProviders, project.workspace_root);
      const check = validateRoomModelSelection({
        selection,
        settings,
        providers,
        projectId,
        workspaceRoot: project.workspace_root,
        allowProjectEnabled: true,
      });
      if (!check.ok || check.normalizedSelection === null) {
        const issue = check.issue ?? {
          code: "default_model_missing",
          message: ROOM_DEFAULT_MODEL_MISSING_MESSAGE,
        };
        return yield* fail(issue.code, issue.message);
      }
      return check.normalizedSelection;
    },
  );

  const validateGlobalRoomModel = Effect.fn("RoomService.validateGlobalRoomModel")(function* (
    selection: ModelSelection | null,
  ) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(toRoomError("read settings")),
    );
    const providers = yield* providerRegistry.getProviders;
    const check = validateRoomModelSelection({
      selection,
      settings,
      providers,
      projectId: null,
      allowProjectEnabled: true,
    });
    if (!check.ok || check.normalizedSelection === null) {
      const issue = check.issue ?? {
        code: "default_model_missing",
        message: ROOM_DEFAULT_MODEL_MISSING_MESSAGE,
      };
      return yield* fail(issue.code, issue.message);
    }
    return check.normalizedSelection;
  });

  const allocateZeroFolderScratch = Effect.fn("RoomService.allocateZeroFolderScratch")(function* (
    _roomId: RoomId,
    threadId: ThreadId,
    label: string,
  ) {
    if (Option.isNone(maybeManagedFolders)) {
      return yield* fail(
        "internal",
        "ManagedProjectFolders is unavailable; cannot allocate an isolated zero-folder scratch directory.",
      );
    }
    const ensured = yield* maybeManagedFolders.value.ensureScratchProject.pipe(
      Effect.mapError(
        (err) =>
          new RoomError({
            code: "internal",
            message: `Failed to ensure zero-folder scratch project: ${err.message}`,
          }),
      ),
    );
    const scratchProjectId = ensured.projectId;
    const folderOpt = yield* maybeManagedFolders.value
      .folderForThread({ projectId: scratchProjectId, threadId, text: label })
      .pipe(
        Effect.mapError(
          (err) =>
            new RoomError({
              code: "internal",
              message: `Failed to allocate isolated scratch directory for thread ${threadId}: ${err.message}`,
            }),
        ),
      );
    if (Option.isNone(folderOpt) || folderOpt.value.trim().length === 0) {
      return yield* fail(
        "internal",
        `Failed to allocate isolated scratch directory for thread ${threadId}.`,
      );
    }
    return {
      projectId: scratchProjectId,
      scratchDir: folderOpt.value.trim(),
    };
  });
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

  const archivedFailure = fail("invalid_request", "The room is archived. Restore it first.");
  const lockRoom = <A, E, R>(roomId: string, effect: Effect.Effect<A, E, R>) =>
    roomWriteLock.withRoomWrite(roomId, effect);
  const lockBots = <A, E, R>(effect: Effect.Effect<A, E, R>) => locks.withLock("bots", effect);
  // Repositories in this folder declare SqlClient so they stay testable; the service supplies it.
  const provideSql = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
    effect.pipe(Effect.provideService(SqlClient.SqlClient, sql));

  const readBotRow = (botId: string) =>
    sql<BotRow>`
      SELECT
        t.template_id,
        t.name,
        t.name_key,
        t.status,
        t.head_version,
        v.spec_json,
        t.created_at,
        t.updated_at
      FROM bot_templates t
      JOIN bot_template_versions v
        ON v.template_id = t.template_id AND v.version = t.head_version
      WHERE (t.template_id = ${botId} OR t.template_id = ${`tpl:legacy:${botId}`})
        AND t.status = 'active'
        AND CASE WHEN json_valid(t.source_json) THEN json_extract(t.source_json, '$.kind') END IS NOT 'bot_snapshot'
      LIMIT 1
    `.pipe(
      Effect.mapError(toRoomError("read a bot template")),
      Effect.map((rows) => rows[0]),
    );

  const botOfRow = (row: BotRow): RoomBot => {
    const spec = templateSpecDecode(parseJson(row.spec_json));
    const parsedSpec = Option.isSome(spec) ? spec.value : null;
    return {
      id: BotId.make(row.template_id),
      name: row.name,
      persona: parsedSpec?.persona ?? "",
      defaultModel: parsedSpec?.defaultModel ?? {
        instanceId: ProviderInstanceId.make("unconfigured"),
        model: "unavailable",
      },
      runtimeModeLimit: parsedSpec?.runtimeModeLimit ?? "approval-required",
      admin: false,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(parsedSpec?.avatar ? { avatar: parsedSpec.avatar } : {}),
    };
  };

  const readRoomRow = (roomId: string) =>
    sql<RoomRow>`
      SELECT rooms.*, host_pt.runtime_mode AS host_runtime_mode
      FROM rooms
      LEFT JOIN orchestration_v2_projection_threads host_pt
        ON host_pt.thread_id = rooms.host_thread_id AND host_pt.deleted_at IS NULL
      WHERE rooms.room_id = ${roomId}
      LIMIT 1
    `.pipe(
      Effect.mapError(toRoomError("read a room")),
      Effect.map((rows) => rows[0]),
    );

  const readRoomFolderRows = (roomId: string) =>
    sql<RoomFolderRow>`
      SELECT room_id, project_id, access, mounted_at, sort_order
      FROM room_folders
      WHERE room_id = ${roomId}
      ORDER BY sort_order ASC, project_id ASC
    `.pipe(Effect.mapError(toRoomError("read room folders")));

  const roomOfRow = (
    row: RoomRow,
    folderRows: ReadonlyArray<RoomFolderRow>,
  ): RoomSummary["room"] => {
    const mountedFolders: Array<RoomFolderMount> = folderRows.map((f) => ({
      projectId: ProjectId.make(f.project_id),
      access: f.access === "read-only" ? "read-only" : "read-write",
      mountedAt: f.mounted_at,
      sortOrder: f.sort_order,
    }));
    const folders = mountedFolders.map((f) => f.projectId);
    const isZeroFolder = mountedFolders.length === 0;
    const compatProjectId = folders[0] ?? ZERO_FOLDER_COMPAT_PROJECT_ID;
    const compatHostThreadId = row.host_thread_id
      ? ThreadId.make(row.host_thread_id)
      : ThreadId.make(`room-host:${row.room_id}`);
    const replyPolicy = row.reply_policy as RoomSummary["room"]["replyPolicy"];
    const runtimeModeCeiling = Option.getOrElse(
      runtimeModeDecode(row.runtime_mode_ceiling),
      () => "approval-required" as const,
    );
    const hostThreadRuntimeMode = Option.getOrElse(
      runtimeModeDecode(row.host_runtime_mode ?? ""),
      () => "approval-required" as const,
    );
    const orchestration: RoomOrchestrationPolicy = Option.getOrElse(
      orchestrationDecode(parseJson(row.orchestration_json)),
      (): RoomOrchestrationPolicy => ({
        mode: "router",
        replyPolicy,
        handoffLimit: row.handoff_limit,
      }),
    );
    const allowHandoffWithinCeiling = orchestration.allowHandoffWithinCeiling ?? true;
    return {
      id: RoomId.make(row.room_id),
      name: row.name,
      projectId: compatProjectId,
      folders,
      hostThreadId: compatHostThreadId,
      replyPolicy,
      handoffLimit: row.handoff_limit,
      epoch: row.epoch,
      paused: row.paused !== 0,
      archivedAt: row.archived_at ?? null,
      mountedFolders,
      runtimeModeCeiling,
      hostThreadRuntimeMode,
      orchestration,
      allowHandoffWithinCeiling,
      routeGeneration: row.route_generation,
      metadataVersion: row.metadata_version,
      isZeroFolder,
      hasHostThread: row.host_thread_id !== null,
      projectBinding: row.project_binding === "project" ? "project" : "legacy",
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  };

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
      SELECT
        m.instance_id,
        m.room_id,
        m.template_id,
        m.pinned_version,
        m.status,
        m.display_name,
        m.baseline_json,
        m.overrides_json,
        m.folder_access_json,
        m.capabilities_json,
        m.current_thread_id,
        m.heartbeat_json,
        m.source_bot_id,
        m.joined_at,
        json_extract(pt.payload_json, '$.runtimeMode') AS thread_runtime_mode,
        (
          SELECT json_group_array(json_object('projectId', t.project_id, 'threadId', t.thread_id))
          FROM room_instance_threads t
          WHERE t.room_id = m.room_id
            AND t.instance_id = m.instance_id
            AND t.binding_status = 'active'
        ) AS threads_json
      FROM room_member_instances m
      LEFT JOIN orchestration_v2_projection_threads pt ON pt.thread_id = m.current_thread_id
      WHERE m.room_id = ${roomId} AND m.status <> 'removed'
      ORDER BY m.joined_at, m.instance_id
    `.pipe(Effect.mapError(toRoomError("read room members")));

  const memberOfRow = (row: MemberRow): RoomMember => {
    const heartbeat = decodeHeartbeat(row.heartbeat_json);
    const decodedThreads = decodeMemberThreads(row.threads_json);
    const threadId = ThreadId.make(
      row.current_thread_id ?? decodedThreads[0]?.threadId ?? `pending:${row.instance_id}`,
    );
    const overrides = Option.getOrElse(
      overridesDecode(parseJson(row.overrides_json)),
      () => ({}) as RoomMemberOverrides,
    );
    const folderAccess = Option.getOrElse(
      folderAccessDecode(parseJson(row.folder_access_json)),
      () => ({ kind: "all_mounted" }) as MemberFolderAccess,
    );
    const capabilities = Option.getOrElse(
      capabilitiesDecode(parseJson(row.capabilities_json)),
      () => [...DEFAULT_MEMBER_CAPABILITIES],
    );
    const status: RoomMemberStatus = row.status === "removed" ? "removed" : "active";
    const sourceBotId = row.source_bot_id === null ? null : BotId.make(row.source_bot_id);
    const baseline = baselineSpecJsonDecode(row.baseline_json);
    const baselineDefaultModel = Option.isSome(baseline) ? baseline.value.defaultModel : undefined;
    const baselineRuntimeModeLimit = Option.isSome(baseline)
      ? baseline.value.runtimeModeLimit
      : undefined;
    const defaultModel =
      overrides.defaultModel?.mode === "override"
        ? overrides.defaultModel.value
        : baselineDefaultModel;
    return {
      roomId: RoomId.make(row.room_id),
      memberId: RoomMemberId.make(row.instance_id),
      kind: "bot",
      botId: sourceBotId ?? BotId.make(row.template_id),
      threadId,
      threads: decodedThreads,
      name: row.display_name,
      joinedAt: row.joined_at,
      ...(heartbeat === undefined ? {} : { heartbeat }),
      instanceId: RoomMemberInstanceId.make(row.instance_id),
      templateId: BotTemplateId.make(row.template_id),
      pinnedVersion: BotTemplateVersionNumber.make(row.pinned_version),
      status,
      folderAccess,
      capabilities: [...capabilities],
      overrides,
      ...(defaultModel === undefined ? {} : { defaultModel }),
      ...(baselineDefaultModel === undefined ? {} : { baselineDefaultModel }),
      ...(baselineRuntimeModeLimit === undefined ? {} : { baselineRuntimeModeLimit }),
      origin: sourceBotId === null ? "template_member" : "bot_member",
      sourceBotId,
    };
  };

  const humanMemberOfRoom = (roomRow: RoomRow, room: RoomSummary["room"]): RoomMember => ({
    roomId: room.id,
    memberId: RoomMemberId.make("human:room"),
    kind: "human",
    botId: null,
    threadId: room.hostThreadId,
    threads:
      roomRow.host_thread_id !== null && room.folders.length > 0
        ? [{ projectId: room.projectId, threadId: room.hostThreadId }]
        : [],
    name: roomRow.human_name,
    joinedAt: roomRow.created_at,
  });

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
    options?: { readonly bumpRouteGeneration?: boolean },
  ) {
    // 缺失的状态行按当前状态补建；只做 UPDATE 会让恢复出来的空状态永远落不了库。
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const prevRows = yield* sql<{ readonly paused: number; readonly epoch: number }>`
            SELECT paused, epoch FROM rooms WHERE room_id = ${state.roomId} LIMIT 1
          `.pipe(Effect.mapError(toRoomError("read room route generation state")));
          const prev = prevRows[0];
          const structuralChange =
            options?.bumpRouteGeneration === true ||
            (prev !== undefined &&
              (prev.epoch !== state.epoch || (prev.paused !== 0) !== state.paused));

          yield* sql`
            INSERT INTO room_route_state (
              room_id, epoch, last_sequence, human_utterance_count, handoff_count, handoff_limit,
              paused, stop_reason, watermarks_json, pending_json, open_asks_json, open_tells_json,
              human_utterances_json, delivered_json, command_receipts_json, route_state_version, updated_at
            ) VALUES (
              ${state.roomId}, ${state.epoch}, ${state.lastSequence}, ${state.humanUtteranceCount},
              ${state.handoffCount}, ${state.handoffLimit}, ${state.paused ? 1 : 0},
              ${state.stopReason}, ${json(state.watermarks)}, ${json(state.pending)},
              ${json(state.openAsks)}, ${json(state.openTells)}, ${json(state.humanUtterances)},
              ${json(state.delivered)}, ${json(state.commandReceipts)}, 2, ${updatedAt}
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
              route_state_version = 2,
              updated_at = excluded.updated_at
          `.pipe(Effect.mapError(toRoomError("save room routing state")));

          for (const utterance of state.humanUtterances) {
            yield* sql`
              INSERT OR IGNORE INTO room_human_utterances (
                room_id, utterance_number, message_id, author_name, text, event_sequence, created_at,
                thread_id
              ) VALUES (
                ${state.roomId}, ${utterance.utteranceNumber}, ${utterance.messageId},
                ${utterance.authorName}, ${utterance.text}, ${utterance.eventSequence},
                ${utterance.createdAt}, ${utterance.threadId ?? null}
              )
            `.pipe(Effect.mapError(toRoomError("persist room human utterance")));
          }

          yield* sql`
            UPDATE rooms
            SET
              paused = ${state.paused ? 1 : 0},
              epoch = ${state.epoch},
              route_generation = route_generation + ${structuralChange ? 1 : 0},
              updated_at = ${updatedAt}
            WHERE room_id = ${state.roomId}
          `.pipe(Effect.mapError(toRoomError("sync a room's route state")));
          if (structuralChange) {
            const roomDispatchRows = yield* collectAndTombstoneRoomDispatchThreads(sql, {
              roomId: state.roomId,
              nowIso: updatedAt,
            }).pipe(Effect.mapError(toRoomError("tombstone active dispatch threads")));
            if (roomDispatchRows.length > 0) {
              const roomStateRows = yield* sql<{
                readonly epoch: number;
                readonly route_generation: number;
              }>`
                SELECT epoch, route_generation FROM rooms
                WHERE room_id = ${state.roomId}
                LIMIT 1
              `.pipe(Effect.mapError(toRoomError("read room route state")));
              const fences = yield* captureRoomThreadFences(
                RoomId.make(state.roomId),
                roomStateRows[0]?.epoch ?? state.epoch,
                roomStateRows[0]?.route_generation ?? 0,
                roomDispatchRows.map((row) => row.thread_id),
              );
              yield* persistRoomStopFences(
                fences,
                updatedAt,
                state.paused ? "Room stopped" : "Room resumed",
              );
            }
          }
        }),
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
   * Resolves the folder a bot named for one request against the room folders that member instance
   * is authorized to access via `effectiveInstanceFolders`.
   */
  const resolveFolder = Effect.fn("RoomService.resolveFolder")(function* (
    loaded: LoadedRoom,
    member: Pick<RoomMember, "memberId" | "name"> & {
      readonly folderAccess?: MemberFolderAccess | undefined;
    },
    raw: string,
  ) {
    const roomFolderRows = yield* readRoomFolders(loaded.room);
    const mounted = loaded.room.mountedFolders ?? [];
    const memberAccess: MemberFolderAccess = member.folderAccess ?? { kind: "all_mounted" };
    const effective =
      loaded.room.projectBinding === "project"
        ? effectiveInstanceFoldersForBoundProject(mounted, memberAccess, loaded.room.projectId)
        : effectiveInstanceFolders(mounted, memberAccess);
    const allowedIds = new Set(effective.map((entry) => entry.projectId as string));
    const candidates = roomFolderRows.filter((row) => allowedIds.has(row.project_id));
    const allowed = `Folders ${member.name} may use: ${candidates.map(folderLabel).join(", ") || "none"}.`;
    const matches = matchFolder(candidates, raw);
    if (matches.length === 1) return ProjectId.make(matches[0]!.project_id);
    if (matches.length > 1) {
      return yield* fail(
        "conflict",
        `Two folders are named ${raw}. Name the folder by id: ${matches.map(folderLabel).join(", ")}.`,
      );
    }
    const elsewhere = matchFolder(yield* readProjects(), raw);
    if (elsewhere.length > 0) {
      return yield* fail(
        "folder_not_allowed",
        `${member.name} may not work in ${raw}: it is not one of this room's folders. ${allowed}`,
      );
    }
    return yield* fail("not_found", `No folder named ${raw} was found. ${allowed}`);
  });

  const loadMembers = Effect.fn("RoomService.loadMembers")(function* (
    roomRow: RoomRow,
    room: RoomSummary["room"],
  ) {
    const rows = yield* readMembers(room.id);
    const resolved = yield* Effect.forEach(
      rows,
      (row) => {
        if (row.thread_runtime_mode !== null) {
          return Effect.succeed({
            row,
            runtimeMode: row.thread_runtime_mode as RoomRouteMember["runtimeMode"],
          });
        }
        const effectiveThreadId = row.current_thread_id;
        if (effectiveThreadId === null) {
          const spec = templateSpecDecode(parseJson(row.baseline_json));
          const overrides = Option.getOrElse(
            overridesDecode(parseJson(row.overrides_json)),
            (): RoomMemberOverrides => ({}),
          );
          // Close to the mode its first thread gets, so routing does not treat it as broader.
          return Effect.succeed({
            row,
            runtimeMode: Option.isSome(spec)
              ? resolveEffectiveMemberConfig(
                  spec.value,
                  overrides,
                  memberThreadRuntimeCeiling(room.runtimeModeCeiling, room.hostThreadRuntimeMode),
                ).effectiveRuntimeModeLimit
              : ("approval-required" as const),
          });
        }
        return threadShell(ThreadId.make(effectiveThreadId)).pipe(
          Effect.map((shell) => ({ row, runtimeMode: shell?.runtimeMode ?? null })),
        );
      },
      { concurrency: 8 },
    );
    const humanMember = humanMemberOfRoom(roomRow, room);
    const hostShell =
      roomRow.host_thread_id !== null
        ? yield* threadShell(ThreadId.make(roomRow.host_thread_id))
        : null;
    const hostRuntimeMode =
      (hostShell !== null && hostShell.deletedAt === null ? hostShell.runtimeMode : undefined) ??
      Option.getOrElse(runtimeModeDecode(roomRow.host_runtime_mode ?? ""), () => {
        return "approval-required" as const;
      });

    const members: Array<RoomMember> = [humanMember];
    const routeMembers: Array<RoomRouteMember> = [
      {
        memberId: humanMember.memberId,
        botId: null,
        name: humanMember.name,
        threadId: humanMember.threadId,
        kind: "human",
        runtimeMode: hostRuntimeMode,
      },
    ];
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

  const readCanonicalHumanUtterances = (roomId: RoomId) =>
    sql<{
      readonly utterance_number: number;
      readonly message_id: string;
      readonly author_name: string;
      readonly text: string;
      readonly event_sequence: number;
      readonly created_at: string;
      readonly thread_id: string | null;
    }>`
      SELECT utterance_number, message_id, author_name, text, event_sequence, created_at, thread_id
      FROM room_human_utterances
      WHERE room_id = ${roomId}
      ORDER BY utterance_number ASC
    `.pipe(
      Effect.mapError(toRoomError("read room human utterances")),
      Effect.map((rows) =>
        rows.map((row) => ({
          utteranceNumber: row.utterance_number,
          messageId: MessageId.make(row.message_id),
          authorName: row.author_name,
          text: row.text,
          eventSequence: row.event_sequence,
          createdAt: row.created_at,
          ...(row.thread_id === null ? {} : { threadId: ThreadId.make(row.thread_id) }),
        })),
      ),
    );

  const loadRoom = Effect.fn("RoomService.loadRoom")(function* (roomId: RoomId) {
    const roomRow = yield* readRoomRow(roomId);
    if (roomRow === undefined) return yield* fail("not_found", `Room ${roomId} was not found.`);
    const folderRows = yield* readRoomFolderRows(roomId);
    const routeRow = yield* readRouteRow(roomId);
    const room = roomOfRow(roomRow, folderRows);
    const { members, routeMembers } = yield* loadMembers(roomRow, room);
    const hostThreadRuntimeMode = routeMembers.find(
      (member) => member.kind === "human",
    )?.runtimeMode;
    const roomWithHostMode =
      hostThreadRuntimeMode === undefined ? room : { ...room, hostThreadRuntimeMode };
    const baseState =
      routeRow === undefined
        ? emptyRoomRouteState(roomId, room.handoffLimit)
        : routeStateOfRow(routeRow);
    const canonicalUtterances = yield* readCanonicalHumanUtterances(roomId);
    const state: RoomRouteState =
      canonicalUtterances.length > baseState.humanUtterances.length
        ? { ...baseState, humanUtterances: canonicalUtterances }
        : baseState;
    return { room: roomWithHostMode, members, routeMembers, state } satisfies LoadedRoom;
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
  const memberReady = Effect.fn("RoomService.memberReady")(function* (member: RoomMember) {
    const realThreads = memberThreadIds(member).filter((tid) => !isPendingSyntheticThreadId(tid));
    // A newly instantiated member with no bound thread yet is ready to auto-create its thread on first delivery.
    if (realThreads.length === 0) return true;
    for (const threadId of realThreads) {
      const records = yield* threads
        .getThreadRecords(threadId, ["runs", "runtimeRequests"])
        .pipe(Effect.option);
      if (Option.isNone(records)) {
        if (threadId === member.threadId) return false;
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
    const afterSequence = options.afterSequence;
    const rows = yield* (
      afterSequence === undefined
        ? sql<{
            readonly payload_json: string;
            readonly event_sequence: number;
            readonly author_json: string | null;
          }>`
            SELECT payload_json, event_sequence, author_json FROM (
              SELECT
                m.payload_json AS payload_json,
                i.event_sequence AS event_sequence,
                i.author_json AS author_json,
                i.message_id AS message_id
              FROM room_timeline_messages i
              JOIN orchestration_v2_projection_messages m ON m.message_id = i.message_id
              WHERE i.room_id = ${loaded.room.id}
              ORDER BY i.event_sequence DESC, i.message_id DESC
              LIMIT ${options.limit ?? -1}
            )
            ORDER BY event_sequence, message_id
          `
        : sql<{
            readonly payload_json: string;
            readonly event_sequence: number;
            readonly author_json: string | null;
          }>`
            SELECT payload_json, event_sequence, author_json FROM (
              SELECT
                m.payload_json AS payload_json,
                i.event_sequence AS event_sequence,
                i.author_json AS author_json,
                i.message_id AS message_id
              FROM room_timeline_messages i
              JOIN orchestration_v2_projection_messages m ON m.message_id = i.message_id
              WHERE i.room_id = ${loaded.room.id}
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
      const storedAuthor =
        row.author_json !== null ? messageAuthorDecode(parseJson(row.author_json)) : Option.none();
      return [
        {
          message,
          eventSequence: row.event_sequence,
          ...(Option.isSome(storedAuthor) ? { storedAuthor: storedAuthor.value } : {}),
        },
      ];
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
    const assistantRunIds = [
      ...new Set(
        decoded.flatMap(({ message }) =>
          message.role === "assistant" && !message.streaming && message.runId !== null
            ? [message.runId]
            : [],
        ),
      ),
    ];
    const runSummaries = new Map<string, import("@n9tools/contracts").RoomTimelineRunSummary>();
    if (assistantRunIds.length > 0) {
      const [runRows, turnItemRows] = yield* Effect.all([
        sql<{
          readonly run_id: string;
          readonly requested_at: string;
          readonly completed_at: string | null;
          readonly started_at: string | null;
        }>`
          SELECT
            run_id,
            requested_at,
            completed_at,
            json_extract(payload_json, '$.startedAt') AS started_at
          FROM orchestration_v2_projection_runs
          WHERE run_id IN ${sql.in(assistantRunIds)}
        `.pipe(Effect.mapError(toRoomError("read room run timings"))),
        sql<{
          readonly run_id: string;
          readonly type: string;
          readonly started_at: string | null;
          readonly completed_at: string | null;
          readonly file_name: string | null;
          readonly changes_json: string | null;
        }>`
          SELECT
            run_id,
            type,
            json_extract(payload_json, '$.startedAt') AS started_at,
            json_extract(payload_json, '$.completedAt') AS completed_at,
            json_extract(payload_json, '$.fileName') AS file_name,
            json_extract(payload_json, '$.changes') AS changes_json
          FROM orchestration_v2_projection_turn_items
          WHERE run_id IN ${sql.in(assistantRunIds)}
            AND type IN ('reasoning', 'command_execution', 'file_change', 'file_search', 'web_search', 'dynamic_tool', 'subagent')
          ORDER BY ordinal ASC
        `.pipe(Effect.mapError(toRoomError("read room run item summaries"))),
      ]);
      const itemsByRun = new Map<string, Array<RoomRunTurnItemMeta>>();
      for (const itemRow of turnItemRows) {
        const changePaths: string[] = [];
        if (itemRow.changes_json !== null) {
          const parsedChanges = parseJson(itemRow.changes_json);
          if (Array.isArray(parsedChanges)) {
            for (const entry of parsedChanges) {
              const path = recordOf(entry)?.path;
              if (typeof path === "string" && path.trim().length > 0) changePaths.push(path);
            }
          }
        }
        const list = itemsByRun.get(itemRow.run_id) ?? [];
        list.push({
          type: itemRow.type,
          startedAt: itemRow.started_at,
          completedAt: itemRow.completed_at,
          fileName: itemRow.file_name,
          ...(changePaths.length > 0 ? { changePaths } : {}),
        });
        itemsByRun.set(itemRow.run_id, list);
      }
      const runById = new Map(runRows.map((row) => [row.run_id, row]));
      for (const runId of assistantRunIds) {
        const runRow = runById.get(runId);
        const summarized = summarizeRunWork(
          {
            runId,
            startedAt: runRow?.started_at ?? null,
            requestedAt: runRow?.requested_at ?? null,
            completedAt: runRow?.completed_at ?? null,
          },
          itemsByRun.get(runId) ?? [],
        );
        if (summarized !== null) runSummaries.set(runId, summarized);
      }
    }
    const items = projectRoomTimeline({
      room: loaded.room,
      members: loaded.members,
      state,
      rows: decoded,
      runIds,
      ringUtteranceNumbers,
      seenBotSourceIds,
      posts,
      ...(runSummaries.size > 0 ? { runSummaries } : {}),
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
    {
      const rows = yield* sql<SummaryMetaRow>`
        SELECT
          i.message_id,
          i.thread_id,
          i.run_id,
          i.role,
          i.event_sequence,
          i.created_at,
          m.streaming,
          i.author_json,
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
        const storedAuthor =
          row.author_json !== null
            ? Option.getOrUndefined(messageAuthorDecode(parseJson(row.author_json)))
            : undefined;
        if (payloadRole === "assistant") {
          if (row.streaming !== 0 || isNoReply(rawText)) continue;
          if (storedAuthor === undefined && payloadRunId === null) continue;
          const member = memberByThread.get(threadId);
          if (member === undefined && storedAuthor === undefined) continue;
          const resolvedAuthor: RoomMessageAuthor =
            storedAuthor ??
            (member!.kind === "bot" && member!.botId !== null
              ? { kind: "bot", botId: member!.botId, name: member!.name }
              : { kind: "human", name: member!.name });
          projected.push({
            messageId,
            order: row.event_sequence,
            eventSequence: row.event_sequence,
            role: "assistant",
            threadId,
            createdAt,
            utteranceNumber: null,
            authorKind: resolvedAuthor.kind,
            text: rawText,
            author: resolvedAuthor,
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
        const deliveryKind = stringOf(markerPayload["kind"]);
        if (deliveryKind === "human") {
          const utteranceNumberRaw = markerPayload["utteranceNumber"];
          const utteranceNumber =
            typeof utteranceNumberRaw === "number" ? utteranceNumberRaw : null;
          if (
            utteranceNumber === null ||
            markerAuthorKind !== "human" ||
            target === undefined ||
            target.kind !== "bot" ||
            ringUtteranceNumbers.has(utteranceNumber) ||
            renderedHumanCopies.has(utteranceNumber) ||
            messageId !==
              roomDeliveryId(loaded.room.id, `human:${utteranceNumber}`, target.memberId)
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
        if (markerAuthorKind !== "bot") continue;
        if (deliveryKind !== "ask" && deliveryKind !== "tell" && deliveryKind !== "answer")
          continue;
        let resolvedBotAuthor: RoomMessageAuthor | undefined;
        if (storedAuthor !== undefined && storedAuthor.kind === "bot") {
          resolvedBotAuthor = storedAuthor;
        } else {
          if (target === undefined || target.kind !== "bot") continue;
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
          resolvedBotAuthor = {
            kind: "bot",
            botId: author.botId ?? BotId.make(author.memberId),
            name: markerAuthorName,
          };
        }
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
          author: resolvedBotAuthor,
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
      yield* lockRoom(
        roomId,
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
    const roomCeiling = loaded.room.runtimeModeCeiling ?? "approval-required";
    const bounds = yield* readRoomRuntimeBounds(loaded.room.id);
    const effectiveRoomCeiling = memberThreadRuntimeCeiling(
      roomCeiling,
      bounds.hostThreadRuntimeMode,
      bounds.orgCeiling,
    );
    const instanceConfig =
      member.kind === "bot"
        ? yield* loadInstanceEffectiveConfig(loaded.room.id, member.memberId, roomCeiling, bounds)
        : null;
    const notePartitions =
      member.kind !== "bot"
        ? { roomNotes: [], botNotes: [] }
        : yield* provideSql(
            readInstanceNotePartitions({
              roomId: loaded.room.id,
              instanceId: member.memberId,
              ...(member.botId === null ? {} : { botId: member.botId }),
            }),
          ).pipe(Effect.mapError(toRoomError("read instance notes")));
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
    const rosterMembers = yield* Effect.forEach(loaded.members, (candidate) =>
      Effect.gen(function* () {
        if (candidate.kind !== "bot") {
          return {
            memberId: candidate.memberId,
            name: candidate.name,
            kind: candidate.kind,
          };
        }
        const config =
          candidate.memberId === member.memberId
            ? instanceConfig
            : yield* loadInstanceEffectiveConfig(
                loaded.room.id,
                candidate.memberId,
                roomCeiling,
                bounds,
              );
        return {
          memberId: candidate.memberId,
          name: candidate.name,
          kind: candidate.kind,
          ...(config === null
            ? {}
            : {
                persona: config.effective.persona,
                runtimeModeLimit: config.effective.effectiveRuntimeModeLimit,
              }),
        };
      }),
    );
    const ledgerProjection = yield* readRoomContextLedgerProjection(sql, loaded.room.id).pipe(
      Effect.orElseSucceed(() => ({ activeTasks: [], openDecisions: [] })),
    );
    return renderRoomContextBlock({
      identity: {
        roomId: loaded.room.id,
        roomName: loaded.room.name,
        orchestrationMode: loaded.room.orchestration?.mode ?? "router",
        replyPolicy: loaded.room.replyPolicy,
        handoffLimit: loaded.room.handoffLimit,
        epoch: loaded.state.epoch,
        paused: loaded.state.paused,
        botId: member.botId ?? member.memberId,
        botName: member.name,
        persona: instanceConfig?.effective.persona ?? "",
        runtimeModeLimit:
          instanceConfig?.effective.effectiveRuntimeModeLimit ?? effectiveRoomCeiling,
        memberId: member.memberId,
        members: rosterMembers,
        folders,
        admin: false,
      },
      ledger,
      notes: notePartitions.roomNotes,
      botMemoryNotes: notePartitions.botNotes,
      pointers,
      pins,
      summary: summary === null ? null : { text: summary.text, watermark: summary.watermark },
      activeTasks: ledgerProjection.activeTasks,
      openDecisions: ledgerProjection.openDecisions,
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

  const isTombstonedThread = Effect.fn("RoomService.isTombstonedThread")(function* (
    threadId: ThreadId,
  ) {
    const tombstoned = yield* sql<{ readonly room_id: string }>`
      SELECT room_id FROM room_deleted_tombstoned_threads WHERE thread_id = ${threadId} LIMIT 1
    `.pipe(Effect.mapError(toRoomError("check tombstoned thread")));
    if (tombstoned.length > 0) return true;
    const detached = yield* sql<{ readonly room_id: string }>`
      SELECT room_id
      FROM room_instance_threads
      WHERE thread_id = ${threadId} AND binding_status = 'detached'
      LIMIT 1
    `.pipe(Effect.mapError(toRoomError("check detached thread")));
    return detached.length > 0;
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
    if (loaded.room.projectBinding !== "project") {
      return { kind: "drop" } satisfies DeliveryPlacement;
    }
    const roomCeiling = loaded.room.runtimeModeCeiling ?? "approval-required";
    const bounds = yield* readRoomRuntimeBounds(loaded.room.id);
    const effectiveRoomCeiling = memberThreadRuntimeCeiling(
      roomCeiling,
      bounds.hostThreadRuntimeMode,
      bounds.orgCeiling,
    );
    const instanceConfig =
      member.kind === "bot"
        ? yield* loadInstanceEffectiveConfig(loaded.room.id, member.memberId, roomCeiling, bounds)
        : null;
    const mountedFolders = loaded.room.mountedFolders ?? [];
    const memberFolderAccess: MemberFolderAccess = instanceConfig?.folderAccess ??
      member.folderAccess ?? { kind: "all_mounted" };
    const boundProject = loaded.room.projectBinding === "project" ? loaded.room.projectId : null;
    const effectiveFolders =
      boundProject !== null
        ? effectiveInstanceFoldersForBoundProject(mountedFolders, memberFolderAccess, boundProject)
        : effectiveInstanceFolders(mountedFolders, memberFolderAccess);
    const isZeroOrNoFolder =
      boundProject === null && (loaded.room.isZeroFolder === true || effectiveFolders.length === 0);
    if (boundProject !== null && effectiveFolders.length === 0) {
      return { kind: "drop" } satisfies DeliveryPlacement;
    }

    // Zero-folder room or member with folderAccess = none: use isolated per-thread scratch dir.
    if (isZeroOrNoFolder) {
      if (entry.projectId !== undefined) {
        return { kind: "drop" } satisfies DeliveryPlacement;
      }
      const existingScratchRows = yield* sql<{
        readonly project_id: string;
        readonly thread_id: string;
        readonly scratch_dir: string | null;
      }>`
        SELECT project_id, thread_id, scratch_dir
        FROM room_instance_threads
        WHERE room_id = ${loaded.room.id}
          AND instance_id = ${member.memberId}
          AND binding_kind = 'scratch'
          AND binding_status = 'active'
          AND scratch_dir IS NOT NULL
          AND length(trim(scratch_dir)) > 0
        ORDER BY created_at DESC, thread_id ASC
      `.pipe(Effect.mapError(toRoomError("read active scratch thread")));
      for (const existingScratch of existingScratchRows) {
        if (isPendingSyntheticThreadId(existingScratch.thread_id)) continue;
        const existingThreadId = ThreadId.make(existingScratch.thread_id);
        if (yield* isTombstonedThread(existingThreadId)) continue;
        const shell = yield* threadShell(existingThreadId);
        if (shell !== null && shell.deletedAt === null) {
          return {
            kind: "thread",
            projectId: ProjectId.make(existingScratch.project_id),
            threadId: existingThreadId,
            runtimeMode: "approval-required",
            bindingKind: "scratch",
            scratchDir: existingScratch.scratch_dir,
            record: false,
            create: null,
          } satisfies DeliveryPlacement;
        }
      }
      const effectiveSelection = instanceConfig?.effective.defaultModel;
      if (effectiveSelection === undefined) return { kind: "drop" } satisfies DeliveryPlacement;
      const modelSelection = yield* validateRoomModelForProject(
        loaded.room.projectId,
        effectiveSelection,
      );
      const baseScratchThreadId = ThreadId.make(
        `thread:room-member-${fnv1aHex(`${loaded.room.id}\u0000${member.memberId}\u0000scratch\u0000${entry.deliveryId}`)}`,
      );
      let threadId = baseScratchThreadId;
      if (yield* isTombstonedThread(threadId)) {
        threadId = ThreadId.make(
          `thread:room-member-${fnv1aHex(`${loaded.room.id}\u0000${member.memberId}\u0000scratch\u0000${entry.deliveryId}\u0000gen:${loaded.room.routeGeneration ?? 0}`)}`,
        );
        if (yield* isTombstonedThread(threadId)) {
          threadId = ThreadId.make(`thread:room-member-${yield* random.uuidV4()}`);
        }
      }
      const allocated = yield* allocateZeroFolderScratch(
        loaded.room.id,
        threadId,
        `${member.name}-${loaded.room.name}`,
      );
      yield* threadModeRaise.retry(threads, threadId);
      const existing = yield* threadShell(threadId);
      if (existing !== null && existing.deletedAt === null) {
        return {
          kind: "thread",
          projectId: allocated.projectId,
          threadId,
          runtimeMode: "approval-required",
          bindingKind: "scratch",
          scratchDir: allocated.scratchDir,
          record: true,
          create: null,
        } satisfies DeliveryPlacement;
      }
      return {
        kind: "thread",
        projectId: allocated.projectId,
        threadId,
        runtimeMode: "approval-required",
        bindingKind: "scratch",
        scratchDir: allocated.scratchDir,
        record: true,
        create: {
          title: `${member.name} · ${loaded.room.name}`,
          modelSelection,
          branch: null,
          worktreePath: allocated.scratchDir,
        },
      } satisfies DeliveryPlacement;
    }

    const allowedByProjectId = new Map(
      effectiveFolders.map((item) => [item.projectId as string, item.access] as const),
    );
    const current = currentFolderOf(loaded.room, member);
    const defaultFolder = allowedByProjectId.has(current as string)
      ? current
      : effectiveFolders[0]!.projectId;
    let folder = entry.projectId ?? defaultFolder;
    const folderMode = allowedByProjectId.get(folder as string);
    const usable =
      folderMode !== undefined &&
      (folder === loaded.room.projectId || (yield* readProjects([folder])).length > 0);
    if (!usable) {
      if (entry.projectId !== undefined) return { kind: "drop" } satisfies DeliveryPlacement;
      folder = defaultFolder;
    }
    if (folder === loaded.room.projectId && (yield* homeDeleted(loaded.room))) {
      return { kind: "drop" } satisfies DeliveryPlacement;
    }
    const effectiveFolderMode = allowedByProjectId.get(folder as string) ?? "read-only";
    const row = member.threads.find(
      (thread) => thread.projectId === folder && !isPendingSyntheticThreadId(thread.threadId),
    );
    const knownThreadId =
      row?.threadId ??
      (folder === current && !isPendingSyntheticThreadId(member.threadId)
        ? member.threadId
        : undefined);
    if (knownThreadId !== undefined) {
      yield* threadModeRaise.retry(threads, knownThreadId);
      const shell = yield* threadShell(knownThreadId);
      if (shell !== null && shell.deletedAt === null) {
        const boundedLimit =
          instanceConfig?.effective.effectiveRuntimeModeLimit ?? effectiveRoomCeiling;
        const currentRuntimeMode =
          shell?.runtimeMode ??
          loaded.routeMembers.find((candidate) => candidate.threadId === knownThreadId)
            ?.runtimeMode ??
          boundedLimit;
        return {
          kind: "thread",
          projectId: folder,
          threadId: knownThreadId,
          runtimeMode:
            effectiveFolderMode === "read-only"
              ? "approval-required"
              : minRuntimeMode(currentRuntimeMode, boundedLimit, bounds.hostThreadRuntimeMode),
          bindingKind: "mounted",
          scratchDir: null,
          record: row?.threadId !== knownThreadId,
          create: null,
        } satisfies DeliveryPlacement;
      }
    }
    // Keyed by the delivery, so a retried dispatch after a crash finds the thread it already made,
    // without ever resurrecting a detached/tombstoned thread after route changes.
    const baseThreadId = ThreadId.make(
      `thread:room-member-${fnv1aHex(`${loaded.room.id}\u0000${member.memberId}\u0000${folder}\u0000${entry.deliveryId}`)}`,
    );
    let threadId = baseThreadId;
    if (yield* isTombstonedThread(threadId)) {
      threadId = ThreadId.make(
        `thread:room-member-${fnv1aHex(`${loaded.room.id}\u0000${member.memberId}\u0000${folder}\u0000${entry.deliveryId}\u0000gen:${loaded.room.routeGeneration ?? 0}`)}`,
      );
      if (yield* isTombstonedThread(threadId)) {
        threadId = ThreadId.make(`thread:room-member-${yield* random.uuidV4()}`);
      }
    }
    const hostShell = yield* threadShell(loaded.room.hostThreadId);
    const baseLimit = instanceConfig?.effective.effectiveRuntimeModeLimit ?? effectiveRoomCeiling;
    let runtimeMode: RuntimeMode = baseLimit;
    if (effectiveFolderMode === "read-only") {
      runtimeMode = "approval-required";
    }
    yield* threadModeRaise.retry(threads, threadId);
    const existing = yield* threadShell(threadId);
    if (existing !== null && existing.deletedAt === null) {
      return {
        kind: "thread",
        projectId: folder,
        threadId,
        runtimeMode:
          effectiveFolderMode === "read-only"
            ? "approval-required"
            : minRuntimeMode(existing.runtimeMode, runtimeMode),
        bindingKind: "mounted",
        scratchDir: null,
        record: true,
        create: null,
      } satisfies DeliveryPlacement;
    }
    const effectiveSelection = instanceConfig?.effective.defaultModel;
    if (effectiveSelection === undefined) return { kind: "drop" } satisfies DeliveryPlacement;
    const modelSelection = yield* validateRoomModelForProject(
      loaded.room.projectId,
      effectiveSelection,
    );
    const projectTitle = (yield* readProjects([folder]))[0]?.title ?? folder;
    const home = folder === loaded.room.projectId;
    return {
      kind: "thread",
      projectId: folder,
      threadId,
      runtimeMode,
      bindingKind: "mounted",
      scratchDir: null,
      record: true,
      create: {
        title: `${member.name} · ${loaded.room.name} · ${projectTitle}`,
        modelSelection,
        branch: home ? (hostShell?.branch ?? null) : null,
        worktreePath: home ? (hostShell?.worktreePath ?? null) : null,
      },
    } satisfies DeliveryPlacement;
  });

  /** Delivers one entry into its placed thread; returns the member with that thread as current. */
  const dispatchEntry = Effect.fn("RoomService.dispatchEntry")(function* (
    loaded: LoadedRoom,
    member: RoomMember,
    entry: RoomPendingDelivery,
    placement: Extract<DeliveryPlacement, { readonly kind: "thread" }>,
  ) {
    const targetThreadId = placement.threadId;
    const deliveredRows = yield* sql<{
      readonly delivery_id: string;
      readonly thread_id: string;
      readonly member_id: string;
    }>`
      SELECT delivery_id, thread_id, member_id FROM room_delivered_entries
      WHERE room_id = ${loaded.room.id} AND delivery_id = ${entry.deliveryId}
      LIMIT 1
    `.pipe(Effect.mapError(toRoomError("read a room delivery marker")));
    const deliveredRow = deliveredRows[0];
    const storedThreadId =
      deliveredRow === undefined ? null : ThreadId.make(deliveredRow.thread_id);
    if (storedThreadId !== null) {
      const storedShell = yield* threadShell(storedThreadId);
      if (storedShell !== null && storedShell.deletedAt === null) {
        if (deliveredRow!.thread_id !== String(targetThreadId)) {
          yield* Effect.logWarning("Room delivered entry thread mismatch; using stored thread", {
            roomId: loaded.room.id,
            deliveryId: entry.deliveryId,
            storedThreadId: deliveredRow!.thread_id,
            placementThreadId: String(targetThreadId),
          });
        }
        if (member.threadId !== storedThreadId) {
          yield* sql`
            UPDATE room_member_instances SET current_thread_id = ${storedThreadId}
            WHERE room_id = ${loaded.room.id} AND instance_id = ${member.memberId}
          `.pipe(Effect.mapError(toRoomError("update member current thread")));
        }
        return {
          ...member,
          threadId: storedThreadId,
          threads: [
            ...member.threads.filter((thread) => thread.projectId !== placement.projectId),
            { projectId: placement.projectId, threadId: storedThreadId },
          ],
        } satisfies RoomMember;
      }
      // Stored thread is gone: fall through to normal delivery so the new placement
      // creates its thread before touching current_thread_id.
    }
    // Reserve the room_instance_threads binding BEFORE thread.create so ThreadAccessPolicyPort
    // enforces room policy from the moment thread.create runs; never touch current_thread_id or
    // tombstone the prior thread before thread.create succeeds, and restore any prior binding row
    // cleanly on failure, defect, or fiber interruption.
    interface SavedThreadBinding {
      readonly binding_kind: string;
      readonly binding_status: string;
      readonly thread_id: string;
      readonly scratch_dir: string | null;
      readonly created_at: string;
    }
    if (placement.record) {
      const reservedAt = yield* nowIso;
      yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          let createDispatched = false;
          const previousBinding = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const existingRows = yield* sql<SavedThreadBinding>`
                  SELECT binding_kind, binding_status, thread_id, scratch_dir, created_at
                  FROM room_instance_threads
                  WHERE room_id = ${loaded.room.id}
                    AND instance_id = ${member.memberId}
                    AND project_id = ${placement.projectId}
                  LIMIT 1
                `;
                const prior = existingRows[0] ?? null;
                if (prior === null) {
                  yield* sql`
                    INSERT INTO room_instance_threads (
                      room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
                    )
                    VALUES (
                      ${loaded.room.id}, ${member.memberId}, ${placement.projectId}, ${placement.bindingKind},
                      'active', ${targetThreadId}, ${placement.scratchDir}, ${reservedAt}
                    )
                  `;
                } else {
                  yield* sql`
                    UPDATE room_instance_threads
                    SET
                      binding_kind = ${placement.bindingKind},
                      binding_status = 'active',
                      thread_id = ${targetThreadId},
                      scratch_dir = ${placement.scratchDir},
                      created_at = ${reservedAt}
                    WHERE room_id = ${loaded.room.id}
                      AND instance_id = ${member.memberId}
                      AND project_id = ${placement.projectId}
                  `;
                }
                return prior;
              }),
            )
            .pipe(Effect.mapError(toRoomError("record a member's folder thread")));
          const rollbackReservation = Effect.uninterruptible(
            Effect.gen(function* () {
              const tombstonedAt = yield* nowIso;
              yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    if (previousBinding === null) {
                      yield* sql`
                        DELETE FROM room_instance_threads
                        WHERE room_id = ${loaded.room.id}
                          AND instance_id = ${member.memberId}
                          AND project_id = ${placement.projectId}
                          AND thread_id = ${targetThreadId}
                      `;
                    } else {
                      yield* sql`
                        UPDATE room_instance_threads
                        SET
                          binding_kind = ${previousBinding.binding_kind},
                          binding_status = ${previousBinding.binding_status},
                          thread_id = ${previousBinding.thread_id},
                          scratch_dir = ${previousBinding.scratch_dir},
                          created_at = ${previousBinding.created_at}
                        WHERE room_id = ${loaded.room.id}
                          AND instance_id = ${member.memberId}
                          AND project_id = ${placement.projectId}
                          AND thread_id = ${targetThreadId}
                      `;
                    }
                    if (createDispatched && previousBinding?.thread_id !== targetThreadId) {
                      yield* sql`
                        INSERT OR IGNORE INTO room_deleted_tombstoned_threads (
                          thread_id, room_id, instance_id, deleted_at
                        ) VALUES (
                          ${targetThreadId}, ${loaded.room.id}, ${member.memberId}, ${tombstonedAt}
                        )
                      `;
                    }
                  }),
                )
                .pipe(Effect.ignore);
              if (createDispatched && previousBinding?.thread_id !== targetThreadId) {
                yield* threads
                  .dispatch({
                    type: "thread.delete",
                    commandId: CommandId.make(
                      `room-member-thread-cleanup:${yield* random.uuidV4()}`,
                    ),
                    threadId: targetThreadId,
                  })
                  .pipe(Effect.ignore);
              }
            }),
          );
          yield* Effect.gen(function* () {
            if (placement.create !== null) {
              createDispatched = true;
              yield* restore(
                threads.dispatch({
                  type: "thread.create",
                  createdBy: "user",
                  creationSource: "server",
                  commandId: CommandId.make(
                    `room-member-thread:${entry.deliveryId}:${targetThreadId}`,
                  ),
                  threadId: targetThreadId,
                  projectId: placement.projectId,
                  title: placement.create.title,
                  titleRenamed: true,
                  modelSelection: placement.create.modelSelection,
                  runtimeMode: placement.runtimeMode,
                  interactionMode: "default",
                  branch: placement.create.branch,
                  worktreePath: placement.create.worktreePath,
                }),
              ).pipe(Effect.mapError(toRoomError("create a member's folder thread")));
            }
            const committedAt = yield* nowIso;
            yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  yield* sql`
                    UPDATE room_member_instances
                    SET current_thread_id = ${targetThreadId}
                    WHERE room_id = ${loaded.room.id} AND instance_id = ${member.memberId}
                  `;
                  if (
                    previousBinding !== null &&
                    previousBinding.thread_id !== targetThreadId &&
                    !isPendingSyntheticThreadId(previousBinding.thread_id)
                  ) {
                    yield* sql`
                      INSERT OR IGNORE INTO room_deleted_tombstoned_threads (
                        thread_id, room_id, instance_id, deleted_at
                      ) VALUES (
                        ${previousBinding.thread_id}, ${loaded.room.id}, ${member.memberId}, ${committedAt}
                      )
                    `;
                  }
                }),
              )
              .pipe(Effect.mapError(toRoomError("update member current thread")));
          }).pipe(Effect.onError(() => rollbackReservation));
        }),
      );
    } else if (placement.create !== null) {
      yield* threads
        .dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "server",
          commandId: CommandId.make(`room-member-thread:${entry.deliveryId}:${targetThreadId}`),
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
      threadId: targetThreadId,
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
    const persistedForced = yield* provideSql(
      readPendingFreshContext({
        roomId: loaded.room.id,
        instanceId: member.memberId,
        threadId: targetThreadId,
      }),
    ).pipe(Effect.orElseSucceed(() => false));
    const forcedRotation =
      persistedForced || (yield* Effect.sync(() => pendingSessionRotations.has(rotationKey)));
    const shouldRotate = decision.rotate || forcedRotation;
    yield* threadModeRaise.retry(threads, targetThreadId);
    yield* applyPendingThreadModelSelections({
      threads,
      threadId: targetThreadId,
      validation: { settings: serverSettings, providerRegistry },
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Room could not apply a pending model before delivery", {
          threadId: targetThreadId,
          cause: String(cause),
        }),
      ),
    );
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
      yield* provideSql(
        setPendingFreshContext({
          roomId: loaded.room.id,
          instanceId: member.memberId,
          threadId: targetThreadId,
          pending: false,
          updatedAt: yield* nowIso,
        }),
      ).pipe(Effect.ignore);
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
            room_id, message_id, thread_id, run_id, role, source_message_id, instance_id, author_json, event_sequence, created_at
          ) VALUES (
            ${loaded.room.id}, ${entry.deliveryId}, ${targetThreadId}, ${runId}, 'user',
            ${entry.sourceMessageId}, ${member.memberId}, ${json(entry.author)}, ${messageEvent.sequence},
            ${DateTime.formatIso(messageEvent.event.payload.createdAt)}
          )
          ON CONFLICT(room_id, message_id) DO UPDATE SET
            event_sequence = MIN(room_timeline_messages.event_sequence, excluded.event_sequence),
            run_id = COALESCE(excluded.run_id, room_timeline_messages.run_id),
            source_message_id = COALESCE(excluded.source_message_id, room_timeline_messages.source_message_id),
            instance_id = COALESCE(room_timeline_messages.instance_id, excluded.instance_id),
            author_json = COALESCE(room_timeline_messages.author_json, excluded.author_json)
        `.pipe(Effect.mapError(toRoomError("index a room delivery")));
      }
    }
    // A rotation happens now, not when the entry was queued: recording the enqueue time would make a
    // compaction that completed during the member's turn look newer than the rotation and rotate
    // every remaining queued entry again.
    const deliveredAt = yield* nowIso;
    const deliveryAlreadyMarked = deliveredRow !== undefined;
    const deliveredMarker = deliveryAlreadyMarked
      ? yield* sql<{ readonly delivery_id: string }>`
          UPDATE room_delivered_entries
          SET member_id = ${member.memberId}, thread_id = ${targetThreadId}
          WHERE room_id = ${loaded.room.id} AND delivery_id = ${entry.deliveryId}
          RETURNING delivery_id
        `.pipe(Effect.mapError(toRoomError("record a room delivery")))
      : yield* sql<{ readonly delivery_id: string }>`
          INSERT INTO room_delivered_entries (room_id, delivery_id, member_id, thread_id, created_at)
          VALUES (${loaded.room.id}, ${entry.deliveryId}, ${member.memberId}, ${targetThreadId}, ${deliveredAt})
          ON CONFLICT(room_id, delivery_id) DO NOTHING
          RETURNING delivery_id
        `.pipe(Effect.mapError(toRoomError("record a room delivery")));
    if (!deliveryAlreadyMarked && deliveredMarker.length > 0) {
      const nextCounters = decision.rotate
        ? recordRotation(counters, deliveredAt)
        : recordDelivery(counters, utf8Bytes(entry.text) + block.bytes);
      // A rotation that reached delivery must not fail the delivery if its bookkeeping cannot persist.
      yield* provideSql(
        saveMemberSessionCounters({
          roomId: loaded.room.id,
          memberId: member.memberId,
          threadId: targetThreadId,
          counters: nextCounters,
          updatedAt: deliveredAt,
        }),
      ).pipe(Effect.ignore);
    }
    if (targetThreadId !== member.threadId) {
      yield* sql`
        UPDATE room_member_instances SET current_thread_id = ${targetThreadId}
        WHERE room_id = ${loaded.room.id} AND instance_id = ${member.memberId}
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
    const rows = yield* sql<{ readonly thread_id: ThreadId }>`
      SELECT DISTINCT t.thread_id
      FROM room_instance_threads t
      JOIN room_member_instances m ON m.instance_id = t.instance_id
      WHERE t.room_id = ${loaded.room.id}
        AND t.binding_status = 'active'
        AND m.status <> 'removed'
    `.pipe(Effect.mapError(toRoomError("list member threads for held queue release")));
    if (rows.length === 0) return;
    const held = yield* provideSql(readRestartHeldThreads(rows.map((row) => row.thread_id))).pipe(
      Effect.mapError(toRoomError("read held queues")),
    );
    for (const threadId of held) {
      yield* threads
        .dispatch({
          type: "queue.resume",
          commandId: CommandId.make(`${QUEUE_RELEASE_COMMAND}${yield* random.uuidV4()}`),
          threadId,
        })
        .pipe(
          Effect.mapError(toRoomError("send on a held message")),
          Effect.catch((error) =>
            Effect.logWarning("A member's queue stays held after the restart", {
              roomId: loaded.room.id,
              threadId,
              message: error.message,
            }),
          ),
        );
    }
  });

  /**
   * Drains ready members in sequence order. A failed dispatch leaves its entry pending, so a
   * restart retries it with the same deterministic message and command ids.
   */
  const drainRoom = Effect.fn("RoomService.drainRoom")(function* (
    loaded: LoadedRoom,
    updatedAt: string,
    only?: ReadonlySet<RoomMemberId>,
  ) {
    let state = loaded.state;
    if (loaded.room.projectBinding !== "project") return state;
    if (state.paused) return state;
    yield* releaseRestartHeldQueues(loaded);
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
          const placement = yield* placeDelivery(loaded, publicMember, pendingEntry);
          if (placement.kind === "drop") {
            state = withoutPendingEntry(state, pendingEntry.deliveryId);
            progressed = true;
            entry = nextPendingForMember(state, routeMember.memberId);
            continue;
          }
          // I7 is checked against the modes now, not only at enqueue: a target that moved to a
          // broader mode while the delivery waited must wait for a human click instead. The mode
          // is the placed thread's, or the mode a thread about to be created will get.
          const senderMemberId = pendingEntry.senderMemberId;
          const sender =
            senderMemberId === undefined
              ? undefined
              : loaded.routeMembers.find((candidate) => candidate.memberId === senderMemberId);
          const effectiveRoomCeiling = memberThreadRuntimeCeiling(
            loaded.room.runtimeModeCeiling,
            loaded.room.hostThreadRuntimeMode,
          );
          const allowWithinCeiling = loaded.room.allowHandoffWithinCeiling ?? true;
          const proposalPolicy = {
            allowHandoffWithinCeiling: allowWithinCeiling,
            roomRuntimeModeCeiling: effectiveRoomCeiling,
          };
          if (
            requiresProposal(
              pendingEntry,
              placement.runtimeMode,
              sender?.runtimeMode ?? null,
              proposalPolicy,
            )
          ) {
            state = demoteToProposal(state, pendingEntry.deliveryId);
            progressed = true;
            entry = nextPendingForMember(state, routeMember.memberId);
            continue;
          }
          if (!(yield* memberReady(publicMember))) {
            skipped.add(routeMember.memberId);
            break;
          }
          if (placement.create === null) {
            yield* threadModeRaise.retry(threads, placement.threadId);
            const refreshedShell = yield* threadShell(placement.threadId);
            if (
              refreshedShell !== null &&
              isRuntimeModeAbove(refreshedShell.runtimeMode, placement.runtimeMode) &&
              requiresProposal(
                pendingEntry,
                refreshedShell.runtimeMode,
                sender?.runtimeMode ?? null,
                proposalPolicy,
              )
            ) {
              state = demoteToProposal(state, pendingEntry.deliveryId);
              progressed = true;
              entry = nextPendingForMember(state, routeMember.memberId);
              continue;
            }
          }
          const delivered = yield* dispatchEntry(loaded, publicMember, entry, placement).pipe(
            Effect.option,
          );
          if (Option.isNone(delivered)) {
            skipped.add(routeMember.memberId);
            break;
          }
          publicByMember.set(routeMember.memberId, delivered.value);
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
  });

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
      readonly project_binding: string;
    }>`
      SELECT
        t.room_id,
        t.instance_id AS member_id,
        t.project_id,
        r.name,
        r.project_binding
      FROM room_instance_threads t
      JOIN room_member_instances m ON m.instance_id = t.instance_id
      JOIN rooms r ON r.room_id = t.room_id
      WHERE t.thread_id = ${threadId}
        AND t.binding_status = 'active'
        AND m.status <> 'removed'
      UNION
      SELECT
        r.room_id,
        'human:room' AS member_id,
        COALESCE(
          (SELECT f.project_id FROM room_folders f WHERE f.room_id = r.room_id ORDER BY f.sort_order ASC, f.project_id ASC LIMIT 1),
          '__chat__'
        ) AS project_id,
        r.name,
        r.project_binding
      FROM rooms r
      WHERE r.host_thread_id = ${threadId}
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
        if (loaded.room.projectBinding !== "project") return yield* legacyBindingRequired;
        if (loaded.room.orchestration?.mode === "group_engine") {
          return yield* fail(
            "invalid_request",
            "Room ask/tell tools are only available in router mode; this room uses group_engine orchestration.",
          );
        }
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
        const targetMember =
          loaded.members.find((member) => member.memberId === target.memberId) ?? target;
        const projectId =
          input.folder === undefined || target.botId === null
            ? undefined
            : yield* resolveFolder(loaded, targetMember, input.folder);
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
              `Correction ${corrections}: a handoff must include done and nextStep.`,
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
            const hasWorkspaceFiles = handoff.evidence.some(
              (evidence) => evidence.kind === "workspace_file",
            );
            let workspaceRoot: string | undefined;
            if (hasWorkspaceFiles) {
              const projectRows = yield* sql<{ readonly workspace_root: string }>`
                SELECT workspace_root FROM projection_projects
                WHERE project_id = ${projectId ?? callerFolder} AND deleted_at IS NULL
                LIMIT 1
              `.pipe(Effect.orElseSucceed(() => []));
              workspaceRoot = projectRows[0]?.workspace_root;
            }
            for (const evidence of handoff.evidence) {
              if (evidence.kind === "file") {
                if (!(yield* commitExists(callerFolder, evidence.commit))) {
                  problem = `commit ${evidence.commit} for ${evidence.path} does not exist in this project's repository. Commit the evidence before handing it off.`;
                  break;
                }
              } else if (evidence.kind === "workspace_file") {
                if (!isSafeWorkspaceFileEvidencePath(evidence.path, workspaceRoot)) {
                  problem = `workspace_file path ${evidence.path} must stay inside this room's bound project directory.`;
                  break;
                }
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
        const effectiveRoomCeiling = memberThreadRuntimeCeiling(
          loaded.room.runtimeModeCeiling,
          loaded.room.hostThreadRuntimeMode,
        );
        const allowHandoffWithinCeiling = loaded.room.allowHandoffWithinCeiling ?? true;
        const authorPublic = loaded.members.find(
          (candidate) => candidate.memberId === author.memberId,
        );
        const routed = applyBotDelivery(loaded.state, {
          tool,
          sourceKey,
          sourceMessageId,
          target,
          author: botAuthorOf(author, authorPublic),
          authorMemberId: author.memberId,
          authorRuntimeMode: author.runtimeMode,
          text,
          envelopeText: envelope,
          ...(handoff === undefined ? {} : { handoff }),
          createdAt,
          epoch: loaded.state.epoch,
          projectId,
          allowSelf: self,
          allowHandoffWithinCeiling,
          roomRuntimeModeCeiling: effectiveRoomCeiling,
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

  const readAllBots = sql<BotRow>`
    SELECT
      t.template_id,
      t.name,
      t.name_key,
      t.status,
      t.head_version,
      v.spec_json,
      t.created_at,
      t.updated_at
    FROM bot_templates t
    JOIN bot_template_versions v
      ON v.template_id = t.template_id AND v.version = t.head_version
    WHERE t.status = 'active'
      AND CASE WHEN json_valid(t.source_json) THEN json_extract(t.source_json, '$.kind') END IS NOT 'bot_snapshot'
    ORDER BY t.name_key
  `.pipe(
    Effect.mapError(toRoomError("list bots")),
    Effect.map((rows) => rows.map(botOfRow)),
  );

  const readActiveInstantiatedBots = sql<{
    readonly bot_id: string;
    readonly name: string;
  }>`
    SELECT bot_id, name
    FROM bots
    WHERE status = 'active'
    ORDER BY name_key ASC
  `.pipe(Effect.mapError(toRoomError("list instantiated bots")));

  const listBots = () =>
    lockBots(
      Effect.gen(function* () {
        const bots = yield* readAllBots;
        return { bots };
      }),
    );

  const createBot = (input: RoomCreateBotInput) =>
    lockBots(
      Effect.gen(function* () {
        yield* authorizeAction("rooms.createBot");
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
        const existing = yield* sql<{ readonly template_id: string }>`
          SELECT template_id
          FROM bot_templates
          WHERE name_key = ${name.toLowerCase()} AND status <> 'deleted'
        `.pipe(Effect.mapError(toRoomError("check a bot name")));
        if (existing.length > 0) {
          return yield* fail("conflict", `A bot named ${name} already exists.`);
        }
        const defaultModel = yield* validateGlobalRoomModel(input.defaultModel);
        const now = yield* nowIso;
        const templateId = BotTemplateId.make(`tpl:${yield* random.uuidV4()}`);
        const spec: BotTemplateSpec = {
          persona: input.persona,
          defaultModel,
          runtimeModeLimit: input.runtimeModeLimit,
          allowMcp: true,
          skills: [],
          seedNotes: [],
        };
        const specJson = json(spec);
        const contentHash = canonicalJsonDigest(spec);
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`
                INSERT INTO bot_templates (
                  template_id, name, name_key, status, head_version, source_json, created_at, updated_at, deleted_at
                ) VALUES (
                  ${templateId}, ${name}, ${name.toLowerCase()}, 'active', 1, '{"kind":"manual"}', ${now}, ${now}, NULL
                )
              `;
              yield* sql`
                INSERT INTO bot_template_versions (
                  template_id, version, spec_json, content_hash, change_note, created_at
                ) VALUES (
                  ${templateId}, 1, ${specJson}, ${contentHash}, 'Created via rooms.createBot', ${now}
                )
              `;
            }),
          )
          .pipe(Effect.mapError(toRoomError("create a bot")));
        return {
          id: BotId.make(templateId),
          name,
          persona: input.persona,
          defaultModel,
          runtimeModeLimit: input.runtimeModeLimit,
          admin: false,
          createdAt: now,
          updatedAt: now,
        } satisfies RoomBot;
      }),
    );

  const updateBot = (input: RoomUpdateBotInput) =>
    lockBots(
      Effect.gen(function* () {
        yield* authorizeAction("rooms.updateBot");
        const currentRow = yield* readBotRow(input.botId);
        if (currentRow === undefined) {
          return yield* fail("not_found", `Bot ${input.botId} was not found.`);
        }
        const current = botOfRow(currentRow);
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
          const taken = yield* sql<{ readonly template_id: string }>`
            SELECT template_id
            FROM bot_templates
            WHERE name_key = ${name.toLowerCase()}
              AND status <> 'deleted'
              AND template_id <> ${currentRow.template_id}
          `.pipe(Effect.mapError(toRoomError("check a bot name")));
          if (taken.length > 0) {
            return yield* fail("conflict", `A bot named ${name} already exists.`);
          }
        }
        const now = yield* nowIso;
        const persona = input.persona ?? current.persona;
        const defaultModel =
          input.defaultModel === undefined
            ? current.defaultModel
            : yield* validateGlobalRoomModel(input.defaultModel);
        const runtimeModeLimit = input.runtimeModeLimit ?? current.runtimeModeLimit;
        const existingSpec = Option.getOrElse(
          templateSpecDecode(parseJson(currentRow.spec_json)),
          () =>
            ({
              persona: current.persona,
              defaultModel: current.defaultModel,
              runtimeModeLimit: current.runtimeModeLimit,
              allowMcp: true,
              skills: [],
              seedNotes: [],
            }) satisfies BotTemplateSpec,
        );
        const nextSpec: BotTemplateSpec = {
          ...existingSpec,
          persona,
          defaultModel,
          runtimeModeLimit,
        };
        const nextVersion = currentRow.head_version + 1;
        const specJson = json(nextSpec);
        const contentHash = canonicalJsonDigest(nextSpec);
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`
                UPDATE bot_templates
                SET name = ${name}, name_key = ${name.toLowerCase()}, head_version = ${nextVersion}, updated_at = ${now}
                WHERE template_id = ${currentRow.template_id}
              `;
              yield* sql`
                INSERT INTO bot_template_versions (
                  template_id, version, spec_json, content_hash, change_note, created_at
                ) VALUES (
                  ${currentRow.template_id}, ${nextVersion}, ${specJson}, ${contentHash},
                  'Updated via rooms.updateBot', ${now}
                )
              `;
            }),
          )
          .pipe(Effect.mapError(toRoomError("update a bot")));
        return {
          ...current,
          name,
          persona,
          defaultModel,
          runtimeModeLimit,
          admin: false,
          updatedAt: now,
        } satisfies RoomBot;
      }),
    );

  const insertMemberThread = (row: {
    readonly roomId: string;
    readonly memberId: string;
    readonly projectId: string;
    readonly threadId: string;
    readonly bindingKind?: "mounted" | "scratch";
    readonly scratchDir?: string | null;
    readonly createdAt: string;
  }) =>
    sql`
      INSERT INTO room_instance_threads (
        room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
      )
      VALUES (
        ${row.roomId}, ${row.memberId}, ${row.projectId},
        ${row.bindingKind ?? "mounted"}, 'active', ${row.threadId}, ${row.scratchDir ?? null}, ${row.createdAt}
      )
    `.pipe(Effect.mapError(toRoomError("record a member thread")));

  const assertProjectBindable = Effect.fn("RoomService.assertProjectBindable")(function* (
    projectId: ProjectId,
  ) {
    const rows = yield* sql<{
      readonly deleted_at: string | null;
      readonly archived_at: string | null;
    }>`
      SELECT deleted_at, archived_at FROM projection_projects
      WHERE project_id = ${projectId}
      LIMIT 1
    `.pipe(Effect.mapError(toRoomError("read a project")));
    const row = rows[0];
    if (row === undefined || row.deleted_at !== null) {
      return yield* fail("not_found", "That project was not found.");
    }
    if (row.archived_at !== null) {
      return yield* fail("invalid_request", "That project is archived. Choose an active project.");
    }
    if (Option.isNone(maybeManagedFolders)) {
      return yield* fail(
        "internal",
        "ManagedProjectFolders is unavailable; cannot verify that the project is not the scratch project.",
      );
    }
    const isScratch = yield* maybeManagedFolders.value
      .isScratchProject(projectId)
      .pipe(
        Effect.mapError((cause) => new RoomError({ code: "internal", message: cause.message })),
      );
    if (isScratch) {
      return yield* fail(
        "invalid_request",
        "That is the scratch project. Choose a real project for this room.",
      );
    }
  });

  const legacyBindingRequired = fail(
    "invalid_request",
    "This room is not bound to a project yet. Bind it to a project before continuing.",
  );

  const rejectFolderStructureChange = (
    input: RoomFolderInput,
    action: "rooms.addFolder" | "rooms.removeFolder",
  ) =>
    lockRoom(
      input.roomId,
      Effect.gen(function* () {
        yield* authorizeAction(action);
        yield* loadRoom(input.roomId);
        return yield* fail(
          "invalid_request",
          "A room belongs to one project. Bind a legacy room to a project instead of changing its folders.",
        );
      }),
    );

  const addFolder = (input: RoomFolderInput) =>
    rejectFolderStructureChange(input, "rooms.addFolder");

  const removeFolder = (input: RoomFolderInput) =>
    rejectFolderStructureChange(input, "rooms.removeFolder");

  const setFolderAccess = (input: RoomSetFolderAccessInput) =>
    lockRoom(
      input.roomId,
      Effect.gen(function* () {
        yield* authorizeAction("rooms.setFolderAccess");
        const loaded = yield* loadRoom(input.roomId);
        if (loaded.room.archivedAt !== null) return yield* archivedFailure;
        if (loaded.room.projectBinding !== "project") return yield* legacyBindingRequired;
        if (!loaded.room.folders.includes(input.projectId)) {
          return yield* fail("not_found", "That folder is not mounted on this room.");
        }
        const previousAccess = loaded.room.mountedFolders?.find(
          (folder) => folder.projectId === input.projectId,
        )?.access;
        const now = yield* nowIso;
        let fences: ReadonlyArray<ThreadStopFence> = [];
        let cancelledRoundIds: ReadonlyArray<string> = [];
        let committedRouteGeneration: number | null = null;
        const { replayed, postCommit: persistedPostCommit } = yield* sql
          .withTransaction(
            executeWithRoomReceiptDetailed({
              sql,
              commandId: input.commandId,
              scopeId: input.roomId,
              action: "rooms.setFolderAccess",
              requestPayload: {
                roomId: input.roomId,
                projectId: input.projectId,
                access: input.access,
              },
              postCommit: () => ({
                stopFences: fences,
                stopIsolatedSessions: cancelledRoundIds.length > 0,
                cancelledRoundIds,
                routeGeneration: committedRouteGeneration,
              }),
              run: Effect.gen(function* () {
                if (!loaded.room.folders.includes(input.projectId)) return { ok: true };
                yield* sql`
                  UPDATE room_folders
                  SET access = ${input.access}
                  WHERE room_id = ${input.roomId} AND project_id = ${input.projectId}
                `.pipe(Effect.mapError(toRoomError("update folder access")));
                yield* sql`
                  UPDATE rooms
                  SET route_generation = route_generation + 1, updated_at = ${now}
                  WHERE room_id = ${input.roomId}
                `.pipe(Effect.mapError(toRoomError("bump room route generation")));
                const roomDispatchRows = yield* collectAndTombstoneRoomDispatchThreads(sql, {
                  roomId: input.roomId,
                  nowIso: now,
                }).pipe(Effect.mapError(toRoomError("tombstone active dispatch threads")));
                const affectedThreadSet = new Set(roomDispatchRows.map((row) => row.thread_id));
                const downgrade = input.access === "read-only" && previousAccess !== "read-only";
                if (downgrade) {
                  const cancelledRounds = yield* cancelRoomRoundsInTransaction(sql, {
                    roomId: input.roomId,
                    stopReason: "room_folder_access_downgraded",
                    nowIso: now,
                  }).pipe(Effect.mapError(toRoomError("cancel room rounds on folder downgrade")));
                  cancelledRoundIds = cancelledRounds.cancelledRoundIds;
                  const activeThreads = yield* sql<{ readonly thread_id: string }>`
                    SELECT thread_id FROM room_instance_threads
                    WHERE room_id = ${input.roomId}
                      AND project_id = ${input.projectId}
                      AND binding_status IN ('active', 'detached')
                  `.pipe(Effect.orElseSucceed(() => []));
                  for (const row of activeThreads) affectedThreadSet.add(row.thread_id);
                  for (const tid of cancelledRounds.affectedThreadIds) affectedThreadSet.add(tid);
                }
                if (affectedThreadSet.size > 0 || cancelledRoundIds.length > 0) {
                  const roomStateRows = yield* sql<{
                    readonly epoch: number;
                    readonly route_generation: number;
                  }>`
                    SELECT epoch, route_generation FROM rooms
                    WHERE room_id = ${input.roomId}
                    LIMIT 1
                  `.pipe(Effect.orElseSucceed(() => []));
                  committedRouteGeneration =
                    roomStateRows[0]?.route_generation ?? (loaded.room.routeGeneration ?? 0) + 1;
                  const allThreadIds = [...affectedThreadSet].filter(
                    (tid) => !isPendingSyntheticThreadId(tid),
                  );
                  if (allThreadIds.length > 0) {
                    fences = yield* captureRoomThreadFences(
                      input.roomId,
                      roomStateRows[0]?.epoch ?? loaded.state.epoch,
                      committedRouteGeneration,
                      allThreadIds,
                    );
                    yield* persistRoomStopFences(
                      fences,
                      now,
                      downgrade ? "Room folder downgraded" : "Room folder access updated",
                    );
                  }
                }
                return { ok: true };
              }),
            }),
          )
          .pipe(
            Effect.mapError((e) => (isRoomError(e) ? e : toRoomError("update folder access")(e))),
          );
        // Re-read current persisted access so a replay after a newer upgrade cannot stop or
        // downgrade threads that the room now allows again.
        const currentFolderRows = yield* sql<{ readonly access: string }>`
          SELECT access FROM room_folders
          WHERE room_id = ${input.roomId} AND project_id = ${input.projectId}
          LIMIT 1
        `.pipe(Effect.orElseSucceed(() => []));
        const currentAccess = currentFolderRows[0]?.access;
        const fencesToExecute = replayed ? decodePersistedStopFences(persistedPostCommit) : fences;
        const shouldStopIsolated = replayed
          ? yield* shouldReplayStopIsolatedSessions(sql, input.roomId, persistedPostCommit)
          : cancelledRoundIds.length > 0;
        if (
          (fencesToExecute.length > 0 || shouldStopIsolated) &&
          (!replayed || currentAccess === "read-only")
        ) {
          yield* executeRoomStopFences(input.roomId, fencesToExecute, "Room folder downgraded", {
            stopIsolatedSessions: shouldStopIsolated,
          });
        }
        if (currentAccess === "read-only") {
          yield* clampRoomThreadsToCeiling(input.roomId, "approval-required", input.projectId);
        }
        return yield* getRoom(input.roomId);
      }),
    );

  const updateOrchestration = (input: RoomUpdateOrchestrationInput) =>
    lockRoom(
      input.roomId,
      Effect.gen(function* () {
        yield* authorizeAction("rooms.updateOrchestration");
        const loaded = yield* loadRoom(input.roomId);
        if (loaded.room.archivedAt !== null) return yield* archivedFailure;
        if (loaded.room.projectBinding !== "project") return yield* legacyBindingRequired;
        if (input.orchestration === undefined && input.runtimeModeCeiling === undefined) {
          return yield* fail("invalid_request", "Provide orchestration or runtimeModeCeiling.");
        }
        const now = yield* nowIso;
        const nextOrchestration = input.orchestration;
        const nextReplyPolicy =
          nextOrchestration?.mode === "router"
            ? nextOrchestration.replyPolicy
            : loaded.room.replyPolicy;
        const nextHandoffLimit =
          nextOrchestration?.mode === "router"
            ? nextOrchestration.handoffLimit
            : loaded.room.handoffLimit;
        const previousCeiling = loaded.room.runtimeModeCeiling ?? "approval-required";
        const nextCeiling = input.runtimeModeCeiling ?? previousCeiling;
        const bounds = yield* readRoomRuntimeBounds(input.roomId);
        const boundedNextCeiling = memberThreadRuntimeCeiling(
          nextCeiling,
          bounds.hostThreadRuntimeMode,
          bounds.orgCeiling,
        );
        const loweringCeiling =
          input.runtimeModeCeiling !== undefined &&
          isRuntimeModeAbove(previousCeiling, nextCeiling);
        const orchestrationChanged =
          nextOrchestration !== undefined &&
          json(loaded.room.orchestration) !== json(nextOrchestration);
        let fences: ReadonlyArray<ThreadStopFence> = [];
        let cancelledRoundIds: ReadonlyArray<string> = [];
        let committedRouteGeneration: number | null = null;
        const { replayed, postCommit: persistedPostCommit } = yield* sql
          .withTransaction(
            executeWithRoomReceiptDetailed({
              sql,
              commandId: input.commandId,
              scopeId: input.roomId,
              action: "rooms.updateOrchestration",
              requestPayload: {
                roomId: input.roomId,
                ...(nextOrchestration === undefined ? {} : { orchestration: nextOrchestration }),
                runtimeModeCeiling: nextCeiling,
              },
              postCommit: () => ({
                stopFences: fences,
                stopIsolatedSessions: cancelledRoundIds.length > 0,
                cancelledRoundIds,
                routeGeneration: committedRouteGeneration,
              }),
              run: Effect.gen(function* () {
                if (nextOrchestration === undefined) {
                  yield* sql`
                    UPDATE rooms
                    SET
                      runtime_mode_ceiling = ${nextCeiling},
                      route_generation = route_generation + 1,
                      updated_at = ${now}
                    WHERE room_id = ${input.roomId}
                  `.pipe(Effect.mapError(toRoomError("update room orchestration")));
                } else {
                  yield* sql`
                    UPDATE rooms
                    SET
                      reply_policy = ${nextReplyPolicy},
                      handoff_limit = ${nextHandoffLimit},
                      runtime_mode_ceiling = ${nextCeiling},
                      orchestration_json = ${json(nextOrchestration)},
                      route_generation = route_generation + 1,
                      updated_at = ${now}
                    WHERE room_id = ${input.roomId}
                  `.pipe(Effect.mapError(toRoomError("update room orchestration")));
                }
                const affectedThreadSet = new Set<string>();
                if (orchestrationChanged) {
                  const cancelled = yield* cancelRoomRoundsInTransaction(sql, {
                    roomId: input.roomId,
                    stopReason: "orchestration_updated",
                    nowIso: now,
                  }).pipe(
                    Effect.mapError(toRoomError("cancel room rounds on orchestration update")),
                  );
                  cancelledRoundIds = cancelled.cancelledRoundIds;
                  for (const tid of cancelled.affectedThreadIds) {
                    if (!isPendingSyntheticThreadId(tid)) affectedThreadSet.add(tid);
                  }
                }
                const roomDispatchRows = yield* collectAndTombstoneRoomDispatchThreads(sql, {
                  roomId: input.roomId,
                  nowIso: now,
                }).pipe(Effect.mapError(toRoomError("tombstone active dispatch threads")));
                for (const row of roomDispatchRows) {
                  if (isPendingSyntheticThreadId(row.thread_id)) continue;
                  affectedThreadSet.add(row.thread_id);
                }
                if (loweringCeiling) {
                  const activeThreadRows = yield* sql<{ readonly thread_id: string }>`
                    SELECT DISTINCT thread_id
                    FROM room_instance_threads
                    WHERE room_id = ${input.roomId}
                      AND binding_status IN ('active', 'detached')
                  `.pipe(Effect.orElseSucceed(() => []));
                  for (const row of activeThreadRows) {
                    if (isPendingSyntheticThreadId(row.thread_id)) continue;
                    const records = yield* threads
                      .getThreadRecords(ThreadId.make(row.thread_id), [])
                      .pipe(Effect.orElseSucceed(() => null));
                    const mode = (
                      records as {
                        readonly thread?: { readonly runtimeMode?: RuntimeMode };
                      } | null
                    )?.thread?.runtimeMode;
                    if (
                      records === null ||
                      mode === undefined ||
                      isRuntimeModeAbove(mode, boundedNextCeiling)
                    ) {
                      affectedThreadSet.add(row.thread_id);
                    }
                  }
                }
                const affectedThreadIds = [...affectedThreadSet];
                if (affectedThreadIds.length > 0 || cancelledRoundIds.length > 0) {
                  const roomStateRows = yield* sql<{
                    readonly epoch: number;
                    readonly route_generation: number;
                  }>`
                    SELECT epoch, route_generation FROM rooms
                    WHERE room_id = ${input.roomId}
                    LIMIT 1
                  `.pipe(Effect.mapError(toRoomError("read room state after orchestrating")));
                  committedRouteGeneration =
                    roomStateRows[0]?.route_generation ?? (loaded.room.routeGeneration ?? 0) + 1;
                  if (affectedThreadIds.length > 0) {
                    fences = yield* captureRoomThreadFences(
                      input.roomId,
                      roomStateRows[0]?.epoch ?? loaded.state.epoch,
                      committedRouteGeneration,
                      affectedThreadIds,
                    );
                    yield* persistRoomStopFences(
                      fences,
                      now,
                      loweringCeiling
                        ? "Room runtime mode ceiling lowered"
                        : "Room orchestration updated",
                    );
                  }
                }
                return { ok: true };
              }),
            }),
          )
          .pipe(
            Effect.mapError((e) =>
              isRoomError(e) ? e : toRoomError("update room orchestration")(e),
            ),
          );
        // Clamp to the currently persisted ceiling, not this possibly stale command's ceiling,
        // so replaying an old downgrade after a newer upgrade never lowers thread modes.
        const currentCeilingRows = yield* sql<{ readonly runtime_mode_ceiling: string }>`
          SELECT runtime_mode_ceiling FROM rooms
          WHERE room_id = ${input.roomId}
          LIMIT 1
        `.pipe(Effect.orElseSucceed(() => []));
        const currentCeiling = Option.getOrElse(
          runtimeModeDecode(currentCeilingRows[0]?.runtime_mode_ceiling ?? ""),
          () => "approval-required" as const,
        );
        const fencesToExecute = replayed ? decodePersistedStopFences(persistedPostCommit) : fences;
        const shouldStopIsolated = replayed
          ? yield* shouldReplayStopIsolatedSessions(sql, input.roomId, persistedPostCommit)
          : cancelledRoundIds.length > 0;
        const replayCeilingUpgraded = replayed && isRuntimeModeAbove(currentCeiling, nextCeiling);
        if ((fencesToExecute.length > 0 && !replayCeilingUpgraded) || shouldStopIsolated) {
          yield* executeRoomStopFences(
            input.roomId,
            replayCeilingUpgraded ? [] : fencesToExecute,
            loweringCeiling ? "Room runtime mode ceiling lowered" : "Room orchestration updated",
            { stopIsolatedSessions: shouldStopIsolated },
          );
        }
        if (input.runtimeModeCeiling !== undefined) {
          yield* syncRoomThreadRuntimeModes(
            input.roomId,
            replayed ? currentCeiling : previousCeiling,
            currentCeiling,
          );
        }
        return yield* getRoom(input.roomId);
      }),
    );

  const insertBotMemberInRoom = Effect.fn("RoomService.insertBotMemberInRoom")(function* (
    roomId: RoomId,
    botId: string,
  ) {
    return yield* lockRoom(
      roomId,
      Effect.gen(function* () {
        const loadedRoom = yield* loadRoom(roomId);
        if (loadedRoom.room.projectBinding !== "project") return yield* legacyBindingRequired;
        const projectId = loadedRoom.room.projectId;
        let fences: Array<ThreadStopFence> = [];
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const botRows = yield* sql<{
                readonly bot_id: string;
                readonly name: string;
                readonly status: string;
                readonly template_id: string;
                readonly pinned_version: number;
                readonly baseline_json: string;
                readonly overrides_json: string;
              }>`
          SELECT bot_id, name, status, template_id, pinned_version, baseline_json, overrides_json
          FROM bots
          WHERE bot_id = ${botId}
          LIMIT 1
        `.pipe(Effect.mapError(toRoomError("read a Bot")));
              const bot = botRows[0];
              if (bot === undefined)
                return yield* fail("not_found", `Bot '${botId}' was not found.`);
              if (bot.status !== "active") {
                return yield* fail("conflict", `Bot '${botId}' is deleted and cannot join a room.`);
              }
              const existing = yield* sql<{ readonly instance_id: string }>`
          SELECT instance_id FROM room_member_instances
          WHERE room_id = ${roomId} AND source_bot_id = ${botId} AND status <> 'removed'
          LIMIT 1
        `.pipe(Effect.mapError(toRoomError("check Bot membership")));
              if (existing.length > 0) return;
              const parsedBaseline = baselineSpecJsonDecode(bot.baseline_json);
              if (Option.isNone(parsedBaseline)) {
                return yield* fail("invalid_request", `Bot '${botId}' baseline is unreadable.`);
              }
              const baselineSpec = parsedBaseline.value;
              const parsedOverrides = memberOverridesJsonDecode(bot.overrides_json);
              if (Option.isNone(parsedOverrides)) {
                return yield* fail("invalid_request", `Bot '${botId}' overrides are unreadable.`);
              }
              const effectiveBaseline = applyMemberOverridesToBaseline(
                baselineSpec,
                parsedOverrides.value,
              );
              const normalizedSelection = yield* validateRoomModelForProject(
                projectId,
                effectiveBaseline.defaultModel,
              );
              const normalizedBaseline = {
                ...effectiveBaseline,
                defaultModel: normalizedSelection,
              };
              const normalizedOverrides = {} as RoomMemberOverrides;
              const activeNames = yield* sql<{ readonly display_name: string }>`
          SELECT display_name FROM room_member_instances
          WHERE room_id = ${roomId} AND status <> 'removed'
        `.pipe(Effect.mapError(toRoomError("read room member names")));
              const taken = new Set(activeNames.map((row) => row.display_name.toLowerCase()));
              let displayName = bot.name;
              if (taken.has(displayName.toLowerCase())) {
                let suffix = 2;
                while (taken.has(`${bot.name} ${suffix}`.toLowerCase())) suffix += 1;
                displayName = `${bot.name} ${suffix}`;
              }
              const now = yield* nowIso;
              const instanceId = RoomMemberInstanceId.make(`rmi:${yield* random.uuidV4()}`);
              const folderAccess: MemberFolderAccess = { kind: "all_mounted" };
              yield* sql`
          INSERT INTO room_member_instances (
            instance_id, room_id, legacy_member_id, template_id, pinned_version, status,
            display_name, display_name_source, baseline_json, overrides_json, folder_access_json, capabilities_json,
            current_thread_id, heartbeat_json, joined_at, removed_at, removed_at_sequence,
            created_at, updated_at, source_bot_id
          ) VALUES (
            ${instanceId}, ${roomId}, NULL, ${bot.template_id}, ${Number(bot.pinned_version)}, 'active',
            ${displayName}, 'bot', ${json(normalizedBaseline)}, ${json(normalizedOverrides)}, ${json(folderAccess)},
            ${json(DEFAULT_MEMBER_CAPABILITIES)}, NULL, NULL, ${now}, NULL, NULL,
            ${now}, ${now}, ${botId}
          )
        `.pipe(Effect.mapError(toRoomError("add a Bot member")));
              yield* sql`
          UPDATE rooms SET route_generation = route_generation + 1, updated_at = ${now}
          WHERE room_id = ${roomId}
        `.pipe(Effect.mapError(toRoomError("add a Bot member")));
              const roomDispatchRows = yield* collectAndTombstoneRoomDispatchThreads(sql, {
                roomId,
                nowIso: now,
              }).pipe(Effect.mapError(toRoomError("tombstone active dispatch threads")));
              if (roomDispatchRows.length > 0) {
                const roomStateRows = yield* sql<{
                  readonly epoch: number;
                  readonly route_generation: number;
                }>`
                SELECT epoch, route_generation FROM rooms WHERE room_id = ${roomId} LIMIT 1
              `.pipe(Effect.mapError(toRoomError("read room route state")));
                fences = yield* captureRoomThreadFences(
                  roomId,
                  roomStateRows[0]?.epoch ?? 0,
                  roomStateRows[0]?.route_generation ?? 0,
                  roomDispatchRows.map((row) => row.thread_id),
                );
                yield* persistRoomStopFences(fences, now, "Bot member added");
              }
            }),
          )
          .pipe(
            Effect.mapError((cause) =>
              isRoomError(cause) ? cause : toRoomError("add a Bot member")(cause),
            ),
          );
        if (fences.length > 0) {
          yield* executeRoomStopFences(roomId, fences, "Bot member added");
        }
      }),
    );
  });

  /**
   * Speaks to bots from an ordinary thread: the thread hosts a room (created on first use), every
   * @mentioned bot joins it, then the text is posted. The command id keeps retries to one post.
   */
  const summon = Effect.fn("RoomService.summon")(function* (input: RoomSummonInput) {
    yield* authorizeAction("rooms.summon");
    return yield* locks.withLock(
      `summon:${input.threadId}`,
      Effect.gen(function* () {
        const shell = yield* threadShell(input.threadId);
        if (shell === null || shell.deletedAt !== null) {
          return yield* fail("not_found", "That thread was not found.");
        }
        const botThreads = yield* sql<{ readonly room_id: string }>`
          SELECT t.room_id
          FROM room_instance_threads t
          JOIN room_member_instances m ON m.instance_id = t.instance_id
          WHERE t.thread_id = ${input.threadId}
            AND t.binding_status = 'active'
            AND m.status <> 'removed'
          LIMIT 1
        `.pipe(Effect.mapError(toRoomError("check the thread's rooms")));
        if (botThreads.length > 0) {
          return yield* fail("invalid_request", "Summon bots from your own thread, not a bot's.");
        }
        const [botOwnThread] = yield* sql<{ readonly bot_id: string }>`
          SELECT bot_id FROM bot_threads
          WHERE thread_id = ${input.threadId}
          LIMIT 1
        `.pipe(Effect.mapError(toRoomError("check the thread's Bot")));
        if (botOwnThread !== undefined) {
          return yield* fail("invalid_request", "Summon bots from your own thread, not a bot's.");
        }
        const instantiated = yield* lockBots(readActiveInstantiatedBots);
        const instantiatedMentioned = new Set(parseRoomMentions(input.text, instantiated).names);
        const summonedInstantiated = instantiated.filter((bot) =>
          instantiatedMentioned.has(bot.name.normalize("NFC").toLowerCase()),
        );
        const legacyBots = yield* lockBots(readAllBots);
        const instantiatedNames = new Set(
          instantiated.map((bot) => bot.name.normalize("NFC").toLowerCase()),
        );
        const legacyCandidates = legacyBots.filter(
          (bot) => !instantiatedNames.has(bot.name.normalize("NFC").toLowerCase()),
        );
        const legacyMentioned = new Set(parseRoomMentions(input.text, legacyCandidates).names);
        const summonedLegacy = legacyCandidates.filter((bot) =>
          legacyMentioned.has(bot.name.normalize("NFC").toLowerCase()),
        );
        const [hosted] = yield* sql<{ readonly room_id: string }>`
          SELECT room_id FROM rooms WHERE host_thread_id = ${input.threadId}
          ORDER BY created_at DESC, room_id DESC
          LIMIT 1
        `.pipe(Effect.mapError(toRoomError("find the thread's room")));
        let existing = hosted === undefined ? null : yield* loadRoom(RoomId.make(hosted.room_id));
        if (existing !== null && existing.room.projectBinding !== "project") {
          return yield* legacyBindingRequired;
        }
        if (existing !== null && existing.room.archivedAt !== null) {
          yield* unarchive(existing.room.id);
          yield* resume(existing.room.id);
          existing = yield* loadRoom(existing.room.id);
        }
        if (
          summonedInstantiated.length === 0 &&
          summonedLegacy.length === 0 &&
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
        const existingSourceBotIds = new Set(
          existing?.members.flatMap((member) => (member.sourceBotId ? [member.sourceBotId] : [])) ??
            [],
        );
        const existingBotIds = new Set(
          existing?.members
            .filter((member) => member.kind === "bot")
            .flatMap((member) => [
              ...(member.templateId !== undefined ? [member.templateId] : []),
              ...(member.botId !== null ? [member.botId] : []),
            ]) ?? [],
        );
        for (const bot of summonedInstantiated) {
          const sourceBotId = BotId.make(bot.bot_id);
          if (existingSourceBotIds.has(sourceBotId)) continue;
          yield* insertBotMemberInRoom(room.id, sourceBotId);
        }
        for (const bot of summonedLegacy) {
          if (existingBotIds.has(bot.id)) continue;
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
    const [project] = yield* sql<{
      readonly default_model_selection_json: string | null;
      readonly workspace_root: string;
    }>`
      SELECT default_model_selection_json, workspace_root FROM projection_projects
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
    const rawProviders = yield* providerRegistry.getProviders;
    const providers = withWorkspaceProviderModels(rawProviders, project.workspace_root);
    const modelResolution = resolveRoomDefaultModelSelectionResult({
      settings: current,
      providers: rawProviders,
      projectId,
      project: {
        id: projectId,
        defaultModelSelection: legacyModel,
        workspaceRoot: project.workspace_root,
      },
      workspaceRoot: project.workspace_root,
      now: DateTime.toEpochMillis(yield* DateTime.now),
    });
    return {
      modelResolution,
      runtimeMode: resolved.defaultRuntimeMode,
      settings: resolved,
      providers,
      workspaceRoot: project.workspace_root,
    };
  });

  /** A standalone room's host thread: the room speaks through it like any thread-hosted room. */
  const createHostThread = Effect.fn("RoomService.createHostThread")(function* (
    projectId: ProjectId,
    name: string,
    modelSelection?: ModelSelection,
  ) {
    const defaults = yield* newThreadDefaults(projectId);
    let normalizedSelection: ModelSelection;
    if (modelSelection !== undefined) {
      const check = validateRoomModelSelection({
        selection: modelSelection,
        settings: defaults.settings,
        providers: defaults.providers,
        projectId,
      });
      if (!check.ok || check.normalizedSelection === null) {
        const issue = check.issue ?? {
          code: "default_model_missing",
          message: ROOM_DEFAULT_MODEL_MISSING_MESSAGE,
        };
        return yield* fail(issue.code, issue.message);
      }
      normalizedSelection = check.normalizedSelection;
    } else {
      const resolution = defaults.modelResolution;
      if (resolution.selection === null || resolution.normalizedSelection === null) {
        const issue = resolution.issue ?? {
          code: "default_model_missing",
          message: ROOM_DEFAULT_MODEL_MISSING_MESSAGE,
        };
        return yield* fail(issue.code, issue.message);
      }
      normalizedSelection = resolution.normalizedSelection;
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
        modelSelection: normalizedSelection,
        runtimeMode: defaults.runtimeMode,
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      })
      .pipe(Effect.mapError(toRoomError("create the room's host thread")));
    return threadId;
  });

  const createRoom = Effect.fn("RoomService.createRoom")(function* (input: RoomCreateInput) {
    yield* authorizeAction("rooms.create");
    const name = input.name.trim();
    if (name.length === 0) return yield* fail("invalid_request", "A room needs a name.");
    const projectId = input.projectId;
    if (projectId === undefined) {
      return yield* fail("invalid_request", "Choose a project for this room.");
    }
    if ((input.mountedFolders?.length ?? 0) > 1 || (input.folders?.length ?? 0) > 1) {
      return yield* fail("invalid_request", "A room belongs to one project.");
    }
    for (const folder of input.folders ?? []) {
      if (folder !== projectId) {
        return yield* fail("invalid_request", "A room belongs to one project.");
      }
    }
    let access: RoomFolderAccessMode = "read-write";
    for (const mount of input.mountedFolders ?? []) {
      if (mount.projectId !== projectId) {
        return yield* fail("invalid_request", "A room belongs to one project.");
      }
      access = mount.access;
    }
    const mounts = [{ projectId, access }];
    const replyPolicy = input.replyPolicy ?? "mentions";
    const handoffLimit = input.handoffLimit ?? 4;
    const runtimeModeCeiling: RuntimeMode = input.runtimeModeCeiling ?? "full-access";
    const allowHandoffWithinCeiling = input.allowHandoffWithinCeiling ?? true;
    const orchestration: RoomOrchestrationPolicy =
      input.orchestration !== undefined
        ? input.orchestration.allowHandoffWithinCeiling === undefined &&
          input.allowHandoffWithinCeiling !== undefined
          ? { ...input.orchestration, allowHandoffWithinCeiling }
          : input.orchestration
        : {
            mode: "router",
            replyPolicy,
            handoffLimit,
            ...(input.allowHandoffWithinCeiling === undefined ? {} : { allowHandoffWithinCeiling }),
          };

    // Hash ONLY deterministic caller inputs (input.hostThreadId ?? null, never a server-generated UUID).
    const requestPayload = {
      name,
      projectId,
      mounts,
      hostThreadId: input.hostThreadId ?? null,
      replyPolicy,
      handoffLimit,
      runtimeModeCeiling,
      orchestration,
      hostName: input.hostName ?? null,
      modelSelection: input.modelSelection ?? null,
    };

    // Pre-check commandId receipt BEFORE creating any host thread so retries never orphan threads or conflict.
    const trimmedCommandId = input.commandId?.trim();
    if (trimmedCommandId !== undefined && trimmedCommandId.length > 0) {
      const requestHash = canonicalJsonDigest(requestPayload);
      const existingReceipt = yield* sql<{
        readonly domain: string;
        readonly scope_id: string;
        readonly action: string;
        readonly request_hash: string;
        readonly result_json: string;
      }>`
        SELECT domain, scope_id, action, request_hash, result_json
        FROM room_command_receipts
        WHERE command_id = ${trimmedCommandId}
        LIMIT 1
      `.pipe(Effect.mapError(toRoomError("check room create receipt")));
      const receiptRow = existingReceipt[0];
      if (receiptRow !== undefined) {
        if (
          receiptRow.domain !== "room" ||
          receiptRow.scope_id !== "rooms" ||
          receiptRow.action !== "rooms.create" ||
          receiptRow.request_hash !== requestHash
        ) {
          return yield* fail(
            "conflict",
            `commandId '${trimmedCommandId}' was already used for a different room action or payload.`,
          );
        }
        const parsedId = parseJson(receiptRow.result_json);
        if (typeof parsedId === "string" && parsedId.length > 0) {
          return yield* getRoom(RoomId.make(parsedId));
        }
      }
    }

    yield* assertProjectBindable(projectId);

    let hostThreadId: ThreadId;
    let createdHostThreadId: ThreadId | null = null;
    let hostTitle = input.hostName ?? "You";
    if (input.hostThreadId === undefined) {
      hostThreadId = yield* createHostThread(projectId, name, input.modelSelection);
      createdHostThreadId = hostThreadId;
      hostTitle = input.hostName ?? "You";
    } else {
      hostThreadId = input.hostThreadId;
      const hostShell = yield* threads
        .getThreadShell(hostThreadId)
        .pipe(Effect.mapError(toRoomError("read the room's host thread")));
      if (hostShell === null || hostShell.projectId !== projectId) {
        return yield* fail("not_found", "The room's host thread was not found in that project.");
      }
      if (hostShell.deletedAt !== null) {
        return yield* fail("invalid_request", "The room's host thread is deleted.");
      }
      hostTitle = input.hostName ?? hostShell.title;
    }

    const now = yield* nowIso;

    const createdRoomId = yield* sql
      .withTransaction(
        executeWithRoomReceipt({
          sql,
          commandId: input.commandId,
          scopeId: "rooms",
          action: "rooms.create",
          requestPayload,
          run: Effect.gen(function* () {
            yield* assertProjectBindable(projectId);
            if (input.hostThreadId !== undefined) {
              const shell = yield* threads
                .getThreadShell(input.hostThreadId)
                .pipe(Effect.mapError(toRoomError("read the room's host thread")));
              if (shell === null || shell.projectId !== projectId) {
                return yield* fail(
                  "not_found",
                  "The room's host thread was not found in that project.",
                );
              }
              if (shell.deletedAt !== null) {
                return yield* fail("invalid_request", "The room's host thread is deleted.");
              }
            }
            // Bidirectional global thread ownership check inside transaction (no TOCTOU).
            const existingHost = yield* sql<{ readonly room_id: string }>`
              SELECT room_id FROM rooms WHERE host_thread_id = ${hostThreadId} LIMIT 1
            `.pipe(Effect.mapError(toRoomError("check host thread ownership")));
            const existingMember = yield* sql<{ readonly room_id: string }>`
              SELECT room_id FROM room_instance_threads WHERE thread_id = ${hostThreadId} LIMIT 1
            `.pipe(Effect.mapError(toRoomError("check member thread ownership")));
            const tombstoned = yield* sql<{ readonly room_id: string }>`
              SELECT room_id FROM room_deleted_tombstoned_threads WHERE thread_id = ${hostThreadId} LIMIT 1
            `.pipe(Effect.mapError(toRoomError("check tombstoned thread ownership")));
            if (existingHost.length > 0 || existingMember.length > 0 || tombstoned.length > 0) {
              return yield* fail(
                "conflict",
                tombstoned.length > 0
                  ? "That thread belonged to a deleted room and cannot be reused."
                  : "That host thread already belongs to another room.",
              );
            }
            const roomId = RoomId.make(`room:${yield* random.uuidV4()}`);
            const state = emptyRoomRouteState(roomId, handoffLimit);
            yield* sql`
              INSERT INTO rooms (
                room_id, name, host_thread_id, human_name, reply_policy, handoff_limit,
                runtime_mode_ceiling, orchestration_json, epoch, route_generation, metadata_version,
                paused, archived_at, project_binding, created_at, updated_at
              ) VALUES (
                ${roomId}, ${name}, ${hostThreadId}, ${hostTitle}, ${replyPolicy},
                ${handoffLimit}, ${runtimeModeCeiling}, ${json(orchestration)},
                0, 0, 0, 0, NULL, 'project', ${now}, ${now}
              )
            `.pipe(Effect.mapError(toRoomError("create a room")));
            for (let idx = 0; idx < mounts.length; idx += 1) {
              const m = mounts[idx]!;
              yield* sql`
                INSERT INTO room_folders (room_id, project_id, access, mounted_at, sort_order)
                VALUES (${roomId}, ${m.projectId}, ${m.access}, ${now}, ${idx})
              `.pipe(Effect.mapError(toRoomError("mount room folders")));
            }
            yield* insertRouteState(state, now);
            return roomId;
          }),
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isRoomError(cause) ? cause : toRoomError("create a room")(cause),
        ),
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
    return yield* getRoom(createdRoomId);
  });

  const applyRoomPendingSyncs = Effect.fn("RoomService.applyRoomPendingSyncs")(function* (
    roomId: RoomId,
    options: { readonly allowStopped?: boolean } = {},
  ) {
    yield* threadModeRaise.retryRoom(threads, roomId);
    yield* applyPendingThreadModelSelections({
      threads,
      roomId,
      allowStopped: options.allowStopped === true,
      validation: { settings: serverSettings, providerRegistry },
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Room could not apply pending model syncs", {
          roomId,
          cause: String(cause),
        }),
      ),
    );
  });

  const bindProject = Effect.fn("RoomService.bindProject")(function* (input: RoomBindProjectInput) {
    yield* authorizeAction("rooms.bindProject");
    return yield* lockRoom(
      input.roomId,
      Effect.gen(function* () {
        const loaded = yield* loadRoom(input.roomId);
        const requestPayload = {
          roomId: input.roomId,
          projectId: input.projectId,
          access: input.access ?? null,
          modelSelection: input.modelSelection ?? null,
        };
        const trimmedCommandId = input.commandId?.trim();
        if (trimmedCommandId !== undefined && trimmedCommandId.length > 0) {
          const requestHash = canonicalJsonDigest(requestPayload);
          const existingReceipt = yield* sql<{
            readonly domain: string;
            readonly scope_id: string;
            readonly action: string;
            readonly request_hash: string;
          }>`
            SELECT domain, scope_id, action, request_hash
            FROM room_command_receipts
            WHERE command_id = ${trimmedCommandId}
            LIMIT 1
          `.pipe(Effect.mapError(toRoomError("check room bind receipt")));
          const receiptRow = existingReceipt[0];
          if (receiptRow !== undefined) {
            if (
              receiptRow.domain !== "room" ||
              receiptRow.scope_id !== "rooms" ||
              receiptRow.action !== "rooms.bindProject" ||
              receiptRow.request_hash !== requestHash
            ) {
              return yield* fail(
                "conflict",
                `commandId '${trimmedCommandId}' was already used for a different room action or payload.`,
              );
            }
            const ceiling = loaded.room.runtimeModeCeiling ?? "approval-required";
            yield* syncRoomThreadRuntimeModes(input.roomId, ceiling, ceiling);
            yield* applyRoomPendingSyncs(input.roomId);
            return yield* getRoom(input.roomId);
          }
        }

        if (loaded.room.archivedAt !== null) {
          return yield* fail(
            "invalid_request",
            "Restore this room before binding it to a project.",
          );
        }
        if (loaded.room.projectBinding === "project") {
          return yield* fail("conflict", "This room is already bound to a project.");
        }
        yield* assertProjectBindable(input.projectId);
        if (!loaded.state.paused) {
          return yield* fail("conflict", "Stop the room before binding it to a project.");
        }
        const liveDispatch = yield* sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM room_dispatch_attempts
          WHERE room_id = ${input.roomId} AND live = 1
          LIMIT 1
        `.pipe(Effect.mapError(toRoomError("check active room work")));
        if (liveDispatch.length > 0) {
          return yield* fail(
            "conflict",
            "Wait for active work to finish before binding this room to a project.",
          );
        }
        const oldHostThreadId = loaded.room.hostThreadId;
        const checkedThreads = new Set<string>();
        const assertThreadIdle = Effect.fn("RoomService.assertBindThreadIdle")(function* (
          threadId: ThreadId,
        ) {
          if (
            isPendingSyntheticThreadId(threadId) ||
            isSyntheticRoomHostThreadId(threadId) ||
            checkedThreads.has(threadId)
          ) {
            return;
          }
          checkedThreads.add(threadId);
          const records = yield* threads
            .getThreadRecords(threadId, ["runs", "runtimeRequests"])
            .pipe(Effect.mapError(threadRecordCheckError(threadId)));
          if (
            records.runs.some((run) => busyRunStatuses.has(run.status)) ||
            records.runtimeRequests.some((request) => request.status === "pending")
          ) {
            return yield* fail(
              "conflict",
              "Wait for active work to finish before binding this room to a project.",
            );
          }
        });
        for (const member of loaded.members) {
          for (const threadId of memberThreadIds(member)) {
            yield* assertThreadIdle(threadId);
          }
        }
        // Removed members' leftover active threads are not in loaded.members; check them too.
        const activeRoomThreads = yield* sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM room_instance_threads
          WHERE room_id = ${input.roomId} AND binding_status = 'active'
        `.pipe(Effect.mapError(toRoomError("read legacy room threads")));
        for (const row of activeRoomThreads) {
          yield* assertThreadIdle(ThreadId.make(row.thread_id));
        }
        if (loaded.room.hasHostThread === true && !isSyntheticRoomHostThreadId(oldHostThreadId)) {
          yield* assertThreadIdle(oldHostThreadId);
        }

        const existingHostShell =
          loaded.room.hasHostThread === true && !isSyntheticRoomHostThreadId(oldHostThreadId)
            ? yield* threads
                .getThreadShell(oldHostThreadId)
                .pipe(Effect.mapError(toRoomError("read the room's host thread")))
            : null;
        let hostThreadId: ThreadId;
        let createdHostThreadId: ThreadId | null = null;
        let reusedHostThreadId: ThreadId | null = null;
        if (
          existingHostShell !== null &&
          existingHostShell.deletedAt === null &&
          existingHostShell.projectId === input.projectId
        ) {
          hostThreadId = oldHostThreadId;
          reusedHostThreadId = oldHostThreadId;
        } else {
          hostThreadId = yield* createHostThread(
            input.projectId,
            loaded.room.name,
            input.modelSelection,
          );
          createdHostThreadId = hostThreadId;
        }

        const existingTargetAccess = loaded.room.mountedFolders?.find(
          (folder) => folder.projectId === input.projectId,
        )?.access;
        const access: RoomFolderAccessMode = input.access ?? existingTargetAccess ?? "read-write";
        const nextUtterances = loaded.state.humanUtterances.map((utterance) =>
          utterance.threadId === undefined
            ? { ...utterance, threadId: oldHostThreadId }
            : utterance,
        );
        const now = yield* nowIso;
        let fences: ReadonlyArray<ThreadStopFence> = [];
        let cancelledRoundIds: ReadonlyArray<string> = [];
        let committedRouteGeneration: number | null = null;

        const { replayed, postCommit: persistedPostCommit } = yield* sql
          .withTransaction(
            executeWithRoomReceiptDetailed({
              sql,
              commandId: input.commandId,
              scopeId: "rooms",
              action: "rooms.bindProject",
              requestPayload,
              postCommit: () => ({
                stopFences: fences,
                stopIsolatedSessions: cancelledRoundIds.length > 0,
                cancelledRoundIds,
                routeGeneration: committedRouteGeneration,
              }),
              run: Effect.gen(function* () {
                const roomStateRows = yield* sql<{
                  readonly project_binding: string;
                  readonly archived_at: string | null;
                  readonly paused: number;
                }>`
                  SELECT project_binding, archived_at, paused FROM rooms
                  WHERE room_id = ${input.roomId} LIMIT 1
                `.pipe(Effect.mapError(toRoomError("read room binding state")));
                const currentRoom = roomStateRows[0];
                if (currentRoom === undefined) {
                  return yield* fail("not_found", `Room ${input.roomId} was not found.`);
                }
                if (currentRoom.archived_at !== null) {
                  return yield* fail(
                    "invalid_request",
                    "Restore this room before binding it to a project.",
                  );
                }
                if (currentRoom.project_binding === "project") {
                  return yield* fail("conflict", "This room is already bound to a project.");
                }
                if (currentRoom.paused === 0) {
                  return yield* fail("conflict", "Stop the room before binding it to a project.");
                }
                yield* assertProjectBindable(input.projectId);
                if (reusedHostThreadId !== null) {
                  const shell = yield* threads
                    .getThreadShell(reusedHostThreadId)
                    .pipe(Effect.mapError(toRoomError("read the room's host thread")));
                  if (shell === null || shell.deletedAt !== null) {
                    return yield* fail("invalid_request", "The room's host thread is deleted.");
                  }
                  if (shell.projectId !== input.projectId) {
                    return yield* fail(
                      "invalid_request",
                      "The room's host thread was not found in that project.",
                    );
                  }
                }
                const hostOwner = yield* sql<{ readonly room_id: string }>`
                  SELECT room_id FROM rooms
                  WHERE host_thread_id = ${hostThreadId} AND room_id <> ${input.roomId}
                  LIMIT 1
                `.pipe(Effect.mapError(toRoomError("check host thread ownership")));
                if (hostOwner.length > 0) {
                  return yield* fail(
                    "conflict",
                    "That host thread already belongs to another room.",
                  );
                }
                yield* sql`
                  UPDATE rooms
                  SET
                    project_binding = 'project',
                    host_thread_id = ${hostThreadId},
                    route_generation = route_generation + 1,
                    updated_at = ${now}
                  WHERE room_id = ${input.roomId}
                `.pipe(Effect.mapError(toRoomError("bind the room to its project")));
                yield* sql`
                  DELETE FROM room_folders WHERE room_id = ${input.roomId}
                `.pipe(Effect.mapError(toRoomError("replace room folders")));
                yield* sql`
                  INSERT INTO room_folders (room_id, project_id, access, mounted_at, sort_order)
                  VALUES (${input.roomId}, ${input.projectId}, ${access}, ${now}, 0)
                `.pipe(Effect.mapError(toRoomError("mount the room project")));
                const cancelledRounds = yield* cancelRoomRoundsInTransaction(sql, {
                  roomId: input.roomId,
                  stopReason: "room_bound",
                  nowIso: now,
                }).pipe(Effect.mapError(toRoomError("cancel legacy room rounds on bind")));
                cancelledRoundIds = cancelledRounds.cancelledRoundIds;
                const routeGenerationRows = yield* sql<{
                  readonly epoch: number;
                  readonly route_generation: number;
                }>`
                  SELECT epoch, route_generation FROM rooms
                  WHERE room_id = ${input.roomId} LIMIT 1
                `.pipe(Effect.mapError(toRoomError("read the room's route generation")));
                committedRouteGeneration =
                  routeGenerationRows[0]?.route_generation ??
                  (loaded.room.routeGeneration ?? 0) + 1;
                const fenceThreadIds = [...new Set(cancelledRounds.affectedThreadIds)].filter(
                  (tid) => !isPendingSyntheticThreadId(tid),
                );
                if (fenceThreadIds.length > 0) {
                  fences = yield* captureRoomThreadFences(
                    input.roomId,
                    routeGenerationRows[0]?.epoch ?? loaded.state.epoch,
                    committedRouteGeneration,
                    fenceThreadIds,
                  );
                  yield* persistRoomStopFences(fences, now, "Room bound to project");
                }

                const activeRows = yield* sql<{
                  readonly instance_id: string;
                  readonly project_id: string;
                  readonly thread_id: string;
                  readonly binding_kind: string;
                }>`
                  SELECT instance_id, project_id, thread_id, binding_kind
                  FROM room_instance_threads
                  WHERE room_id = ${input.roomId} AND binding_status = 'active'
                `.pipe(Effect.mapError(toRoomError("read legacy room threads")));
                const detached = activeRows.filter(
                  (row) => row.project_id !== input.projectId || row.binding_kind !== "mounted",
                );
                const detachedThreadIds = new Set(detached.map((row) => row.thread_id));
                for (const row of detached) {
                  yield* sql`
                    UPDATE room_instance_threads
                    SET binding_status = 'detached'
                    WHERE room_id = ${input.roomId}
                      AND instance_id = ${row.instance_id}
                      AND project_id = ${row.project_id}
                  `.pipe(Effect.mapError(toRoomError("detach legacy room thread")));
                  if (!row.thread_id.startsWith("pending:")) {
                    yield* sql`
                      INSERT OR IGNORE INTO room_deleted_tombstoned_threads (
                        thread_id, room_id, instance_id, deleted_at
                      ) VALUES (${row.thread_id}, ${input.roomId}, ${row.instance_id}, ${now})
                    `.pipe(Effect.mapError(toRoomError("tombstone legacy room thread")));
                    yield* sql`
                      DELETE FROM room_timeline_run_owners
                      WHERE room_id = ${input.roomId} AND thread_id = ${row.thread_id}
                    `.pipe(Effect.orElseSucceed(() => undefined));
                  }
                }
                if (detachedThreadIds.size > 0) {
                  yield* sql`
                    DELETE FROM room_member_pending_model_sync
                    WHERE thread_id IN ${sql.in([...detachedThreadIds])}
                  `.pipe(Effect.mapError(toRoomError("clear detached thread model syncs")));
                  yield* sql`
                    DELETE FROM room_member_pending_mode_raise
                    WHERE thread_id IN ${sql.in([...detachedThreadIds])}
                  `.pipe(Effect.mapError(toRoomError("clear detached thread mode raises")));
                }

                yield* sql`
                  UPDATE room_member_instances
                  SET folder_access_json = '{"kind":"all_mounted"}', updated_at = ${now}
                  WHERE room_id = ${input.roomId} AND status <> 'removed'
                `.pipe(Effect.mapError(toRoomError("normalize member folder access")));

                const targetThreadByInstance = new Map<string, string>();
                for (const row of activeRows) {
                  if (
                    row.project_id === input.projectId &&
                    row.binding_kind === "mounted" &&
                    !detachedThreadIds.has(row.thread_id) &&
                    !targetThreadByInstance.has(row.instance_id)
                  ) {
                    targetThreadByInstance.set(row.instance_id, row.thread_id);
                  }
                }
                const memberRows = yield* sql<{
                  readonly instance_id: string;
                  readonly current_thread_id: string | null;
                }>`
                  SELECT instance_id, current_thread_id FROM room_member_instances
                  WHERE room_id = ${input.roomId} AND status <> 'removed'
                `.pipe(Effect.mapError(toRoomError("read member current threads")));
                for (const memberRow of memberRows) {
                  let nextThreadId = targetThreadByInstance.get(memberRow.instance_id) ?? null;
                  if (
                    nextThreadId === null &&
                    memberRow.current_thread_id !== null &&
                    !detachedThreadIds.has(memberRow.current_thread_id)
                  ) {
                    const shell = yield* threadShell(ThreadId.make(memberRow.current_thread_id));
                    if (
                      shell !== null &&
                      shell.deletedAt === null &&
                      shell.projectId === input.projectId
                    ) {
                      nextThreadId = memberRow.current_thread_id;
                    }
                  }
                  if (nextThreadId !== memberRow.current_thread_id) {
                    yield* sql`
                      UPDATE room_member_instances
                      SET current_thread_id = ${nextThreadId}, updated_at = ${now}
                      WHERE room_id = ${input.roomId} AND instance_id = ${memberRow.instance_id}
                    `.pipe(Effect.mapError(toRoomError("update member current thread on bind")));
                  }
                }

                yield* sql`
                  UPDATE room_human_utterances
                  SET thread_id = ${oldHostThreadId}
                  WHERE room_id = ${input.roomId} AND thread_id IS NULL
                `.pipe(Effect.mapError(toRoomError("pin historical human utterances")));
                yield* sql`
                  UPDATE room_route_state
                  SET human_utterances_json = ${json(nextUtterances)}, updated_at = ${now}
                  WHERE room_id = ${input.roomId}
                `.pipe(Effect.mapError(toRoomError("pin historical room utterances")));
                yield* sql`
                  UPDATE room_route_state
                  SET pending_json = '[]', open_asks_json = '[]', open_tells_json = '[]'
                  WHERE room_id = ${input.roomId}
                `.pipe(Effect.mapError(toRoomError("clear legacy room pending work")));
                return { ok: true } as const;
              }),
            }),
          )
          .pipe(
            Effect.mapError((cause) =>
              isRoomError(cause) ? cause : toRoomError("bind a room to a project")(cause),
            ),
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
        const fencesToExecute = replayed ? decodePersistedStopFences(persistedPostCommit) : fences;
        const shouldStopIsolated = replayed
          ? yield* shouldReplayStopIsolatedSessions(sql, input.roomId, persistedPostCommit)
          : cancelledRoundIds.length > 0;
        if (fencesToExecute.length > 0 || shouldStopIsolated) {
          yield* executeRoomStopFences(input.roomId, fencesToExecute, "Room bound to project", {
            stopIsolatedSessions: shouldStopIsolated,
          });
        }
        const ceiling = loaded.room.runtimeModeCeiling ?? "approval-required";
        yield* syncRoomThreadRuntimeModes(input.roomId, ceiling, ceiling);
        yield* applyRoomPendingSyncs(input.roomId, { allowStopped: true });
        return yield* getRoom(input.roomId);
      }),
    );
  });

  const listRooms = Effect.fn("RoomService.listRooms")(function* () {
    const roomRows = yield* sql<RoomListRow>`
        SELECT
          rooms.*,
          host_pt.runtime_mode AS host_runtime_mode,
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
        LEFT JOIN orchestration_v2_projection_threads host_pt
          ON host_pt.thread_id = rooms.host_thread_id AND host_pt.deleted_at IS NULL
        LEFT JOIN room_route_state ON room_route_state.room_id = rooms.room_id
        ORDER BY rooms.created_at DESC
      `.pipe(Effect.mapError(toRoomError("list rooms")));
    if (roomRows.length === 0) return [];
    const roomIds = roomRows.map((row) => row.room_id);
    const allFolderRows = yield* sql<RoomFolderRow>`
        SELECT room_id, project_id, access, mounted_at, sort_order
        FROM room_folders
        WHERE room_id IN ${sql.in(roomIds)}
        ORDER BY sort_order ASC, project_id ASC
      `.pipe(Effect.mapError(toRoomError("list room folders")));
    const foldersByRoom = new Map<string, Array<RoomFolderRow>>();
    for (const f of allFolderRows) {
      const list = foldersByRoom.get(f.room_id) ?? [];
      list.push(f);
      foldersByRoom.set(f.room_id, list);
    }

    const memberRows = yield* sql<MemberRow>`
        SELECT
          m.instance_id,
          m.room_id,
          m.template_id,
          m.pinned_version,
          m.status,
          m.display_name,
          m.baseline_json,
          m.overrides_json,
          m.folder_access_json,
          m.capabilities_json,
          m.current_thread_id,
          m.heartbeat_json,
          m.source_bot_id,
          m.joined_at,
          NULL AS thread_runtime_mode,
          (
            SELECT json_group_array(json_object('projectId', t.project_id, 'threadId', t.thread_id))
            FROM room_instance_threads t
            WHERE t.room_id = m.room_id
              AND t.instance_id = m.instance_id
              AND t.binding_status = 'active'
          ) AS threads_json
        FROM room_member_instances m
        WHERE m.room_id IN ${sql.in(roomIds)} AND m.status <> 'removed'
        ORDER BY m.joined_at ASC, m.instance_id ASC
      `.pipe(Effect.mapError(toRoomError("list room members")));
    const membersByRoom = new Map<string, Array<RoomMember>>();
    for (const row of memberRows) {
      const member = memberOfRow(row);
      const existing = membersByRoom.get(row.room_id);
      if (existing === undefined) membersByRoom.set(row.room_id, [member]);
      else existing.push(member);
    }
    const botMembers = roomRows.flatMap((row) => membersByRoom.get(row.room_id) ?? []);
    const statusMembers = yield* attachMemberStatus(botMembers);
    const statusByRoomMember = new Map(
      statusMembers.map((member) => [`${member.roomId}\u0000${member.memberId}`, member]),
    );
    return roomRows.map((row) => {
      const room = roomOfRow(row, foldersByRoom.get(row.room_id) ?? []);
      const routeRow = routeRowOfListRow(row);
      const state =
        routeRow === undefined
          ? emptyRoomRouteState(room.id, room.handoffLimit)
          : routeStateOfRow(routeRow);
      const humanMember = humanMemberOfRoom(row, room);
      return summaryOf({
        room,
        members: [
          humanMember,
          ...(membersByRoom.get(row.room_id) ?? []).map(
            (member) =>
              statusByRoomMember.get(`${member.roomId}\u0000${member.memberId}`) ?? member,
          ),
        ],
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
        yield* authorizeAction("rooms.addMember");
        const loaded = yield* loadRoom(input.roomId);
        if (loaded.room.archivedAt !== null) return yield* archivedFailure;
        if (loaded.room.projectBinding !== "project") return yield* legacyBindingRequired;
        const botRow = yield* readBotRow(input.botId);
        if (botRow === undefined) {
          return yield* fail("not_found", `Bot ${input.botId} was not found.`);
        }
        const bot = botOfRow(botRow);
        if (
          loaded.members.some(
            (member) =>
              member.kind === "bot" &&
              (member.templateId === botRow.template_id || member.botId === bot.id),
          )
        ) {
          return yield* fail("conflict", `${bot.name} is already in this room.`);
        }
        const isZeroFolder = loaded.room.isZeroFolder === true;
        const roomCeiling = loaded.room.runtimeModeCeiling ?? "approval-required";
        const bounds = yield* readRoomRuntimeBounds(input.roomId);
        const effectiveRoomCeiling = memberThreadRuntimeCeiling(
          roomCeiling,
          bounds.hostThreadRuntimeMode,
          bounds.orgCeiling,
        );
        const memberEffectiveRuntimeModeLimit = minRuntimeMode(
          bot.runtimeModeLimit,
          effectiveRoomCeiling,
        );
        const requestedThreadId = input.threadId;
        if (requestedThreadId !== undefined) {
          if (
            loaded.members.some((member) => memberThreadIds(member).includes(requestedThreadId))
          ) {
            return yield* fail("conflict", "That thread already belongs to another member.");
          }
          const boundElsewhere = yield* sql<{ readonly room_id: string }>`
            SELECT room_id FROM room_instance_threads WHERE thread_id = ${requestedThreadId} LIMIT 1
          `.pipe(Effect.mapError(toRoomError("check thread ownership")));
          const hostElsewhere = yield* sql<{ readonly room_id: string }>`
            SELECT room_id FROM rooms WHERE host_thread_id = ${requestedThreadId} LIMIT 1
          `.pipe(Effect.mapError(toRoomError("check host thread ownership")));
          const tombstonedElsewhere = yield* sql<{ readonly room_id: string }>`
            SELECT room_id FROM room_deleted_tombstoned_threads WHERE thread_id = ${requestedThreadId} LIMIT 1
          `.pipe(Effect.mapError(toRoomError("check tombstoned thread ownership")));
          if (
            boundElsewhere.length > 0 ||
            hostElsewhere.length > 0 ||
            tombstonedElsewhere.length > 0
          ) {
            return yield* fail(
              "conflict",
              tombstonedElsewhere.length > 0
                ? "That thread belonged to a deleted room and cannot be reused."
                : "That thread already belongs to another room.",
            );
          }
          if (isZeroFolder) {
            return yield* fail(
              "invalid_request",
              "Zero-folder rooms cannot bind an external threadId.",
            );
          }
        }
        const now = yield* nowIso;
        const instanceId = RoomMemberInstanceId.make(`rmi:${yield* random.uuidV4()}`);
        const folderAccess: MemberFolderAccess = isZeroFolder
          ? { kind: "none" }
          : { kind: "all_mounted" };
        const parsedBotSpec = templateSpecDecode(parseJson(botRow.spec_json));
        if (Option.isNone(parsedBotSpec)) {
          return yield* fail(
            "invalid_request",
            `Bot ${input.botId} has an unreadable template spec.`,
          );
        }
        const modelSelection = yield* validateRoomModelForProject(
          loaded.room.projectId,
          input.modelSelection ?? bot.defaultModel,
        );
        const normalizedBaselineJson = json({
          ...parsedBotSpec.value,
          defaultModel: modelSelection,
        });
        const normalizedOverridesJson = "{}";
        let fences: ReadonlyArray<ThreadStopFence> = [];

        if (input.threadId === undefined) {
          let boundProjectId: ProjectId = loaded.room.projectId;
          let scratchDir: string | null = null;
          const host = loaded.members.find((member) => member.kind === "human");
          const hostShell =
            !isZeroFolder && host !== undefined ? yield* threadShell(host.threadId) : null;
          const primaryFolder = loaded.room.mountedFolders?.find(
            (folder) => folder.projectId === boundProjectId,
          );
          const runtimeMode = isZeroFolder
            ? ("approval-required" as const)
            : minRuntimeMode(
                effectiveRoomCeiling,
                memberEffectiveRuntimeModeLimit,
                primaryFolder?.access === "read-only" ? "approval-required" : undefined,
                hostShell?.runtimeMode,
              );
          const newThreadId = ThreadId.make(`thread:${yield* random.uuidV4()}`);
          if (isZeroFolder) {
            const allocated = yield* allocateZeroFolderScratch(
              input.roomId,
              newThreadId,
              `${bot.name}-${loaded.room.name}`,
            );
            boundProjectId = allocated.projectId;
            scratchDir = allocated.scratchDir;
          }
          // Reserve room_member_instances + room_instance_threads BEFORE thread.create so
          // RoomAccessPolicy treats the new thread as an active room member from creation time,
          // and roll back uninterruptibly on failure, defect, or fiber interruption.
          let createDispatched = false;
          const rollbackReservedMember = Effect.uninterruptible(
            Effect.gen(function* () {
              const tombstonedAt = yield* nowIso;
              yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    yield* sql`
                      DELETE FROM room_instance_threads
                      WHERE room_id = ${input.roomId}
                        AND instance_id = ${instanceId}
                        AND thread_id = ${newThreadId}
                    `;
                    yield* sql`
                      DELETE FROM room_member_instances
                      WHERE room_id = ${input.roomId}
                        AND instance_id = ${instanceId}
                    `;
                    if (createDispatched) {
                      yield* sql`
                        INSERT OR IGNORE INTO room_deleted_tombstoned_threads (
                          thread_id, room_id, instance_id, deleted_at
                        ) VALUES (
                          ${newThreadId}, ${input.roomId}, ${instanceId}, ${tombstonedAt}
                        )
                      `;
                    }
                  }),
                )
                .pipe(Effect.ignore);
              if (createDispatched) {
                yield* threads
                  .dispatch({
                    type: "thread.delete",
                    commandId: CommandId.make(`room-member-cleanup:${yield* random.uuidV4()}`),
                    threadId: newThreadId,
                  })
                  .pipe(Effect.ignore);
              }
            }),
          );
          yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    yield* sql`
                      INSERT INTO room_member_instances (
                        instance_id, room_id, legacy_member_id, template_id, pinned_version, status,
                        display_name, baseline_json, overrides_json, folder_access_json, capabilities_json,
                        current_thread_id, heartbeat_json, joined_at, removed_at, removed_at_sequence,
                        created_at, updated_at
                      )
                      VALUES (
                        ${instanceId}, ${input.roomId}, NULL, ${botRow.template_id}, ${botRow.head_version},
                        'active', ${bot.name}, ${normalizedBaselineJson}, ${normalizedOverridesJson}, ${json(folderAccess)},
                        ${json(DEFAULT_MEMBER_CAPABILITIES)}, ${newThreadId}, NULL, ${now}, NULL, NULL,
                        ${now}, ${now}
                      )
                    `;
                    yield* insertMemberThread({
                      roomId: input.roomId,
                      memberId: instanceId,
                      projectId: boundProjectId,
                      threadId: newThreadId,
                      bindingKind: isZeroFolder ? "scratch" : "mounted",
                      scratchDir,
                      createdAt: now,
                    });
                  }),
                )
                .pipe(
                  Effect.mapError((e) =>
                    isRoomError(e) ? e : toRoomError("reserve a room member")(e),
                  ),
                );
              yield* Effect.gen(function* () {
                const commandId = CommandId.make(`room-member:${yield* random.uuidV4()}`);
                createDispatched = true;
                yield* restore(
                  threads.dispatch({
                    type: "thread.create",
                    createdBy: "user",
                    creationSource: "server",
                    commandId,
                    threadId: newThreadId,
                    projectId: boundProjectId,
                    title: `${bot.name} · ${loaded.room.name}`,
                    titleRenamed: true,
                    modelSelection,
                    runtimeMode,
                    interactionMode: "default",
                    branch: hostShell?.branch ?? null,
                    worktreePath: isZeroFolder ? scratchDir : (hostShell?.worktreePath ?? null),
                  }),
                ).pipe(Effect.mapError(toRoomError("create a member thread")));
                yield* sql
                  .withTransaction(
                    Effect.gen(function* () {
                      yield* sql`
                        UPDATE rooms
                        SET route_generation = route_generation + 1, updated_at = ${now}
                        WHERE room_id = ${input.roomId}
                      `.pipe(Effect.mapError(toRoomError("add a room member")));
                      const roomDispatchRows = yield* collectAndTombstoneRoomDispatchThreads(sql, {
                        roomId: input.roomId,
                        nowIso: now,
                      }).pipe(Effect.mapError(toRoomError("tombstone active dispatch threads")));
                      if (roomDispatchRows.length > 0) {
                        const roomStateRows = yield* sql<{
                          readonly epoch: number;
                          readonly route_generation: number;
                        }>`
                          SELECT epoch, route_generation FROM rooms
                          WHERE room_id = ${input.roomId}
                          LIMIT 1
                        `.pipe(Effect.orElseSucceed(() => []));
                        fences = yield* captureRoomThreadFences(
                          input.roomId,
                          roomStateRows[0]?.epoch ?? loaded.state.epoch,
                          roomStateRows[0]?.route_generation ?? 0,
                          roomDispatchRows.map((row) => row.thread_id),
                        );
                        yield* persistRoomStopFences(fences, now, "Room member added");
                      }
                    }),
                  )
                  .pipe(
                    Effect.mapError((e) =>
                      isRoomError(e) ? e : toRoomError("add a room member")(e),
                    ),
                  );
              }).pipe(Effect.onError(() => rollbackReservedMember));
            }),
          );
        } else {
          const existingThreadId = input.threadId;
          const shell = yield* threadShell(existingThreadId);
          if (shell === null || (!isZeroFolder && shell.projectId !== loaded.room.projectId)) {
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
          const mountedFolder = loaded.room.mountedFolders?.find(
            (folder) => folder.projectId === shell.projectId,
          );
          const allowedCeiling = minRuntimeMode(
            effectiveRoomCeiling,
            memberEffectiveRuntimeModeLimit,
            mountedFolder?.access === "read-only" ? "approval-required" : undefined,
            hostShell?.runtimeMode,
          );
          if (isRuntimeModeAbove(shell.runtimeMode, allowedCeiling)) {
            return yield* fail(
              "mode_ceiling",
              hostShell !== null && isRuntimeModeAbove(shell.runtimeMode, hostShell.runtimeMode)
                ? "The member thread runs in a broader mode than the room's host thread. Lower its mode first."
                : `The member thread runs in a broader mode (${shell.runtimeMode}) than allowed by this room (${allowedCeiling}). Lower its mode first.`,
            );
          }
          const boundProjectId = shell.projectId;
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                // Re-verify cross-table thread ownership inside the transaction to close TOCTOU.
                const boundElsewhere = yield* sql<{ readonly room_id: string }>`
                  SELECT room_id FROM room_instance_threads WHERE thread_id = ${existingThreadId} LIMIT 1
                `.pipe(Effect.mapError(toRoomError("check thread ownership")));
                const hostElsewhere = yield* sql<{ readonly room_id: string }>`
                  SELECT room_id FROM rooms WHERE host_thread_id = ${existingThreadId} LIMIT 1
                `.pipe(Effect.mapError(toRoomError("check host thread ownership")));
                const tombstonedElsewhere = yield* sql<{ readonly room_id: string }>`
                  SELECT room_id FROM room_deleted_tombstoned_threads WHERE thread_id = ${existingThreadId} LIMIT 1
                `.pipe(Effect.mapError(toRoomError("check tombstoned thread ownership")));
                if (
                  boundElsewhere.length > 0 ||
                  hostElsewhere.length > 0 ||
                  tombstonedElsewhere.length > 0
                ) {
                  return yield* fail(
                    "conflict",
                    tombstonedElsewhere.length > 0
                      ? "That thread belonged to a deleted room and cannot be reused."
                      : "That thread already belongs to another room.",
                  );
                }
                yield* sql`
                  INSERT INTO room_member_instances (
                    instance_id, room_id, legacy_member_id, template_id, pinned_version, status,
                    display_name, baseline_json, overrides_json, folder_access_json, capabilities_json,
                    current_thread_id, heartbeat_json, joined_at, removed_at, removed_at_sequence,
                    created_at, updated_at
                  )
                  VALUES (
                    ${instanceId}, ${input.roomId}, NULL, ${botRow.template_id}, ${botRow.head_version},
                    'active', ${bot.name}, ${normalizedBaselineJson}, ${normalizedOverridesJson}, ${json(folderAccess)},
                    ${json(DEFAULT_MEMBER_CAPABILITIES)}, ${existingThreadId}, NULL, ${now}, NULL, NULL,
                    ${now}, ${now}
                  )
                `;
                yield* insertMemberThread({
                  roomId: input.roomId,
                  memberId: instanceId,
                  projectId: boundProjectId,
                  threadId: existingThreadId,
                  bindingKind: "mounted",
                  scratchDir: null,
                  createdAt: now,
                });
                yield* sql`
                  UPDATE rooms
                  SET route_generation = route_generation + 1, updated_at = ${now}
                  WHERE room_id = ${input.roomId}
                `;
                const roomDispatchRows = yield* collectAndTombstoneRoomDispatchThreads(sql, {
                  roomId: input.roomId,
                  nowIso: now,
                }).pipe(Effect.mapError(toRoomError("tombstone active dispatch threads")));
                if (roomDispatchRows.length > 0) {
                  const roomStateRows = yield* sql<{
                    readonly epoch: number;
                    readonly route_generation: number;
                  }>`
                    SELECT epoch, route_generation FROM rooms
                    WHERE room_id = ${input.roomId}
                    LIMIT 1
                  `.pipe(Effect.orElseSucceed(() => []));
                  fences = yield* captureRoomThreadFences(
                    input.roomId,
                    roomStateRows[0]?.epoch ?? loaded.state.epoch,
                    roomStateRows[0]?.route_generation ?? 0,
                    roomDispatchRows.map((row) => row.thread_id),
                  );
                  yield* persistRoomStopFences(fences, now, "Room member added");
                }
              }),
            )
            .pipe(
              Effect.mapError((e) => (isRoomError(e) ? e : toRoomError("add a room member")(e))),
            );
        }
        if (fences.length > 0) {
          yield* executeRoomStopFences(input.roomId, fences, "Room member added");
        }
        return yield* getRoom(input.roomId);
      }),
    );

  const removeMember = (input: import("@n9tools/contracts").RoomRemoveMemberInput) =>
    lockRoom(
      input.roomId,
      Effect.gen(function* () {
        yield* authorizeAction("rooms.removeMember");
        const loaded = yield* loadRoom(input.roomId);
        if (loaded.room.projectBinding !== "project") return yield* legacyBindingRequired;
        const member = loaded.members.find((candidate) => candidate.memberId === input.memberId);
        if (member === undefined) {
          return yield* fail("not_found", "That member is not in this room.");
        }
        if (member.kind === "human") {
          return yield* fail("invalid_request", "The room's host cannot be removed.");
        }
        const now = yield* nowIso;
        let fences: ReadonlyArray<ThreadStopFence> = [];
        const removedBotId = member.botId;
        const isAuthoredByRemovedMember = (author: RoomMessageAuthor): boolean => {
          if (author.kind !== "bot") return false;
          if ("instanceId" in author && author.instanceId !== undefined) {
            return author.instanceId === (input.memberId as string);
          }
          return removedBotId !== null && author.botId === removedBotId;
        };
        const nextState: RoomRouteState = {
          ...loaded.state,
          pending: loaded.state.pending.filter(
            (entry) =>
              entry.targetMemberId !== input.memberId &&
              entry.senderMemberId !== input.memberId &&
              !isAuthoredByRemovedMember(entry.author),
          ),
          openAsks: loaded.state.openAsks.filter(
            (ask) => ask.askerMemberId !== input.memberId && ask.targetMemberId !== input.memberId,
          ),
          openTells: loaded.state.openTells.filter(
            (tell) =>
              tell.senderMemberId !== input.memberId && tell.targetMemberId !== input.memberId,
          ),
        };
        // Tombstone, thread detach, run-owner cleanup, and route-state update in ONE atomic transaction.
        let cancelledRoundIds: ReadonlyArray<string> = [];
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const seqRows = yield* sql<{ readonly seq: number }>`
                SELECT COALESCE(MAX(sequence), 0) AS seq FROM orchestration_events
              `;
              const removedAtSequence = seqRows[0]?.seq ?? 0;
              yield* sql`
                UPDATE room_member_instances
                SET
                  status = 'removed',
                  removed_at = ${now},
                  removed_at_sequence = ${removedAtSequence},
                  current_thread_id = NULL,
                  updated_at = ${now}
                WHERE room_id = ${input.roomId} AND instance_id = ${input.memberId}
              `;
              const memberBindings = yield* sql<{ readonly thread_id: string }>`
                SELECT thread_id
                FROM room_instance_threads
                WHERE room_id = ${input.roomId} AND instance_id = ${input.memberId}
              `;
              yield* sql`
                DELETE FROM room_member_pending_model_sync
                WHERE room_id = ${input.roomId} AND instance_id = ${input.memberId}
              `;
              yield* sql`
                DELETE FROM room_member_pending_mode_raise
                WHERE room_id = ${input.roomId} AND instance_id = ${input.memberId}
              `;
              yield* sql`
                DELETE FROM room_delivered_entries
                WHERE room_id = ${input.roomId} AND member_id = ${input.memberId}
              `;
              const roomDispatchRows = yield* collectAndTombstoneRoomDispatchThreads(sql, {
                roomId: input.roomId,
                nowIso: now,
              });
              const allThreadsToTombstone = [
                ...new Set([
                  member.threadId,
                  ...member.threads.map((thread) => thread.threadId),
                  ...memberBindings.map((row) => row.thread_id),
                ]),
              ].filter((tid) => !isPendingSyntheticThreadId(tid));
              yield* sql`
                UPDATE room_instance_threads
                SET binding_status = 'detached'
                WHERE room_id = ${input.roomId} AND instance_id = ${input.memberId}
              `;
              for (const threadId of allThreadsToTombstone) {
                yield* sql`
                  INSERT OR IGNORE INTO room_deleted_tombstoned_threads (
                    thread_id, room_id, instance_id, deleted_at
                  ) VALUES (${threadId}, ${input.roomId}, ${input.memberId}, ${now})
                `;
              }
              if (allThreadsToTombstone.length > 0) {
                yield* sql`
                  DELETE FROM room_timeline_run_owners
                  WHERE room_id = ${input.roomId} AND thread_id IN ${sql.in(allThreadsToTombstone)}
                `;
              }
              yield* sql`
                UPDATE rooms
                SET route_generation = route_generation + 1, updated_at = ${now}
                WHERE room_id = ${input.roomId}
              `;
              const cancelledRounds = yield* cancelRoomRoundsInTransaction(sql, {
                roomId: input.roomId,
                stopReason: "member_removed",
                nowIso: now,
                onlyInvolvingInstanceId: input.memberId,
              });
              cancelledRoundIds = cancelledRounds.cancelledRoundIds;
              const threadsForStopFences = [
                ...new Set([
                  ...allThreadsToTombstone,
                  ...cancelledRounds.affectedThreadIds,
                  ...roomDispatchRows.map((row) => row.thread_id),
                ]),
              ].filter((tid) => !isPendingSyntheticThreadId(tid));
              yield* saveRouteState(nextState, now);
              const roomStateRows = yield* sql<{
                readonly epoch: number;
                readonly route_generation: number;
              }>`
                SELECT epoch, route_generation FROM rooms WHERE room_id = ${input.roomId} LIMIT 1
              `;
              fences = yield* captureRoomThreadFences(
                input.roomId,
                roomStateRows[0]?.epoch ?? loaded.state.epoch,
                roomStateRows[0]?.route_generation ?? (loaded.room.routeGeneration ?? 0) + 1,
                threadsForStopFences,
              );
              yield* persistRoomStopFences(fences, now, "Room member removed");
            }),
          )
          .pipe(
            Effect.mapError((e) =>
              isRoomError(e) ? e : toRoomError("tombstone a room member")(e),
            ),
          );
        const receipt = yield* executeRoomStopFences(input.roomId, fences, "Room member removed", {
          stopIsolatedSessions: cancelledRoundIds.length > 0,
        });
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
        return withStopReceipt(yield* getRoom(input.roomId), receipt);
      }),
    );

  const mapRoundError = (err: RoomRoundError): RoomError =>
    new RoomError({
      code:
        err.code === "not_found"
          ? "not_found"
          : err.code === "conflict"
            ? "conflict"
            : err.code === "invalid_request" ||
                err.code === "invalid_moderator_decision" ||
                err.code === "unsupported_moderator_driver"
              ? "invalid_request"
              : "internal",
      message: err.message,
    });

  const roundEngine = yield* makeRoomRoundEngine({
    sql,
    writeLock: roomWriteLock,
    isolatedSessions,
    callbacks: {
      loadRoomContext: Effect.fn("RoomService.roundLoadRoomContext")(function* (roomId) {
        const loadedOpt = yield* loadRoom(roomId).pipe(Effect.option);
        if (Option.isNone(loadedOpt)) return null;
        const loaded = loadedOpt.value;
        const roomCeiling = loaded.room.runtimeModeCeiling ?? "approval-required";
        const bounds = yield* readRoomRuntimeBounds(roomId);
        const mountedFolders = loaded.room.mountedFolders ?? [];
        const projectRows = yield* readProjects(mountedFolders.map((f) => f.projectId)).pipe(
          Effect.orElseSucceed(() => []),
        );
        const projectRootById = new Map<string, string>();
        for (const project of projectRows) {
          if (project.workspace_root.trim().length > 0) {
            projectRootById.set(project.project_id, project.workspace_root);
          }
        }
        const mountedReadRoots = [...projectRootById.values()];
        const activeMembers: Array<RoundActiveMember> = [];
        for (const member of loaded.members) {
          if (member.kind !== "bot") continue;
          if (member.status !== undefined && member.status !== "active") continue;
          const effectiveCfg = yield* loadInstanceEffectiveConfig(
            roomId,
            member.memberId,
            roomCeiling,
            bounds,
          ).pipe(Effect.orElseSucceed(() => null));
          const modelSelection = effectiveCfg?.effective.defaultModel;
          if (modelSelection === undefined) continue;
          const folderAccess = effectiveCfg?.folderAccess ??
            member.folderAccess ?? { kind: "all_mounted" };
          const effectiveFolders =
            loaded.room.projectBinding === "project"
              ? effectiveInstanceFoldersForBoundProject(
                  mountedFolders,
                  folderAccess,
                  loaded.room.projectId,
                )
              : effectiveInstanceFolders(mountedFolders, folderAccess);
          const memberAllowedReadRoots = effectiveFolders
            .map((folder) => projectRootById.get(folder.projectId as string))
            .filter((root): root is string => typeof root === "string" && root.trim().length > 0);
          activeMembers.push({
            instanceId: RoomMemberInstanceId.make(member.memberId),
            displayName: member.name,
            specialty: effectiveCfg?.effective.specialty ?? null,
            modelSelection,
            joinedAt: member.joinedAt,
            hasReadFolderAccess: memberAllowedReadRoots.length > 0,
            allowedReadRoots: memberAllowedReadRoots,
          });
        }
        return {
          roomName: loaded.room.name,
          archived: loaded.room.archivedAt !== null,
          paused: loaded.state.paused,
          projectBinding: loaded.room.projectBinding ?? "legacy",
          epoch: loaded.state.epoch,
          routeGeneration: loaded.room.routeGeneration ?? 0,
          orchestration: loaded.room.orchestration ?? {
            mode: "router",
            replyPolicy: loaded.room.replyPolicy,
            handoffLimit: loaded.room.handoffLimit,
          },
          activeMembers,
          mountedReadRoots,
        };
      }),
      readRoundMessages: Effect.fn("RoomService.roundReadMessages")(function* ({
        roomId,
        triggerUtteranceNumber,
        sinceIso,
      }) {
        const messages: Array<RoundContextMessage> = [];
        const utterances = yield* sql<{
          readonly utterance_number: number;
          readonly message_id: string;
          readonly author_name: string;
          readonly text: string;
        }>`
          SELECT utterance_number, message_id, author_name, text
          FROM room_human_utterances
          WHERE room_id = ${roomId} AND utterance_number >= ${triggerUtteranceNumber}
          ORDER BY utterance_number ASC
        `.pipe(Effect.orElseSucceed(() => []));
        for (const u of utterances) {
          messages.push({
            messageId: u.message_id,
            utteranceNumber: u.utterance_number,
            authorName: u.author_name,
            text: u.text,
          });
        }
        const assistantRows = yield* sql<{
          readonly message_id: string;
          readonly payload_json: string;
          readonly author_json: string | null;
        }>`
          SELECT rtm.message_id, m.payload_json, rtm.author_json
          FROM room_timeline_messages rtm
          JOIN orchestration_v2_projection_messages m ON m.message_id = rtm.message_id
          WHERE rtm.room_id = ${roomId}
            AND rtm.role = 'assistant'
            AND m.streaming = 0
            AND rtm.created_at >= ${sinceIso}
          ORDER BY rtm.event_sequence ASC, rtm.created_at ASC
        `.pipe(Effect.orElseSucceed(() => []));
        for (const row of assistantRows) {
          const decoded = decodeProjectionMessage(row.payload_json);
          if (decoded === null || decoded.text.trim().length === 0) continue;
          let authorName = "Member";
          if (row.author_json !== null) {
            const parsed = parseJson(row.author_json) as { readonly name?: unknown } | undefined;
            if (typeof parsed?.name === "string" && parsed.name.trim().length > 0) {
              authorName = parsed.name;
            }
          }
          messages.push({
            messageId: row.message_id,
            authorName,
            text: decoded.text,
          });
        }
        return messages;
      }),
      dispatchSpeakerTurn: Effect.fn("RoomService.roundDispatchSpeakerTurn")(function* (turnInput) {
        const loaded = yield* loadRoom(turnInput.roomId).pipe(
          Effect.mapError((err) => new RoomRoundError({ code: "internal", message: err.message })),
        );
        if (loaded.room.archivedAt !== null || loaded.state.paused) {
          return yield* new RoomRoundError({
            code: "invalid_request",
            message: `Room '${turnInput.roomId}' is archived or stopped.`,
          });
        }
        if (loaded.room.projectBinding !== "project") {
          return yield* new RoomRoundError({
            code: "invalid_request",
            message:
              "This room is not bound to a project yet. Bind it to a project before continuing.",
          });
        }
        const publicMember = loaded.members.find(
          (candidate) =>
            candidate.kind === "bot" &&
            candidate.memberId === (turnInput.instanceId as string) &&
            (candidate.status === undefined || candidate.status === "active"),
        );
        if (publicMember === undefined) {
          return yield* new RoomRoundError({
            code: "invalid_request",
            message: `Active room member '${turnInput.instanceId}' was not found.`,
          });
        }
        const now = yield* nowIso;
        const humanName = loaded.members.find((m) => m.kind === "human")?.name ?? "User";
        const entry: RoomPendingDelivery = {
          deliveryId: MessageId.make(turnInput.attemptKey),
          sequence: loaded.state.lastSequence + 1,
          sourceKey: `round:${turnInput.roundId}`,
          sourceMessageId: MessageId.make(turnInput.attemptKey),
          targetMemberId: publicMember.memberId,
          kind: "human",
          text:
            turnInput.promptText.trim().length > 0
              ? turnInput.promptText
              : (turnInput.instruction ?? "Respond to the room discussion."),
          author: { kind: "human", name: humanName },
          runtimeModeCeiling: loaded.room.runtimeModeCeiling ?? null,
          status: "pending",
          epoch: loaded.state.epoch,
          createdAt: now,
        };
        const placement = yield* placeDelivery(loaded, publicMember, entry).pipe(
          Effect.mapError((err) => new RoomRoundError({ code: "internal", message: err.message })),
        );
        if (placement.kind !== "thread") {
          return yield* new RoomRoundError({
            code: "invalid_request",
            message: `Could not place speaker turn for member '${turnInput.instanceId}'.`,
          });
        }
        yield* dispatchEntry(loaded, publicMember, entry, placement).pipe(
          Effect.mapError((err) => new RoomRoundError({ code: "internal", message: err.message })),
        );
        const runRows = yield* sql<{ readonly run_id: string | null }>`
          SELECT run_id FROM room_timeline_messages
          WHERE room_id = ${turnInput.roomId} AND message_id = ${entry.deliveryId}
          LIMIT 1
        `.pipe(Effect.orElseSucceed(() => []));
        return {
          threadId: placement.threadId,
          runId: runRows[0]?.run_id ?? null,
        };
      }),
      resolveSpeakerThreadId: Effect.fn("RoomService.roundResolveSpeakerThreadId")(function* ({
        roomId,
        instanceId,
      }) {
        const instanceRows = yield* sql<{ readonly current_thread_id: string | null }>`
          SELECT current_thread_id FROM room_member_instances
          WHERE room_id = ${roomId} AND instance_id = ${instanceId} AND status = 'active'
          LIMIT 1
        `.pipe(Effect.orElseSucceed(() => []));
        const currentThreadId = instanceRows[0]?.current_thread_id;
        if (
          typeof currentThreadId === "string" &&
          currentThreadId.length > 0 &&
          !isPendingSyntheticThreadId(currentThreadId)
        ) {
          return ThreadId.make(currentThreadId);
        }
        const boundRows = yield* sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM room_instance_threads
          WHERE room_id = ${roomId}
            AND instance_id = ${instanceId}
            AND binding_status = 'active'
          ORDER BY created_at ASC
          LIMIT 1
        `.pipe(Effect.orElseSucceed(() => []));
        const boundThreadId = boundRows[0]?.thread_id;
        return typeof boundThreadId === "string" &&
          boundThreadId.length > 0 &&
          !isPendingSyntheticThreadId(boundThreadId)
          ? ThreadId.make(boundThreadId)
          : null;
      }),
      stopOrphanedSpeakerRun: Effect.fn("RoomService.roundStopOrphanedSpeakerRun")(function* ({
        roomId,
        threadId,
      }) {
        const roomStateRows = yield* sql<{
          readonly epoch: number;
          readonly route_generation: number;
        }>`
          SELECT epoch, route_generation FROM rooms WHERE room_id = ${roomId} LIMIT 1
        `.pipe(Effect.orElseSucceed(() => []));
        const fences = yield* captureRoomThreadFences(
          roomId,
          roomStateRows[0]?.epoch ?? 0,
          roomStateRows[0]?.route_generation ?? 0,
          [threadId],
        ).pipe(Effect.orElseSucceed(() => []));
        if (fences.length > 0) {
          yield* executeRoomStopFences(roomId, fences, "Round fenced during speaker dispatch").pipe(
            Effect.ignore,
          );
        }
      }),
      readRunStatus: ({ threadId, runId }) =>
        threads.getThreadRecords(threadId, ["runs"]).pipe(
          Effect.map((records) => {
            const runs = (
              records as {
                readonly runs?: ReadonlyArray<{ readonly id: string; readonly status: string }>;
              }
            ).runs;
            const match = runs?.find((run) => run.id === runId);
            return match?.status ?? null;
          }),
          Effect.orElseSucceed(() => null),
        ),
      onModeratorOutcome: Effect.fn("RoomService.roundOnModeratorOutcome")(function* ({
        roomId,
        moderatorInstanceId,
        kind,
        text,
      }) {
        const loadedOpt = yield* loadRoom(roomId).pipe(Effect.option);
        if (Option.isNone(loadedOpt)) return;
        const modMember = loadedOpt.value.members.find(
          (m) => m.kind === "bot" && m.memberId === (moderatorInstanceId as string),
        );
        const now = yield* nowIso;
        const seqRows = yield* sql<{ readonly seq: number }>`
          SELECT COALESCE(MAX(sequence), 0) AS seq FROM orchestration_events
        `.pipe(Effect.orElseSucceed(() => [{ seq: 0 }]));
        const postMessageId = MessageId.make(`room-round-${kind}:${yield* random.uuidV4()}`);
        const author: RoomMessageAuthor =
          modMember?.templateId !== undefined
            ? {
                kind: "bot",
                instanceId: moderatorInstanceId,
                templateId: modMember.templateId,
                name: modMember.name,
                ...(modMember.botId === null ? {} : { botId: modMember.botId }),
              }
            : {
                kind: "bot",
                botId: modMember?.botId ?? BotId.make(moderatorInstanceId),
                name: modMember?.name ?? "Moderator",
              };
        yield* sql`
          INSERT INTO room_posts (
            room_id, message_id, member_id, instance_id, author_json, text, event_sequence, created_at
          ) VALUES (
            ${roomId}, ${postMessageId}, ${moderatorInstanceId}, ${moderatorInstanceId},
            ${json(author)}, ${text}, ${seqRows[0]?.seq ?? 0}, ${now}
          )
        `.pipe(Effect.ignore);
      }),
    },
  });

  const postHumanMessage = Effect.fn("RoomService.postHumanMessage")(function* (
    input: RoomPostMessageInput,
  ) {
    const prepared = yield* lockRoom(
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
            kind: "done" as const,
            result: {
              utteranceNumber: receipt,
              recipients: [],
              queued: [],
              paused: loaded.state.paused,
            } satisfies RoomPostMessageResult,
          };
        }
        // A person's post resumes a stopped room; an automated one must not.
        if (input.ifRunning === true && loaded.state.paused) {
          return yield* fail("paused", "The room is stopped.");
        }
        if (loaded.room.projectBinding !== "project") return yield* legacyBindingRequired;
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
        const authorName = loaded.members.find((member) => member.kind === "human")?.name ?? "User";
        const messageId = MessageId.make(`room:${yield* random.uuidV4()}`);
        const eventSequence = yield* currentEventSequence;

        if (loaded.room.orchestration?.mode === "group_engine") {
          const routed = applyHumanUtterance(loaded.state, {
            roomName: loaded.room.name,
            text: input.text,
            authorName,
            messageId,
            threadId: loaded.room.hostThreadId,
            recipients: [],
            eventSequence,
            createdAt,
            ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
          });
          if (routed.refusal === "duplicate") {
            return {
              kind: "done" as const,
              result: {
                utteranceNumber: routed.state.humanUtteranceCount,
                recipients: [],
                queued: [],
                paused: routed.state.paused,
              } satisfies RoomPostMessageResult,
            };
          }
          const mentionedRecipientIds = humanRecipients("mentions", mentioned, loaded.routeMembers);
          // Atomically persist human utterance, commandId receipt, and initial room_rounds plan in
          // one lock + one SQLite transaction so any startRound validation/conflict failure rolls
          // everything back without leaving orphaned utterances or burning commandId receipts.
          const planned = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* saveRouteState(routed.state, createdAt);
                return yield* roundEngine
                  .planRoundInTransaction({
                    roomId: input.roomId,
                    triggerUtteranceNumber: routed.state.humanUtteranceCount,
                    triggerMessageId: messageId,
                    triggerAuthorName: authorName,
                    triggerText: input.text,
                    mentionedInstanceIds: mentionedRecipientIds.map((id) =>
                      RoomMemberInstanceId.make(id),
                    ),
                  })
                  .pipe(Effect.mapError(mapRoundError));
              }),
            )
            .pipe(
              Effect.mapError((e) =>
                isRoomError(e) ? e : toRoomError("plan group-engine round for human post")(e),
              ),
            );
          return {
            kind: "group_engine" as const,
            utteranceNumber: routed.state.humanUtteranceCount,
            planned,
          };
        }

        // Router mode: 100% unchanged behavior.
        const recipientIds = humanRecipients(
          loaded.room.replyPolicy,
          mentioned,
          loaded.routeMembers,
        );
        const recipients = loaded.routeMembers.filter((member) =>
          recipientIds.includes(member.memberId),
        );
        const routed = applyHumanUtterance(loaded.state, {
          roomName: loaded.room.name,
          text: input.text,
          authorName,
          messageId,
          threadId: loaded.room.hostThreadId,
          recipients,
          eventSequence,
          createdAt,
          ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
        });
        if (routed.refusal === "duplicate") {
          return {
            kind: "done" as const,
            result: {
              utteranceNumber: routed.state.humanUtteranceCount,
              recipients: [],
              queued: [],
              paused: routed.state.paused,
            } satisfies RoomPostMessageResult,
          };
        }
        if (routed.refusal === "limit") {
          return yield* fail(
            "limit",
            "Too many deliveries are queued for this room. Wait for the room to catch up, then post again.",
          );
        }
        yield* ensureSummaryBeforeDelivery({ ...loaded, state: routed.state });
        const drained = yield* drainRoom({ ...loaded, state: routed.state }, createdAt);
        const queued = drained.pending
          .filter((entry) => entry.kind === "human" && entry.epoch === drained.epoch)
          .map((entry) => entry.targetMemberId);
        return {
          kind: "done" as const,
          result: {
            utteranceNumber: drained.humanUtteranceCount,
            recipients: recipientIds,
            queued,
            paused: drained.paused,
          } satisfies RoomPostMessageResult,
        };
      }),
    );

    if (prepared.kind === "done") {
      return prepared.result;
    }

    const started = yield* roundEngine
      .executePlannedAction(prepared.planned)
      .pipe(Effect.mapError(mapRoundError));

    const speakerRecipients = [
      ...new Set(
        started.turns
          .filter((t) => t.role === "speaker")
          .map((t) => RoomMemberId.make(t.instanceId)),
      ),
    ];
    return {
      utteranceNumber: prepared.utteranceNumber,
      recipients: speakerRecipients,
      queued: [],
      paused: false,
    } satisfies RoomPostMessageResult;
  });

  const stopRoomCore = Effect.fn("RoomService.stopRoomCore")(function* (
    roomId: RoomId,
    options: { readonly archive: boolean },
  ) {
    const loaded = yield* loadRoom(roomId);
    const now = yield* nowIso;
    const next = stopRoom(loaded.state);
    const reason = options.archive ? "Room archived" : "Room stopped";
    const roundStopReason = options.archive ? "room_archived" : "room_stopped";
    let fences: ReadonlyArray<ThreadStopFence> = [];
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* saveRouteState(next, now);
          if (options.archive) {
            yield* sql`
              UPDATE rooms SET archived_at = ${now} WHERE room_id = ${roomId}
            `.pipe(Effect.mapError(toRoomError("archive a room")));
          }
          const cancelledRounds = yield* cancelRoomRoundsInTransaction(sql, {
            roomId,
            stopReason: roundStopReason,
            nowIso: now,
          }).pipe(Effect.mapError(toRoomError("cancel room rounds")));
          // Include detached bindings: a prior stop may have failed while the run stayed live.
          const roomRows = yield* sql<{ readonly thread_id: string }>`
            SELECT thread_id FROM room_instance_threads WHERE room_id = ${roomId}
          `.pipe(Effect.orElseSucceed(() => []));
          const dispatchRows = yield* listActiveRoomDispatchThreads(sql, roomId).pipe(
            Effect.orElseSucceed(() => []),
          );
          const roomStateRows = yield* sql<{
            readonly epoch: number;
            readonly route_generation: number;
          }>`
            SELECT epoch, route_generation FROM rooms WHERE room_id = ${roomId} LIMIT 1
          `.pipe(Effect.orElseSucceed(() => []));
          const epoch = roomStateRows[0]?.epoch ?? next.epoch;
          const routeGeneration =
            roomStateRows[0]?.route_generation ?? loaded.room.routeGeneration ?? 0;
          fences = yield* captureRoomThreadFences(roomId, epoch, routeGeneration, [
            ...roomRows.map((row) => row.thread_id),
            ...dispatchRows.map((row) => row.thread_id),
            ...cancelledRounds.affectedThreadIds,
          ]);
          yield* persistRoomStopFences(fences, now, reason);
        }),
      )
      .pipe(Effect.mapError((e) => (isRoomError(e) ? e : toRoomError("stop a room")(e))));
    // Stop closes every open item; the stored summary must stop listing them too.
    const pins = yield* provideSql(readRoomPins({ roomId })).pipe(
      Effect.mapError(toRoomError("read room pins")),
      Effect.orElseSucceed(() => []),
    );
    yield* refreshSummaryForRoom({ ...loaded, state: next }, pins, deriveWorkLedger(next), {
      force: true,
    }).pipe(Effect.ignore);
    const receipt = yield* executeRoomStopFences(roomId, fences, reason, {
      stopIsolatedSessions: true,
    });
    return { summary: yield* getRoom(roomId), receipt };
  });

  const stopUnlocked = Effect.fn("RoomService.stopUnlocked")(function* (roomId: RoomId) {
    return yield* stopRoomCore(roomId, { archive: false });
  });

  const archive = Effect.fn("RoomService.archive")(function* (roomId: RoomId) {
    yield* authorizeAction("rooms.archive");
    return yield* lockRoom(
      roomId,
      Effect.gen(function* () {
        const loaded = yield* loadRoom(roomId);
        const stopped = yield* stopRoomCore(roomId, { archive: loaded.room.archivedAt === null });
        return withStopReceipt(stopped.summary, stopped.receipt);
      }),
    );
  });

  // A restored room stays stopped; the person resumes it when they want bots to act again.
  const unarchive = (roomId: RoomId) =>
    lockRoom(
      roomId,
      Effect.gen(function* () {
        yield* authorizeAction("rooms.unarchive");
        const loaded = yield* loadRoom(roomId);
        if (loaded.room.archivedAt === null) return yield* getRoom(roomId);
        yield* sql`UPDATE rooms SET archived_at = NULL WHERE room_id = ${roomId}`.pipe(
          Effect.mapError(toRoomError("restore a room")),
        );
        const ceiling = loaded.room.runtimeModeCeiling ?? "approval-required";
        yield* syncRoomThreadRuntimeModes(roomId, ceiling, ceiling);
        yield* applyRoomPendingSyncs(roomId, { allowStopped: true });
        return yield* getRoom(roomId);
      }),
    );

  // Threads are the work's history, so they stay; preserve tombstones in room_deleted_tombstoned_threads
  // so live threads are never promoted to unmanaged by RoomAccessPolicy after deletion.
  const deleteRoom = (input: RoomId | RoomDeleteInput) => {
    const roomId = typeof input === "string" ? input : input.roomId;
    const commandId = typeof input === "string" ? undefined : input.commandId;
    return lockRoom(
      roomId,
      Effect.gen(function* () {
        yield* authorizeAction("rooms.delete");
        let fences: ReadonlyArray<ThreadStopFence> = [];
        const { value: result, replayed } = yield* sql
          .withTransaction(
            executeWithRoomReceiptDetailed({
              sql,
              commandId,
              scopeId: roomId,
              action: "rooms.delete",
              requestPayload: { roomId },
              run: Effect.gen(function* () {
                const loaded = yield* loadRoom(roomId);
                const now = yield* nowIso;
                const boundThreads = yield* sql<{
                  readonly thread_id: string;
                  readonly instance_id: string;
                }>`
                  SELECT thread_id, instance_id
                  FROM room_instance_threads
                  WHERE room_id = ${roomId}
                `.pipe(Effect.mapError(toRoomError("read room threads before delete")));
                const dispatchThreads = yield* listActiveRoomDispatchThreads(sql, roomId).pipe(
                  Effect.orElseSucceed(() => []),
                );
                fences = yield* captureRoomThreadFences(
                  roomId,
                  loaded.state.epoch,
                  loaded.room.routeGeneration ?? 0,
                  [
                    ...boundThreads.map((row) => row.thread_id),
                    ...dispatchThreads.map((row) => row.thread_id),
                  ],
                );
                for (const row of boundThreads) {
                  yield* sql`
                    INSERT OR REPLACE INTO room_deleted_tombstoned_threads (
                      thread_id, room_id, instance_id, deleted_at
                    ) VALUES (${row.thread_id}, ${roomId}, ${row.instance_id}, ${now})
                  `;
                }
                for (const row of dispatchThreads) {
                  yield* sql`
                    INSERT OR REPLACE INTO room_deleted_tombstoned_threads (
                      thread_id, room_id, instance_id, deleted_at
                    ) VALUES (
                      ${row.thread_id}, ${roomId},
                      ${row.instance_id ?? roomDispatchTombstoneInstanceId(row)}, ${now}
                    )
                  `;
                }
                yield* cancelRoomRoundsInTransaction(sql, {
                  roomId,
                  stopReason: "room_deleted",
                  nowIso: now,
                });
                yield* persistRoomStopFences(fences, now, "Room deleted");
                const scheduledTasksTable = yield* sql<{ readonly name: string }>`
                  SELECT name FROM sqlite_master
                  WHERE type = 'table' AND name = 'scheduled_tasks'
                  LIMIT 1
                `;
                if (scheduledTasksTable.length > 0) {
                  yield* sql`
                    UPDATE scheduled_tasks
                    SET enabled = 0,
                        next_run_at = NULL,
                        updated_at = ${now}
                    WHERE room_id = ${roomId} AND enabled = 1
                  `;
                }
                yield* sql`
                  DELETE FROM room_dispatch_evidence
                  WHERE binding_id IN (
                    SELECT binding_id FROM room_dispatch_bindings WHERE room_id = ${roomId}
                  )
                `.pipe(Effect.orElseSucceed(() => undefined));
                for (const table of [
                  "room_dispatch_receipts",
                  "room_dispatch_stream_cursors",
                  "room_dispatch_facts",
                  "room_dispatch_inputs",
                  "room_dispatch_attempts",
                  "room_dispatch_bindings",
                  "room_round_turns",
                  "room_rounds",
                  "room_timeline_run_owners",
                  "room_timeline_messages",
                  "room_posts",
                  "room_summaries",
                  "room_pins",
                  "room_instance_sessions",
                  "room_instance_notes",
                  "room_instance_threads",
                  "room_member_instances",
                  "room_member_pending_model_sync",
                  "room_member_pending_mode_raise",
                  "room_delivered_entries",
                  "room_human_utterances",
                  "room_folders",
                  "room_route_state",
                  "rooms",
                ]) {
                  yield* sql`DELETE FROM ${sql(table)} WHERE room_id = ${roomId}`;
                }
                return { roomId };
              }).pipe(
                Effect.mapError((e) => (isRoomError(e) ? e : toRoomError("delete a room")(e))),
              ),
            }),
          )
          .pipe(Effect.mapError((e) => (isRoomError(e) ? e : toRoomError("delete a room")(e))));
        const receipt = replayed
          ? {
              roomId,
              confirmedThreads: [],
              confirmedIsolatedSessions: [],
              unconfirmed: [],
            }
          : yield* executeRoomStopFences(roomId, fences, "Room deleted", {
              stopIsolatedSessions: true,
            });
        return withStopReceipt(result, receipt);
      }),
    );
  };

  const stop = (roomId: RoomId) =>
    lockRoom(
      roomId,
      stopUnlocked(roomId).pipe(
        Effect.map(({ summary, receipt }) => withStopReceipt(summary, receipt)),
      ),
    );

  const stopWithReceipt = (roomId: RoomId) =>
    lockRoom(roomId, stopUnlocked(roomId).pipe(Effect.map(({ receipt }) => receipt)));

  const resume = (roomId: RoomId) =>
    lockRoom(
      roomId,
      Effect.gen(function* () {
        const loaded = yield* loadRoom(roomId);
        if (loaded.room.archivedAt !== null) return yield* archivedFailure;
        if (loaded.room.projectBinding !== "project") return yield* legacyBindingRequired;
        const now = yield* nowIso;
        const next = resumeRoom(loaded.state);
        // Persist the resumed state before applying pending model syncs so room state
        // checks see paused=0.
        yield* saveRouteState(next, now);
        // Resume changes the stored summary's status line even when no new message arrived.
        yield* ensureSummaryBeforeDelivery({ ...loaded, state: next }, { force: true });
        yield* applyRoomPendingSyncs(roomId);
        if (loaded.room.orchestration?.mode !== "group_engine") {
          yield* drainRoom({ ...loaded, state: next }, now);
        }
        return yield* getRoom(roomId);
      }),
    );

  const acceptPending = (input: import("@n9tools/contracts").RoomAcceptPendingInput) =>
    lockRoom(
      input.roomId,
      Effect.gen(function* () {
        const loaded = yield* loadRoom(input.roomId);
        if (loaded.room.archivedAt !== null) return yield* archivedFailure;
        if (loaded.room.projectBinding !== "project") return yield* legacyBindingRequired;
        if (loaded.room.orchestration?.mode === "group_engine") {
          return yield* fail(
            "invalid_request",
            "Router proposals are not supported in group_engine mode.",
          );
        }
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

  /**
   * Health, last activity and next heartbeat for bot members. Both the timeline of one open room
   * and the whole room list share this batch pass so list reads never issue per-member queries.
   */
  const attachMemberStatus = Effect.fn("RoomService.attachMemberStatus")(function* (
    members: ReadonlyArray<RoomMember>,
  ) {
    const nowUtc = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(nowUtc);
    const botMembers = members.filter((member) => member.kind === "bot");
    const threadIds = botMembers.flatMap(memberThreadIds);
    if (threadIds.length === 0) return members;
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
    return members.map((member): RoomMember => {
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

  /** Health, last activity and next heartbeat, derived per read. */
  const membersWithStatus = Effect.fn("RoomService.membersWithStatus")(function* (
    loaded: LoadedRoom,
  ) {
    return yield* attachMemberStatus(loaded.members);
  });

  const updateMemberHeartbeat = (input: RoomUpdateMemberHeartbeatInput) =>
    lockRoom(
      input.roomId,
      Effect.gen(function* () {
        const loaded = yield* loadRoom(input.roomId);
        if (loaded.room.archivedAt !== null) return yield* archivedFailure;
        if (loaded.room.projectBinding !== "project") return yield* legacyBindingRequired;
        if (loaded.room.orchestration?.mode === "group_engine") {
          return yield* fail(
            "invalid_request",
            "Member heartbeats are not supported in group_engine mode.",
          );
        }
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
          UPDATE room_member_instances SET heartbeat_json = ${json(heartbeat)}
          WHERE room_id = ${input.roomId} AND instance_id = ${input.memberId}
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
        if (loaded.room.projectBinding !== "project") return yield* legacyBindingRequired;
        if (loaded.room.orchestration?.mode === "group_engine") {
          return yield* fail(
            "invalid_request",
            "Member heartbeats are not supported in group_engine mode.",
          );
        }
        const member = loaded.members.find((candidate) => candidate.memberId === input.memberId);
        if (member === undefined) {
          return yield* fail("not_found", "That member is not in this room.");
        }
        if (member.kind !== "bot") {
          return yield* fail("invalid_request", "Only a bot member has a heartbeat.");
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
  const deletePendingWakeReceipt = Effect.fn("RoomService.deletePendingWakeReceipt")(function* (
    commandId: string,
  ) {
    yield* sql`
      DELETE FROM room_command_receipts
      WHERE command_id = ${commandId} AND result_json = ${WAKE_RECEIPT_PENDING_JSON}
    `.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Room could not clear a pending wake receipt", {
          commandId,
          cause: String(cause),
        }),
      ),
    );
  });
  const wakeMember = Effect.fn("RoomService.wakeMember")(function* (input: RoomWakeMemberInput) {
    yield* authorizeAction("rooms.wakeMember");
    const commandId = input.commandId?.trim();
    const hasCommandId = commandId !== undefined && commandId.length > 0;
    const execute = lockRoom(
      input.roomId,
      Effect.gen(function* () {
        const loaded = yield* loadRoom(input.roomId);
        const requestHash = canonicalJsonDigest({
          roomId: input.roomId,
          memberId: input.memberId,
        });
        type WakeReceiptRow = {
          readonly domain: string;
          readonly scope_id: string;
          readonly action: string;
          readonly request_hash: string;
          readonly result_json: string;
        };
        const readReceipt = () =>
          sql<WakeReceiptRow>`
            SELECT domain, scope_id, action, request_hash, result_json
            FROM room_command_receipts
            WHERE command_id = ${commandId}
            LIMIT 1
          `.pipe(Effect.mapError(toRoomError("check a wake receipt")));
        const mismatchReceipt = (receipt: WakeReceiptRow) =>
          receipt.domain !== "room" ||
          receipt.scope_id !== input.roomId ||
          receipt.action !== "rooms.wakeMember" ||
          receipt.request_hash !== requestHash;
        if (hasCommandId && commandId !== undefined) {
          const receipt = (yield* readReceipt())[0];
          if (receipt !== undefined) {
            if (mismatchReceipt(receipt)) {
              return yield* fail(
                "conflict",
                `commandId '${commandId}' was already used for a different room action or payload.`,
              );
            }
            if (isPendingWakeReceipt(receipt.result_json)) {
              const deliveryId = roomDeliveryId(input.roomId, `wake:${commandId}`, input.memberId);
              const deliveredRows = yield* sql<{
                readonly delivery_id: string;
                readonly thread_id: string;
                readonly member_id: string;
              }>`
                SELECT delivery_id, thread_id, member_id FROM room_delivered_entries
                WHERE room_id = ${loaded.room.id} AND delivery_id = ${deliveryId}
                LIMIT 1
              `.pipe(Effect.mapError(toRoomError("read a room delivery marker")));
              const deliveredRow = deliveredRows[0];
              if (
                deliveredRow !== undefined &&
                deliveredRow.member_id === String(input.memberId) &&
                deliveredRow.thread_id.length > 0
              ) {
                const storedThreadId = ThreadId.make(deliveredRow.thread_id);
                const storedShell = yield* threadShell(storedThreadId);
                const deliveredMember = loaded.members.find(
                  (candidate) => candidate.memberId === input.memberId,
                );
                if (
                  storedShell !== null &&
                  storedShell.deletedAt === null &&
                  deliveredMember !== undefined
                ) {
                  if (deliveredMember.threadId !== storedThreadId) {
                    yield* sql`
                      UPDATE room_member_instances SET current_thread_id = ${storedThreadId}
                      WHERE room_id = ${loaded.room.id} AND instance_id = ${input.memberId}
                    `.pipe(Effect.mapError(toRoomError("sync a member's current thread")));
                  }
                  const result: RoomWakeMemberResult = {
                    roomId: loaded.room.id,
                    memberId: input.memberId,
                    threadId: storedThreadId,
                  };
                  yield* sql`
                    UPDATE room_command_receipts
                    SET result_json = ${json(result)}
                    WHERE command_id = ${commandId}
                  `.pipe(Effect.mapError(toRoomError("finalize a wake receipt")));
                  return result;
                }
                yield* Effect.logWarning(
                  "Room wake delivery marker points to an unavailable thread; retrying delivery",
                  {
                    roomId: loaded.room.id,
                    deliveryId,
                    threadId: storedThreadId,
                  },
                );
              }
              yield* deletePendingWakeReceipt(commandId);
            } else {
              const decoded = wakeMemberResultDecode(parseJson(receipt.result_json));
              if (Option.isSome(decoded)) return decoded.value;
              return yield* fail("internal", "The stored wake receipt could not be read.");
            }
          }
        }
        if (loaded.room.archivedAt !== null) return yield* archivedFailure;
        if (loaded.room.projectBinding !== "project") return yield* legacyBindingRequired;
        if (loaded.room.orchestration?.mode === "group_engine") {
          return yield* fail(
            "invalid_request",
            "Direct wake is not supported in group_engine mode.",
          );
        }
        if (loaded.state.paused) {
          return yield* fail("paused", "This room is stopped. Resume it first.");
        }
        const member = loaded.members.find((candidate) => candidate.memberId === input.memberId);
        if (member === undefined) {
          const removed = yield* sql<{ readonly status: string }>`
            SELECT status FROM room_member_instances
            WHERE room_id = ${input.roomId} AND instance_id = ${input.memberId}
            LIMIT 1
          `.pipe(Effect.mapError(toRoomError("read a member's status")));
          if (removed[0]?.status === "removed") {
            return yield* fail("conflict", "That member was removed from this room.");
          }
          return yield* fail("not_found", "That member is not in this room.");
        }
        if (member.kind !== "bot") {
          return yield* fail("invalid_request", "Only bot members can be woken.");
        }
        if (loaded.state.pending.some((entry) => entry.targetMemberId === member.memberId)) {
          return yield* fail(
            "conflict",
            "This member already has queued work. Wait for it to finish before waking it.",
          );
        }
        if (!(yield* memberReady(member))) {
          return yield* fail(
            "conflict",
            "This member is already running. Wait for it to finish before waking it.",
          );
        }
        yield* ensureSummaryBeforeDelivery(loaded);
        const createdAt = yield* nowIso;
        const sourceKey = hasCommandId ? `wake:${commandId}` : `wake:${yield* random.uuidV4()}`;
        const deliveryId = roomDeliveryId(input.roomId, sourceKey, member.memberId);
        const authorName =
          loaded.members.find((candidate) => candidate.kind === "human")?.name ?? "User";
        const entry: RoomPendingDelivery = {
          deliveryId,
          sequence: loaded.state.lastSequence + 1,
          sourceKey,
          sourceMessageId: deliveryId,
          targetMemberId: member.memberId,
          kind: "wake",
          text: wakeText({ roomName: loaded.room.name, memberName: member.name }),
          author: { kind: "human", name: authorName },
          runtimeModeCeiling: null,
          status: "pending",
          epoch: loaded.state.epoch,
          createdAt,
        };
        const placement = yield* placeDelivery(loaded, member, entry);
        if (placement.kind === "drop") {
          if (hasCommandId) yield* deletePendingWakeReceipt(commandId);
          return yield* fail(
            "invalid_request",
            "This member has no available folder or default model to wake in.",
          );
        }
        if (hasCommandId && commandId !== undefined) {
          const reservation = yield* sql`
            INSERT INTO room_command_receipts (
              command_id, domain, scope_id, action, request_hash, result_json, created_at
            ) VALUES (
              ${commandId}, 'room', ${input.roomId}, 'rooms.wakeMember', ${requestHash},
              ${WAKE_RECEIPT_PENDING_JSON}, ${createdAt}
            )
          `.pipe(
            Effect.as({ kind: "inserted" as const }),
            Effect.catchCause((cause) =>
              Effect.gen(function* () {
                const existing = (yield* readReceipt())[0];
                if (existing === undefined) {
                  if (String(cause).includes("UNIQUE constraint failed")) {
                    return { kind: "conflict" as const };
                  }
                  return yield* toRoomError("reserve a wake receipt")(cause);
                }
                if (mismatchReceipt(existing)) {
                  return yield* fail(
                    "conflict",
                    `commandId '${commandId}' was already used for a different room action or payload.`,
                  );
                }
                if (isPendingWakeReceipt(existing.result_json)) {
                  return { kind: "conflict" as const };
                }
                const decoded = wakeMemberResultDecode(parseJson(existing.result_json));
                if (Option.isSome(decoded)) {
                  return { kind: "result" as const, result: decoded.value };
                }
                return yield* fail("internal", "The stored wake receipt could not be read.");
              }),
            ),
          );
          if (reservation.kind === "conflict") {
            return yield* fail("conflict", "This wake command is already being processed.");
          }
          if (reservation.kind === "result") {
            return reservation.result;
          }
        }
        const delivered = yield* dispatchEntry(loaded, member, entry, placement).pipe(
          Effect.catchCause((cause) =>
            (hasCommandId && commandId !== undefined && !isDeliveryMarkerReadFailure(cause)
              ? deletePendingWakeReceipt(commandId)
              : Effect.void
            ).pipe(Effect.andThen(Effect.failCause(cause))),
          ),
        );
        const result: RoomWakeMemberResult = {
          roomId: loaded.room.id,
          memberId: member.memberId,
          threadId: delivered.threadId,
        };
        if (hasCommandId) {
          yield* sql`
            UPDATE room_command_receipts
            SET result_json = ${json(result)}
            WHERE command_id = ${commandId}
          `.pipe(Effect.mapError(toRoomError("save a wake receipt")));
        }
        return result;
      }),
    );
    if (!hasCommandId) return yield* execute;
    return yield* wakeCommandLock.withRoomWrite(`wake:${commandId}`, execute);
  });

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
        if (loaded.room.projectBinding !== "project") return yield* legacyBindingRequired;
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
        const authorPublic = loaded.members.find(
          (candidate) => candidate.memberId === author.memberId,
        );
        yield* sql`
          INSERT INTO room_posts (
            room_id, message_id, member_id, author_json, text, event_sequence, created_at
          ) VALUES (
            ${roomId}, ${messageId}, ${author.memberId}, ${json(botAuthorOf(author, authorPublic))},
            ${text}, ${eventSequence}, ${DateTime.formatIso(createdAt)}
          )
        `.pipe(Effect.mapError(toRoomError("save a status post")));
        return { roomId, messageId };
      }),
    );
  });

  const botAuthorOf = (
    member: RoomRouteMember,
    publicMember?: RoomMember | undefined,
  ): RoomMessageAuthor => {
    const templateIdCandidate =
      publicMember?.templateId ??
      (member.botId !== null && (member.botId as string).startsWith("tpl:")
        ? BotTemplateId.make(member.botId)
        : undefined);
    const botId = member.botId ?? BotId.make(member.memberId);
    if (templateIdCandidate !== undefined) {
      return {
        kind: "bot",
        instanceId: RoomMemberInstanceId.make(member.memberId),
        templateId: templateIdCandidate,
        name: member.name,
        botId,
      };
    }
    return {
      kind: "bot",
      botId,
      name: member.name,
    };
  };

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
    if (loaded.room.projectBinding !== "project") return;
    if (loaded.room.orchestration?.mode === "group_engine") return;
    if (yield* homeDeleted(loaded.room)) return;
    const createdAt = DateTime.formatIso(now);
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
      if (!(yield* memberReady(target))) continue;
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
      if (target === undefined || !(yield* memberReady(target))) continue;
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
      if (!(yield* memberReady(member))) continue;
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
          SELECT 1 FROM room_member_instances m
          WHERE m.room_id = r.room_id AND m.status <> 'removed' AND m.heartbeat_json IS NOT NULL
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
    const heldRooms = yield* sql<{ readonly room_id: string }>`
      SELECT DISTINCT r.room_id
      FROM rooms r
      JOIN room_member_instances m
        ON m.room_id = r.room_id AND m.status <> 'removed'
      JOIN room_instance_threads t
        ON t.room_id = r.room_id AND t.instance_id = m.instance_id AND t.binding_status = 'active'
      JOIN orchestration_v2_projection_runs run
        ON run.thread_id = t.thread_id
        AND run.status = 'queued'
        AND json_extract(run.payload_json, '$.queueHeld') IS 1
      WHERE r.archived_at IS NULL AND r.paused = 0 AND r.project_binding = 'project'
    `.pipe(Effect.mapError(toRoomError("list rooms with held queues")));
    for (const row of heldRooms) {
      const roomId = RoomId.make(row.room_id);
      yield* lockRoom(
        roomId,
        Effect.gen(function* () {
          const loaded = yield* loadRoom(roomId);
          if (
            loaded.room.archivedAt !== null ||
            loaded.room.paused ||
            loaded.room.projectBinding !== "project"
          ) {
            return;
          }
          yield* releaseRestartHeldQueues(loaded);
        }),
      ).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Room held queue release failed", { roomId, message: error.message }),
        ),
        Effect.ignore,
      );
    }
  });

  const ask = (input: RoomAskInput & { readonly threadId: ThreadId }) => roomTool(input, "ask");
  const tell = (input: RoomTellInput & { readonly threadId: ThreadId }) => roomTool(input, "tell");

  const isMemberThread = (threadId: ThreadId) =>
    sql<{ readonly room_id: string }>`
      SELECT t.room_id
      FROM room_instance_threads t
      JOIN room_member_instances m ON m.instance_id = t.instance_id
      WHERE t.thread_id = ${threadId}
        AND t.binding_status = 'active'
        AND m.status <> 'removed'
      LIMIT 1
    `.pipe(
      Effect.mapError(toRoomError("check room member thread")),
      Effect.map((rows) => rows.length > 0),
    );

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
      SELECT
        instance_id AS member_id,
        SUM(rotation_count) AS rotation_count,
        MAX(last_rotation_at) AS last_rotation_at
      FROM room_instance_sessions
      WHERE room_id = ${roomId} AND rotation_count > 0 AND last_rotation_at IS NOT NULL
      GROUP BY instance_id
      ORDER BY last_rotation_at DESC, instance_id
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
        if (loaded.room.projectBinding !== "project") return yield* legacyBindingRequired;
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
        if (loaded.room.projectBinding !== "project") return yield* legacyBindingRequired;
        const member = loaded.members.find((candidate) => candidate.memberId === memberId);
        if (member === undefined) {
          return yield* fail("not_found", "That member is not in this room.");
        }
        if (member.kind !== "bot") {
          return yield* fail("invalid_request", "Only bot members have rotatable sessions.");
        }
        const counters = yield* provideSql(
          readMemberSessionCounters({ roomId, memberId, threadId: member.threadId }),
        ).pipe(Effect.mapError(toRoomError("read member session counters")));
        const rotatedAt = yield* nowIso;
        const next = recordRotation(counters, rotatedAt);
        yield* provideSql(
          saveMemberSessionCounters({
            roomId,
            memberId,
            threadId: member.threadId,
            counters: next,
            updatedAt: rotatedAt,
          }),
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

  const listBotNotes = (botId: BotId) =>
    provideSql(readBotNotes({ botId })).pipe(Effect.mapError(toRoomError("read bot notes")));

  const addBotNote = Effect.fn("RoomService.addBotNote")(function* (input: {
    readonly botId: BotId;
    readonly text: string;
    readonly source: "person" | "bot";
  }) {
    return yield* lockBots(
      Effect.gen(function* () {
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
        const text = normalizeN9BotNoteText(input.text);
        if (text === null) return yield* fail("invalid_request", "A bot note needs some text.");
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const rows = yield* sql<{
                readonly note_id: string;
                readonly room_id: string;
                readonly instance_id: string;
                readonly text: string;
                readonly source: "person" | "bot" | "seed";
                readonly created_at: string;
              }>`
                SELECT note_id, room_id, instance_id, text, source, created_at
                FROM room_instance_notes
                WHERE note_id = ${input.noteId}
                LIMIT 1
              `;
              const existing = rows[0];
              if (existing === undefined) {
                return yield* fail("not_found", "That note is not on this bot.");
              }
              const toBotNote = (r: typeof existing): RoomBotNote => ({
                noteId: r.note_id,
                botId: input.botId,
                text: r.text,
                source: r.source === "bot" ? "bot" : "person",
                createdAt: r.created_at,
              });
              if (existing.text === text) return toBotNote(existing);
              const duplicate = yield* sql<typeof existing>`
                SELECT note_id, room_id, instance_id, text, source, created_at
                FROM room_instance_notes
                WHERE room_id = ${existing.room_id}
                  AND instance_id = ${existing.instance_id}
                  AND text = ${text}
                  AND note_id <> ${input.noteId}
                LIMIT 1
              `;
              const found = duplicate[0];
              if (found !== undefined) {
                yield* sql`
                  DELETE FROM room_instance_notes WHERE note_id = ${input.noteId}
                `;
                return toBotNote(found);
              }
              yield* sql`
                UPDATE room_instance_notes SET text = ${text}
                WHERE note_id = ${input.noteId}
              `;
              return toBotNote({ ...existing, text });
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
      }),
    );
  });

  const removeBotNote = Effect.fn("RoomService.removeBotNote")(function* (input: {
    readonly botId: BotId;
    readonly noteId: string;
  }) {
    return yield* lockBots(
      provideSql(deleteBotNote(input)).pipe(Effect.mapError(toRoomError("delete a bot note"))),
    );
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
    roomId: RoomId,
    questions: ReadonlyArray<string>,
    ask: RoomRouteState["openAsks"][number],
  ) =>
    questions.length === 0 ||
    questions.includes(ask.askId) ||
    questions.includes(roomDeliveryId(roomId, `nudge:${ask.askId}`, ask.targetMemberId));

  const applyPendingModelAfterRun = (threadId: ThreadId) =>
    applyPendingThreadModelSelections({
      threads,
      threadId,
      validation: { settings: serverSettings, providerRegistry },
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Room could not apply a pending model after run terminal", {
          threadId,
          cause: String(cause),
        }),
      ),
    );

  const observeMemberMessage = Effect.fn("RoomService.observeMemberMessage")(function* (
    input: RoomAssistantObservation | RoomRunTerminalObservation,
  ) {
    const membership = yield* membershipsOfThread(input.threadId);
    const runId = input.runId ?? null;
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
          if (loaded.room.projectBinding !== "project") return;
          if (loaded.room.orchestration?.mode === "group_engine") return;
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
              runMayAnswer(roomId, questions, candidate),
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
          const targetPublic = loaded.members.find(
            (candidate) => candidate.memberId === target.memberId,
          );
          const routed = applyAnswer(loaded.state, {
            askId: ask.askId,
            targetMemberId: memberId,
            asker,
            author: botAuthorOf(target, targetPublic),
            authorRuntimeMode: target.runtimeMode,
            answerText: input.text,
            envelopeText: envelope,
            createdAt,
            allowHandoffWithinCeiling: loaded.room.allowHandoffWithinCeiling ?? true,
            roomRuntimeModeCeiling: memberThreadRuntimeCeiling(
              loaded.room.runtimeModeCeiling,
              loaded.room.hostThreadRuntimeMode,
            ),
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
    // A Bot's own session belongs to no room, so there is no room lock to take.
    if (
      input.type === "run_terminal" &&
      !observedMembership.some((row) => row.project_binding === "project")
    ) {
      yield* applyPendingModelAfterRun(input.threadId);
    }
    for (const row of observedMembership) {
      if (row.project_binding !== "project") continue;
      const targetRoomId = RoomId.make(row.room_id);
      if (input.type === "run_terminal") {
        // Before the round engine or the drain starts the member's next turn. Both take this lock.
        yield* lockRoom(
          targetRoomId,
          threadModeRaise
            .retry(threads, input.threadId)
            .pipe(Effect.andThen(applyPendingModelAfterRun(input.threadId))),
        );
        const roundResult = yield* roundEngine
          .onRunTerminal({
            roomId: targetRoomId,
            threadId: input.threadId,
            runId,
            instanceId: RoomMemberInstanceId.make(row.member_id),
            ...(input.status === undefined ? {} : { status: input.status }),
          })
          .pipe(Effect.mapError(mapRoundError));
        if (roundResult.handled) continue;
      }
      yield* observeInRoom(targetRoomId, RoomMemberId.make(row.member_id)).pipe(
        logUnlessInterrupted("Room could not take in a member's message", { roomId: targetRoomId }),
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
    if (loaded.room.projectBinding !== "project") return;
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
        WHERE m.thread_id IN ${sql.in([...memberThreadIds(target)])}
          AND m.role = 'assistant'
          AND m.streaming = 0
          AND (m.run_id IS NULL OR owner.room_id IS NULL OR owner.room_id = ${loaded.room.id})
        ORDER BY m.created_at DESC, m.message_id DESC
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
        if (!runMayAnswer(loaded.room.id, questions, ask)) continue;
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
    // GE-01 & r2-w1-01: run synchronous SQLite-only recovery BEFORE draining rooms or subscribing;
    // execute deferred live LLM/dispatch actions asynchronously AFTER the event stream is live.
    const recoveryPlan = yield* roundEngine.recoverPendingRoundsDb({ coldStartup: true }).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Room round DB recovery failed", { message: error.message }),
      ),
      Effect.orElseSucceed(() => ({
        summary: {
          cancelledZeroTurnRounds: [],
          recoveredFinalDecisionRounds: [],
          recoveredActiveRounds: [],
          cancelledStaleRounds: [],
        },
        deferredActions: [],
      })),
    );
    // Capture the stream cursor before startup retries so runs finishing mid-startup still emit terminal events.
    const afterSequence = yield* currentEventSequence;
    // Before any room drains, so a member's first turn after a restart has the raised mode.
    yield* threadModeRaise.retryAll(threads, lockRoom).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Room could not apply waiting permission raises during startup", {
          cause: String(cause),
        }),
      ),
    );
    yield* applyPendingThreadModelSelections({
      threads,
      validation: { settings: serverSettings, providerRegistry },
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Room could not apply pending model syncs during startup", {
          cause: String(cause),
        }),
      ),
    );
    const roomRows = yield* sql<{ readonly room_id: string }>`SELECT room_id FROM rooms`.pipe(
      Effect.mapError(toRoomError("list rooms for recovery")),
    );
    for (const row of roomRows) {
      const loaded = yield* loadRoom(RoomId.make(row.room_id)).pipe(Effect.option);
      if (Option.isNone(loaded)) continue;
      if (loaded.value.room.projectBinding !== "project") continue;
      if (loaded.value.room.orchestration?.mode === "group_engine") continue;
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
    yield* threads.streamDomainEventsFrom(afterSequence).pipe(
      Stream.runForEach((event) =>
        Effect.suspend(() => {
          const threadId = event.threadId;
          if (event.type === "message.updated") {
            const message = event.payload;
            if (message.role !== "assistant" || message.streaming) return Effect.void;
            return observeMemberMessage({
              type: "assistant_message",
              threadId,
              runId: message.runId,
              text: message.text,
            });
          }
          if (event.type === "run.updated" && isTerminalRunStatus(event.payload.status)) {
            return observeMemberMessage({
              type: "run_terminal",
              threadId,
              runId: event.payload.id,
              status: event.payload.status,
            });
          }
          return Effect.void;
        }).pipe(
          logUnlessInterrupted("Room event failed", {
            threadId: event.threadId,
            type: event.type,
          }),
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Room event stream stopped", { cause: String(cause) }),
      ),
      Effect.forkScoped,
    );
    if (recoveryPlan.deferredActions.length > 0) {
      yield* Effect.yieldNow.pipe(
        Effect.andThen(roundEngine.executeDeferredRecoveryActions(recoveryPlan.deferredActions)),
        Effect.forkIn(serviceScope),
      );
    }
  });

  const getActiveRound = (roomId: RoomId) =>
    roundEngine.getActiveRound(roomId).pipe(Effect.mapError(mapRoundError));

  const listRounds = (roomId: RoomId, limit?: number) =>
    roundEngine.listRounds(roomId, limit).pipe(Effect.mapError(mapRoundError));

  return RoomService.of({
    listBots,
    createBot,
    updateBot,
    createRoom,
    listRooms,
    getRoom,
    addMember,
    removeMember,
    bindProject,
    addFolder,
    removeFolder,
    setFolderAccess,
    updateOrchestration,
    summon,
    postHumanMessage,
    stop,
    stopWithReceipt,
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
    observeMemberMessage,
    updateMemberHeartbeat,
    runHeartbeatNow,
    wakeMember,
    post,
    getActiveRound,
    listRounds,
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
  readonly stopWaitTimeoutMs: number;
}

export interface RoomServiceOptions {
  readonly botsRootDir?: string | null;
  readonly stopWaitTimeoutMs?: number | undefined;
}

const makeWithOptions = Effect.fn("RoomService.makeWithOptions")(function* (
  options: RoomServiceOptions = {},
) {
  return yield* make({
    botsRootDir: options.botsRootDir ?? null,
    stopWaitTimeoutMs: options.stopWaitTimeoutMs ?? ROOM_STOP_WAIT_TIMEOUT_MS,
  });
});

export const layerWithOptions = (options: RoomServiceOptions = {}) =>
  Layer.effect(RoomService, makeWithOptions(options));

export const layer = layerWithOptions();
