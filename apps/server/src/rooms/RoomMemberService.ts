// 职责：管理房间成员实例（RoomMemberInstance）的隔离生命周期（实例化、更新、三方升级预览与应用、墓碑移出、实例级记事）与统一 room_command_receipts 幂等提交。
// 边界：面向 F017 新表（rooms、room_folders、room_member_instances、room_instance_threads、room_instance_notes、room_command_receipts），绝不触碰 _legacy_* 表；管理写操作均经 RoomManagementGuard fail-closed 鉴权。
// 不变量：仅 active 模板可实例化/升级；removeInstance 仅打墓碑并解绑线程与清理待办，保留历史 timeline 与 author_json；仅改名只递增 metadata_version 不递增 route_generation。
// oxlint-disable effecttsgo/node-builtin-import -- Uses node:crypto randomUUID for branded instance/note IDs.
import * as NodeCrypto from "node:crypto";
import {
  BotId,
  BotTemplateId,
  BotTemplateSpec,
  BotTemplateVersionNumber,
  CommandId,
  MemberFolderAccess,
  ModelSelection,
  ProjectId,
  RoomError,
  RoomId,
  RoomInstanceNote,
  RoomInstanceThread,
  RoomMemberCapability,
  RoomMemberInstance,
  RoomMemberInstanceId,
  RoomMemberOverrides,
  RoomMemberStatus,
  RuntimeMode,
  ThreadId,
  canonicalJsonDigest,
  effectiveInstanceFolders,
  effectiveInstanceFoldersForBoundProject,
  isRuntimeModeAbove,
  memberFolderAccessIncludesProject,
  type RoomAddBotMemberInput,
  type RoomAddMemberNoteInput,
  type RoomFolderAccessMode,
  type RoomInstantiateMemberInput,
  type RoomListMemberNotesInput,
  type RoomListMemberNotesResult,
  type RoomMemberUpgradePreview,
  type RoomPreviewMemberUpgradeInput,
  type RoomRemoveMemberInstanceInput,
  type RoomRemoveMemberNoteInput,
  type RoomUpdateMemberInstanceInput,
  type RoomUpdateMemberNoteInput,
  type RoomUpgradeMemberInstanceInput,
} from "@n9tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpGateway from "../mcp/McpGateway.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  captureThreadStopFence,
  executeThreadStop,
  persistThreadStopIntent,
  revokeThreadMcpAccess,
  roomStopEffectId,
  ROOM_STOP_WAIT_TIMEOUT_MS,
  type RoomStopReceipt,
  type StopReceiptCarrier,
  type ThreadStopFence,
  type ThreadStopRecords,
  withStopReceipt,
} from "./RoomStop.ts";
import { authorizeRoomAction } from "./access/RoomManagementGuard.ts";
import { makeRoomThreadModeRaise } from "./RoomThreadModeRaise.ts";
import { RoomWriteLock, makeRoomWriteLock } from "./RoomWriteLock.ts";
import { IsolatedTurnSessionPort } from "./round/IsolatedTurnSessionPort.ts";
import { cancelRoomRoundsInTransaction } from "./round/roomRoundStore.ts";
import {
  applyMemberOverridesToBaseline,
  applyUpgradeResolutions,
  diffTemplateUpgrade,
  memberThreadRuntimeCeiling,
  resolveEffectiveMemberConfig,
  threadAllowsElevatedRuntimeMode,
  threadRuntimeModeTransition,
} from "./memberUpgrade.ts";
import { collectAndTombstoneRoomDispatchThreads } from "./roomDispatchThreads.ts";
import { modelSelectionsEqual } from "@n9tools/shared/model";
import {
  loadModelValidationContext,
  validateModelSelection,
  type ModelValidationDependencies,
} from "./modelValidation.ts";
import {
  dispatchThreadModelSelectionUpdates,
  threadModelUpdate,
  type ThreadModelUpdate,
} from "./modelPropagation.ts";

interface ModelUpdatePlan {
  readonly previous: ModelSelection;
  readonly next: ModelSelection;
}

const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeSpec = Schema.decodeUnknownOption(BotTemplateSpec);
const decodeOverrides = Schema.decodeUnknownOption(RoomMemberOverrides);
const decodeFolderAccess = Schema.decodeUnknownOption(MemberFolderAccess);
const decodeCapabilities = Schema.decodeUnknownOption(Schema.Array(RoomMemberCapability));
const decodeRuntimeMode = Schema.decodeUnknownOption(RuntimeMode);
const decodeModelUpdate = Schema.decodeUnknownOption(
  Schema.Struct({
    previous: ModelSelection,
    next: ModelSelection,
  }),
);
const isRoomError = Schema.is(RoomError);

const decodePersistedModelUpdate = (raw: unknown): ModelUpdatePlan | null => {
  if (typeof raw !== "object" || raw === null) return null;
  const decoded = decodeModelUpdate((raw as { readonly modelUpdate?: unknown }).modelUpdate);
  return Option.isSome(decoded) ? decoded.value : null;
};
const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

export const DEFAULT_MEMBER_CAPABILITIES: ReadonlyArray<RoomMemberCapability> = [
  "room.read_timeline",
  "room.ask",
  "room.tell",
  "room.pin.write",
  "room.note.write",
];

const mapSqlError = (cause: unknown): RoomError => {
  const detail =
    typeof cause === "object" &&
    cause !== null &&
    "reason" in cause &&
    typeof (cause as { reason?: { cause?: { message?: unknown } } }).reason?.cause?.message ===
      "string"
      ? (cause as { reason: { cause: { message: string } } }).reason.cause.message
      : cause instanceof Error
        ? cause.message
        : String(cause);
  return new RoomError({
    code: "internal",
    message: detail,
  });
};

const mapGuardError = (err: { readonly message: string }): RoomError =>
  new RoomError({
    code: "forbidden",
    message: err.message,
  });

interface ReceiptRow {
  readonly domain: string;
  readonly scope_id: string;
  readonly action: string;
  readonly request_hash: string;
  readonly result_json: string;
}

const RECEIPT_WRAPPER_KEY = "__n9RoomReceiptVersion";

const wrapReceiptResult = (result: unknown, postCommit: unknown): unknown =>
  typeof result === "object" && result !== null && !Array.isArray(result)
    ? { ...(result as Record<string, unknown>), [RECEIPT_WRAPPER_KEY]: 1, postCommit }
    : { [RECEIPT_WRAPPER_KEY]: 1, result, postCommit };

const unwrapReceiptResult = (
  raw: unknown,
): { readonly result: unknown; readonly postCommit: unknown } => {
  if (
    typeof raw === "object" &&
    raw !== null &&
    !Array.isArray(raw) &&
    (raw as Record<string, unknown>)[RECEIPT_WRAPPER_KEY] === 1
  ) {
    const {
      [RECEIPT_WRAPPER_KEY]: _version,
      postCommit,
      result,
      ...rest
    } = raw as Record<string, unknown>;
    return {
      result: Object.prototype.hasOwnProperty.call(raw, "result") ? result : rest,
      postCommit,
    };
  }
  return { result: raw, postCommit: undefined };
};

export const decodePersistedStopFences = (raw: unknown): ReadonlyArray<ThreadStopFence> => {
  if (typeof raw !== "object" || raw === null) return [];
  const fences = (raw as { readonly stopFences?: unknown }).stopFences;
  if (!Array.isArray(fences)) return [];
  return fences.filter(
    (entry): entry is ThreadStopFence =>
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as { readonly threadId?: unknown }).threadId === "string",
  );
};

const decodePersistedStopIsolatedSessions = (raw: unknown): boolean => {
  if (typeof raw !== "object" || raw === null) return false;
  const rec = raw as {
    readonly stopIsolatedSessions?: unknown;
    readonly cancelledRoundIds?: unknown;
  };
  if (rec.stopIsolatedSessions === true) return true;
  return Array.isArray(rec.cancelledRoundIds) && rec.cancelledRoundIds.length > 0;
};

const decodePersistedRouteGeneration = (raw: unknown): number | null => {
  if (typeof raw !== "object" || raw === null) return null;
  const value = (raw as { readonly routeGeneration?: unknown }).routeGeneration;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
};

const decodePersistedCancelledRoundIds = (raw: unknown): ReadonlyArray<string> => {
  if (typeof raw !== "object" || raw === null) return [];
  const ids = (raw as { readonly cancelledRoundIds?: unknown }).cancelledRoundIds;
  if (!Array.isArray(ids)) return [];
  return ids.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
};

export const shouldReplayStopIsolatedSessions = Effect.fn(
  "RoomMemberService.shouldReplayStopIsolatedSessions",
)(function* (sql: SqlClient.SqlClient, roomId: RoomId, persistedPostCommit: unknown) {
  if (!decodePersistedStopIsolatedSessions(persistedPostCommit)) return false;
  const cancelledRoundIds = new Set(decodePersistedCancelledRoundIds(persistedPostCommit));
  const openRounds = yield* sql<{ readonly round_id: string }>`
      SELECT round_id FROM room_rounds
      WHERE room_id = ${roomId}
        AND status IN ('active', 'needs_user')
    `;
  if (openRounds.some((row) => !cancelledRoundIds.has(row.round_id))) {
    return false;
  }
  const recordedGeneration = decodePersistedRouteGeneration(persistedPostCommit);
  if (recordedGeneration !== null) {
    const roomRows = yield* sql<{ readonly route_generation: number }>`
        SELECT route_generation FROM rooms WHERE room_id = ${roomId} LIMIT 1
      `;
    const currentGeneration = roomRows[0]?.route_generation;
    return currentGeneration !== undefined && currentGeneration === recordedGeneration;
  }
  return true;
}, Effect.mapError(mapSqlError));

const encodePersistedClampSpec = (
  spec: {
    readonly baseCeiling: RuntimeMode;
    readonly previousBaseCeiling: RuntimeMode;
    readonly allowedByProject: ReadonlyMap<string, RoomFolderAccessMode>;
  } | null,
):
  | {
      readonly kind: "none";
    }
  | {
      readonly kind: "apply";
      readonly baseCeiling: RuntimeMode;
      readonly previousBaseCeiling: RuntimeMode;
      readonly allowedByProject: ReadonlyArray<readonly [string, RoomFolderAccessMode]>;
    } =>
  spec === null
    ? { kind: "none" }
    : {
        kind: "apply",
        baseCeiling: spec.baseCeiling,
        previousBaseCeiling: spec.previousBaseCeiling,
        allowedByProject: [...spec.allowedByProject.entries()],
      };

const decodePersistedClampSpec = (
  raw: unknown,
): {
  readonly baseCeiling: RuntimeMode;
  readonly previousBaseCeiling: RuntimeMode;
  readonly allowedByProject: ReadonlyMap<string, RoomFolderAccessMode>;
} | null => {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as {
    readonly clampSpec?: unknown;
  };
  if (typeof record.clampSpec !== "object" || record.clampSpec === null) return null;
  const spec = record.clampSpec as {
    readonly kind?: unknown;
    readonly baseCeiling?: unknown;
    readonly previousBaseCeiling?: unknown;
    readonly allowedByProject?: unknown;
  };
  if (spec.kind === "none" || (spec.kind !== undefined && spec.kind !== "apply")) return null;
  const baseCeiling = decodeRuntimeMode(spec.baseCeiling);
  if (Option.isNone(baseCeiling)) return null;
  const previousBaseCeiling = decodeRuntimeMode(spec.previousBaseCeiling);
  if (!Array.isArray(spec.allowedByProject)) return null;
  const allowedByProject = new Map<string, RoomFolderAccessMode>();
  for (const entry of spec.allowedByProject) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== "string" ||
      (entry[1] !== "read-only" && entry[1] !== "read-write")
    ) {
      return null;
    }
    allowedByProject.set(entry[0], entry[1]);
  }
  return {
    baseCeiling: baseCeiling.value,
    previousBaseCeiling: Option.isSome(previousBaseCeiling)
      ? previousBaseCeiling.value
      : baseCeiling.value,
    allowedByProject,
  };
};

export const executeWithRoomReceiptDetailed = Effect.fn(
  "RoomMemberService.executeWithRoomReceiptDetailed",
)(function* <A>(input: {
  readonly sql: SqlClient.SqlClient;
  readonly commandId: string | undefined;
  readonly domain?: "room" | "dispatch";
  readonly scopeId: string;
  readonly action: string;
  readonly requestPayload: unknown;
  readonly run: Effect.Effect<A, RoomError>;
  readonly postCommit?: () => unknown;
}): Effect.fn.Return<
  { readonly value: A; readonly replayed: boolean; readonly postCommit: unknown },
  RoomError
> {
  const trimmedCommandId = input.commandId?.trim();
  if (trimmedCommandId === undefined || trimmedCommandId.length === 0) {
    const value = yield* input.run;
    return { value, replayed: false, postCommit: input.postCommit?.() };
  }
  const domain = input.domain ?? "room";
  const requestHash = canonicalJsonDigest(input.requestPayload);
  const existing = yield* input.sql<ReceiptRow>`
    SELECT domain, scope_id, action, request_hash, result_json
    FROM room_command_receipts
    WHERE command_id = ${trimmedCommandId}
    LIMIT 1
  `.pipe(Effect.mapError(mapSqlError));

  const row = existing[0];
  if (row !== undefined) {
    if (
      row.domain !== domain ||
      row.scope_id !== input.scopeId ||
      row.action !== input.action ||
      row.request_hash !== requestHash
    ) {
      return yield* new RoomError({
        code: "conflict",
        message: `commandId '${trimmedCommandId}' was already used for a different room action or payload.`,
      });
    }
    const parsed = decodeUnknownJson(row.result_json);
    if (Option.isNone(parsed)) {
      return yield* new RoomError({
        code: "internal",
        message: `Stored receipt for commandId '${trimmedCommandId}' could not be decoded.`,
      });
    }
    const unwrapped = unwrapReceiptResult(parsed.value);
    return { value: unwrapped.result as A, replayed: true, postCommit: unwrapped.postCommit };
  }

  const result = yield* input.run;
  const postCommit = input.postCommit?.();
  const stored = input.postCommit === undefined ? result : wrapReceiptResult(result, postCommit);
  const now = yield* nowIso;
  yield* input.sql`
    INSERT INTO room_command_receipts (
      command_id, domain, scope_id, action, request_hash, result_json, created_at
    )
    VALUES (
      ${trimmedCommandId},
      ${domain},
      ${input.scopeId},
      ${input.action},
      ${requestHash},
      ${encodeUnknownJson(stored)},
      ${now}
    )
  `.pipe(Effect.mapError(mapSqlError));
  return { value: result, replayed: false, postCommit };
});

/**
 * Shared transactional idempotency helper backed by F016 `room_command_receipts` (`domain = 'room'`).
 * Replays with identical `(domain, scopeId, action, requestHash)` return the stored result;
 * reusing a `commandId` for a different action/scope/payload fails closed with `conflict`.
 */
export const executeWithRoomReceipt = Effect.fn("RoomMemberService.executeWithRoomReceipt")(
  function* <A>(input: {
    readonly sql: SqlClient.SqlClient;
    readonly commandId: string | undefined;
    readonly scopeId: string;
    readonly action: string;
    readonly requestPayload: unknown;
    readonly run: Effect.Effect<A, RoomError>;
  }): Effect.fn.Return<A, RoomError> {
    const out = yield* executeWithRoomReceiptDetailed(input);
    return out.value;
  },
);

interface InstanceRow {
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
  readonly joined_at: string;
  readonly removed_at: string | null;
  readonly source_bot_id: string | null;
}

interface InstanceThreadRow {
  readonly instance_id: string;
  readonly project_id: string;
  readonly thread_id: string;
  readonly binding_kind: string;
  readonly binding_status: string;
  readonly created_at: string;
}

interface InstanceNoteRow {
  readonly note_id: string;
  readonly room_id: string;
  readonly instance_id: string;
  readonly text: string;
  readonly source: string;
  readonly created_at: string;
}

const decodeInstanceRow = Effect.fn("RoomMemberService.decodeInstanceRow")(function* (
  row: InstanceRow,
  threads: ReadonlyArray<InstanceThreadRow>,
): Effect.fn.Return<RoomMemberInstance, RoomError> {
  const baseline = decodeUnknownJson(row.baseline_json).pipe(Option.flatMap(decodeSpec));
  if (Option.isNone(baseline)) {
    return yield* new RoomError({
      code: "internal",
      message: `Stored baseline_json for instance '${row.instance_id}' is invalid.`,
    });
  }
  const overrides = Option.getOrElse(
    decodeUnknownJson(row.overrides_json).pipe(Option.flatMap(decodeOverrides)),
    () => ({}) as RoomMemberOverrides,
  );
  const folderAccess = Option.getOrElse(
    decodeUnknownJson(row.folder_access_json).pipe(Option.flatMap(decodeFolderAccess)),
    () => ({ kind: "none" }) as MemberFolderAccess,
  );
  const capabilities = Option.getOrElse(
    decodeUnknownJson(row.capabilities_json).pipe(Option.flatMap(decodeCapabilities)),
    () => [...DEFAULT_MEMBER_CAPABILITIES],
  );
  const status: RoomMemberStatus = row.status === "removed" ? "removed" : "active";

  return {
    roomId: RoomId.make(row.room_id),
    instanceId: RoomMemberInstanceId.make(row.instance_id),
    templateId: BotTemplateId.make(row.template_id),
    pinnedVersion: BotTemplateVersionNumber.make(row.pinned_version),
    baseline: baseline.value,
    overrides,
    displayName: row.display_name,
    folderAccess,
    capabilities: [...capabilities],
    status,
    currentThreadId: row.current_thread_id ? ThreadId.make(row.current_thread_id) : null,
    threads: threads.map((t): RoomInstanceThread => ({
      projectId: ProjectId.make(t.project_id),
      threadId: ThreadId.make(t.thread_id),
      bindingKind: t.binding_kind === "scratch" ? "scratch" : "mounted",
      bindingStatus: t.binding_status === "detached" ? "detached" : "active",
      createdAt: t.created_at,
    })),
    joinedAt: row.joined_at,
    removedAt: row.removed_at,
    sourceBotId: row.source_bot_id === null ? null : BotId.make(row.source_bot_id),
  };
});

export interface RoomMemberServiceShape {
  readonly listInstances: (
    roomId: RoomId,
    options?: { readonly includeRemoved?: boolean },
  ) => Effect.Effect<ReadonlyArray<RoomMemberInstance>, RoomError>;
  readonly getInstance: (
    roomId: RoomId,
    instanceId: RoomMemberInstanceId,
  ) => Effect.Effect<RoomMemberInstance, RoomError>;
  readonly instantiate: (
    input: RoomInstantiateMemberInput,
  ) => Effect.Effect<RoomMemberInstance, RoomError>;
  readonly addBotMember: (
    input: RoomAddBotMemberInput,
  ) => Effect.Effect<RoomMemberInstance, RoomError>;
  readonly updateInstance: (
    input: RoomUpdateMemberInstanceInput,
  ) => Effect.Effect<RoomMemberInstance, RoomError>;
  readonly previewUpgrade: (
    input: RoomPreviewMemberUpgradeInput,
  ) => Effect.Effect<RoomMemberUpgradePreview, RoomError>;
  readonly applyUpgrade: (
    input: RoomUpgradeMemberInstanceInput,
  ) => Effect.Effect<RoomMemberInstance, RoomError>;
  readonly removeInstance: (
    input: RoomRemoveMemberInstanceInput,
  ) => Effect.Effect<
    StopReceiptCarrier<{ readonly roomId: RoomId; readonly instanceId: RoomMemberInstanceId }>,
    RoomError
  >;
  readonly listNotes: (
    input: RoomListMemberNotesInput,
  ) => Effect.Effect<RoomListMemberNotesResult, RoomError>;
  readonly addNote: (input: RoomAddMemberNoteInput) => Effect.Effect<RoomInstanceNote, RoomError>;
  readonly updateNote: (
    input: RoomUpdateMemberNoteInput,
  ) => Effect.Effect<RoomInstanceNote, RoomError>;
  readonly removeNote: (input: RoomRemoveMemberNoteInput) => Effect.Effect<boolean, RoomError>;
}

export class RoomMemberService extends Context.Service<RoomMemberService, RoomMemberServiceShape>()(
  "n9/rooms/RoomMemberService",
) {}

const makeRoomMemberService = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const modelValidationDeps: ModelValidationDependencies = {
    settings: serverSettings,
    providerRegistry,
  };
  const maybeOrchestrator = yield* Effect.serviceOption(Orchestrator.OrchestratorV2);
  const maybeProviderSessions = yield* Effect.serviceOption(
    ProviderSessionManager.ProviderSessionManagerV2,
  );
  const maybeMcpRegistry = yield* Effect.serviceOption(McpSessionRegistry.McpSessionRegistry);
  const maybeMcpGateway = yield* Effect.serviceOption(McpGateway.McpGateway);
  const resolveMcpServices = Effect.gen(function* () {
    return {
      providerSessions: Option.getOrUndefined(
        Option.isSome(maybeProviderSessions)
          ? maybeProviderSessions
          : yield* Effect.serviceOption(ProviderSessionManager.ProviderSessionManagerV2),
      ),
      mcpRegistry: Option.getOrUndefined(
        Option.isSome(maybeMcpRegistry)
          ? maybeMcpRegistry
          : yield* Effect.serviceOption(McpSessionRegistry.McpSessionRegistry),
      ),
      gateway: Option.getOrUndefined(
        Option.isSome(maybeMcpGateway)
          ? maybeMcpGateway
          : yield* Effect.serviceOption(McpGateway.McpGateway),
      ),
    };
  });
  const maybeIsolatedSessions = yield* Effect.serviceOption(IsolatedTurnSessionPort);
  const writeLock = Option.getOrElse(yield* Effect.serviceOption(RoomWriteLock), () =>
    makeRoomWriteLock(),
  );
  const threadModeRaise = yield* makeRoomThreadModeRaise(serverSettings);

  const requireActiveRoom = Effect.fn("RoomMemberService.requireActiveRoom")(function* (
    roomId: RoomId,
  ) {
    const rows = yield* sql<{
      readonly room_id: string;
      readonly archived_at: string | null;
      readonly runtime_mode_ceiling: string;
    }>`
      SELECT room_id, archived_at, runtime_mode_ceiling
      FROM rooms
      WHERE room_id = ${roomId}
      LIMIT 1
    `.pipe(Effect.mapError(mapSqlError));
    const room = rows[0];
    if (room === undefined) {
      return yield* new RoomError({
        code: "not_found",
        message: `Room '${roomId}' not found.`,
      });
    }
    if (room.archived_at !== null) {
      return yield* new RoomError({
        code: "conflict",
        message: `Room '${roomId}' is archived and cannot be modified.`,
      });
    }
    return {
      roomCeiling: Option.getOrElse(
        decodeRuntimeMode(room.runtime_mode_ceiling),
        () => "approval-required" as const,
      ),
    };
  });

  const requireProjectBoundRoom = Effect.fn("RoomMemberService.requireProjectBoundRoom")(function* (
    roomId: RoomId,
  ) {
    const rows = yield* sql<{
      readonly room_id: string;
      readonly project_binding: string;
    }>`
        SELECT room_id, project_binding FROM rooms WHERE room_id = ${roomId} LIMIT 1
      `.pipe(Effect.mapError((cause) => (isRoomError(cause) ? cause : mapSqlError(cause))));
    const room = rows[0];
    if (room === undefined) {
      return yield* new RoomError({
        code: "not_found",
        message: `Room '${roomId}' not found.`,
      });
    }
    if (room.project_binding !== "project") {
      return yield* new RoomError({
        code: "invalid_request",
        message: "This room is not bound to a project yet. Bind it to a project before continuing.",
      });
    }
  });

  const boundProjectIdOfRoom = Effect.fn("RoomMemberService.boundProjectIdOfRoom")(function* (
    roomId: RoomId,
  ) {
    const roomRows = yield* sql<{ readonly project_binding: string }>`
        SELECT project_binding FROM rooms WHERE room_id = ${roomId} LIMIT 1
      `;
    if (roomRows[0]?.project_binding !== "project") return null;
    const folderRows = yield* sql<{ readonly project_id: string }>`
        SELECT project_id FROM room_folders
        WHERE room_id = ${roomId}
        ORDER BY sort_order ASC, project_id ASC
        LIMIT 1
      `;
    return folderRows[0] === undefined ? null : ProjectId.make(folderRows[0].project_id);
  }, Effect.mapError(mapSqlError));

  const projectWorkspaceRoot = Effect.fn("RoomMemberService.projectWorkspaceRoot")(function* (
    projectId: ProjectId,
  ) {
    const rows = yield* sql<{ readonly workspace_root: string }>`
        SELECT workspace_root FROM projection_projects
        WHERE project_id = ${projectId} AND deleted_at IS NULL
        LIMIT 1
      `.pipe(Effect.orElseSucceed(() => []));
    return rows[0]?.workspace_root;
  });

  const normalizeMemberModel = Effect.fn("RoomMemberService.normalizeMemberModel")(function* (
    roomId: RoomId,
    baseline: BotTemplateSpec,
    overrides: RoomMemberOverrides,
    previousEffective?: ModelSelection | undefined,
  ) {
    const effective =
      overrides.defaultModel?.mode === "override"
        ? overrides.defaultModel.value
        : baseline.defaultModel;
    if (previousEffective !== undefined && modelSelectionsEqual(previousEffective, effective)) {
      return { baseline, overrides, effective };
    }
    const context = yield* loadModelValidationContext(modelValidationDeps);
    const projectId = yield* boundProjectIdOfRoom(roomId).pipe(Effect.orElseSucceed(() => null));
    const workspaceRoot = projectId === null ? undefined : yield* projectWorkspaceRoot(projectId);
    const check = validateModelSelection(context, effective, {
      projectId,
      allowProjectEnabled: projectId === null,
      workspaceRoot,
    });
    if (!check.ok || check.normalizedSelection === null) {
      return yield* new RoomError({
        code: check.issue?.code ?? "invalid_request",
        message: check.issue?.message ?? "Invalid model selection.",
      });
    }
    const normalized = check.normalizedSelection;
    if (overrides.defaultModel?.mode === "override") {
      return {
        baseline,
        overrides: {
          ...overrides,
          defaultModel: { mode: "override" as const, value: normalized },
        },
        effective: normalized,
      };
    }
    return {
      baseline: { ...baseline, defaultModel: normalized },
      overrides,
      effective: normalized,
    };
  });

  const syncMemberModelThreads = Effect.fn("RoomMemberService.syncMemberModelThreads")(function* (
    roomId: RoomId,
    instanceId: RoomMemberInstanceId,
    modelUpdate: ModelUpdatePlan | null,
  ) {
    if (modelUpdate === null || modelSelectionsEqual(modelUpdate.previous, modelUpdate.next)) {
      return;
    }
    const threads = yield* resolveStopThreads;
    if (threads === undefined) return;
    const rows = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM room_instance_threads
        WHERE room_id = ${roomId}
          AND instance_id = ${instanceId}
          AND binding_status = 'active'
      `.pipe(Effect.orElseSucceed(() => []));
    const updates: Array<ThreadModelUpdate> = [];
    for (const row of rows) {
      if (row.thread_id.startsWith("pending:")) continue;
      const pendingUpdate = threadModelUpdate(
        ThreadId.make(row.thread_id),
        modelUpdate.previous,
        modelUpdate.next,
        { roomId, instanceId },
      );
      if (pendingUpdate !== null) updates.push(pendingUpdate);
    }
    yield* dispatchThreadModelSelectionUpdates({
      threads,
      updates,
      validation: modelValidationDeps,
    });
  });

  const assertMemberFolderAccessForRoom = Effect.fn(
    "RoomMemberService.assertMemberFolderAccessForRoom",
  )(function* (roomId: RoomId, folderAccess: MemberFolderAccess) {
    const boundProjectId = yield* boundProjectIdOfRoom(roomId);
    if (
      boundProjectId !== null &&
      !memberFolderAccessIncludesProject(folderAccess, boundProjectId)
    ) {
      return yield* new RoomError({
        code: "invalid_request",
        message:
          "A member of a project-bound room must keep the room's project in its folder access.",
      });
    }
  });

  const resolveStopThreads = Effect.gen(function* () {
    const maybeThreads = yield* Effect.serviceOption(
      ThreadManagementService.ThreadManagementService,
    );
    if (Option.isSome(maybeThreads)) return maybeThreads.value;
    if (Option.isSome(maybeOrchestrator)) {
      const orchestrator = maybeOrchestrator.value;
      return {
        getThreadRecords: (threadId: ThreadId, fields: ReadonlyArray<string>, filter?: unknown) =>
          orchestrator.getThreadRecords(threadId, fields as never, filter as never),
        dispatch: (command: unknown) => orchestrator.dispatch(command as never),
      } as unknown as ThreadManagementService.ThreadManagementService["Service"];
    }
    return undefined;
  });

  const readRoomRuntimeBounds = Effect.fn("RoomMemberService.readRoomRuntimeBounds")(function* (
    roomId: RoomId,
  ) {
    const rows = yield* sql<{
      readonly host_thread_id: string | null;
      readonly host_runtime_mode: string | null;
      readonly archived_at: string | null;
      readonly project_binding: string;
    }>`
      SELECT r.host_thread_id, pt.runtime_mode AS host_runtime_mode,
             r.archived_at, r.project_binding
      FROM rooms r
      LEFT JOIN orchestration_v2_projection_threads pt
        ON pt.thread_id = r.host_thread_id AND pt.deleted_at IS NULL
      WHERE r.room_id = ${roomId}
      LIMIT 1
    `.pipe(Effect.orElseSucceed(() => []));
    const row = rows[0];
    let hostThreadRuntimeMode: RuntimeMode | undefined;
    if (row?.host_thread_id !== null && row?.host_thread_id !== undefined) {
      const stopThreads = yield* resolveStopThreads;
      if (stopThreads !== undefined) {
        const records = yield* stopThreads
          .getThreadRecords(ThreadId.make(row.host_thread_id), [])
          .pipe(Effect.option);
        if (Option.isSome(records)) {
          const thread = (
            records.value as {
              readonly thread?: {
                readonly runtimeMode?: RuntimeMode;
                readonly deletedAt?: unknown;
              };
            }
          ).thread;
          if (
            (thread?.deletedAt === null || thread?.deletedAt === undefined) &&
            thread?.runtimeMode !== undefined
          ) {
            hostThreadRuntimeMode = thread.runtimeMode;
          }
        }
      }
    }
    if (hostThreadRuntimeMode === undefined) {
      hostThreadRuntimeMode = Option.getOrElse(
        decodeRuntimeMode(row?.host_runtime_mode ?? ""),
        () => "approval-required" as const,
      );
    }
    return {
      hostThreadRuntimeMode,
      orgCeiling: serverSettings.managedPolicy?.limits?.maxRuntimeMode,
      upwardAllowed:
        row !== undefined && row.archived_at === null && row.project_binding === "project",
    };
  });

  const captureMemberThreadFences = Effect.fn("RoomMemberService.captureMemberThreadFences")(
    function* (
      roomId: RoomId,
      epoch: number,
      routeGeneration: number,
      threadIds: ReadonlyArray<string>,
    ) {
      const stopThreads = yield* resolveStopThreads;
      const fences: Array<ThreadStopFence> = [];
      const seen = new Set<string>();
      for (const rawId of threadIds) {
        if (rawId.startsWith("pending:") || seen.has(rawId)) continue;
        seen.add(rawId);
        const threadId = ThreadId.make(rawId);
        const read =
          stopThreads === undefined
            ? { records: null, captureUnknown: true as const }
            : yield* stopThreads
                .getThreadRecords(threadId, ["runs", "providerThreads", "providerTurns"])
                .pipe(
                  Effect.map((records) => ({ records, captureUnknown: false as const })),
                  Effect.catchCause(() =>
                    Effect.succeed({ records: null, captureUnknown: true as const }),
                  ),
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
    },
  );

  const persistMemberStopFences = Effect.fn("RoomMemberService.persistMemberStopFences")(function* (
    fences: ReadonlyArray<ThreadStopFence>,
    nowIso: string,
    reason: string | undefined,
  ) {
    for (const fence of fences) {
      yield* persistThreadStopIntent(sql, fence, {
        stopDelegatedTasks: true,
        reason,
        nowIso,
      }).pipe(Effect.mapError((cause) => mapSqlError(cause as never)));
    }
  });

  const executeMemberStopFences = Effect.fn("RoomMemberService.executeMemberStopFences")(function* (
    roomId: RoomId,
    fences: ReadonlyArray<ThreadStopFence>,
    reason: string | undefined,
  ) {
    const stopThreads = yield* resolveStopThreads;
    const { providerSessions, mcpRegistry, gateway } = yield* resolveMcpServices;
    const confirmedThreads: Array<ThreadId> = [];
    const unconfirmed: Array<ThreadId> = [];
    for (const fence of fences) {
      const outcome =
        stopThreads === undefined
          ? Effect.succeed({ status: "unconfirmed" as const })
          : executeThreadStop({
              fence,
              effectId: roomStopEffectId(fence),
              threads: stopThreads,
              providerSessions,
              mcpRegistry,
              stopDelegatedTasks: true,
              reason,
              waitTimeoutMs: ROOM_STOP_WAIT_TIMEOUT_MS,
              gateway,
            }).pipe(Effect.catchCause(() => Effect.succeed({ status: "unconfirmed" as const })));
      const resolvedOutcome = yield* outcome;
      if (
        resolvedOutcome.status === "terminal" ||
        resolvedOutcome.status === "stopped" ||
        resolvedOutcome.status === "forced"
      ) {
        confirmedThreads.push(fence.threadId);
      } else {
        unconfirmed.push(fence.threadId);
      }
    }
    return {
      roomId,
      confirmedThreads,
      confirmedIsolatedSessions: [],
      unconfirmed,
    } satisfies RoomStopReceipt;
  });

  const revokeInstanceMcp = Effect.fn("RoomMemberService.revokeInstanceMcp")(function* (
    roomId: RoomId,
    instanceId: RoomMemberInstanceId,
  ) {
    const rows = yield* sql<{ readonly thread_id: string }>`
      SELECT thread_id FROM room_instance_threads
      WHERE room_id = ${roomId}
        AND instance_id = ${instanceId}
    `.pipe(Effect.orElseSucceed(() => []));
    const { providerSessions, mcpRegistry, gateway } = yield* resolveMcpServices;
    for (const row of rows) {
      if (row.thread_id.startsWith("pending:")) continue;
      yield* revokeThreadMcpAccess(ThreadId.make(row.thread_id), {
        ...(providerSessions === undefined ? {} : { providerSessions }),
        ...(mcpRegistry === undefined ? {} : { mcpRegistry }),
        ...(gateway === undefined ? {} : { gateway }),
      });
    }
  });

  const loadInstance = Effect.fn("RoomMemberService.loadInstance")(function* (
    roomId: RoomId,
    instanceId: RoomMemberInstanceId,
  ) {
    const rows = yield* sql<InstanceRow>`
        SELECT
          instance_id, room_id, template_id, pinned_version, status, display_name,
          baseline_json, overrides_json, folder_access_json, capabilities_json,
          current_thread_id, joined_at, removed_at, source_bot_id
        FROM room_member_instances
        WHERE room_id = ${roomId} AND instance_id = ${instanceId}
        LIMIT 1
      `.pipe(Effect.mapError(mapSqlError));
    const row = rows[0];
    if (row === undefined) {
      return yield* new RoomError({
        code: "not_found",
        message: `Room member instance '${instanceId}' not found in room '${roomId}'.`,
      });
    }
    const threads = yield* sql<InstanceThreadRow>`
        SELECT instance_id, project_id, thread_id, binding_kind, binding_status, created_at
        FROM room_instance_threads
        WHERE room_id = ${roomId} AND instance_id = ${instanceId}
        ORDER BY created_at ASC, project_id ASC
      `.pipe(Effect.mapError(mapSqlError));
    return yield* decodeInstanceRow(row, threads);
  });

  const readEffectiveAllowedFolders = Effect.fn("RoomMemberService.readEffectiveAllowedFolders")(
    function* (roomId: RoomId, folderAccess: MemberFolderAccess) {
      const folderRows = yield* sql<{
        readonly project_id: string;
        readonly access: string;
      }>`
        SELECT project_id, access
        FROM room_folders
        WHERE room_id = ${roomId}
        ORDER BY sort_order ASC, project_id ASC
      `;
      const roomMounts = folderRows.map((row) => ({
        projectId: ProjectId.make(row.project_id),
        access: row.access === "read-only" ? ("read-only" as const) : ("read-write" as const),
      }));
      const bindingRows = yield* sql<{ readonly project_binding: string }>`
        SELECT project_binding FROM rooms WHERE room_id = ${roomId} LIMIT 1
      `;
      const boundProjectId =
        bindingRows[0]?.project_binding === "project" ? (roomMounts[0]?.projectId ?? null) : null;
      const effectiveFolders =
        boundProjectId === null
          ? effectiveInstanceFolders(roomMounts, folderAccess)
          : effectiveInstanceFoldersForBoundProject(roomMounts, folderAccess, boundProjectId);
      return new Map<string, RoomFolderAccessMode>(
        effectiveFolders.map((entry) => [entry.projectId as string, entry.access]),
      );
    },
    Effect.mapError(mapSqlError),
  );

  const readLiveMemberPolicy = Effect.fn("RoomMemberService.readLiveMemberPolicy")(function* (
    roomId: RoomId,
    instanceId: RoomMemberInstanceId,
  ) {
    const instance = yield* loadInstance(roomId, instanceId);
    const roomCeilingRows = yield* sql<{
      readonly runtime_mode_ceiling: string;
      readonly archived_at: string | null;
    }>`
      SELECT runtime_mode_ceiling, archived_at FROM rooms WHERE room_id = ${roomId} LIMIT 1
    `.pipe(Effect.orElseSucceed(() => []));
    const roomCeiling = Option.getOrElse(
      decodeRuntimeMode(roomCeilingRows[0]?.runtime_mode_ceiling ?? ""),
      () => "approval-required" as const,
    );
    const archivedAt = roomCeilingRows[0]?.archived_at ?? null;
    const bounds = yield* readRoomRuntimeBounds(roomId);
    return {
      instance,
      effective: resolveEffectiveMemberConfig(
        instance.baseline,
        instance.overrides,
        memberThreadRuntimeCeiling(roomCeiling, bounds.hostThreadRuntimeMode, bounds.orgCeiling),
      ),
      allowedByProject: yield* readEffectiveAllowedFolders(roomId, instance.folderAccess),
      terminated: instance.status === "removed" || archivedAt !== null,
    };
  });

  const selectReplayStopFences = Effect.fn("RoomMemberService.selectReplayStopFences")(function* (
    roomId: RoomId,
    instanceId: RoomMemberInstanceId,
    fences: ReadonlyArray<ThreadStopFence>,
    persisted: {
      readonly baseCeiling: RuntimeMode;
      readonly allowedByProject: ReadonlyMap<string, RoomFolderAccessMode>;
    },
    live: {
      readonly effectiveCeiling: RuntimeMode;
      readonly allowedByProject: ReadonlyMap<string, RoomFolderAccessMode>;
    },
  ) {
    if (fences.length === 0) return [];
    const stopThreads = yield* resolveStopThreads;
    const rows = yield* sql<{
      readonly thread_id: string;
      readonly project_id: string;
      readonly binding_kind: string;
      readonly binding_status: string;
    }>`
      SELECT thread_id, project_id, binding_kind, binding_status
      FROM room_instance_threads
      WHERE room_id = ${roomId} AND instance_id = ${instanceId}
    `.pipe(Effect.orElseSucceed(() => []));
    const tombstonedRows = yield* sql<{ readonly thread_id: string }>`
      SELECT thread_id FROM room_deleted_tombstoned_threads
      WHERE thread_id IN ${sql.in(fences.map((fence) => String(fence.threadId)))}
    `.pipe(Effect.orElseSucceed(() => []));
    const tombstonedThreadIds = new Set(tombstonedRows.map((row) => row.thread_id));
    const rowsByThreadId = new Map(rows.map((row) => [row.thread_id, row]));
    const kept: Array<ThreadStopFence> = [];
    for (const fence of fences) {
      const row = rowsByThreadId.get(fence.threadId);
      if (
        row === undefined ||
        row.binding_status !== "active" ||
        tombstonedThreadIds.has(fence.threadId)
      ) {
        kept.push(fence);
        continue;
      }
      const targetFor = (
        allowedByProject: ReadonlyMap<string, RoomFolderAccessMode>,
        ceiling: RuntimeMode,
      ) =>
        row.binding_kind === "scratch" || allowedByProject.get(row.project_id) !== "read-write"
          ? "approval-required"
          : ceiling;
      const persistedTarget = targetFor(persisted.allowedByProject, persisted.baseCeiling);
      const liveTarget = targetFor(live.allowedByProject, live.effectiveCeiling);
      if (!isRuntimeModeAbove(liveTarget, persistedTarget)) {
        kept.push(fence);
        continue;
      }
      // Policy relaxed on the project/ceiling relevant to this fence's thread; skip only if it now fits.
      if (stopThreads === undefined) {
        kept.push(fence);
        continue;
      }
      const records = yield* stopThreads.getThreadRecords(fence.threadId, []).pipe(Effect.option);
      const mode = Option.isSome(records)
        ? (records.value as { readonly thread?: { readonly runtimeMode?: RuntimeMode } }).thread
            ?.runtimeMode
        : undefined;
      if (mode === undefined || isRuntimeModeAbove(mode, liveTarget)) {
        kept.push(fence);
      }
    }
    return kept;
  });

  const clampInstanceThreadsIfNeeded = Effect.fn("RoomMemberService.clampInstanceThreads")(
    function* (
      roomId: RoomId,
      instanceId: RoomMemberInstanceId,
      ceiling: RuntimeMode,
      allowedByProject?: ReadonlyMap<string, RoomFolderAccessMode>,
      previousCeiling: RuntimeMode = ceiling,
    ) {
      if (Option.isNone(maybeOrchestrator)) return;
      const orchestrator = maybeOrchestrator.value;
      const bounds = yield* readRoomRuntimeBounds(roomId);
      const boundedCeiling = memberThreadRuntimeCeiling(
        ceiling,
        bounds.hostThreadRuntimeMode,
        bounds.orgCeiling,
      );
      const boundedPreviousCeiling = memberThreadRuntimeCeiling(
        previousCeiling,
        bounds.hostThreadRuntimeMode,
        bounds.orgCeiling,
      );
      const activeThreads = yield* sql<{
        readonly thread_id: string;
        readonly project_id: string;
        readonly binding_kind: string;
      }>`
        SELECT rit.thread_id, rit.project_id, rit.binding_kind
        FROM room_instance_threads rit
        JOIN room_member_instances rmi
          ON rmi.room_id = rit.room_id AND rmi.instance_id = rit.instance_id
        WHERE rit.room_id = ${roomId}
          AND rit.instance_id = ${instanceId}
          AND rit.binding_status = 'active'
          AND rmi.status = 'active'
      `.pipe(Effect.mapError(mapSqlError));
      for (const row of activeThreads) {
        if (row.thread_id.startsWith("pending:")) continue;
        const threadId = ThreadId.make(row.thread_id);
        const records = yield* orchestrator.getThreadRecords(threadId, []).pipe(Effect.option);
        if (Option.isNone(records)) continue;
        const elevated = threadAllowsElevatedRuntimeMode(
          row.binding_kind,
          allowedByProject === undefined ? "read-write" : allowedByProject.get(row.project_id),
        );
        const target = threadRuntimeModeTransition({
          currentRuntimeMode: records.value.thread.runtimeMode,
          previousCeiling: boundedPreviousCeiling,
          nextCeiling: boundedCeiling,
          elevated,
          allowRaise: bounds.upwardAllowed,
        });
        if (target === null) continue;
        yield* orchestrator
          .dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make(
              `room-clamp:${instanceId}:${threadId}:${NodeCrypto.randomUUID()}`,
            ),
            threadId,
            runtimeMode: target,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Room member thread runtime mode clamp failed.", {
                instanceId,
                threadId,
                runtimeMode: target,
                cause,
              }).pipe(
                Effect.andThen(
                  threadModeRaise.refused({
                    threadId,
                    mode: records.value.thread.runtimeMode,
                    target,
                  }),
                ),
              ),
            ),
          );
      }
    },
  );

  const listInstances: RoomMemberServiceShape["listInstances"] = Effect.fn(
    "RoomMemberService.listInstances",
  )(function* (roomId, options) {
    yield* authorizeRoomAction("rooms.get").pipe(Effect.mapError(mapGuardError));
    const rows = options?.includeRemoved
      ? yield* sql<InstanceRow>`
          SELECT
            instance_id, room_id, template_id, pinned_version, status, display_name,
            baseline_json, overrides_json, folder_access_json, capabilities_json,
            current_thread_id, joined_at, removed_at, source_bot_id
          FROM room_member_instances
          WHERE room_id = ${roomId}
          ORDER BY joined_at ASC, instance_id ASC
        `.pipe(Effect.mapError(mapSqlError))
      : yield* sql<InstanceRow>`
          SELECT
            instance_id, room_id, template_id, pinned_version, status, display_name,
            baseline_json, overrides_json, folder_access_json, capabilities_json,
            current_thread_id, joined_at, removed_at, source_bot_id
          FROM room_member_instances
          WHERE room_id = ${roomId} AND status <> 'removed'
          ORDER BY joined_at ASC, instance_id ASC
        `.pipe(Effect.mapError(mapSqlError));

    const allThreads = yield* sql<InstanceThreadRow>`
      SELECT instance_id, project_id, thread_id, binding_kind, binding_status, created_at
      FROM room_instance_threads
      WHERE room_id = ${roomId}
      ORDER BY created_at ASC, project_id ASC
    `.pipe(Effect.mapError(mapSqlError));

    const byInstance = new Map<string, Array<InstanceThreadRow>>();
    for (const t of allThreads) {
      const list = byInstance.get(t.instance_id) ?? [];
      list.push(t);
      byInstance.set(t.instance_id, list);
    }

    return yield* Effect.forEach(rows, (row) =>
      decodeInstanceRow(row, byInstance.get(row.instance_id) ?? []),
    );
  });

  const getInstance: RoomMemberServiceShape["getInstance"] = Effect.fn(
    "RoomMemberService.getInstance",
  )(function* (roomId, instanceId) {
    yield* authorizeRoomAction("rooms.get").pipe(Effect.mapError(mapGuardError));
    return yield* loadInstance(roomId, instanceId);
  });

  const instantiate: RoomMemberServiceShape["instantiate"] = Effect.fn(
    "RoomMemberService.instantiate",
  )(function* (input) {
    yield* authorizeRoomAction("rooms.instantiateMember").pipe(Effect.mapError(mapGuardError));
    return yield* writeLock.withRoomWrite(
      input.roomId,
      Effect.gen(function* () {
        let stopFences: Array<ThreadStopFence> = [];
        const {
          value: instance,
          replayed,
          postCommit: persistedPostCommit,
        } = yield* sql
          .withTransaction(
            executeWithRoomReceiptDetailed({
              sql,
              commandId: input.commandId,
              scopeId: input.roomId,
              action: "rooms.instantiateMember",
              requestPayload: {
                roomId: input.roomId,
                templateId: input.templateId,
                version: input.version ?? null,
                displayName: input.displayName ?? null,
                folderAccess: input.folderAccess ?? null,
                capabilities: input.capabilities ?? null,
                overrides: input.overrides ?? null,
                copySeedNotes: input.copySeedNotes ?? false,
              },
              postCommit: () => ({ stopFences }),
              run: Effect.gen(function* () {
                yield* requireActiveRoom(input.roomId);
                yield* requireProjectBoundRoom(input.roomId);

                const templateRows = yield* sql<{
                  readonly template_id: string;
                  readonly name: string;
                  readonly status: string;
                  readonly head_version: number;
                }>`
                SELECT template_id, name, status, head_version
                FROM bot_templates
                WHERE template_id = ${input.templateId}
                  AND CASE WHEN json_valid(source_json) THEN json_extract(source_json, '$.kind') END IS NOT 'bot_snapshot'
                LIMIT 1
              `.pipe(Effect.mapError(mapSqlError));
                const template = templateRows[0];
                if (template === undefined) {
                  return yield* new RoomError({
                    code: "not_found",
                    message: `Bot template '${input.templateId}' not found.`,
                  });
                }
                if (template.status !== "active") {
                  return yield* new RoomError({
                    code: "conflict",
                    message: `Bot template '${input.templateId}' is deleted and cannot be instantiated.`,
                  });
                }

                const targetVersion = input.version ?? template.head_version;
                const versionRows = yield* sql<{ readonly spec_json: string }>`
                SELECT spec_json
                FROM bot_template_versions
                WHERE template_id = ${input.templateId} AND version = ${targetVersion}
                LIMIT 1
              `.pipe(Effect.mapError(mapSqlError));
                const versionRow = versionRows[0];
                if (versionRow === undefined) {
                  return yield* new RoomError({
                    code: "not_found",
                    message: `Bot template '${input.templateId}' version ${targetVersion} not found.`,
                  });
                }
                const parsedSpec = decodeUnknownJson(versionRow.spec_json).pipe(
                  Option.flatMap(decodeSpec),
                );
                if (Option.isNone(parsedSpec)) {
                  return yield* new RoomError({
                    code: "internal",
                    message: `Bot template '${input.templateId}' v${targetVersion} spec is invalid.`,
                  });
                }

                const baseDisplayName = (input.displayName ?? template.name).trim();
                if (baseDisplayName.length === 0 || baseDisplayName.toLowerCase() === "everyone") {
                  return yield* new RoomError({
                    code: "invalid_request",
                    message: `Invalid member displayName '${baseDisplayName}'.`,
                  });
                }
                const existingActive = yield* sql<{ readonly display_name: string }>`
                SELECT display_name
                FROM room_member_instances
                WHERE room_id = ${input.roomId} AND status <> 'removed'
              `.pipe(Effect.mapError(mapSqlError));
                const takenNames = new Set(existingActive.map((r) => r.display_name.toLowerCase()));
                let resolvedDisplayName = baseDisplayName;
                if (takenNames.has(resolvedDisplayName.toLowerCase())) {
                  if (input.displayName !== undefined) {
                    return yield* new RoomError({
                      code: "conflict",
                      message: `An active member named '${baseDisplayName}' already exists in room '${input.roomId}'.`,
                    });
                  }
                  let suffix = 2;
                  while (takenNames.has(`${baseDisplayName} ${suffix}`.toLowerCase())) {
                    suffix += 1;
                  }
                  resolvedDisplayName = `${baseDisplayName} ${suffix}`;
                }

                const now = yield* nowIso;
                const instanceId = RoomMemberInstanceId.make(`rmi:${NodeCrypto.randomUUID()}`);
                const folderAccess: MemberFolderAccess = input.folderAccess ?? {
                  kind: "all_mounted",
                };
                yield* assertMemberFolderAccessForRoom(input.roomId, folderAccess);
                const capabilities = input.capabilities ?? DEFAULT_MEMBER_CAPABILITIES;
                const normalized = yield* normalizeMemberModel(
                  input.roomId,
                  parsedSpec.value,
                  input.overrides ?? {},
                );
                const overrides = normalized.overrides;
                const baselineJson =
                  normalized.baseline === parsedSpec.value
                    ? versionRow.spec_json
                    : encodeUnknownJson(normalized.baseline);

                yield* sql`
                INSERT INTO room_member_instances (
                  instance_id, room_id, legacy_member_id, template_id, pinned_version, status,
                  display_name, baseline_json, overrides_json, folder_access_json, capabilities_json,
                  current_thread_id, heartbeat_json, joined_at, removed_at, removed_at_sequence,
                  created_at, updated_at
                )
                VALUES (
                  ${instanceId}, ${input.roomId}, NULL, ${input.templateId}, ${targetVersion}, 'active',
                  ${resolvedDisplayName}, ${baselineJson}, ${encodeUnknownJson(overrides)},
                  ${encodeUnknownJson(folderAccess)}, ${encodeUnknownJson(capabilities)},
                  NULL, NULL, ${now}, NULL, NULL, ${now}, ${now}
                )
              `.pipe(Effect.mapError(mapSqlError));

                if (input.copySeedNotes === true && parsedSpec.value.seedNotes.length > 0) {
                  for (const rawNote of parsedSpec.value.seedNotes) {
                    const trimmed = rawNote.trim();
                    if (trimmed.length === 0) continue;
                    const noteId = `note:${NodeCrypto.randomUUID()}`;
                    yield* sql`
                    INSERT OR IGNORE INTO room_instance_notes (
                      note_id, room_id, instance_id, text, source, created_at
                    )
                    VALUES (${noteId}, ${input.roomId}, ${instanceId}, ${trimmed}, 'seed', ${now})
                  `.pipe(Effect.mapError(mapSqlError));
                  }
                }

                yield* sql`
                UPDATE rooms
                SET
                  orchestration_json = CASE
                    WHEN json_valid(orchestration_json)
                      AND json_extract(orchestration_json, '$.mode') = 'group_engine'
                      AND json_extract(orchestration_json, '$.engineMode') = 'moderated'
                      AND json_extract(orchestration_json, '$.moderatorInstanceId') IS NULL
                    THEN json_set(orchestration_json, '$.moderatorInstanceId', ${instanceId})
                    ELSE orchestration_json
                  END,
                  route_generation = route_generation + 1,
                  updated_at = ${now}
                WHERE room_id = ${input.roomId}
              `.pipe(Effect.mapError(mapSqlError));

                const roomDispatchRows = yield* collectAndTombstoneRoomDispatchThreads(sql, {
                  roomId: input.roomId,
                  nowIso: now,
                }).pipe(Effect.mapError(mapSqlError));
                if (roomDispatchRows.length > 0) {
                  const roomStateRows = yield* sql<{
                    readonly epoch: number;
                    readonly route_generation: number;
                  }>`
                  SELECT epoch, route_generation FROM rooms
                  WHERE room_id = ${input.roomId}
                  LIMIT 1
                `.pipe(Effect.mapError(mapSqlError));
                  stopFences = yield* captureMemberThreadFences(
                    input.roomId,
                    roomStateRows[0]?.epoch ?? 0,
                    roomStateRows[0]?.route_generation ?? 0,
                    roomDispatchRows.map((row) => row.thread_id),
                  );
                  yield* persistMemberStopFences(stopFences, now, "Room member instantiated");
                }

                return yield* loadInstance(input.roomId, instanceId);
              }),
            }),
          )
          .pipe(Effect.mapError((e) => (isRoomError(e) ? e : mapSqlError(e))));
        const fencesToExecute = replayed
          ? decodePersistedStopFences(persistedPostCommit)
          : stopFences;
        if (fencesToExecute.length > 0) {
          yield* executeMemberStopFences(input.roomId, fencesToExecute, "Room member instantiated");
        }
        return instance;
      }),
    );
  });

  const addBotMember: RoomMemberServiceShape["addBotMember"] = Effect.fn(
    "RoomMemberService.addBotMember",
  )(function* (input) {
    yield* authorizeRoomAction("rooms.addBotMember").pipe(Effect.mapError(mapGuardError));
    return yield* writeLock.withRoomWrite(
      input.roomId,
      Effect.gen(function* () {
        let stopFences: Array<ThreadStopFence> = [];
        const {
          value: instance,
          replayed,
          postCommit: persistedPostCommit,
        } = yield* sql
          .withTransaction(
            executeWithRoomReceiptDetailed({
              sql,
              commandId: input.commandId,
              scopeId: input.roomId,
              action: "rooms.addBotMember",
              requestPayload: {
                roomId: input.roomId,
                botId: input.botId,
                displayName: input.displayName ?? null,
                folderAccess: input.folderAccess ?? null,
                capabilities: input.capabilities ?? null,
                overrides: input.overrides ?? null,
                modelSelection: input.modelSelection ?? null,
              },
              postCommit: () => ({ stopFences }),
              run: Effect.gen(function* () {
                yield* requireActiveRoom(input.roomId);
                yield* requireProjectBoundRoom(input.roomId);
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
                WHERE bot_id = ${input.botId}
                LIMIT 1
              `.pipe(Effect.mapError(mapSqlError));
                const bot = botRows[0];
                if (bot === undefined) {
                  return yield* new RoomError({
                    code: "not_found",
                    message: `Bot '${input.botId}' was not found.`,
                  });
                }
                if (bot.status !== "active") {
                  return yield* new RoomError({
                    code: "conflict",
                    message: `Bot '${input.botId}' is deleted and cannot join a room.`,
                  });
                }
                const duplicate = yield* sql<{ readonly instance_id: string }>`
                SELECT instance_id FROM room_member_instances
                WHERE room_id = ${input.roomId} AND source_bot_id = ${input.botId}
                  AND status <> 'removed'
                LIMIT 1
              `.pipe(Effect.mapError(mapSqlError));
                if (duplicate.length > 0) {
                  return yield* new RoomError({
                    code: "conflict",
                    message: `Bot '${input.botId}' is already in room '${input.roomId}'.`,
                  });
                }
                const customName = input.displayName !== undefined;
                const baseDisplayName = (input.displayName ?? bot.name).trim();
                if (baseDisplayName.length === 0 || baseDisplayName.toLowerCase() === "everyone") {
                  return yield* new RoomError({
                    code: "invalid_request",
                    message: `Invalid member displayName '${baseDisplayName}'.`,
                  });
                }
                const activeNames = yield* sql<{ readonly display_name: string }>`
                SELECT display_name FROM room_member_instances
                WHERE room_id = ${input.roomId} AND status <> 'removed'
              `.pipe(Effect.mapError(mapSqlError));
                const taken = new Set(activeNames.map((row) => row.display_name.toLowerCase()));
                let displayName = baseDisplayName;
                if (taken.has(displayName.toLowerCase())) {
                  if (input.displayName !== undefined) {
                    return yield* new RoomError({
                      code: "conflict",
                      message: `An active member named '${baseDisplayName}' already exists in room '${input.roomId}'.`,
                    });
                  }
                  let suffix = 2;
                  while (taken.has(`${baseDisplayName} ${suffix}`.toLowerCase())) suffix += 1;
                  displayName = `${baseDisplayName} ${suffix}`;
                }
                const baselineSpec = decodeUnknownJson(bot.baseline_json).pipe(
                  Option.flatMap(decodeSpec),
                );
                if (Option.isNone(baselineSpec)) {
                  return yield* new RoomError({
                    code: "internal",
                    message: `Bot '${input.botId}' baseline_json is invalid.`,
                  });
                }
                const parsedOverrides = Option.getOrElse(
                  decodeUnknownJson(bot.overrides_json).pipe(Option.flatMap(decodeOverrides)),
                  () => ({}) as RoomMemberOverrides,
                );
                if (
                  input.modelSelection !== undefined &&
                  input.overrides?.defaultModel !== undefined
                ) {
                  return yield* new RoomError({
                    code: "invalid_request",
                    message:
                      "Provide either modelSelection or overrides.defaultModel for a Bot member, not both.",
                  });
                }
                const requestedOverrides: RoomMemberOverrides = {
                  ...input.overrides,
                  ...(input.modelSelection === undefined
                    ? {}
                    : {
                        defaultModel: {
                          mode: "override" as const,
                          value: input.modelSelection,
                        },
                      }),
                };
                const normalized = yield* normalizeMemberModel(
                  input.roomId,
                  applyMemberOverridesToBaseline(baselineSpec.value, parsedOverrides),
                  requestedOverrides,
                );
                const baselineJson = encodeUnknownJson(normalized.baseline);
                const overridesJson = encodeUnknownJson(normalized.overrides);
                const now = yield* nowIso;
                const instanceId = RoomMemberInstanceId.make(`rmi:${NodeCrypto.randomUUID()}`);
                const folderAccess = input.folderAccess ?? { kind: "all_mounted" };
                yield* assertMemberFolderAccessForRoom(input.roomId, folderAccess);
                const capabilities = input.capabilities ?? DEFAULT_MEMBER_CAPABILITIES;
                yield* sql`
                INSERT INTO room_member_instances (
                  instance_id, room_id, legacy_member_id, template_id, pinned_version, status,
                  display_name, display_name_source, baseline_json, overrides_json,
                  folder_access_json, capabilities_json, current_thread_id, heartbeat_json,
                  joined_at, removed_at, removed_at_sequence, created_at, updated_at, source_bot_id
                ) VALUES (
                  ${instanceId}, ${input.roomId}, NULL, ${bot.template_id}, ${Number(bot.pinned_version)},
                  'active', ${displayName}, ${customName ? "custom" : "bot"}, ${baselineJson}, ${overridesJson},
                  ${encodeUnknownJson(folderAccess)}, ${encodeUnknownJson(capabilities)}, NULL, NULL,
                  ${now}, NULL, NULL, ${now}, ${now}, ${input.botId}
                )
              `.pipe(Effect.mapError(mapSqlError));
                yield* sql`
                UPDATE rooms
                SET
                  orchestration_json = CASE
                    WHEN json_valid(orchestration_json)
                      AND json_extract(orchestration_json, '$.mode') = 'group_engine'
                      AND json_extract(orchestration_json, '$.engineMode') = 'moderated'
                      AND json_extract(orchestration_json, '$.moderatorInstanceId') IS NULL
                    THEN json_set(orchestration_json, '$.moderatorInstanceId', ${instanceId})
                    ELSE orchestration_json
                  END,
                  route_generation = route_generation + 1,
                  updated_at = ${now}
                WHERE room_id = ${input.roomId}
              `.pipe(Effect.mapError(mapSqlError));
                const roomDispatchRows = yield* collectAndTombstoneRoomDispatchThreads(sql, {
                  roomId: input.roomId,
                  nowIso: now,
                }).pipe(Effect.mapError(mapSqlError));
                if (roomDispatchRows.length > 0) {
                  const roomStateRows = yield* sql<{
                    readonly epoch: number;
                    readonly route_generation: number;
                  }>`
                  SELECT epoch, route_generation FROM rooms
                  WHERE room_id = ${input.roomId}
                  LIMIT 1
                `.pipe(Effect.mapError(mapSqlError));
                  stopFences = yield* captureMemberThreadFences(
                    input.roomId,
                    roomStateRows[0]?.epoch ?? 0,
                    roomStateRows[0]?.route_generation ?? 0,
                    roomDispatchRows.map((row) => row.thread_id),
                  );
                  yield* persistMemberStopFences(stopFences, now, "Bot member added");
                }
                return yield* loadInstance(input.roomId, instanceId);
              }),
            }),
          )
          .pipe(Effect.mapError((e) => (isRoomError(e) ? e : mapSqlError(e))));
        const fencesToExecute = replayed
          ? decodePersistedStopFences(persistedPostCommit)
          : stopFences;
        if (fencesToExecute.length > 0) {
          yield* executeMemberStopFences(input.roomId, fencesToExecute, "Bot member added");
        }
        return instance;
      }),
    );
  });

  const updateInstance: RoomMemberServiceShape["updateInstance"] = Effect.fn(
    "RoomMemberService.updateInstance",
  )(function* (input) {
    yield* authorizeRoomAction("rooms.updateMemberInstance").pipe(Effect.mapError(mapGuardError));
    return yield* writeLock.withRoomWrite(
      input.roomId,
      Effect.gen(function* () {
        const postCommit: {
          clampSpec: {
            readonly baseCeiling: RuntimeMode;
            readonly previousBaseCeiling: RuntimeMode;
            readonly allowedByProject: ReadonlyMap<string, RoomFolderAccessMode>;
          } | null;
          stopFences: Array<ThreadStopFence>;
          stopIsolatedSessions: boolean;
          cancelledRoundIds: Array<string>;
          routeGeneration: number | null;
          modelUpdate: ModelUpdatePlan | null;
        } = {
          clampSpec: null,
          stopFences: [],
          stopIsolatedSessions: false,
          cancelledRoundIds: [],
          routeGeneration: null,
          modelUpdate: null,
        };
        const {
          value: instance,
          replayed,
          postCommit: persistedPostCommit,
        } = yield* sql
          .withTransaction(
            executeWithRoomReceiptDetailed({
              sql,
              commandId: input.commandId,
              scopeId: input.roomId,
              action: "rooms.updateMemberInstance",
              requestPayload: {
                roomId: input.roomId,
                instanceId: input.instanceId,
                displayName: input.displayName ?? null,
                folderAccess: input.folderAccess ?? null,
                capabilities: input.capabilities ?? null,
                overrides: input.overrides ?? null,
              },
              postCommit: () => ({
                stopFences: postCommit.stopFences,
                clampSpec: encodePersistedClampSpec(postCommit.clampSpec),
                stopIsolatedSessions: postCommit.stopIsolatedSessions,
                cancelledRoundIds: postCommit.cancelledRoundIds,
                routeGeneration: postCommit.routeGeneration,
                modelUpdate: postCommit.modelUpdate,
              }),
              run: Effect.gen(function* () {
                const { roomCeiling } = yield* requireActiveRoom(input.roomId);
                yield* requireProjectBoundRoom(input.roomId);
                const bounds = yield* readRoomRuntimeBounds(input.roomId);
                const effectiveRoomCeiling = memberThreadRuntimeCeiling(
                  roomCeiling,
                  bounds.hostThreadRuntimeMode,
                  bounds.orgCeiling,
                );
                const current = yield* loadInstance(input.roomId, input.instanceId);
                if (current.status === "removed") {
                  return yield* new RoomError({
                    code: "conflict",
                    message: `Member instance '${input.instanceId}' has been removed.`,
                  });
                }

                const nextDisplayName = (input.displayName ?? current.displayName).trim();
                if (nextDisplayName.length === 0 || nextDisplayName.toLowerCase() === "everyone") {
                  return yield* new RoomError({
                    code: "invalid_request",
                    message: `Invalid displayName '${nextDisplayName}'.`,
                  });
                }
                if (nextDisplayName.toLowerCase() !== current.displayName.toLowerCase()) {
                  const dup = yield* sql<{ readonly instance_id: string }>`
                    SELECT instance_id
                    FROM room_member_instances
                    WHERE room_id = ${input.roomId}
                      AND status <> 'removed'
                      AND instance_id <> ${input.instanceId}
                      AND lower(display_name) = ${nextDisplayName.toLowerCase()}
                    LIMIT 1
                  `.pipe(Effect.mapError(mapSqlError));
                  if (dup.length > 0) {
                    return yield* new RoomError({
                      code: "conflict",
                      message: `An active member named '${nextDisplayName}' already exists in room '${input.roomId}'.`,
                    });
                  }
                }

                const previousEffective = resolveEffectiveMemberConfig(
                  current.baseline,
                  current.overrides,
                  effectiveRoomCeiling,
                ).defaultModel;
                const normalized = yield* normalizeMemberModel(
                  input.roomId,
                  current.baseline,
                  input.overrides ?? current.overrides,
                  previousEffective,
                );
                const nextBaseline = normalized.baseline;
                const nextOverrides = normalized.overrides;
                const nextFolderAccess = input.folderAccess ?? current.folderAccess;
                if (input.folderAccess !== undefined) {
                  yield* assertMemberFolderAccessForRoom(input.roomId, input.folderAccess);
                }
                const nextCapabilities = input.capabilities ?? current.capabilities;
                const now = yield* nowIso;
                postCommit.modelUpdate = modelSelectionsEqual(
                  previousEffective,
                  normalized.effective,
                )
                  ? null
                  : { previous: previousEffective, next: normalized.effective };

                const structuralChanged =
                  input.overrides !== undefined ||
                  input.folderAccess !== undefined ||
                  input.capabilities !== undefined;
                const metadataChanged =
                  input.displayName !== undefined && nextDisplayName !== current.displayName;

                yield* sql`
                  UPDATE room_member_instances
                  SET
                    display_name = ${nextDisplayName},
                    display_name_source = COALESCE(${metadataChanged ? "custom" : null}, display_name_source),
                    baseline_json = COALESCE(${
                      nextBaseline === current.baseline ? null : encodeUnknownJson(nextBaseline)
                    }, baseline_json),
                    overrides_json = ${encodeUnknownJson(nextOverrides)},
                    folder_access_json = ${encodeUnknownJson(nextFolderAccess)},
                    capabilities_json = ${encodeUnknownJson(nextCapabilities)},
                    updated_at = ${now}
                  WHERE room_id = ${input.roomId} AND instance_id = ${input.instanceId}
                `.pipe(Effect.mapError(mapSqlError));

                if (structuralChanged) {
                  const allowedByProject = yield* readEffectiveAllowedFolders(
                    input.roomId,
                    nextFolderAccess,
                  );
                  const forceStopProjectIds = new Set<string>();
                  const narrowedThreadIds = new Set<string>();
                  if (input.folderAccess !== undefined) {
                    const previousAllowedByProject = yield* readEffectiveAllowedFolders(
                      input.roomId,
                      current.folderAccess,
                    );
                    let folderAccessNarrowed = false;
                    for (const [prevProjectId, prevAccess] of previousAllowedByProject) {
                      const nextAccess = allowedByProject.get(prevProjectId);
                      if (
                        nextAccess === undefined ||
                        (prevAccess === "read-write" && nextAccess === "read-only")
                      ) {
                        folderAccessNarrowed = true;
                        break;
                      }
                    }
                    if (folderAccessNarrowed) {
                      const cancelledRounds = yield* cancelRoomRoundsInTransaction(sql, {
                        roomId: input.roomId,
                        stopReason: "member_folder_access_narrowed",
                        nowIso: now,
                        onlyInvolvingInstanceId: input.instanceId,
                      }).pipe(Effect.mapError(mapSqlError));
                      if (cancelledRounds.cancelledRoundIds.length > 0) {
                        postCommit.stopIsolatedSessions = true;
                        postCommit.cancelledRoundIds.push(...cancelledRounds.cancelledRoundIds);
                      }
                      for (const tid of cancelledRounds.affectedThreadIds) {
                        if (!tid.startsWith("pending:")) narrowedThreadIds.add(tid);
                      }
                    }
                    for (const [projectId, nextAccess] of allowedByProject) {
                      if (
                        nextAccess === "read-only" &&
                        previousAllowedByProject.get(projectId) === "read-write"
                      ) {
                        forceStopProjectIds.add(projectId);
                      }
                    }
                    const activeMounted = yield* sql<{
                      readonly project_id: string;
                      readonly thread_id: string;
                    }>`
                      SELECT project_id, thread_id
                      FROM room_instance_threads
                      WHERE room_id = ${input.roomId}
                        AND instance_id = ${input.instanceId}
                        AND binding_kind = 'mounted'
                        AND binding_status = 'active'
                    `.pipe(Effect.mapError(mapSqlError));
                    const detachedIds = activeMounted
                      .filter((row) => !allowedByProject.has(row.project_id))
                      .map((row) => row.thread_id);
                    for (const detachedId of detachedIds) narrowedThreadIds.add(detachedId);
                    if (detachedIds.length > 0) {
                      yield* sql`
                        UPDATE room_instance_threads
                        SET binding_status = 'detached'
                        WHERE room_id = ${input.roomId}
                          AND instance_id = ${input.instanceId}
                          AND thread_id IN ${sql.in(detachedIds)}
                      `.pipe(Effect.mapError(mapSqlError));
                      for (const detachedThreadId of detachedIds) {
                        if (detachedThreadId.startsWith("pending:")) continue;
                        yield* sql`
                          INSERT OR IGNORE INTO room_deleted_tombstoned_threads (
                            thread_id, room_id, instance_id, deleted_at
                          ) VALUES (${detachedThreadId}, ${input.roomId}, ${input.instanceId}, ${now})
                        `.pipe(Effect.mapError(mapSqlError));
                      }
                      yield* sql`
                        DELETE FROM room_timeline_run_owners
                        WHERE room_id = ${input.roomId}
                          AND thread_id IN ${sql.in(detachedIds)}
                      `.pipe(Effect.mapError(mapSqlError));
                      yield* sql`
                        DELETE FROM room_member_pending_model_sync
                        WHERE thread_id IN ${sql.in(detachedIds)}
                      `.pipe(Effect.mapError(mapSqlError));
                      yield* sql`
                        DELETE FROM room_member_pending_mode_raise
                        WHERE thread_id IN ${sql.in(detachedIds)}
                      `.pipe(Effect.mapError(mapSqlError));
                      if (
                        current.currentThreadId !== null &&
                        detachedIds.includes(current.currentThreadId)
                      ) {
                        const remaining = yield* sql<{ readonly thread_id: string }>`
                          SELECT thread_id
                          FROM room_instance_threads
                          WHERE room_id = ${input.roomId}
                            AND instance_id = ${input.instanceId}
                            AND binding_status = 'active'
                          ORDER BY created_at ASC, project_id ASC
                          LIMIT 1
                        `.pipe(Effect.mapError(mapSqlError));
                        yield* sql`
                          UPDATE room_member_instances
                          SET current_thread_id = ${remaining[0]?.thread_id ?? null}, updated_at = ${now}
                          WHERE room_id = ${input.roomId} AND instance_id = ${input.instanceId}
                        `.pipe(Effect.mapError(mapSqlError));
                      }
                    }
                    const activeDispatchRows = yield* sql<{
                      readonly thread_id: string;
                      readonly project_id: string;
                    }>`
                      SELECT thread_id, project_id FROM room_dispatch_attempts
                      WHERE room_id = ${input.roomId}
                        AND instance_id = ${input.instanceId}
                        AND thread_id IS NOT NULL
                        AND live = 1
                    `.pipe(Effect.orElseSucceed(() => []));
                    for (const row of activeDispatchRows) {
                      if (!allowedByProject.has(row.project_id)) {
                        narrowedThreadIds.add(row.thread_id);
                        yield* sql`
                          INSERT OR IGNORE INTO room_deleted_tombstoned_threads (
                            thread_id, room_id, instance_id, deleted_at
                          ) VALUES (${row.thread_id}, ${input.roomId}, ${input.instanceId}, ${now})
                        `.pipe(Effect.mapError(mapSqlError));
                        yield* sql`
                          DELETE FROM room_timeline_run_owners
                          WHERE room_id = ${input.roomId} AND thread_id = ${row.thread_id}
                        `.pipe(Effect.orElseSucceed(() => undefined));
                      } else if (forceStopProjectIds.has(row.project_id)) {
                        narrowedThreadIds.add(row.thread_id);
                      }
                    }
                  }
                  if (forceStopProjectIds.size > 0) {
                    const forceStoppedRows = yield* sql<{ readonly thread_id: string }>`
                      SELECT thread_id FROM room_instance_threads
                      WHERE room_id = ${input.roomId}
                        AND instance_id = ${input.instanceId}
                        AND binding_status = 'active'
                        AND project_id IN ${sql.in([...forceStopProjectIds])}
                    `.pipe(Effect.orElseSucceed(() => []));
                    for (const row of forceStoppedRows) narrowedThreadIds.add(row.thread_id);
                  }

                  yield* sql`
                    UPDATE rooms
                    SET
                      route_generation = route_generation + 1,
                      metadata_version = metadata_version + ${metadataChanged ? 1 : 0},
                      updated_at = ${now}
                    WHERE room_id = ${input.roomId}
                  `.pipe(Effect.mapError(mapSqlError));

                  const roomStateRows = yield* sql<{
                    readonly epoch: number;
                    readonly route_generation: number;
                  }>`
                    SELECT epoch, route_generation FROM rooms
                    WHERE room_id = ${input.roomId}
                    LIMIT 1
                  `.pipe(Effect.mapError(mapSqlError));
                  postCommit.routeGeneration = roomStateRows[0]?.route_generation ?? null;
                  const roomDispatchRows = yield* collectAndTombstoneRoomDispatchThreads(sql, {
                    roomId: input.roomId,
                    nowIso: now,
                  }).pipe(Effect.mapError(mapSqlError));
                  for (const row of roomDispatchRows) narrowedThreadIds.add(row.thread_id);

                  const effective = resolveEffectiveMemberConfig(
                    current.baseline,
                    nextOverrides,
                    effectiveRoomCeiling,
                  );
                  const previousEffective = resolveEffectiveMemberConfig(
                    current.baseline,
                    current.overrides,
                    effectiveRoomCeiling,
                  );
                  if (
                    isRuntimeModeAbove(
                      previousEffective.effectiveRuntimeModeLimit,
                      effective.effectiveRuntimeModeLimit,
                    )
                  ) {
                    const stopThreads = yield* resolveStopThreads;
                    const activeRows = yield* sql<{
                      readonly thread_id: string;
                      readonly project_id: string;
                      readonly binding_kind: string;
                    }>`
                      SELECT thread_id, project_id, binding_kind
                      FROM room_instance_threads
                      WHERE room_id = ${input.roomId}
                        AND instance_id = ${input.instanceId}
                        AND binding_status IN ('active', 'detached')
                    `.pipe(Effect.orElseSucceed(() => []));
                    for (const row of activeRows) {
                      if (row.thread_id.startsWith("pending:")) continue;
                      const targetCeiling: RuntimeMode =
                        row.binding_kind === "scratch" ||
                        allowedByProject.get(row.project_id) !== "read-write"
                          ? "approval-required"
                          : effective.effectiveRuntimeModeLimit;
                      const records =
                        stopThreads === undefined
                          ? null
                          : yield* stopThreads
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
                        isRuntimeModeAbove(mode, targetCeiling)
                      ) {
                        narrowedThreadIds.add(row.thread_id);
                      }
                    }
                    const dispatchRows = yield* sql<{ readonly thread_id: string }>`
                      SELECT thread_id FROM room_dispatch_attempts
                      WHERE room_id = ${input.roomId}
                        AND instance_id = ${input.instanceId}
                        AND thread_id IS NOT NULL
                        AND live = 1
                    `.pipe(Effect.orElseSucceed(() => []));
                    for (const row of dispatchRows) narrowedThreadIds.add(row.thread_id);
                  }
                  if (narrowedThreadIds.size > 0) {
                    const fences = yield* captureMemberThreadFences(
                      input.roomId,
                      roomStateRows[0]?.epoch ?? 0,
                      roomStateRows[0]?.route_generation ?? 0,
                      [...narrowedThreadIds],
                    );
                    yield* persistMemberStopFences(fences, now, "Room folder downgraded");
                    postCommit.stopFences.push(...fences);
                  }
                  postCommit.clampSpec = {
                    baseCeiling: effective.effectiveRuntimeModeLimit,
                    previousBaseCeiling: previousEffective.effectiveRuntimeModeLimit,
                    allowedByProject,
                  };
                } else if (metadataChanged) {
                  yield* sql`
                    UPDATE rooms
                    SET metadata_version = metadata_version + 1, updated_at = ${now}
                    WHERE room_id = ${input.roomId}
                  `.pipe(Effect.mapError(mapSqlError));
                }

                return yield* loadInstance(input.roomId, input.instanceId);
              }),
            }),
          )
          .pipe(Effect.mapError((e) => (isRoomError(e) ? e : mapSqlError(e))));

        const fencesToExecute = replayed
          ? decodePersistedStopFences(persistedPostCommit)
          : postCommit.stopFences;
        const persistedClampSpec = replayed
          ? decodePersistedClampSpec(persistedPostCommit)
          : postCommit.clampSpec;
        const shouldStopIsolatedSessions = replayed
          ? yield* shouldReplayStopIsolatedSessions(sql, input.roomId, persistedPostCommit)
          : postCommit.stopIsolatedSessions;
        let currentInstance = instance;
        let effectiveNow: ReturnType<typeof resolveEffectiveMemberConfig>;
        if (replayed) {
          const live = yield* readLiveMemberPolicy(input.roomId, input.instanceId);
          currentInstance = live.instance;
          effectiveNow = live.effective;
          const livePolicy = {
            effectiveCeiling: live.effective.effectiveRuntimeModeLimit,
            allowedByProject: live.allowedByProject,
          };
          const fencesToKeep =
            persistedClampSpec === null || live.terminated
              ? fencesToExecute
              : yield* selectReplayStopFences(
                  input.roomId,
                  input.instanceId,
                  fencesToExecute,
                  persistedClampSpec,
                  livePolicy,
                );
          if (shouldStopIsolatedSessions && Option.isSome(maybeIsolatedSessions)) {
            yield* maybeIsolatedSessions.value
              .stopSessionsForRoom(input.roomId)
              .pipe(Effect.ignore);
          }
          if (fencesToKeep.length > 0) {
            yield* executeMemberStopFences(input.roomId, fencesToKeep, "Room folder downgraded");
          }
          if (persistedClampSpec !== null) {
            yield* clampInstanceThreadsIfNeeded(
              input.roomId,
              input.instanceId,
              livePolicy.effectiveCeiling,
              livePolicy.allowedByProject,
            );
          }
        } else {
          if (shouldStopIsolatedSessions && Option.isSome(maybeIsolatedSessions)) {
            yield* maybeIsolatedSessions.value
              .stopSessionsForRoom(input.roomId)
              .pipe(Effect.ignore);
          }
          if (fencesToExecute.length > 0) {
            yield* executeMemberStopFences(input.roomId, fencesToExecute, "Room folder downgraded");
          }
          if (persistedClampSpec !== null) {
            yield* clampInstanceThreadsIfNeeded(
              input.roomId,
              input.instanceId,
              persistedClampSpec.baseCeiling,
              persistedClampSpec.allowedByProject,
              persistedClampSpec.previousBaseCeiling,
            );
          }
          const roomCeilingRows = yield* sql<{ readonly runtime_mode_ceiling: string }>`
            SELECT runtime_mode_ceiling FROM rooms WHERE room_id = ${input.roomId} LIMIT 1
          `.pipe(Effect.orElseSucceed(() => []));
          const bounds = yield* readRoomRuntimeBounds(input.roomId);
          effectiveNow = resolveEffectiveMemberConfig(
            instance.baseline,
            instance.overrides,
            memberThreadRuntimeCeiling(
              Option.getOrElse(
                decodeRuntimeMode(roomCeilingRows[0]?.runtime_mode_ceiling ?? ""),
                () => "approval-required" as const,
              ),
              bounds.hostThreadRuntimeMode,
              bounds.orgCeiling,
            ),
          );
        }
        if (!effectiveNow.allowMcp) {
          yield* revokeInstanceMcp(input.roomId, input.instanceId);
        }
        const modelUpdate = replayed
          ? decodePersistedModelUpdate(persistedPostCommit)
          : postCommit.modelUpdate;
        if (modelUpdate !== null) {
          yield* syncMemberModelThreads(input.roomId, input.instanceId, modelUpdate);
        }
        return currentInstance;
      }),
    );
  });

  const previewUpgrade: RoomMemberServiceShape["previewUpgrade"] = Effect.fn(
    "RoomMemberService.previewUpgrade",
  )(function* (input) {
    yield* authorizeRoomAction("rooms.previewMemberUpgrade").pipe(Effect.mapError(mapGuardError));
    const current = yield* loadInstance(input.roomId, input.instanceId);
    if (current.status === "removed") {
      return yield* new RoomError({
        code: "conflict",
        message: `Member instance '${input.instanceId}' has been removed.`,
      });
    }
    if (current.sourceBotId != null) {
      return yield* new RoomError({
        code: "conflict",
        message: `Bot member '${current.displayName}' must be upgraded through the Bot entity.`,
      });
    }
    const roomRows = yield* sql<{ readonly runtime_mode_ceiling: string }>`
      SELECT runtime_mode_ceiling FROM rooms WHERE room_id = ${input.roomId} LIMIT 1
    `.pipe(Effect.mapError(mapSqlError));
    const roomCeiling = Option.getOrElse(
      decodeRuntimeMode(roomRows[0]?.runtime_mode_ceiling ?? ""),
      () => "approval-required" as const,
    );
    const bounds = yield* readRoomRuntimeBounds(input.roomId);
    const effectiveRoomCeiling = memberThreadRuntimeCeiling(
      roomCeiling,
      bounds.hostThreadRuntimeMode,
      bounds.orgCeiling,
    );
    const templateRows = yield* sql<{
      readonly status: string;
      readonly head_version: number;
    }>`
      SELECT status, head_version
      FROM bot_templates
      WHERE template_id = ${current.templateId}
      LIMIT 1
    `.pipe(Effect.mapError(mapSqlError));
    const template = templateRows[0];
    if (template === undefined) {
      return yield* new RoomError({
        code: "not_found",
        message: `Bot template '${current.templateId}' not found.`,
      });
    }
    if (template.status !== "active") {
      return yield* new RoomError({
        code: "conflict",
        message: `Bot template '${current.templateId}' is deleted and cannot be upgraded.`,
      });
    }

    const targetVersion = input.targetVersion ?? template.head_version;
    const versionRows = yield* sql<{ readonly spec_json: string }>`
      SELECT spec_json
      FROM bot_template_versions
      WHERE template_id = ${current.templateId} AND version = ${targetVersion}
      LIMIT 1
    `.pipe(Effect.mapError(mapSqlError));
    const targetSpec = decodeUnknownJson(versionRows[0]?.spec_json ?? "").pipe(
      Option.flatMap(decodeSpec),
    );
    if (Option.isNone(targetSpec)) {
      return yield* new RoomError({
        code: "not_found",
        message: `Bot template '${current.templateId}' version ${targetVersion} not found.`,
      });
    }

    return diffTemplateUpgrade(current.baseline, targetSpec.value, current.overrides, {
      roomCeiling: effectiveRoomCeiling,
    });
  });

  const applyUpgrade: RoomMemberServiceShape["applyUpgrade"] = Effect.fn(
    "RoomMemberService.applyUpgrade",
  )(function* (input) {
    yield* authorizeRoomAction("rooms.upgradeMemberInstance").pipe(Effect.mapError(mapGuardError));
    return yield* writeLock.withRoomWrite(
      input.roomId,
      Effect.gen(function* () {
        const postCommit: {
          clampSpec: {
            readonly baseCeiling: RuntimeMode;
            readonly previousBaseCeiling: RuntimeMode;
            readonly allowedByProject: ReadonlyMap<string, RoomFolderAccessMode>;
          } | null;
          stopFences: Array<ThreadStopFence>;
          modelUpdate: ModelUpdatePlan | null;
        } = { clampSpec: null, stopFences: [], modelUpdate: null };
        const {
          value: instance,
          replayed,
          postCommit: persistedPostCommit,
        } = yield* sql
          .withTransaction(
            executeWithRoomReceiptDetailed({
              sql,
              commandId: input.commandId,
              scopeId: input.roomId,
              action: "rooms.upgradeMemberInstance",
              requestPayload: {
                roomId: input.roomId,
                instanceId: input.instanceId,
                targetVersion: input.targetVersion ?? null,
                expectedPinnedVersion: input.expectedPinnedVersion,
                resolutions: input.resolutions ?? [],
              },
              postCommit: () => ({
                stopFences: postCommit.stopFences,
                clampSpec: encodePersistedClampSpec(postCommit.clampSpec),
                modelUpdate: postCommit.modelUpdate,
              }),
              run: Effect.gen(function* () {
                const { roomCeiling } = yield* requireActiveRoom(input.roomId);
                yield* requireProjectBoundRoom(input.roomId);
                const bounds = yield* readRoomRuntimeBounds(input.roomId);
                const effectiveRoomCeiling = memberThreadRuntimeCeiling(
                  roomCeiling,
                  bounds.hostThreadRuntimeMode,
                  bounds.orgCeiling,
                );
                const current = yield* loadInstance(input.roomId, input.instanceId);
                if (current.status === "removed") {
                  return yield* new RoomError({
                    code: "conflict",
                    message: `Member instance '${input.instanceId}' has been removed.`,
                  });
                }
                if (current.sourceBotId != null) {
                  return yield* new RoomError({
                    code: "conflict",
                    message: `Bot member '${current.displayName}' must be upgraded through the Bot entity.`,
                  });
                }
                if (current.pinnedVersion !== input.expectedPinnedVersion) {
                  return yield* new RoomError({
                    code: "conflict",
                    message: `Pinned version mismatch: expected ${input.expectedPinnedVersion}, found ${current.pinnedVersion}.`,
                  });
                }

                const templateRows = yield* sql<{
                  readonly status: string;
                  readonly head_version: number;
                }>`
                  SELECT status, head_version
                  FROM bot_templates
                  WHERE template_id = ${current.templateId}
                  LIMIT 1
                `.pipe(Effect.mapError(mapSqlError));
                const template = templateRows[0];
                if (template === undefined) {
                  return yield* new RoomError({
                    code: "not_found",
                    message: `Bot template '${current.templateId}' not found.`,
                  });
                }
                if (template.status !== "active") {
                  return yield* new RoomError({
                    code: "conflict",
                    message: `Bot template '${current.templateId}' is deleted and cannot be upgraded.`,
                  });
                }

                const targetVersion = input.targetVersion ?? template.head_version;
                const versionRows = yield* sql<{ readonly spec_json: string }>`
                  SELECT spec_json
                  FROM bot_template_versions
                  WHERE template_id = ${current.templateId} AND version = ${targetVersion}
                  LIMIT 1
                `.pipe(Effect.mapError(mapSqlError));
                const versionRow = versionRows[0];
                const targetSpec = decodeUnknownJson(versionRow?.spec_json ?? "").pipe(
                  Option.flatMap(decodeSpec),
                );
                if (versionRow === undefined || Option.isNone(targetSpec)) {
                  return yield* new RoomError({
                    code: "not_found",
                    message: `Bot template '${current.templateId}' version ${targetVersion} not found.`,
                  });
                }

                const applied = yield* applyUpgradeResolutions(
                  current.baseline,
                  targetSpec.value,
                  current.overrides,
                  input.resolutions ?? [],
                  { roomCeiling: effectiveRoomCeiling },
                ).pipe(
                  Effect.mapError(
                    (err) =>
                      new RoomError({
                        code: "conflict",
                        message: err.message,
                      }),
                  ),
                );

                const previousEffectiveConfig = resolveEffectiveMemberConfig(
                  current.baseline,
                  current.overrides,
                  effectiveRoomCeiling,
                );
                const previousEffective = previousEffectiveConfig.defaultModel;
                const normalized = yield* normalizeMemberModel(
                  input.roomId,
                  applied.nextBaseline,
                  applied.nextOverrides,
                  previousEffective,
                );
                const nextBaseline = normalized.baseline;
                const nextOverrides = normalized.overrides;
                const nextBaselineJson =
                  nextBaseline === applied.nextBaseline
                    ? versionRow.spec_json
                    : encodeUnknownJson(nextBaseline);
                postCommit.modelUpdate = modelSelectionsEqual(
                  previousEffective,
                  normalized.effective,
                )
                  ? null
                  : { previous: previousEffective, next: normalized.effective };
                const now = yield* nowIso;
                yield* sql`
                  UPDATE room_member_instances
                  SET
                    pinned_version = ${targetVersion},
                    baseline_json = ${nextBaselineJson},
                    overrides_json = ${encodeUnknownJson(nextOverrides)},
                    updated_at = ${now}
                  WHERE room_id = ${input.roomId} AND instance_id = ${input.instanceId}
                `.pipe(Effect.mapError(mapSqlError));

                yield* sql`
                  UPDATE rooms
                  SET route_generation = route_generation + 1, updated_at = ${now}
                  WHERE room_id = ${input.roomId}
                `.pipe(Effect.mapError(mapSqlError));

                const effective = resolveEffectiveMemberConfig(
                  nextBaseline,
                  nextOverrides,
                  effectiveRoomCeiling,
                );
                const modeBefore = previousEffectiveConfig.effectiveRuntimeModeLimit;
                const modeAfter = effective.effectiveRuntimeModeLimit;
                const modeChanged = modeBefore !== modeAfter;
                const roomDispatchRows = yield* collectAndTombstoneRoomDispatchThreads(sql, {
                  roomId: input.roomId,
                  nowIso: now,
                }).pipe(Effect.mapError(mapSqlError));
                const narrowedIds: Array<string> = roomDispatchRows.map((row) => row.thread_id);
                if (modeChanged || applied.willClampThreads) {
                  const allowedByProject = yield* readEffectiveAllowedFolders(
                    input.roomId,
                    current.folderAccess,
                  );
                  if (modeChanged) {
                    postCommit.clampSpec = {
                      baseCeiling: modeAfter,
                      previousBaseCeiling: modeBefore,
                      allowedByProject,
                    };
                  }
                  if (applied.willClampThreads) {
                    const stopThreads = yield* resolveStopThreads;
                    const activeThreads = yield* sql<{
                      readonly thread_id: string;
                      readonly project_id: string;
                      readonly binding_kind: string;
                    }>`
                      SELECT thread_id, project_id, binding_kind
                      FROM room_instance_threads
                      WHERE room_id = ${input.roomId}
                        AND instance_id = ${input.instanceId}
                        AND binding_status IN ('active', 'detached')
                    `.pipe(Effect.orElseSucceed(() => []));
                    for (const row of activeThreads) {
                      if (row.thread_id.startsWith("pending:")) continue;
                      const targetCeiling: RuntimeMode =
                        row.binding_kind === "scratch" ||
                        allowedByProject.get(row.project_id) !== "read-write"
                          ? "approval-required"
                          : effective.effectiveRuntimeModeLimit;
                      const records =
                        stopThreads === undefined
                          ? null
                          : yield* stopThreads
                              .getThreadRecords(row.thread_id as ThreadId, [])
                              .pipe(Effect.orElseSucceed(() => null));
                      const mode = (
                        records as {
                          readonly thread?: { readonly runtimeMode?: RuntimeMode };
                        } | null
                      )?.thread?.runtimeMode;
                      if (
                        records === null ||
                        mode === undefined ||
                        isRuntimeModeAbove(mode, targetCeiling)
                      ) {
                        narrowedIds.push(row.thread_id);
                      }
                    }
                  }
                }
                if (narrowedIds.length > 0) {
                  const roomStateRows = yield* sql<{
                    readonly epoch: number;
                    readonly route_generation: number;
                  }>`
                    SELECT epoch, route_generation FROM rooms
                    WHERE room_id = ${input.roomId}
                    LIMIT 1
                  `.pipe(Effect.orElseSucceed(() => []));
                  const fences = yield* captureMemberThreadFences(
                    input.roomId,
                    roomStateRows[0]?.epoch ?? 0,
                    roomStateRows[0]?.route_generation ?? 0,
                    narrowedIds,
                  );
                  yield* persistMemberStopFences(fences, now, "Room upgraded");
                  postCommit.stopFences.push(...fences);
                }
                return yield* loadInstance(input.roomId, input.instanceId);
              }),
            }),
          )
          .pipe(Effect.mapError((e) => (isRoomError(e) ? e : mapSqlError(e))));

        const fencesToExecute = replayed
          ? decodePersistedStopFences(persistedPostCommit)
          : postCommit.stopFences;
        const persistedClampSpec = replayed
          ? decodePersistedClampSpec(persistedPostCommit)
          : postCommit.clampSpec;
        let currentInstance = instance;
        let effectiveNow: ReturnType<typeof resolveEffectiveMemberConfig>;
        if (replayed) {
          // Re-read live member/room policy so a stale replay after a newer upgrade cannot
          // lower or revoke the member.
          const live = yield* readLiveMemberPolicy(input.roomId, input.instanceId);
          currentInstance = live.instance;
          effectiveNow = live.effective;
          const livePolicy = {
            effectiveCeiling: live.effective.effectiveRuntimeModeLimit,
            allowedByProject: live.allowedByProject,
          };
          const fencesToKeep =
            persistedClampSpec === null || live.terminated
              ? fencesToExecute
              : yield* selectReplayStopFences(
                  input.roomId,
                  input.instanceId,
                  fencesToExecute,
                  persistedClampSpec,
                  livePolicy,
                );
          if (fencesToKeep.length > 0) {
            yield* executeMemberStopFences(input.roomId, fencesToKeep, "Room upgraded");
          }
          if (persistedClampSpec !== null) {
            yield* clampInstanceThreadsIfNeeded(
              input.roomId,
              input.instanceId,
              livePolicy.effectiveCeiling,
              livePolicy.allowedByProject,
            );
          }
        } else {
          if (fencesToExecute.length > 0) {
            yield* executeMemberStopFences(input.roomId, fencesToExecute, "Room upgraded");
          }
          if (persistedClampSpec !== null) {
            yield* clampInstanceThreadsIfNeeded(
              input.roomId,
              input.instanceId,
              persistedClampSpec.baseCeiling,
              persistedClampSpec.allowedByProject,
              persistedClampSpec.previousBaseCeiling,
            );
          }
          const roomCeilingRows = yield* sql<{ readonly runtime_mode_ceiling: string }>`
            SELECT runtime_mode_ceiling FROM rooms WHERE room_id = ${input.roomId} LIMIT 1
          `.pipe(Effect.orElseSucceed(() => []));
          const bounds = yield* readRoomRuntimeBounds(input.roomId);
          effectiveNow = resolveEffectiveMemberConfig(
            instance.baseline,
            instance.overrides,
            memberThreadRuntimeCeiling(
              Option.getOrElse(
                decodeRuntimeMode(roomCeilingRows[0]?.runtime_mode_ceiling ?? ""),
                () => "approval-required" as const,
              ),
              bounds.hostThreadRuntimeMode,
              bounds.orgCeiling,
            ),
          );
        }
        if (!effectiveNow.allowMcp) {
          yield* revokeInstanceMcp(input.roomId, input.instanceId);
        }
        const modelUpdate = replayed
          ? decodePersistedModelUpdate(persistedPostCommit)
          : postCommit.modelUpdate;
        if (modelUpdate !== null) {
          yield* syncMemberModelThreads(input.roomId, input.instanceId, modelUpdate);
        }
        return currentInstance;
      }),
    );
  });

  const removeInstance: RoomMemberServiceShape["removeInstance"] = Effect.fn(
    "RoomMemberService.removeInstance",
  )(function* (input) {
    yield* authorizeRoomAction("rooms.removeMemberInstance").pipe(Effect.mapError(mapGuardError));
    return yield* writeLock.withRoomWrite(
      input.roomId,
      Effect.gen(function* () {
        let threadsToStop: Array<string> = [];
        let stopFences: Array<ThreadStopFence> = [];
        let cancelledRoundIds: ReadonlyArray<string> = [];
        let committedRouteGeneration: number | null = null;
        const {
          value: result,
          replayed,
          postCommit: persistedPostCommit,
        } = yield* sql
          .withTransaction(
            executeWithRoomReceiptDetailed({
              sql,
              commandId: input.commandId,
              scopeId: input.roomId,
              action: "rooms.removeMemberInstance",
              requestPayload: {
                roomId: input.roomId,
                instanceId: input.instanceId,
              },
              postCommit: () => ({
                stopFences,
                stopIsolatedSessions: cancelledRoundIds.length > 0,
                cancelledRoundIds,
                routeGeneration: committedRouteGeneration,
              }),
              run: Effect.gen(function* () {
                yield* requireActiveRoom(input.roomId);
                yield* requireProjectBoundRoom(input.roomId);
                const current = yield* loadInstance(input.roomId, input.instanceId);
                if (current.status === "removed") {
                  return { roomId: input.roomId, instanceId: input.instanceId };
                }

                const now = yield* nowIso;
                const seqRows = yield* sql<{ readonly seq: number }>`
                  SELECT COALESCE(MAX(sequence), 0) AS seq FROM orchestration_events
                `.pipe(Effect.mapError(mapSqlError));
                const removedAtSequence = seqRows[0]?.seq ?? 0;

                const routeRows = yield* sql<{
                  readonly pending_json: string;
                  readonly open_asks_json: string;
                  readonly open_tells_json: string;
                }>`
                  SELECT pending_json, open_asks_json, open_tells_json
                  FROM room_route_state
                  WHERE room_id = ${input.roomId}
                  LIMIT 1
                `.pipe(Effect.mapError(mapSqlError));

                yield* sql`
                  UPDATE room_member_instances
                  SET
                    status = 'removed',
                    removed_at = ${now},
                    removed_at_sequence = ${removedAtSequence},
                    current_thread_id = NULL,
                    updated_at = ${now}
                  WHERE room_id = ${input.roomId} AND instance_id = ${input.instanceId}
                `.pipe(Effect.mapError(mapSqlError));

                const ownedThreads = yield* sql<{ readonly thread_id: string }>`
                  SELECT thread_id
                  FROM room_instance_threads
                  WHERE room_id = ${input.roomId} AND instance_id = ${input.instanceId}
                `.pipe(Effect.mapError(mapSqlError));
                threadsToStop = ownedThreads.map((t) => t.thread_id);

                yield* sql`
                  UPDATE room_instance_threads
                  SET binding_status = 'detached'
                  WHERE room_id = ${input.roomId} AND instance_id = ${input.instanceId}
                `.pipe(Effect.mapError(mapSqlError));

                for (const t of ownedThreads) {
                  if (!t.thread_id.startsWith("pending:")) {
                    yield* sql`
                      INSERT OR IGNORE INTO room_deleted_tombstoned_threads (
                        thread_id, room_id, instance_id, deleted_at
                      ) VALUES (${t.thread_id}, ${input.roomId}, ${input.instanceId}, ${now})
                    `.pipe(Effect.mapError(mapSqlError));
                  }
                  yield* sql`
                    DELETE FROM room_timeline_run_owners
                    WHERE room_id = ${input.roomId} AND thread_id = ${t.thread_id}
                  `.pipe(Effect.mapError(mapSqlError));
                }
                yield* sql`
                  DELETE FROM room_member_pending_model_sync
                  WHERE room_id = ${input.roomId} AND instance_id = ${input.instanceId}
                `.pipe(Effect.mapError(mapSqlError));
                yield* sql`
                  DELETE FROM room_member_pending_mode_raise
                  WHERE room_id = ${input.roomId} AND instance_id = ${input.instanceId}
                `.pipe(Effect.mapError(mapSqlError));
                yield* sql`
                  DELETE FROM room_delivered_entries
                  WHERE room_id = ${input.roomId} AND member_id = ${input.instanceId}
                `.pipe(Effect.mapError(mapSqlError));
                if (routeRows[0] !== undefined) {
                  const filterOut = (
                    raw: string,
                    keys: ReadonlyArray<string>,
                    checkAuthorInstance = false,
                  ): string => {
                    const parsed = decodeUnknownJson(raw);
                    if (Option.isNone(parsed) || !Array.isArray(parsed.value)) return raw;
                    const kept = parsed.value.filter((entry) => {
                      if (typeof entry !== "object" || entry === null) return true;
                      const rec = entry as Record<string, unknown>;
                      if (keys.some((k) => rec[k] === input.instanceId)) return false;
                      if (checkAuthorInstance) {
                        const author = rec["author"];
                        if (
                          typeof author === "object" &&
                          author !== null &&
                          (author as Record<string, unknown>)["kind"] === "bot" &&
                          (author as Record<string, unknown>)["instanceId"] === input.instanceId
                        ) {
                          return false;
                        }
                      }
                      return true;
                    });
                    return encodeUnknownJson(kept);
                  };
                  yield* sql`
                    UPDATE room_route_state
                    SET
                      pending_json = ${filterOut(routeRows[0].pending_json, ["targetMemberId", "senderMemberId"], true)},
                      open_asks_json = ${filterOut(routeRows[0].open_asks_json, ["targetMemberId", "askerMemberId"])},
                      open_tells_json = ${filterOut(routeRows[0].open_tells_json, ["targetMemberId", "senderMemberId"])},
                      updated_at = ${now}
                    WHERE room_id = ${input.roomId}
                  `.pipe(Effect.mapError(mapSqlError));
                }

                yield* sql`
                  UPDATE rooms
                  SET
                    orchestration_json = CASE
                      WHEN json_valid(orchestration_json)
                        AND json_extract(orchestration_json, '$.mode') = 'group_engine'
                        AND json_extract(orchestration_json, '$.moderatorInstanceId') = ${input.instanceId}
                      THEN json_set(orchestration_json, '$.moderatorInstanceId', NULL)
                      ELSE orchestration_json
                    END,
                    route_generation = route_generation + 1,
                    updated_at = ${now}
                  WHERE room_id = ${input.roomId}
                `.pipe(Effect.mapError(mapSqlError));
                const roomDispatchRows = yield* collectAndTombstoneRoomDispatchThreads(sql, {
                  roomId: input.roomId,
                  nowIso: now,
                }).pipe(Effect.mapError(mapSqlError));
                if (roomDispatchRows.length > 0) {
                  threadsToStop = [
                    ...new Set([...threadsToStop, ...roomDispatchRows.map((row) => row.thread_id)]),
                  ];
                }
                const cancelledRounds = yield* cancelRoomRoundsInTransaction(sql, {
                  roomId: input.roomId,
                  stopReason: "member_removed",
                  nowIso: now,
                  onlyInvolvingInstanceId: input.instanceId,
                }).pipe(Effect.mapError(mapSqlError));
                cancelledRoundIds = cancelledRounds.cancelledRoundIds;
                if (cancelledRounds.affectedThreadIds.length > 0) {
                  threadsToStop = [
                    ...new Set([...threadsToStop, ...cancelledRounds.affectedThreadIds]),
                  ];
                }
                const roomStateRows = yield* sql<{
                  readonly epoch: number;
                  readonly route_generation: number;
                }>`
                  SELECT epoch, route_generation FROM rooms
                  WHERE room_id = ${input.roomId}
                  LIMIT 1
                `.pipe(Effect.mapError(mapSqlError));
                committedRouteGeneration = roomStateRows[0]?.route_generation ?? null;
                stopFences = yield* captureMemberThreadFences(
                  input.roomId,
                  roomStateRows[0]?.epoch ?? 0,
                  roomStateRows[0]?.route_generation ?? 0,
                  threadsToStop,
                );
                yield* persistMemberStopFences(stopFences, now, "Room member removed");

                return { roomId: input.roomId, instanceId: input.instanceId };
              }),
            }),
          )
          .pipe(Effect.mapError((e) => (isRoomError(e) ? e : mapSqlError(e))));

        const persistedFences = replayed
          ? decodePersistedStopFences(persistedPostCommit)
          : stopFences;
        const shouldStopIsolatedSessions = replayed
          ? yield* shouldReplayStopIsolatedSessions(sql, input.roomId, persistedPostCommit)
          : cancelledRoundIds.length > 0;
        const confirmedIsolatedSessions =
          shouldStopIsolatedSessions && Option.isSome(maybeIsolatedSessions)
            ? yield* maybeIsolatedSessions.value
                .stopSessionsForRoom(input.roomId)
                .pipe(Effect.orElseSucceed(() => []))
            : [];
        const baseReceipt =
          persistedFences.length > 0
            ? yield* executeMemberStopFences(input.roomId, persistedFences, "Room member removed")
            : {
                roomId: input.roomId,
                confirmedThreads: [],
                confirmedIsolatedSessions: [],
                unconfirmed: [],
              };
        const receipt: RoomStopReceipt = {
          ...baseReceipt,
          confirmedIsolatedSessions: [
            ...baseReceipt.confirmedIsolatedSessions,
            ...confirmedIsolatedSessions,
          ],
        };
        yield* revokeInstanceMcp(input.roomId, input.instanceId);
        return withStopReceipt(result, receipt);
      }),
    );
  });

  const listNotes: RoomMemberServiceShape["listNotes"] = Effect.fn("RoomMemberService.listNotes")(
    function* (input) {
      yield* authorizeRoomAction("rooms.listMemberNotes").pipe(Effect.mapError(mapGuardError));
      yield* loadInstance(input.roomId, input.instanceId);
      const rows = yield* sql<InstanceNoteRow>`
        SELECT note_id, room_id, instance_id, text, source, created_at
        FROM room_instance_notes
        WHERE room_id = ${input.roomId} AND instance_id = ${input.instanceId}
        ORDER BY created_at ASC, note_id ASC
      `.pipe(Effect.mapError(mapSqlError));
      return {
        notes: rows.map((row): RoomInstanceNote => ({
          noteId: row.note_id,
          roomId: RoomId.make(row.room_id),
          instanceId: RoomMemberInstanceId.make(row.instance_id),
          text: row.text,
          source: row.source === "bot" ? "bot" : row.source === "seed" ? "seed" : "person",
          createdAt: row.created_at,
        })),
      };
    },
  );

  const addNote: RoomMemberServiceShape["addNote"] = Effect.fn("RoomMemberService.addNote")(
    function* (input) {
      yield* authorizeRoomAction("rooms.addMemberNote").pipe(Effect.mapError(mapGuardError));
      return yield* writeLock.withRoomWrite(
        input.roomId,
        sql
          .withTransaction(
            executeWithRoomReceipt({
              sql,
              commandId: input.commandId,
              scopeId: input.roomId,
              action: "rooms.addMemberNote",
              requestPayload: {
                roomId: input.roomId,
                instanceId: input.instanceId,
                text: input.text.trim(),
                source: input.source ?? "person",
              },
              run: Effect.gen(function* () {
                yield* requireActiveRoom(input.roomId);
                const inst = yield* loadInstance(input.roomId, input.instanceId);
                if (inst.status === "removed") {
                  return yield* new RoomError({
                    code: "conflict",
                    message: `Member instance '${input.instanceId}' has been removed.`,
                  });
                }
                const trimmed = input.text.trim();
                if (trimmed.length === 0) {
                  return yield* new RoomError({
                    code: "invalid_request",
                    message: "Note text cannot be empty.",
                  });
                }
                const existing = yield* sql<InstanceNoteRow>`
                  SELECT note_id, room_id, instance_id, text, source, created_at
                  FROM room_instance_notes
                  WHERE room_id = ${input.roomId}
                    AND instance_id = ${input.instanceId}
                    AND text = ${trimmed}
                  LIMIT 1
                `.pipe(Effect.mapError(mapSqlError));
                if (existing[0] !== undefined) {
                  return {
                    noteId: existing[0].note_id,
                    roomId: RoomId.make(existing[0].room_id),
                    instanceId: RoomMemberInstanceId.make(existing[0].instance_id),
                    text: existing[0].text,
                    source:
                      existing[0].source === "bot"
                        ? "bot"
                        : existing[0].source === "seed"
                          ? "seed"
                          : "person",
                    createdAt: existing[0].created_at,
                  } satisfies RoomInstanceNote;
                }
                const now = yield* nowIso;
                const noteId = `note:${NodeCrypto.randomUUID()}`;
                const source = input.source ?? "person";
                yield* sql`
                  INSERT INTO room_instance_notes (
                    note_id, room_id, instance_id, text, source, created_at
                  )
                  VALUES (${noteId}, ${input.roomId}, ${input.instanceId}, ${trimmed}, ${source}, ${now})
                `.pipe(Effect.mapError(mapSqlError));
                return {
                  noteId,
                  roomId: input.roomId,
                  instanceId: input.instanceId,
                  text: trimmed,
                  source,
                  createdAt: now,
                } satisfies RoomInstanceNote;
              }),
            }),
          )
          .pipe(Effect.mapError((e) => (isRoomError(e) ? e : mapSqlError(e)))),
      );
    },
  );

  const updateNote: RoomMemberServiceShape["updateNote"] = Effect.fn(
    "RoomMemberService.updateNote",
  )(function* (input) {
    yield* authorizeRoomAction("rooms.updateMemberNote").pipe(Effect.mapError(mapGuardError));
    return yield* writeLock.withRoomWrite(
      input.roomId,
      sql
        .withTransaction(
          executeWithRoomReceipt({
            sql,
            commandId: input.commandId,
            scopeId: input.roomId,
            action: "rooms.updateMemberNote",
            requestPayload: {
              roomId: input.roomId,
              instanceId: input.instanceId,
              noteId: input.noteId,
              text: input.text.trim(),
            },
            run: Effect.gen(function* () {
              yield* requireActiveRoom(input.roomId);
              const inst = yield* loadInstance(input.roomId, input.instanceId);
              if (inst.status === "removed") {
                return yield* new RoomError({
                  code: "conflict",
                  message: `Member instance '${input.instanceId}' has been removed.`,
                });
              }
              const trimmed = input.text.trim();
              if (trimmed.length === 0) {
                return yield* new RoomError({
                  code: "invalid_request",
                  message: "Note text cannot be empty.",
                });
              }
              const rows = yield* sql<InstanceNoteRow>`
                SELECT note_id, room_id, instance_id, text, source, created_at
                FROM room_instance_notes
                WHERE room_id = ${input.roomId}
                  AND instance_id = ${input.instanceId}
                  AND note_id = ${input.noteId}
                LIMIT 1
              `.pipe(Effect.mapError(mapSqlError));
              const row = rows[0];
              if (row === undefined) {
                return yield* new RoomError({
                  code: "not_found",
                  message: `Note '${input.noteId}' not found for instance '${input.instanceId}'.`,
                });
              }
              const dup = yield* sql<{ readonly note_id: string }>`
                SELECT note_id
                FROM room_instance_notes
                WHERE room_id = ${input.roomId}
                  AND instance_id = ${input.instanceId}
                  AND text = ${trimmed}
                  AND note_id <> ${input.noteId}
                LIMIT 1
              `.pipe(Effect.mapError(mapSqlError));
              if (dup.length > 0) {
                return yield* new RoomError({
                  code: "conflict",
                  message: `An identical note already exists for instance '${input.instanceId}'.`,
                });
              }
              yield* sql`
                UPDATE room_instance_notes
                SET text = ${trimmed}
                WHERE note_id = ${input.noteId}
                  AND room_id = ${input.roomId}
                  AND instance_id = ${input.instanceId}
              `.pipe(Effect.mapError(mapSqlError));
              return {
                noteId: row.note_id,
                roomId: RoomId.make(row.room_id),
                instanceId: RoomMemberInstanceId.make(row.instance_id),
                text: trimmed,
                source: row.source === "bot" ? "bot" : row.source === "seed" ? "seed" : "person",
                createdAt: row.created_at,
              } satisfies RoomInstanceNote;
            }),
          }),
        )
        .pipe(Effect.mapError((e) => (isRoomError(e) ? e : mapSqlError(e)))),
    );
  });

  const removeNote: RoomMemberServiceShape["removeNote"] = Effect.fn(
    "RoomMemberService.removeNote",
  )(function* (input) {
    yield* authorizeRoomAction("rooms.removeMemberNote").pipe(Effect.mapError(mapGuardError));
    return yield* writeLock.withRoomWrite(
      input.roomId,
      sql
        .withTransaction(
          executeWithRoomReceipt({
            sql,
            commandId: input.commandId,
            scopeId: input.roomId,
            action: "rooms.removeMemberNote",
            requestPayload: {
              roomId: input.roomId,
              instanceId: input.instanceId,
              noteId: input.noteId,
            },
            run: Effect.gen(function* () {
              yield* requireActiveRoom(input.roomId);
              const inst = yield* loadInstance(input.roomId, input.instanceId);
              if (inst.status === "removed") {
                return yield* new RoomError({
                  code: "conflict",
                  message: `Member instance '${input.instanceId}' has been removed.`,
                });
              }
              const existing = yield* sql<{ readonly note_id: string }>`
                SELECT note_id
                FROM room_instance_notes
                WHERE room_id = ${input.roomId}
                  AND instance_id = ${input.instanceId}
                  AND note_id = ${input.noteId}
                LIMIT 1
              `.pipe(Effect.mapError(mapSqlError));
              if (existing.length === 0) return false;
              yield* sql`
                DELETE FROM room_instance_notes
                WHERE room_id = ${input.roomId}
                  AND instance_id = ${input.instanceId}
                  AND note_id = ${input.noteId}
              `.pipe(Effect.mapError(mapSqlError));
              return true;
            }),
          }),
        )
        .pipe(Effect.mapError((e) => (isRoomError(e) ? e : mapSqlError(e)))),
    );
  });

  return {
    listInstances,
    getInstance,
    instantiate,
    addBotMember,
    updateInstance,
    previewUpgrade,
    applyUpgrade,
    removeInstance,
    listNotes,
    addNote,
    updateNote,
    removeNote,
  } satisfies RoomMemberServiceShape;
});

export const layer: Layer.Layer<
  RoomMemberService,
  never,
  | SqlClient.SqlClient
  | ServerSettingsModule.ServerSettingsService
  | ProviderRegistry.ProviderRegistry
> = Layer.effect(RoomMemberService, makeRoomMemberService);
