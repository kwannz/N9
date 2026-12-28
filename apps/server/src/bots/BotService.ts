// 职责：管理实例化 Bot（bot:<uuid>）的独立生命周期：创建、查询、更新、软/硬删除、恢复、显式升级、Bot 级记忆记事与主独立会话发送/轮换。
// 边界：仅读写 bots、bot_memory_notes、bot_threads、room_member_instances、rooms.route_generation 与 room_command_receipts；所有写命令经 RoomManagementGuard fail-closed 鉴权并写入幂等账本。
// 不变量：活跃 Bot 名称按 name_key 唯一；升级受 expectedPinnedVersion CAS 保护；Bot 记忆文本预算 16KiB；Bot 本体不随房间成员移除或房间删除消失。
// oxlint-disable effecttsgo/node-builtin-import -- Uses node:crypto randomUUID for branded IDs and deterministic digests.
import * as NodeCrypto from "node:crypto";
import {
  BOT_MEMORY_MAX_BYTES,
  BOT_WS_METHODS,
  BotTemplateId,
  BotTemplateSource,
  BotTemplateSpec,
  BotTemplateVersionNumber,
  CommandId,
  MemberFolderAccess,
  MessageId,
  ProjectId,
  RoomError,
  RoomId,
  RoomMemberInstanceId,
  RuntimeMode,
  ThreadId,
  botContextBlockRecord,
  canonicalJsonDigest,
  effectiveInstanceFolders,
  effectiveInstanceFoldersForBoundProject,
  isRuntimeModeAbove,
  type Bot,
  type BotId,
  type BotNote,
  type BotAddNoteInput,
  type BotCreateInput,
  type BotGetInput,
  type BotListInput,
  type BotListNotesInput,
  type BotListNotesResult,
  type BotListResult,
  type BotPreviewUpgradeInput,
  type BotStandaloneThreadMeta,
  type ModelSelection,
  type BotRemoveInput,
  type BotRemoveNoteInput,
  type BotRemoveResult,
  type BotRestoreInput,
  type BotRotateSessionInput,
  type BotRotateSessionResult,
  type BotSendMessageInput,
  type BotSendMessageResult,
  type BotUpdateInput,
  type BotUpdateNoteInput,
  type BotUpgradeInput,
  type OrchestrationMessageContext,
  type RoomActionName,
  RoomMemberOverrides,
  type RoomMemberUpgradePreview,
  type RoomMemberUpgradeResolution,
} from "@n9tools/contracts";

import * as Context from "effect/Context";
import { modelSelectionsEqual } from "@n9tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpGateway from "../mcp/McpGateway.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { makeRoomThreadModeRaise } from "../rooms/RoomThreadModeRaise.ts";
import * as RoomWriteLock from "../rooms/RoomWriteLock.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import {
  applyMemberOverridesToBaseline,
  applyUpgradeResolutions,
  diffTemplateUpgrade,
  memberThreadRuntimeCeiling,
  resolveEffectiveMemberConfig,
  threadAllowsElevatedRuntimeMode,
  threadRuntimeModeTransition,
} from "../rooms/memberUpgrade.ts";
import {
  loadModelValidationContext,
  validateModelSelection,
  type ModelValidationDependencies,
} from "../rooms/modelValidation.ts";
import {
  dispatchThreadModelSelectionUpdates,
  threadModelUpdate,
  type ThreadModelUpdate,
} from "../rooms/modelPropagation.ts";
import { authorizeRoomAction } from "../rooms/access/RoomManagementGuard.ts";
import { revokeThreadMcpAccess } from "../rooms/RoomStop.ts";
import { readBotMemoryNotes } from "../rooms/botNotes.ts";
import {
  captureThreadStopFence,
  executeThreadStop,
  persistThreadStopIntent,
  roomStopEffectId,
  ROOM_STOP_WAIT_TIMEOUT_MS,
  type ThreadStopFence,
  type ThreadStopRecords,
} from "../rooms/RoomStop.ts";
import { collectAndTombstoneRoomDispatchThreads } from "../rooms/roomDispatchThreads.ts";
import { shouldReplayStopIsolatedSessions } from "../rooms/RoomMemberService.ts";
import { IsolatedTurnSessionPort } from "../rooms/round/IsolatedTurnSessionPort.ts";
import { cancelRoomRoundsInTransaction } from "../rooms/round/roomRoundStore.ts";

const UnknownJson = Schema.fromJsonString(Schema.Unknown);
const decodeUnknownJson = Schema.decodeUnknownSync(UnknownJson);
const encodeUnknownJson = Schema.encodeSync(UnknownJson);
const decodeSpecJson = Schema.decodeUnknownSync(Schema.fromJsonString(BotTemplateSpec));
const decodeTemplateSourceJson = Schema.decodeUnknownSync(Schema.fromJsonString(BotTemplateSource));
const decodeRuntimeMode = Schema.decodeUnknownOption(RuntimeMode);
const decodeBaselineOption = Schema.decodeOption(Schema.fromJsonString(BotTemplateSpec));
const decodeOverridesOption = Schema.decodeOption(Schema.fromJsonString(RoomMemberOverrides));
const decodeFolderAccessOption = Schema.decodeOption(Schema.fromJsonString(MemberFolderAccess));
const isRoomError = Schema.is(RoomError);
const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

interface BotRow {
  readonly bot_id: string;
  readonly name: string;
  readonly name_key: string;
  readonly status: string;
  readonly template_id: string;
  readonly pinned_version: number;
  readonly baseline_json: string;
  readonly overrides_json: string;
  readonly standalone_thread_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly deleted_at: string | null;
}

interface ReceiptRow {
  readonly domain: string;
  readonly scope_id: string;
  readonly action: string;
  readonly request_hash: string;
  readonly result_json: string;
}

interface NoteRow {
  readonly note_id: string;
  readonly bot_id: string;
  readonly text: string;
  readonly source: string;
  readonly created_at: string;
}

interface MembershipSyncRow {
  readonly instance_id: string;
  readonly room_id: string;
  readonly display_name: string;
  readonly display_name_source: string;
  readonly status: string;
  readonly runtime_mode_ceiling: string;
  readonly archived_at: string | null;
  readonly project_binding: string;
  readonly paused: number;
  readonly host_thread_id: string | null;
  readonly host_runtime_mode: string | null;
  readonly baseline_json: string;
  readonly overrides_json: string;
}

interface ModelUpdatePlan {
  readonly previous: ModelSelection;
  readonly next: ModelSelection;
}

interface MembershipClamp {
  readonly roomId: string;
  readonly instanceId: string;
  readonly previousCeiling?: RuntimeMode | undefined;
  readonly targetCeiling: RuntimeMode;
  readonly revokeMcp: boolean;
  readonly modelUpdate?: ModelUpdatePlan | undefined;
}

interface StopIsolatedRoomTarget {
  readonly roomId: RoomId;
  readonly routeGeneration: number;
  readonly cancelledRoundIds: ReadonlyArray<string>;
}

interface ClampPlan {
  readonly botId: string;
  readonly memberships: ReadonlyArray<MembershipClamp>;
  readonly standalone: {
    readonly targetCeiling: RuntimeMode;
    readonly revokeMcp: boolean;
    readonly modelUpdate?: ModelUpdatePlan | undefined;
  } | null;
  readonly stopFences?: ReadonlyArray<ThreadStopFence>;
  readonly revokeThreads?: ReadonlyArray<ThreadId>;
  readonly stopIsolatedRooms?: ReadonlyArray<RoomId | StopIsolatedRoomTarget>;
  readonly stopReason?: string;
}

const normalizeBotModel = Effect.fn("BotService.normalizeBotModel")(function* (
  validationDeps: ModelValidationDependencies,
  baseline: BotTemplateSpec,
  overrides: RoomMemberOverrides,
  previousEffective?: ModelSelection | undefined,
) {
  const effective = resolveEffectiveMemberConfig(
    baseline,
    overrides,
    rawRuntimeLimit(baseline, overrides),
  ).defaultModel;
  if (previousEffective !== undefined && modelSelectionsEqual(previousEffective, effective)) {
    return { baseline, overrides, effective };
  }
  const context = yield* loadModelValidationContext(validationDeps);
  const check = validateModelSelection(context, effective, {
    projectId: null,
    allowProjectEnabled: true,
  });
  if (!check.ok || check.normalizedSelection === null) {
    return yield* fail(
      check.issue?.code ?? "invalid_request",
      check.issue?.message ?? "Invalid model selection.",
    );
  }
  const normalized = check.normalizedSelection;
  if (overrides.defaultModel?.mode === "override") {
    return {
      baseline,
      overrides: { ...overrides, defaultModel: { mode: "override" as const, value: normalized } },
      effective: normalized,
    };
  }
  return { baseline: { ...baseline, defaultModel: normalized }, overrides, effective: normalized };
});

interface ReceiptOutcome<A> {
  readonly value: A;
  readonly postCommit: ClampPlan | undefined;
  readonly replayed: boolean;
}

interface StandaloneTarget {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly scratchDir: string | null;
  readonly bindingKind: "mounted" | "scratch";
}

interface LoadedTemplate {
  readonly version: number;
  readonly specJson: string;
  readonly spec: BotTemplateSpec;
}

export interface BotServiceShape {
  readonly list: (input: BotListInput) => Effect.Effect<BotListResult, RoomError>;
  readonly get: (input: BotGetInput) => Effect.Effect<Bot, RoomError>;
  readonly create: (input: BotCreateInput) => Effect.Effect<Bot, RoomError>;
  readonly update: (input: BotUpdateInput) => Effect.Effect<Bot, RoomError>;
  readonly remove: (input: BotRemoveInput) => Effect.Effect<BotRemoveResult, RoomError>;
  readonly restore: (input: BotRestoreInput) => Effect.Effect<Bot, RoomError>;
  readonly previewUpgrade: (
    input: BotPreviewUpgradeInput,
  ) => Effect.Effect<RoomMemberUpgradePreview, RoomError>;
  readonly upgrade: (input: BotUpgradeInput) => Effect.Effect<Bot, RoomError>;
  readonly listNotes: (input: BotListNotesInput) => Effect.Effect<BotListNotesResult, RoomError>;
  readonly addNote: (input: BotAddNoteInput) => Effect.Effect<BotNote, RoomError>;
  readonly updateNote: (input: BotUpdateNoteInput) => Effect.Effect<BotNote, RoomError>;
  readonly removeNote: (input: BotRemoveNoteInput) => Effect.Effect<boolean, RoomError>;
  readonly sendMessage: (
    input: BotSendMessageInput,
  ) => Effect.Effect<BotSendMessageResult, RoomError>;
  readonly rotateSession: (
    input: BotRotateSessionInput,
  ) => Effect.Effect<BotRotateSessionResult, RoomError>;
}

export class BotService extends Context.Service<BotService, BotServiceShape>()(
  "n9/bots/BotService",
) {}

export interface BotServiceLayerDependencies {
  readonly threads: ThreadManagementService.ThreadManagementService["Service"] | undefined;
  readonly orchestrator: Orchestrator.OrchestratorV2["Service"] | undefined;
  readonly managedFolders: ManagedProjectFolders.ManagedProjectFolders["Service"] | undefined;
  readonly providerSessions: ProviderSessionManager.ProviderSessionManagerV2["Service"] | undefined;
}

const botServiceDependencies = new WeakMap<BotServiceShape, BotServiceLayerDependencies>();

/** Exposes the services BotService captured while its layer was built, so production wiring tests can assert shared instances. */
export function botServiceLayerDependencies(
  service: BotServiceShape,
): BotServiceLayerDependencies | undefined {
  return botServiceDependencies.get(service);
}

const messageOf = (cause: unknown): string => {
  if (cause instanceof Error) return cause.message;
  if (typeof cause === "object" && cause !== null && "message" in cause) {
    const message = (cause as { readonly message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return String(cause);
};

const mapSqlError = (cause: unknown): RoomError =>
  isRoomError(cause) ? cause : new RoomError({ code: "internal", message: messageOf(cause) });

const toRoomError =
  (context: string) =>
  (cause: unknown): RoomError =>
    isRoomError(cause)
      ? cause
      : new RoomError({ code: "internal", message: `${context}: ${messageOf(cause)}` });

const fail = (code: RoomError["code"], message: string): Effect.Effect<never, RoomError> =>
  Effect.fail(new RoomError({ code, message }));

const normalizeName = (name: string): Effect.Effect<string, RoomError> => {
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === "everyone") {
    return fail(
      "invalid_request",
      "Bot names use Unicode letters and cannot be empty or 'everyone'.",
    );
  }
  return Effect.succeed(trimmed);
};

const parseOverrides = (raw: string): Effect.Effect<RoomMemberOverrides, RoomError> =>
  Effect.try({
    try: () => decodeUnknownJson(raw) as RoomMemberOverrides,
    catch: mapSqlError,
  });

const decodeSpec = (raw: string): Effect.Effect<BotTemplateSpec, RoomError> =>
  Effect.try({
    try: () => decodeSpecJson(raw),
    catch: mapSqlError,
  });

const botFromRow = Effect.fn("BotService.botFromRow")(function* (row: BotRow) {
  const baseline = yield* decodeSpec(row.baseline_json);
  const overrides = yield* parseOverrides(row.overrides_json);
  return {
    botId: row.bot_id,
    name: row.name,
    status: row.status === "deleted" ? ("deleted" as const) : ("active" as const),
    templateId: BotTemplateId.make(row.template_id),
    pinnedVersion: BotTemplateVersionNumber.make(Number(row.pinned_version)),
    baseline,
    overrides,
    standaloneThreadId:
      row.standalone_thread_id === null ? null : ThreadId.make(row.standalone_thread_id),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  } satisfies Bot;
});

const hydrateBotRow = Effect.fn("BotService.hydrateBotRow")(function* (
  sql: SqlClient.SqlClient,
  row: BotRow,
) {
  const base = yield* botFromRow(row);
  let standaloneThread: BotStandaloneThreadMeta | null = null;
  if (row.standalone_thread_id !== null) {
    const threadRows = yield* sql<{
      readonly thread_id: string;
      readonly project_id: string | null;
      readonly binding_kind: string;
    }>`
      SELECT thread_id, project_id, binding_kind
      FROM bot_threads
      WHERE bot_id = ${row.bot_id} AND thread_id = ${row.standalone_thread_id}
      LIMIT 1
    `.pipe(Effect.orElseSucceed(() => []));
    const activeThread = threadRows[0];
    if (activeThread !== undefined) {
      standaloneThread = {
        threadId: ThreadId.make(activeThread.thread_id),
        projectId:
          activeThread.project_id === null ? null : ProjectId.make(activeThread.project_id),
        bindingKind: activeThread.binding_kind === "scratch" ? "scratch" : "mounted",
      };
    }
  }
  const tplRows = yield* sql<{
    readonly status: string;
    readonly head_version: number;
    readonly source_json: string;
  }>`
    SELECT status, head_version, source_json
    FROM bot_templates
    WHERE template_id = ${row.template_id}
    LIMIT 1
  `.pipe(Effect.orElseSucceed(() => []));
  let latestTemplateVersion: BotTemplateVersionNumber | null = null;
  let templateUpgradeAvailable = false;
  const tpl = tplRows[0];
  if (tpl !== undefined && tpl.status === "active") {
    const source = yield* Effect.try({
      try: () => decodeTemplateSourceJson(tpl.source_json),
      catch: mapSqlError,
    }).pipe(Effect.option);
    if (Option.isSome(source) && source.value.kind !== "bot_snapshot") {
      latestTemplateVersion = BotTemplateVersionNumber.make(Number(tpl.head_version));
      templateUpgradeAvailable = Number(tpl.head_version) > Number(row.pinned_version);
    }
  }
  return {
    ...base,
    standaloneThread,
    latestTemplateVersion,
    templateUpgradeAvailable,
  } satisfies Bot;
});

const noteRowToNote = (row: NoteRow): BotNote => ({
  noteId: row.note_id,
  botId: row.bot_id,
  text: row.text,
  source: row.source === "bot" ? "bot" : row.source === "seed" ? "seed" : "person",
  createdAt: row.created_at,
});

const rawRuntimeLimit = (baseline: BotTemplateSpec, overrides: RoomMemberOverrides): RuntimeMode =>
  overrides.runtimeModeLimit !== undefined && overrides.runtimeModeLimit.mode === "override"
    ? overrides.runtimeModeLimit.value
    : baseline.runtimeModeLimit;

const effectiveConfig = (baseline: BotTemplateSpec, overrides: RoomMemberOverrides) =>
  resolveEffectiveMemberConfig(baseline, overrides, rawRuntimeLimit(baseline, overrides));

const byteLength = (value: string): number => new TextEncoder().encode(value).length;
const json = (value: unknown): string => JSON.stringify(value);

const loadRow = (sql: SqlClient.SqlClient, botId: string) =>
  sql<BotRow>`
    SELECT bot_id, name, name_key, status, template_id, pinned_version, baseline_json,
           overrides_json, standalone_thread_id, created_at, updated_at, deleted_at
    FROM bots
    WHERE bot_id = ${botId}
    LIMIT 1
  `.pipe(
    Effect.mapError(mapSqlError),
    Effect.map((rows) => rows[0]),
  );

const loadTemplate = Effect.fn("BotService.loadTemplate")(function* (
  sql: SqlClient.SqlClient,
  templateId: string,
  pinnedVersion: number | undefined,
) {
  const rows = yield* sql<{
    readonly template_id: string;
    readonly status: string;
    readonly head_version: number;
  }>`
    SELECT template_id, status, head_version
    FROM bot_templates
    WHERE template_id = ${templateId}
    LIMIT 1
  `.pipe(Effect.mapError(mapSqlError));
  const template = rows[0];
  if (template === undefined) {
    return yield* fail("not_found", `Bot template '${templateId}' was not found.`);
  }
  if (template.status !== "active") {
    return yield* fail(
      "conflict",
      `Bot template '${templateId}' is deleted and cannot be instantiated.`,
    );
  }
  const version = pinnedVersion ?? Number(template.head_version);
  const versionRows = yield* sql<{ readonly spec_json: string }>`
    SELECT spec_json
    FROM bot_template_versions
    WHERE template_id = ${templateId} AND version = ${version}
    LIMIT 1
  `.pipe(Effect.mapError(mapSqlError));
  const versionRow = versionRows[0];
  if (versionRow === undefined) {
    return yield* fail(
      "not_found",
      `Bot template '${templateId}' version ${version} was not found.`,
    );
  }
  const spec = yield* decodeSpec(versionRow.spec_json);
  return { version, specJson: versionRow.spec_json, spec } satisfies LoadedTemplate;
});

const insertBotTemplate = Effect.fn("BotService.insertBotTemplate")(function* (
  sql: SqlClient.SqlClient,
  params: {
    readonly templateId: string;
    readonly name: string;
    readonly specJson: string;
    readonly contentHash: string;
    readonly sourceJson: string;
    readonly now: string;
  },
) {
  yield* sql`
      INSERT INTO bot_templates (
        template_id, name, name_key, status, head_version, source_json,
        created_at, updated_at, deleted_at
      ) VALUES (
        ${params.templateId}, ${params.name}, ${params.name.toLowerCase()}, 'active', 1,
        ${params.sourceJson}, ${params.now}, ${params.now}, NULL
      )
    `;
  yield* sql`
      INSERT INTO bot_template_versions (
        template_id, version, spec_json, content_hash, change_note, created_at
      ) VALUES (
        ${params.templateId}, 1, ${params.specJson}, ${params.contentHash}, NULL, ${params.now}
      )
    `;
}, Effect.mapError(mapSqlError));

const deleteSnapshotTemplateIfUnreferenced = Effect.fn(
  "BotService.deleteSnapshotTemplateIfUnreferenced",
)(function* (sql: SqlClient.SqlClient, templateId: string) {
  const rows = yield* sql<{ readonly source_json: string }>`
      SELECT source_json FROM bot_templates WHERE template_id = ${templateId} LIMIT 1
    `.pipe(Effect.mapError(mapSqlError));
  const row = rows[0];
  if (row === undefined) return;
  const source = yield* Effect.try({
    try: () => decodeTemplateSourceJson(row.source_json),
    catch: mapSqlError,
  });
  if (source.kind !== "bot_snapshot") return;
  const botRefs = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM bots WHERE template_id = ${templateId}
    `.pipe(Effect.mapError(mapSqlError));
  if ((botRefs[0]?.count ?? 0) > 0) return;
  const instancesTable = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name = 'room_member_instances'
      LIMIT 1
    `.pipe(Effect.mapError(mapSqlError));
  if (instancesTable.length > 0) {
    const refs = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM room_member_instances
        WHERE template_id = ${templateId}
      `.pipe(Effect.mapError(mapSqlError));
    if ((refs[0]?.count ?? 0) > 0) return;
  }
  yield* sql`DELETE FROM bot_templates WHERE template_id = ${templateId}`.pipe(
    Effect.mapError(mapSqlError),
  );
});

const hostRuntimeModeFor = Effect.fn("BotService.hostRuntimeModeFor")(function* (
  threads: ThreadManagementService.ThreadManagementService["Service"] | undefined,
  hostThreadId: string | null,
  projectedMode: string | null,
) {
  if (hostThreadId !== null && threads !== undefined) {
    const maybeShell = yield* threads
      .getThreadShell(ThreadId.make(hostThreadId))
      .pipe(Effect.option);
    if (Option.isSome(maybeShell)) {
      const shell = maybeShell.value as
        | { readonly runtimeMode?: RuntimeMode; readonly deletedAt?: unknown }
        | null
        | undefined;
      if (
        (shell?.deletedAt === null || shell?.deletedAt === undefined) &&
        shell?.runtimeMode !== undefined
      ) {
        return shell.runtimeMode;
      }
    }
  }
  return Option.getOrElse(
    decodeRuntimeMode(projectedMode ?? ""),
    () => "approval-required" as const,
  );
});

const syncMemberships = Effect.fn("BotService.syncMemberships")(function* (
  sql: SqlClient.SqlClient,
  params: {
    readonly botId: string;
    readonly previousBaseline: BotTemplateSpec;
    readonly previousOverrides: RoomMemberOverrides;
    readonly previousPinnedVersion: number;
    readonly previousTemplateId: string;
    readonly previousName: string;
    readonly nextBaseline: BotTemplateSpec;
    readonly nextOverrides: RoomMemberOverrides;
    readonly nextPinnedVersion: number;
    readonly nextTemplateId: string;
    readonly nextName: string;
    readonly nextBaselineJson: string;
    readonly nextOverridesJson: string;
    readonly now: string;
    readonly orgCeiling: RuntimeMode | undefined;
    readonly threads: ThreadManagementService.ThreadManagementService["Service"] | undefined;
    readonly validationDeps: ModelValidationDependencies;
  },
) {
  const nameChanged = params.previousName !== params.nextName;
  const configChanged =
    canonicalJsonDigest({
      baseline: params.previousBaseline,
      overrides: params.previousOverrides,
      pinnedVersion: params.previousPinnedVersion,
      templateId: params.previousTemplateId,
    }) !==
    canonicalJsonDigest({
      baseline: params.nextBaseline,
      overrides: params.nextOverrides,
      pinnedVersion: params.nextPinnedVersion,
      templateId: params.nextTemplateId,
    });
  if (!nameChanged && !configChanged) return { clamps: [], stopFences: [] };
  const nextEffectiveBaseline = applyMemberOverridesToBaseline(
    params.nextBaseline,
    params.nextOverrides,
  );
  const validationContext = yield* loadModelValidationContext(params.validationDeps);
  const rows = yield* sql<MembershipSyncRow>`
    SELECT rmi.instance_id, rmi.room_id, rmi.display_name, rmi.display_name_source,
           rmi.status, r.runtime_mode_ceiling, r.archived_at, r.project_binding,
           r.paused, r.host_thread_id, host_pt.runtime_mode AS host_runtime_mode,
           rmi.baseline_json, rmi.overrides_json
    FROM room_member_instances rmi
    JOIN rooms r ON r.room_id = rmi.room_id
    LEFT JOIN orchestration_v2_projection_threads host_pt
      ON host_pt.thread_id = r.host_thread_id AND host_pt.deleted_at IS NULL
    WHERE rmi.source_bot_id = ${params.botId} AND rmi.status <> 'removed'
  `.pipe(Effect.mapError(mapSqlError));
  const clamps: Array<MembershipClamp> = [];
  const stopFences: Array<ThreadStopFence> = [];
  for (const row of rows) {
    const currentBaseline = yield* decodeSpec(row.baseline_json);
    const currentOverrides = yield* parseOverrides(row.overrides_json);
    const ceiling = Option.getOrElse(
      decodeRuntimeMode(row.runtime_mode_ceiling),
      () => "approval-required" as const,
    );
    const hostRuntimeMode = yield* hostRuntimeModeFor(
      params.threads,
      row.host_thread_id,
      row.host_runtime_mode,
    );
    const boundedCeiling = memberThreadRuntimeCeiling(ceiling, hostRuntimeMode, params.orgCeiling);
    const before = resolveEffectiveMemberConfig(currentBaseline, currentOverrides, boundedCeiling);
    const candidateAfter = resolveEffectiveMemberConfig(
      nextEffectiveBaseline,
      currentOverrides,
      boundedCeiling,
    );
    let projectModelValid = true;
    if (row.project_binding === "project") {
      const folders = yield* sql<{
        readonly project_id: string;
        readonly workspace_root: string | null;
      }>`
        SELECT f.project_id, p.workspace_root
        FROM room_folders f
        LEFT JOIN projection_projects p
          ON p.project_id = f.project_id AND p.deleted_at IS NULL
        WHERE f.room_id = ${row.room_id}
        ORDER BY f.sort_order ASC, f.project_id ASC
        LIMIT 1
      `.pipe(Effect.orElseSucceed(() => []));
      const folder = folders[0];
      projectModelValid =
        folder !== undefined &&
        validateModelSelection(validationContext, candidateAfter.defaultModel, {
          projectId: ProjectId.make(folder.project_id),
          allowProjectEnabled: false,
          workspaceRoot: folder.workspace_root ?? undefined,
        }).ok;
    }
    const appliedBaseline = projectModelValid
      ? nextEffectiveBaseline
      : { ...nextEffectiveBaseline, defaultModel: currentBaseline.defaultModel };
    const appliedBaselineJson = json(appliedBaseline);
    let nextDisplayName = row.display_name;
    if (nameChanged && row.display_name_source !== "custom") {
      const conflicts = yield* sql<{ readonly instance_id: string }>`
        SELECT instance_id FROM room_member_instances
        WHERE room_id = ${row.room_id} AND status <> 'removed'
          AND lower(display_name) = ${params.nextName.toLowerCase()}
          AND instance_id <> ${row.instance_id}
        LIMIT 1
      `.pipe(Effect.mapError(mapSqlError));
      if (conflicts.length > 0) {
        return yield* fail(
          "conflict",
          `An active member named '${params.nextName}' already exists in room '${row.room_id}'.`,
        );
      }
      nextDisplayName = params.nextName;
    }
    const after = resolveEffectiveMemberConfig(appliedBaseline, currentOverrides, boundedCeiling);
    yield* sql`
      UPDATE room_member_instances
      SET display_name = ${nextDisplayName}, template_id = ${params.nextTemplateId},
          pinned_version = ${params.nextPinnedVersion}, baseline_json = ${appliedBaselineJson},
          overrides_json = ${json(currentOverrides)}, updated_at = ${params.now}
      WHERE room_id = ${row.room_id} AND instance_id = ${row.instance_id}
    `.pipe(Effect.mapError(mapSqlError));
    yield* sql`
      UPDATE rooms
      SET route_generation = route_generation + 1,
          metadata_version = metadata_version + ${row.display_name_source !== "custom" && nameChanged ? 1 : 0},
          updated_at = ${params.now}
      WHERE room_id = ${row.room_id}
    `.pipe(Effect.mapError(mapSqlError));
    const revokeMcp = before.allowMcp && !after.allowMcp;
    const modelChanged = !modelSelectionsEqual(before.defaultModel, after.defaultModel);
    const modeChanged = before.effectiveRuntimeModeLimit !== after.effectiveRuntimeModeLimit;
    const propagationAllowed =
      row.status === "active" &&
      row.archived_at === null &&
      row.project_binding === "project" &&
      row.paused === 0;
    const raising = isRuntimeModeAbove(
      after.effectiveRuntimeModeLimit,
      before.effectiveRuntimeModeLimit,
    );
    const clampNeeded = propagationAllowed
      ? modeChanged || revokeMcp || modelChanged
      : (modeChanged && !raising) || revokeMcp || modelChanged;
    if (clampNeeded) {
      clamps.push({
        roomId: row.room_id,
        instanceId: row.instance_id,
        previousCeiling: before.effectiveRuntimeModeLimit,
        targetCeiling: after.effectiveRuntimeModeLimit,
        revokeMcp,
        ...(modelChanged
          ? { modelUpdate: { previous: before.defaultModel, next: after.defaultModel } }
          : {}),
      });
    }
    if (propagationAllowed) {
      const roomStateRows = yield* sql<{
        readonly epoch: number;
        readonly route_generation: number;
      }>`
        SELECT epoch, route_generation FROM rooms WHERE room_id = ${row.room_id} LIMIT 1
      `.pipe(Effect.mapError(mapSqlError));
      const roomDispatchRows = yield* collectAndTombstoneRoomDispatchThreads(sql, {
        roomId: row.room_id,
        nowIso: params.now,
      }).pipe(Effect.mapError(mapSqlError));
      for (const dispatchRow of roomDispatchRows) {
        if (dispatchRow.thread_id.startsWith("pending:")) continue;
        const read =
          params.threads === undefined
            ? { records: null, captureUnknown: true as const }
            : yield* params.threads
                .getThreadRecords(ThreadId.make(dispatchRow.thread_id), [
                  "runs",
                  "providerThreads",
                  "providerTurns",
                ])
                .pipe(
                  Effect.map((records) => ({ records, captureUnknown: false as const })),
                  Effect.catchCause(() =>
                    Effect.succeed({ records: null, captureUnknown: true as const }),
                  ),
                );
        const fence = captureThreadStopFence({
          threadId: ThreadId.make(dispatchRow.thread_id),
          records: read.records as unknown as ThreadStopRecords,
          captureUnknown: read.captureUnknown,
          roomId: row.room_id as RoomId,
          epoch: roomStateRows[0]?.epoch ?? 0,
          routeGeneration: roomStateRows[0]?.route_generation ?? 0,
        });
        stopFences.push(fence);
        yield* persistThreadStopIntent(sql, fence, {
          stopDelegatedTasks: true,
          reason: "Bot configuration changed",
          nowIso: params.now,
        }).pipe(Effect.mapError(mapSqlError));
      }
    }
  }
  return { clamps, stopFences };
});
const seedNotes = Effect.fn("BotService.seedNotes")(function* (
  sql: SqlClient.SqlClient,
  botId: string,
  spec: BotTemplateSpec,
  copySeedNotes: boolean,
  now: string,
) {
  if (!copySeedNotes) return;
  const seen = new Set<string>();
  let total = 0;
  for (const raw of spec.seedNotes) {
    const text = raw.trim();
    if (text.length === 0 || seen.has(text)) continue;
    seen.add(text);
    const bytes = byteLength(text);
    if (total + bytes > BOT_MEMORY_MAX_BYTES) {
      return yield* fail(
        "invalid_request",
        `Bot memory is limited to ${BOT_MEMORY_MAX_BYTES} bytes.`,
      );
    }
    total += bytes;
    yield* sql`
      INSERT OR IGNORE INTO bot_memory_notes (note_id, bot_id, text, source, created_at)
      VALUES (${`note:${NodeCrypto.randomUUID()}`}, ${botId}, ${text}, 'seed', ${now})
    `.pipe(Effect.mapError(mapSqlError));
  }
});

const standaloneClampPlan = (
  threadId: string | null,
  previousBaseline: BotTemplateSpec,
  previousOverrides: RoomMemberOverrides,
  nextBaseline: BotTemplateSpec,
  nextOverrides: RoomMemberOverrides,
): ClampPlan["standalone"] => {
  if (threadId === null) return null;
  const before = resolveEffectiveMemberConfig(
    previousBaseline,
    previousOverrides,
    rawRuntimeLimit(previousBaseline, previousOverrides),
  );
  const after = resolveEffectiveMemberConfig(
    nextBaseline,
    nextOverrides,
    rawRuntimeLimit(nextBaseline, nextOverrides),
  );
  const revokeMcp = before.allowMcp && !after.allowMcp;
  const modelChanged = !modelSelectionsEqual(before.defaultModel, after.defaultModel);
  if (
    !isRuntimeModeAbove(before.effectiveRuntimeModeLimit, after.effectiveRuntimeModeLimit) &&
    !revokeMcp &&
    !modelChanged
  ) {
    return null;
  }
  return {
    targetCeiling: after.effectiveRuntimeModeLimit,
    revokeMcp,
    ...(modelChanged
      ? { modelUpdate: { previous: before.defaultModel, next: after.defaultModel } }
      : {}),
  };
};

const makeBotService = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const modelValidationDeps: ModelValidationDependencies = {
    settings: serverSettings,
    providerRegistry,
  };
  const maybeManagedFolders = yield* Effect.serviceOption(
    ManagedProjectFolders.ManagedProjectFolders,
  );
  const maybeThreads = yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService);
  const maybeOrchestrator = yield* Effect.serviceOption(Orchestrator.OrchestratorV2);
  const maybeProviderSessions = yield* Effect.serviceOption(
    ProviderSessionManager.ProviderSessionManagerV2,
  );
  const maybeMcpRegistry = yield* Effect.serviceOption(McpSessionRegistry.McpSessionRegistry);
  const maybeMcpGateway = yield* Effect.serviceOption(McpGateway.McpGateway);
  const maybeIsolatedSessions = yield* Effect.serviceOption(IsolatedTurnSessionPort);
  const writeLock = Option.getOrElse(yield* Effect.serviceOption(RoomWriteLock.RoomWriteLock), () =>
    RoomWriteLock.makeRoomWriteLock(),
  );
  const threadModeRaise = yield* makeRoomThreadModeRaise(serverSettings);
  const authorize = (action: RoomActionName) =>
    authorizeRoomAction(action).pipe(
      Effect.mapError((error) => new RoomError({ code: "forbidden", message: error.message })),
    );

  const resolveThreads = () => {
    if (Option.isSome(maybeThreads)) return maybeThreads.value;
    if (Option.isSome(maybeOrchestrator)) {
      const orch = maybeOrchestrator.value;
      return {
        dispatch: (command: unknown) => orch.dispatch(command as never),
        getThreadRecords: (threadId: ThreadId, fields: ReadonlyArray<string>, filter?: unknown) =>
          orch.getThreadRecords(threadId, fields as never, filter as never),
        getThreadShell: (threadId: ThreadId) =>
          orch.getThreadRecords(threadId, []).pipe(
            Effect.map((records) => records.thread),
            Effect.orElseSucceed(() => null),
          ),
      } as unknown as ThreadManagementService.ThreadManagementService["Service"];
    }
    return undefined;
  };

  const lockBot = <A, E, R>(
    botId: string,
    effectOrThunk: Effect.Effect<A, E, R> | (() => Effect.Effect<A, E, R>),
  ) => {
    const effect = typeof effectOrThunk === "function" ? effectOrThunk() : effectOrThunk;
    return writeLock.withRoomWrite(`bot:${botId}`, effect);
  };

  const withRoomWrites = <A, E, R>(
    roomIds: ReadonlyArray<string>,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> => {
    const sorted = Array.from(new Set(roomIds)).sort();
    return sorted.reduceRight((inner, roomId) => writeLock.withRoomWrite(roomId, inner), effect);
  };

  const requireBotRow = Effect.fn("BotService.requireBotRow")(function* (botId: string) {
    const row = yield* loadRow(sql, botId);
    if (row === undefined) return yield* fail("not_found", `Bot '${botId}' was not found.`);
    return yield* hydrateBotRow(sql, row);
  });

  const requireActiveBotRow = Effect.fn("BotService.requireActiveBotRow")(function* (
    botId: string,
  ) {
    const row = yield* loadRow(sql, botId);
    if (row === undefined) return yield* fail("not_found", `Bot '${botId}' was not found.`);
    if (row.status === "deleted") return yield* fail("conflict", `Bot '${botId}' is deleted.`);
    return yield* hydrateBotRow(sql, row);
  });

  const checkReceipt = (
    commandId: string | undefined,
    scopeId: string,
    action: string,
    requestHash: string,
  ): Effect.Effect<unknown, RoomError> => {
    const trimmed = commandId?.trim();
    if (trimmed === undefined || trimmed.length === 0) return Effect.undefined;
    return sql<ReceiptRow>`
      SELECT domain, scope_id, action, request_hash, result_json
      FROM room_command_receipts
      WHERE command_id = ${trimmed}
      LIMIT 1
    `.pipe(
      Effect.mapError(mapSqlError),
      Effect.flatMap((rows) => {
        const row = rows[0];
        if (row === undefined) return Effect.undefined;
        if (
          row.domain !== "room" ||
          row.scope_id !== scopeId ||
          row.action !== action ||
          row.request_hash !== requestHash
        ) {
          return fail(
            "conflict",
            `commandId '${trimmed}' was already used for a different action or payload.`,
          );
        }
        return Effect.try({
          try: () => decodeUnknownJson(row.result_json) as unknown,
          catch: mapSqlError,
        });
      }),
    );
  };

  const saveReceipt = (params: {
    readonly commandId: string;
    readonly scopeId: string;
    readonly action: string;
    readonly requestHash: string;
    readonly result: unknown;
    readonly createdAt: string;
  }): Effect.Effect<void, RoomError> =>
    sql`
      INSERT INTO room_command_receipts (
        command_id, domain, scope_id, action, request_hash, result_json, created_at
      ) VALUES (
        ${params.commandId}, 'room', ${params.scopeId}, ${params.action},
        ${params.requestHash}, ${encodeUnknownJson(params.result)}, ${params.createdAt}
      )
    `.pipe(Effect.asVoid, Effect.mapError(mapSqlError));

  const RECEIPT_WRAPPER_KEY = "__n9BotReceiptVersion";
  const withReceiptOutcome = <A>(params: {
    readonly commandId: string | undefined;
    readonly scopeId: string;
    readonly action: string;
    readonly requestPayload: unknown;
    readonly execute: (
      now: string,
    ) => Effect.Effect<{ readonly value: A; readonly postCommit?: ClampPlan }, RoomError>;
  }): Effect.Effect<ReceiptOutcome<A>, RoomError> =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const commandId = params.commandId?.trim();
          const requestHash = canonicalJsonDigest(params.requestPayload);
          if (commandId !== undefined && commandId.length > 0) {
            const rows = yield* sql<ReceiptRow>`
            SELECT domain, scope_id, action, request_hash, result_json
            FROM room_command_receipts
            WHERE command_id = ${commandId}
            LIMIT 1
          `.pipe(Effect.mapError(mapSqlError));
            const row = rows[0];
            if (row !== undefined) {
              if (
                row.domain !== "room" ||
                row.scope_id !== params.scopeId ||
                row.action !== params.action ||
                row.request_hash !== requestHash
              ) {
                return yield* fail(
                  "conflict",
                  `commandId '${commandId}' was already used for a different action or payload.`,
                );
              }
              const decoded = yield* Effect.try({
                try: () => decodeUnknownJson(row.result_json) as unknown,
                catch: mapSqlError,
              });
              if (
                typeof decoded === "object" &&
                decoded !== null &&
                (decoded as Record<string, unknown>)[RECEIPT_WRAPPER_KEY] === 1
              ) {
                const envelope = decoded as {
                  readonly result: unknown;
                  readonly postCommit?: ClampPlan;
                };
                return {
                  value: envelope.result as A,
                  replayed: true,
                  postCommit: envelope.postCommit,
                };
              }
              return { value: decoded as A, replayed: true, postCommit: undefined };
            }
          }
          const now = yield* nowIso;
          const out = yield* params.execute(now);
          if (commandId !== undefined && commandId.length > 0) {
            yield* saveReceipt({
              commandId,
              scopeId: params.scopeId,
              action: params.action,
              requestHash,
              result:
                out.postCommit === undefined
                  ? out.value
                  : { [RECEIPT_WRAPPER_KEY]: 1, result: out.value, postCommit: out.postCommit },
              createdAt: now,
            });
          }
          return { value: out.value, replayed: false, postCommit: out.postCommit };
        }),
      )
      .pipe(Effect.mapError(mapSqlError));

  const syncThreadRuntimeMode = Effect.fn("BotService.syncThreadRuntimeMode")(function* (
    threads: ThreadManagementService.ThreadManagementService["Service"],
    threadId: ThreadId,
    previousCeiling: RuntimeMode,
    nextCeiling: RuntimeMode,
    elevated: boolean,
    options: { readonly allowRaise?: boolean } = {},
  ) {
    const records = yield* threads.getThreadRecords(threadId, []).pipe(Effect.option);
    if (Option.isNone(records)) return;
    const shell = (
      records.value as
        | { readonly thread?: { readonly runtimeMode?: RuntimeMode } }
        | null
        | undefined
    )?.thread;
    const current = shell?.runtimeMode;
    if (current === undefined) return;
    const target = threadRuntimeModeTransition({
      currentRuntimeMode: current,
      previousCeiling,
      nextCeiling,
      elevated,
      ...(options.allowRaise === false ? { allowRaise: false } : {}),
    });
    if (target === null) return;
    yield* threads
      .dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make(`bot-clamp:${threadId}:${target}:${NodeCrypto.randomUUID()}`),
        threadId,
        runtimeMode: target,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Bot member thread runtime mode clamp failed.", {
            threadId,
            runtimeMode: target,
            cause,
          }).pipe(Effect.andThen(threadModeRaise.refused({ threadId, mode: current, target }))),
        ),
      );
  });

  const readRuntimeModeContext = Effect.fn("BotService.readRuntimeModeContext")(function* (
    roomId: string,
    instanceId: string,
  ) {
    const rows = yield* sql<{
      readonly runtime_mode_ceiling: string;
      readonly archived_at: string | null;
      readonly project_binding: string;
      readonly status: string;
      readonly paused: number;
      readonly host_thread_id: string | null;
      readonly host_runtime_mode: string | null;
      readonly baseline_json: string;
      readonly overrides_json: string;
      readonly folder_access_json: string;
    }>`
      SELECT r.runtime_mode_ceiling, r.archived_at, r.project_binding, rmi.status, r.paused,
             r.host_thread_id, host_pt.runtime_mode AS host_runtime_mode,
             rmi.baseline_json, rmi.overrides_json, rmi.folder_access_json
      FROM rooms r
      JOIN room_member_instances rmi ON rmi.room_id = r.room_id
      LEFT JOIN orchestration_v2_projection_threads host_pt
        ON host_pt.thread_id = r.host_thread_id AND host_pt.deleted_at IS NULL
      WHERE r.room_id = ${roomId} AND rmi.instance_id = ${instanceId}
      LIMIT 1
    `.pipe(Effect.orElseSucceed(() => []));
    const row = rows[0];
    if (row === undefined) return null;
    const baseline = decodeBaselineOption(row.baseline_json);
    const overrides = decodeOverridesOption(row.overrides_json);
    if (Option.isNone(baseline) || Option.isNone(overrides)) return null;
    const folderAccess = Option.getOrElse(
      decodeFolderAccessOption(row.folder_access_json),
      (): MemberFolderAccess => ({ kind: "none" }),
    );
    const folderRows = yield* sql<{ readonly project_id: string; readonly access: string }>`
      SELECT project_id, access FROM room_folders
      WHERE room_id = ${roomId}
      ORDER BY sort_order ASC, project_id ASC
    `.pipe(Effect.orElseSucceed(() => []));
    const mounts = folderRows.map((folder) => ({
      projectId: ProjectId.make(folder.project_id),
      access: folder.access === "read-only" ? ("read-only" as const) : ("read-write" as const),
    }));
    const boundProjectId =
      row.project_binding === "project" ? (mounts[0]?.projectId ?? null) : null;
    const effectiveFolders =
      boundProjectId === null
        ? effectiveInstanceFolders(mounts, folderAccess)
        : effectiveInstanceFoldersForBoundProject(mounts, folderAccess, boundProjectId);
    const allowedByProject = new Map(
      effectiveFolders.map((entry) => [String(entry.projectId), entry.access] as const),
    );
    const hostRuntimeMode = yield* hostRuntimeModeFor(
      resolveThreads(),
      row.host_thread_id,
      row.host_runtime_mode,
    );
    return {
      status: row.status,
      archived: row.archived_at !== null,
      paused: row.paused === 1,
      projectBinding: row.project_binding,
      ceiling: memberThreadRuntimeCeiling(
        Option.getOrElse(
          decodeRuntimeMode(row.runtime_mode_ceiling),
          () => "approval-required" as const,
        ),
        hostRuntimeMode,
        serverSettings.managedPolicy?.limits?.maxRuntimeMode,
      ),
      baseline: baseline.value,
      overrides: overrides.value,
      allowedByProject,
    };
  });

  const applyClampPlan = Effect.fn("BotService.applyClampPlan")(function* (
    plan: ClampPlan,
    options: { readonly replayed?: boolean } = {},
  ) {
    const replayed = options.replayed === true;
    const threads = resolveThreads();
    const mcpServices = {
      ...(Option.isSome(maybeProviderSessions)
        ? { providerSessions: maybeProviderSessions.value }
        : {}),
      ...(Option.isSome(maybeMcpRegistry) ? { mcpRegistry: maybeMcpRegistry.value } : {}),
      ...(Option.isSome(maybeMcpGateway) ? { gateway: maybeMcpGateway.value } : {}),
    };
    const protectedStandaloneThreads = new Set<string>();
    if (replayed) {
      const currentBot = yield* loadRow(sql, plan.botId).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (currentBot !== undefined && currentBot.status === "active") {
        if (currentBot.standalone_thread_id !== null) {
          protectedStandaloneThreads.add(currentBot.standalone_thread_id);
        }
        const activeBotThreads = yield* sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM bot_threads
          WHERE bot_id = ${plan.botId} AND status = 'active'
        `.pipe(Effect.orElseSucceed(() => []));
        for (const row of activeBotThreads) {
          protectedStandaloneThreads.add(row.thread_id);
        }
      }
    }
    if (Option.isSome(maybeIsolatedSessions)) {
      for (const entry of plan.stopIsolatedRooms ?? []) {
        const roomId = typeof entry === "string" ? entry : entry.roomId;
        const shouldStop = !replayed
          ? true
          : typeof entry === "string"
            ? false
            : yield* shouldReplayStopIsolatedSessions(sql, roomId, {
                stopIsolatedSessions: true,
                routeGeneration: entry.routeGeneration,
                cancelledRoundIds: entry.cancelledRoundIds,
              }).pipe(Effect.orElseSucceed(() => false));
        if (!shouldStop) continue;
        yield* maybeIsolatedSessions.value
          .stopSessionsForRoom(roomId)
          .pipe(Effect.orElseSucceed(() => []));
      }
    }
    if (threads !== undefined) {
      for (const fence of plan.stopFences ?? []) {
        if (replayed && protectedStandaloneThreads.has(fence.threadId)) continue;
        yield* executeThreadStop({
          fence,
          effectId: roomStopEffectId(fence),
          threads,
          ...mcpServices,
          stopDelegatedTasks: true,
          reason: plan.stopReason ?? "Bot configuration changed",
          waitTimeoutMs: ROOM_STOP_WAIT_TIMEOUT_MS,
        }).pipe(
          Effect.catchCause(() =>
            Effect.succeed({ status: "unconfirmed" as const, forced: false }),
          ),
        );
      }
    }
    for (const threadId of plan.revokeThreads ?? []) {
      if (replayed) {
        if (protectedStandaloneThreads.has(threadId)) continue;
        const activeRoomBinding = yield* sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM room_instance_threads
          WHERE thread_id = ${threadId} AND binding_status = 'active'
          LIMIT 1
        `.pipe(Effect.orElseSucceed(() => []));
        if (activeRoomBinding.length > 0) continue;
      }
      yield* revokeThreadMcpAccess(threadId, mcpServices).pipe(Effect.ignore);
    }
    if (threads === undefined) return;
    const validationContext = yield* loadModelValidationContext(modelValidationDeps);
    for (const entry of plan.memberships) {
      const live = yield* readRuntimeModeContext(entry.roomId, entry.instanceId);
      const modeSyncAllowed =
        live !== null &&
        live.status === "active" &&
        !live.archived &&
        !live.paused &&
        live.projectBinding === "project";
      const liveCeiling =
        live === null
          ? null
          : resolveEffectiveMemberConfig(live.baseline, live.overrides, live.ceiling)
              .effectiveRuntimeModeLimit;
      const rows = yield* sql<{
        readonly thread_id: string;
        readonly project_id: string;
        readonly binding_kind: string;
      }>`
        SELECT thread_id, project_id, binding_kind FROM room_instance_threads
        WHERE room_id = ${entry.roomId} AND instance_id = ${entry.instanceId}
          AND binding_status = 'active'
      `.pipe(Effect.orElseSucceed(() => []));
      const updates: Array<ThreadModelUpdate> = [];
      for (const row of rows) {
        if (row.thread_id.startsWith("pending:")) continue;
        const threadId = ThreadId.make(row.thread_id);
        if (entry.revokeMcp) {
          yield* revokeThreadMcpAccess(threadId, mcpServices).pipe(Effect.ignore);
        }
        if (entry.modelUpdate !== undefined && live !== null) {
          let modelAllowed = true;
          if (live.projectBinding === "project") {
            const workspaces = yield* sql<{ readonly workspace_root: string | null }>`
              SELECT workspace_root FROM projection_projects
              WHERE project_id = ${row.project_id} AND deleted_at IS NULL
              LIMIT 1
            `.pipe(Effect.orElseSucceed(() => []));
            modelAllowed = validateModelSelection(validationContext, entry.modelUpdate.next, {
              projectId: ProjectId.make(row.project_id),
              allowProjectEnabled: false,
              workspaceRoot: workspaces[0]?.workspace_root ?? undefined,
            }).ok;
          }
          if (modelAllowed) {
            const update = threadModelUpdate(
              threadId,
              entry.modelUpdate.previous,
              entry.modelUpdate.next,
              {
                roomId: RoomId.make(entry.roomId),
                instanceId: RoomMemberInstanceId.make(entry.instanceId),
              },
            );
            if (update !== null) updates.push(update);
          } else {
            yield* Effect.logWarning(
              "BotService: skipped member thread model sync for project-disabled model",
              { roomId: entry.roomId, threadId },
            );
          }
        }
        if (live !== null && liveCeiling !== null) {
          const upwardAllowed = modeSyncAllowed && !replayed && liveCeiling === entry.targetCeiling;
          const previousCeiling = upwardAllowed
            ? (entry.previousCeiling ?? entry.targetCeiling)
            : liveCeiling;
          yield* syncThreadRuntimeMode(
            threads,
            threadId,
            previousCeiling,
            liveCeiling,
            threadAllowsElevatedRuntimeMode(
              row.binding_kind,
              live.allowedByProject.get(row.project_id),
            ),
            { allowRaise: upwardAllowed },
          );
        }
      }
      yield* dispatchThreadModelSelectionUpdates({
        threads,
        updates,
        validation: modelValidationDeps,
      });
    }
    const standalone = plan.standalone;
    if (standalone !== null) {
      const rows = yield* sql<{ readonly thread_id: string; readonly project_id: string | null }>`
        SELECT thread_id, project_id FROM bot_threads
        WHERE bot_id = ${plan.botId} AND status = 'active'
      `.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("BotService: failed to read standalone bot threads", {
            botId: plan.botId,
            cause: String(cause),
          }).pipe(
            Effect.as(
              [] as ReadonlyArray<{
                readonly thread_id: string;
                readonly project_id: string | null;
              }>,
            ),
          ),
        ),
      );
      const botRows = yield* sql<{
        readonly baseline_json: string;
        readonly overrides_json: string;
      }>`
        SELECT baseline_json, overrides_json FROM bots WHERE bot_id = ${plan.botId} LIMIT 1
      `.pipe(Effect.orElseSucceed(() => []));
      const botRow = botRows[0];
      const liveBaseline =
        botRow === undefined ? Option.none() : decodeBaselineOption(botRow.baseline_json);
      const liveOverrides =
        botRow === undefined ? Option.none() : decodeOverridesOption(botRow.overrides_json);
      const liveStandaloneCeiling =
        Option.isSome(liveBaseline) && Option.isSome(liveOverrides)
          ? resolveEffectiveMemberConfig(
              liveBaseline.value,
              liveOverrides.value,
              rawRuntimeLimit(liveBaseline.value, liveOverrides.value),
              serverSettings.managedPolicy?.limits?.maxRuntimeMode,
            ).effectiveRuntimeModeLimit
          : null;
      const updates: Array<ThreadModelUpdate> = [];
      for (const row of rows) {
        const threadId = ThreadId.make(row.thread_id);
        if (standalone.revokeMcp) {
          yield* revokeThreadMcpAccess(threadId, mcpServices).pipe(Effect.ignore);
        }
        if (standalone.modelUpdate !== undefined) {
          let modelAllowed = false;
          if (row.project_id === null) {
            yield* Effect.logWarning(
              "BotService: skipped standalone thread model sync for missing project",
              { threadId },
            );
          } else {
            const workspaces:
              | {
                  readonly kind: "ok";
                  readonly rows: ReadonlyArray<{ readonly workspace_root: string | null }>;
                }
              | { readonly kind: "error" } = yield* sql<{ readonly workspace_root: string | null }>`
                SELECT workspace_root FROM projection_projects
                WHERE project_id = ${row.project_id} AND deleted_at IS NULL
                LIMIT 1
              `.pipe(
              Effect.map(
                (
                  workspaceRows,
                ): {
                  readonly kind: "ok";
                  readonly rows: ReadonlyArray<{ readonly workspace_root: string | null }>;
                } => ({
                  kind: "ok",
                  rows: workspaceRows,
                }),
              ),
              Effect.catchCause((cause) =>
                Effect.logWarning("BotService: failed to read standalone thread project", {
                  threadId,
                  projectId: row.project_id,
                  cause: String(cause),
                }).pipe(Effect.as({ kind: "error" as const })),
              ),
            );
            if (workspaces.kind === "error") {
              modelAllowed = false;
            } else if (workspaces.rows.length === 0) {
              yield* Effect.logWarning(
                "BotService: skipped standalone thread model sync for missing project",
                { threadId, projectId: row.project_id },
              );
            } else {
              modelAllowed = validateModelSelection(
                validationContext,
                standalone.modelUpdate.next,
                {
                  projectId: ProjectId.make(row.project_id),
                  allowProjectEnabled: false,
                  workspaceRoot: workspaces.rows[0]?.workspace_root ?? undefined,
                },
              ).ok;
              if (!modelAllowed) {
                yield* Effect.logWarning(
                  "BotService: skipped standalone thread model sync for project-disabled model",
                  { threadId, projectId: row.project_id },
                );
              }
            }
          }
          if (modelAllowed) {
            const update = threadModelUpdate(
              threadId,
              standalone.modelUpdate.previous,
              standalone.modelUpdate.next,
            );
            if (update !== null) updates.push(update);
          }
        }
        if (liveStandaloneCeiling !== null) {
          yield* syncThreadRuntimeMode(
            threads,
            threadId,
            liveStandaloneCeiling,
            liveStandaloneCeiling,
            true,
            { allowRaise: false },
          );
        }
      }
      yield* dispatchThreadModelSelectionUpdates({
        threads,
        updates,
        validation: modelValidationDeps,
      });
    }
  });

  const allocateStandaloneThread = Effect.fn("BotService.allocateStandaloneThread")(function* (
    bot: Bot,
    projectIdInput: ProjectId | undefined,
  ) {
    const threadId = ThreadId.make(`thread:${NodeCrypto.randomUUID()}`);
    let projectId: ProjectId;
    let scratchDir: string | null = null;
    let bindingKind: "mounted" | "scratch" = "mounted";
    if (projectIdInput !== undefined) {
      const rows = yield* sql<{ readonly project_id: string }>`
        SELECT project_id FROM projection_projects
        WHERE project_id = ${projectIdInput} AND deleted_at IS NULL
        LIMIT 1
      `.pipe(Effect.mapError(mapSqlError));
      const row = rows[0];
      if (row === undefined) {
        return yield* fail("not_found", `Project folder '${projectIdInput}' was not found.`);
      }
      projectId = ProjectId.make(row.project_id);
    } else if (Option.isSome(maybeManagedFolders)) {
      const ensured = yield* maybeManagedFolders.value.ensureScratchProject.pipe(
        Effect.mapError(toRoomError("ensure a scratch project for the Bot")),
      );
      const folder = yield* maybeManagedFolders.value
        .folderForThread({ projectId: ensured.projectId, threadId, text: bot.name })
        .pipe(Effect.mapError(toRoomError("allocate a scratch folder for the Bot")));
      if (Option.isNone(folder) || folder.value.trim().length === 0) {
        return yield* fail(
          "internal",
          "Failed to allocate an isolated scratch folder for the Bot session.",
        );
      }
      projectId = ensured.projectId;
      scratchDir = folder.value.trim();
      bindingKind = "scratch";
    } else {
      const rows = yield* sql<{ readonly project_id: string }>`
        SELECT project_id FROM projection_projects
        WHERE deleted_at IS NULL
        ORDER BY created_at ASC, project_id ASC
        LIMIT 1
      `.pipe(Effect.mapError(mapSqlError));
      const row = rows[0];
      if (row === undefined) {
        return yield* fail(
          "invalid_request",
          "Choose a project folder for the Bot's standalone session.",
        );
      }
      projectId = ProjectId.make(row.project_id);
    }
    const now = yield* nowIso;
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            DELETE FROM room_member_pending_model_sync
            WHERE thread_id IN (
              SELECT thread_id FROM bot_threads
              WHERE bot_id = ${bot.botId} AND status = 'active'
            )
               OR thread_id = (
                 SELECT standalone_thread_id FROM bots
                 WHERE bot_id = ${bot.botId} AND standalone_thread_id IS NOT NULL
               )
          `;
          yield* sql`
            UPDATE bot_threads SET status = 'rotated', rotated_at = ${now}
            WHERE bot_id = ${bot.botId} AND status = 'active'
          `;
          yield* sql`
            INSERT INTO bot_threads (bot_id, thread_id, project_id, binding_kind, status, created_at, rotated_at)
            VALUES (${bot.botId}, ${threadId}, ${projectId}, ${bindingKind}, 'active', ${now}, NULL)
          `;
          yield* sql`
            UPDATE bots SET standalone_thread_id = ${threadId}, updated_at = ${now}
            WHERE bot_id = ${bot.botId}
          `;
        }),
      )
      .pipe(Effect.mapError(mapSqlError));
    return { threadId, projectId, scratchDir, bindingKind } satisfies StandaloneTarget;
  });

  const createStandaloneThread = (
    threads: ThreadManagementService.ThreadManagementService["Service"],
    bot: Bot,
    target: StandaloneTarget,
  ) => {
    const effective = effectiveConfig(bot.baseline, bot.overrides);
    const runtimeMode = memberThreadRuntimeCeiling(
      effective.rawRuntimeModeLimit,
      undefined,
      serverSettings.managedPolicy?.limits?.maxRuntimeMode,
    );
    return threads
      .dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "server",
        commandId: CommandId.make(
          `bot-standalone:${bot.botId}:${target.threadId}:${NodeCrypto.randomUUID()}`,
        ),
        threadId: target.threadId,
        projectId: target.projectId,
        title: bot.name,
        titleRenamed: true,
        modelSelection: effective.defaultModel,
        runtimeMode,
        interactionMode: "default",
        branch: null,
        worktreePath: target.scratchDir,
      })
      .pipe(Effect.asVoid, Effect.mapError(toRoomError("create the Bot's standalone thread")));
  };

  const getThreadShellInfo = Effect.fn("BotService.getThreadShellInfo")(function* (
    threads: ThreadManagementService.ThreadManagementService["Service"],
    threadId: ThreadId,
  ) {
    if (typeof threads.getThreadShell !== "function") return undefined;
    const maybeShell = yield* threads.getThreadShell(threadId).pipe(Effect.option);
    if (Option.isNone(maybeShell)) return null;
    const value = maybeShell.value as { readonly deletedAt?: unknown } | null | undefined;
    return value ?? null;
  });

  const renderBotContext = (bot: Bot, notes: ReadonlyArray<Pick<BotNote, "text">>) => {
    const effective = effectiveConfig(bot.baseline, bot.overrides);
    const lines = [
      "Bot identity:",
      `Name: ${bot.name}`,
      `Bot ID: ${bot.botId}`,
      `Persona: ${effective.persona}`,
      ...(effective.systemPrompt !== null ? [`System prompt: ${effective.systemPrompt}`] : []),
      ...(effective.specialty !== null ? [`Specialty: ${effective.specialty}`] : []),
      notes.length === 0 ? "Bot memory: (none)" : "Bot memory:",
      ...notes.map((note) => `- ${note.text}`),
    ];
    const text = lines.join("\n");
    return botContextBlockRecord(
      {
        botId: bot.botId,
        name: bot.name,
        persona: effective.persona,
        text,
        blockHash: canonicalJsonDigest({ botId: bot.botId, name: bot.name, text }),
      },
      bot.name,
    );
  };

  const readBotNotes = (botId: string) =>
    sql<NoteRow>`
      SELECT note_id, bot_id, text, source, created_at
      FROM bot_memory_notes
      WHERE bot_id = ${botId}
      ORDER BY created_at ASC, note_id ASC
    `.pipe(
      Effect.mapError(mapSqlError),
      Effect.map((rows) => rows.map(noteRowToNote)),
    );

  const list: BotServiceShape["list"] = Effect.fn("BotService.list")(function* (input) {
    yield* authorize(BOT_WS_METHODS.botsList);
    const rows = yield* (
      input.includeDeleted === true
        ? sql<BotRow>`
            SELECT bot_id, name, name_key, status, template_id, pinned_version, baseline_json,
                   overrides_json, standalone_thread_id, created_at, updated_at, deleted_at
            FROM bots
            ORDER BY name_key ASC, bot_id ASC
          `
        : sql<BotRow>`
            SELECT bot_id, name, name_key, status, template_id, pinned_version, baseline_json,
                   overrides_json, standalone_thread_id, created_at, updated_at, deleted_at
            FROM bots
            WHERE status <> 'deleted'
            ORDER BY name_key ASC, bot_id ASC
          `
    ).pipe(Effect.mapError(mapSqlError));
    const bots = yield* Effect.forEach(rows, (row) => hydrateBotRow(sql, row));
    return { bots };
  });

  const get: BotServiceShape["get"] = Effect.fn("BotService.get")(function* (input) {
    yield* authorize(BOT_WS_METHODS.botsGet);
    return yield* requireBotRow(input.botId);
  });

  const create: BotServiceShape["create"] = Effect.fn("BotService.create")(function* (input) {
    yield* authorize(BOT_WS_METHODS.botsCreate);
    const name = yield* normalizeName(input.name);
    const outcome = yield* withReceiptOutcome<Bot>({
      commandId: input.commandId,
      scopeId: "global",
      action: BOT_WS_METHODS.botsCreate,
      requestPayload:
        input.templateId !== undefined
          ? {
              templateId: input.templateId,
              pinnedVersion: input.pinnedVersion ?? null,
              name,
              overrides: input.overrides ?? {},
              copySeedNotes: input.copySeedNotes ?? true,
            }
          : {
              spec: input.spec,
              name,
              saveAsTemplate: input.saveAsTemplate ?? false,
              templateName: input.templateName ?? null,
              copySeedNotes: input.copySeedNotes ?? true,
            },
      execute: Effect.fnUntraced(function* (now) {
        const existing = yield* sql<{ readonly bot_id: string }>`
            SELECT bot_id FROM bots
            WHERE name_key = ${name.toLowerCase()} AND status <> 'deleted'
            LIMIT 1
          `.pipe(Effect.mapError(mapSqlError));
        if (existing.length > 0) {
          return yield* fail("conflict", `A Bot named ${name} already exists.`);
        }
        let template: LoadedTemplate;
        let templateId: string;
        let overrides: RoomMemberOverrides = {};
        let baselineSpec: BotTemplateSpec;
        let baselineJson: string;
        if (input.templateId !== undefined) {
          templateId = input.templateId;
          template = yield* loadTemplate(sql, input.templateId, input.pinnedVersion);
          baselineSpec = template.spec;
          overrides = input.overrides ?? {};
          const normalized = yield* normalizeBotModel(modelValidationDeps, baselineSpec, overrides);
          baselineSpec = normalized.baseline;
          overrides = normalized.overrides;
          baselineJson =
            normalized.effective === template.spec.defaultModel
              ? template.specJson
              : json(baselineSpec);
          template = { ...template, spec: baselineSpec, specJson: baselineJson };
        } else {
          templateId = `tpl:${NodeCrypto.randomUUID()}`;
          const normalized = yield* normalizeBotModel(modelValidationDeps, input.spec, {});
          baselineSpec = normalized.baseline;
          overrides = normalized.overrides;
          const specJson = json(baselineSpec);
          const contentHash = canonicalJsonDigest(baselineSpec);
          yield* insertBotTemplate(sql, {
            templateId,
            name: `bot:${NodeCrypto.randomUUID()}`,
            specJson,
            contentHash,
            sourceJson: json({ kind: "bot_snapshot" } satisfies BotTemplateSource),
            now,
          });
          if (input.saveAsTemplate === true) {
            const templateName = input.templateName ?? name;
            const conflict = yield* sql<{ readonly template_id: string }>`
                SELECT template_id FROM bot_templates
                WHERE name_key = ${templateName.toLowerCase()} AND status <> 'deleted'
                LIMIT 1
              `.pipe(Effect.mapError(mapSqlError));
            if (conflict.length > 0) {
              return yield* fail(
                "conflict",
                `An active bot template named '${templateName}' already exists.`,
              );
            }
            yield* insertBotTemplate(sql, {
              templateId: `tpl:${NodeCrypto.randomUUID()}`,
              name: templateName,
              specJson,
              contentHash,
              sourceJson: json({ kind: "manual" } satisfies BotTemplateSource),
              now,
            });
          }
          template = { version: 1, specJson, spec: baselineSpec };
          baselineJson = specJson;
        }
        const botId = `bot:${NodeCrypto.randomUUID()}`;
        const overridesJson = json(overrides);
        yield* sql`
            INSERT INTO bots (
              bot_id, name, name_key, status, template_id, pinned_version,
              baseline_json, overrides_json, standalone_thread_id, created_at, updated_at, deleted_at
            ) VALUES (
              ${botId}, ${name}, ${name.toLowerCase()}, 'active', ${templateId},
              ${template.version}, ${baselineJson}, ${overridesJson}, NULL, ${now}, ${now}, NULL
            )
          `.pipe(Effect.mapError(mapSqlError));
        yield* seedNotes(sql, botId, template.spec, input.copySeedNotes ?? true, now);
        return {
          value: yield* hydrateBotRow(sql, {
            bot_id: botId,
            name,
            name_key: name.toLowerCase(),
            status: "active",
            template_id: templateId,
            pinned_version: template.version,
            baseline_json: baselineJson,
            overrides_json: overridesJson,
            standalone_thread_id: null,
            created_at: now,
            updated_at: now,
            deleted_at: null,
          }),
        };
      }),
    });
    return outcome.value;
  });

  const update: BotServiceShape["update"] = Effect.fn("BotService.update")(function* (input) {
    yield* authorize(BOT_WS_METHODS.botsUpdate);
    const name = input.name === undefined ? undefined : yield* normalizeName(input.name);
    return yield* lockBot(input.botId, () =>
      Effect.gen(function* () {
        const outcome = yield* withReceiptOutcome<Bot>({
          commandId: input.commandId,
          scopeId: input.botId,
          action: BOT_WS_METHODS.botsUpdate,
          requestPayload: {
            botId: input.botId,
            name: name ?? null,
            overrides: input.overrides ?? null,
          },
          execute: Effect.fnUntraced(function* (now) {
            const row = yield* loadRow(sql, input.botId);
            if (row === undefined)
              return yield* fail("not_found", `Bot '${input.botId}' was not found.`);
            if (row.status === "deleted")
              return yield* fail("conflict", `Bot '${input.botId}' is deleted.`);
            const previous = yield* botFromRow(row);
            const nextName = name ?? previous.name;
            if (nextName.toLowerCase() !== previous.name.toLowerCase()) {
              const conflict = yield* sql<{ readonly bot_id: string }>`
                  SELECT bot_id FROM bots
                  WHERE name_key = ${nextName.toLowerCase()} AND status <> 'deleted' AND bot_id <> ${input.botId}
                  LIMIT 1
                `.pipe(Effect.mapError(mapSqlError));
              if (conflict.length > 0)
                return yield* fail("conflict", `A Bot named ${nextName} already exists.`);
            }
            const previousEffective = effectiveConfig(
              previous.baseline,
              previous.overrides,
            ).defaultModel;
            const normalized = yield* normalizeBotModel(
              modelValidationDeps,
              previous.baseline,
              input.overrides ?? previous.overrides,
              previousEffective,
            );
            const nextBaseline = normalized.baseline;
            const nextOverrides = normalized.overrides;
            const nextBaselineJson =
              nextBaseline === previous.baseline ? row.baseline_json : json(nextBaseline);
            const nextOverridesJson = json(nextOverrides);
            yield* sql`
                UPDATE bots
                SET name = ${nextName}, name_key = ${nextName.toLowerCase()},
                    baseline_json = ${nextBaselineJson},
                    overrides_json = ${nextOverridesJson}, updated_at = ${now}
                WHERE bot_id = ${input.botId}
              `.pipe(Effect.mapError(mapSqlError));
            const sync = yield* syncMemberships(sql, {
              botId: input.botId,
              previousBaseline: previous.baseline,
              previousOverrides: previous.overrides,
              previousPinnedVersion: Number(row.pinned_version),
              previousTemplateId: row.template_id,
              previousName: previous.name,
              nextBaseline,
              nextOverrides,
              nextPinnedVersion: Number(row.pinned_version),
              nextTemplateId: row.template_id,
              nextName,
              nextBaselineJson,
              nextOverridesJson,
              now,
              orgCeiling: serverSettings.managedPolicy?.limits?.maxRuntimeMode,
              threads: resolveThreads(),
              validationDeps: modelValidationDeps,
            });
            const bot = yield* hydrateBotRow(sql, {
              ...row,
              name: nextName,
              name_key: nextName.toLowerCase(),
              baseline_json: nextBaselineJson,
              overrides_json: nextOverridesJson,
              updated_at: now,
            });
            const standalone = standaloneClampPlan(
              row.standalone_thread_id,
              previous.baseline,
              previous.overrides,
              nextBaseline,
              nextOverrides,
            );
            return {
              value: bot,
              postCommit: {
                botId: input.botId,
                memberships: sync.clamps,
                standalone,
                stopFences: sync.stopFences,
              },
            };
          }),
        });
        if (outcome.postCommit !== undefined) {
          yield* applyClampPlan(outcome.postCommit, { replayed: outcome.replayed });
        }
        return outcome.value;
      }),
    );
  });

  const captureFenceForThread = Effect.fn("BotService.captureFenceForThread")(function* (
    threadId: ThreadId,
    roomMeta?: {
      readonly roomId: RoomId;
      readonly epoch: number;
      readonly routeGeneration: number;
    },
  ) {
    const threads = resolveThreads();
    const read =
      threads === undefined
        ? { records: null, captureUnknown: true as const }
        : yield* threads
            .getThreadRecords(threadId, ["runs", "providerThreads", "providerTurns"])
            .pipe(
              Effect.map((records) => ({ records, captureUnknown: false as const })),
              Effect.catchCause(() =>
                Effect.succeed({ records: null, captureUnknown: true as const }),
              ),
            );
    return captureThreadStopFence({
      threadId,
      records: read.records as unknown as ThreadStopRecords,
      captureUnknown: read.captureUnknown,
      ...(roomMeta === undefined ? {} : roomMeta),
    });
  });

  const filterRouteStateArray = (
    raw: string,
    instanceId: string,
    keys: ReadonlyArray<string>,
    checkAuthorInstance = false,
    botId?: string,
  ): string => {
    try {
      const parsed = decodeUnknownJson(raw);
      if (!Array.isArray(parsed)) return raw;
      const kept = parsed.filter((entry) => {
        if (typeof entry !== "object" || entry === null) return true;
        const rec = entry as Record<string, unknown>;
        if (keys.some((k) => rec[k] === instanceId)) return false;
        if (checkAuthorInstance) {
          const author = rec["author"];
          if (typeof author === "object" && author !== null) {
            const authorRecord = author as Record<string, unknown>;
            if (authorRecord["kind"] === "bot") {
              if (authorRecord["instanceId"] === instanceId) return false;
              if (
                authorRecord["instanceId"] === undefined &&
                botId !== undefined &&
                authorRecord["botId"] === botId
              ) {
                return false;
              }
            }
          }
        }
        return true;
      });
      return encodeUnknownJson(kept);
    } catch {
      return raw;
    }
  };

  const remove: BotServiceShape["remove"] = Effect.fn("BotService.remove")(function* (input) {
    yield* authorize(BOT_WS_METHODS.botsRemove);
    const mode = input.mode ?? "soft";
    const removeFromRooms = input.removeFromRooms ?? true;
    return yield* lockBot(input.botId, () =>
      Effect.gen(function* () {
        const executeRemoveOutcome = withReceiptOutcome<BotRemoveResult>({
          commandId: input.commandId,
          scopeId: input.botId,
          action: BOT_WS_METHODS.botsRemove,
          requestPayload: { botId: input.botId, mode, removeFromRooms },
          execute: Effect.fnUntraced(function* (now) {
            const row = yield* loadRow(sql, input.botId);
            if (row === undefined)
              return yield* fail("not_found", `Bot '${input.botId}' was not found.`);

            const activeStandaloneRows = yield* sql<{ readonly thread_id: string }>`
              SELECT thread_id FROM bot_threads
              WHERE bot_id = ${input.botId} AND status = 'active'
            `.pipe(Effect.mapError(mapSqlError));
            const standaloneThreadIds = Array.from(
              new Set([
                ...activeStandaloneRows.map((entry) => entry.thread_id),
                ...(row.standalone_thread_id === null ? [] : [row.standalone_thread_id]),
              ]),
            )
              .filter((threadId) => !threadId.startsWith("pending:"))
              .map((threadId) => ThreadId.make(threadId));

            const stopFences: Array<ThreadStopFence> = [];
            const revokeThreads: Array<ThreadId> = [...standaloneThreadIds];
            const stopIsolatedByRoom = new Map<
              RoomId,
              { routeGeneration: number; readonly cancelledRoundIds: Array<string> }
            >();

            const captureAndPersistStandaloneStops = Effect.gen(function* () {
              for (const threadId of standaloneThreadIds) {
                const fence = yield* captureFenceForThread(threadId);
                stopFences.push(fence);
                yield* persistThreadStopIntent(sql, fence, {
                  stopDelegatedTasks: true,
                  reason: "Bot deleted",
                  nowIso: now,
                }).pipe(Effect.mapError(mapSqlError));
              }
            });

            if (mode === "hard") {
              const bound = yield* sql<{ readonly instance_id: string }>`
                  SELECT instance_id FROM room_member_instances
                  WHERE source_bot_id = ${input.botId} AND status <> 'removed' LIMIT 1
                `.pipe(Effect.mapError(mapSqlError));
              if (bound.length > 0) {
                return yield* fail(
                  "conflict",
                  `Bot '${input.botId}' still has active room memberships and cannot be hard-deleted.`,
                );
              }
              yield* captureAndPersistStandaloneStops;
              yield* sql`
                DELETE FROM room_member_pending_model_sync
                WHERE thread_id IN (
                  SELECT thread_id FROM bot_threads WHERE bot_id = ${input.botId}
                )
                   OR thread_id = (
                     SELECT standalone_thread_id FROM bots
                     WHERE bot_id = ${input.botId} AND standalone_thread_id IS NOT NULL
                   )
              `.pipe(Effect.mapError(mapSqlError));
              yield* sql`
                UPDATE room_member_instances
                SET source_bot_id = NULL
                WHERE source_bot_id = ${input.botId} AND status = 'removed'
              `.pipe(Effect.mapError(mapSqlError));
              yield* sql`DELETE FROM bot_memory_notes WHERE bot_id = ${input.botId}`.pipe(
                Effect.mapError(mapSqlError),
              );
              yield* sql`DELETE FROM bot_threads WHERE bot_id = ${input.botId}`.pipe(
                Effect.mapError(mapSqlError),
              );
              yield* sql`DELETE FROM bots WHERE bot_id = ${input.botId}`.pipe(
                Effect.mapError(mapSqlError),
              );
              yield* deleteSnapshotTemplateIfUnreferenced(sql, row.template_id);
              return {
                value: { botId: input.botId, mode: "hard" as const, deletedAt: null },
                ...(stopFences.length > 0 || revokeThreads.length > 0
                  ? {
                      postCommit: {
                        botId: input.botId,
                        memberships: [],
                        standalone: null,
                        stopFences,
                        revokeThreads,
                        stopReason: "Bot deleted",
                      },
                    }
                  : {}),
              };
            }

            yield* sql`
              DELETE FROM room_member_pending_model_sync
              WHERE thread_id IN (
                SELECT thread_id FROM bot_threads WHERE bot_id = ${input.botId}
              )
                 OR thread_id = (
                   SELECT standalone_thread_id FROM bots
                   WHERE bot_id = ${input.botId} AND standalone_thread_id IS NOT NULL
                 )
            `.pipe(Effect.mapError(mapSqlError));
            yield* captureAndPersistStandaloneStops;

            if (removeFromRooms) {
              const activeMemberships = yield* sql<{
                readonly room_id: string;
                readonly instance_id: string;
                readonly epoch: number;
                readonly route_generation: number;
              }>`
                SELECT rmi.room_id, rmi.instance_id, r.epoch, r.route_generation
                FROM room_member_instances rmi
                JOIN rooms r ON r.room_id = rmi.room_id
                WHERE rmi.source_bot_id = ${input.botId} AND rmi.status <> 'removed'
                ORDER BY rmi.room_id ASC, rmi.instance_id ASC
              `.pipe(Effect.mapError(mapSqlError));

              if (activeMemberships.length > 0) {
                const seqRows = yield* sql<{ readonly seq: number }>`
                  SELECT COALESCE(MAX(sequence), 0) AS seq FROM orchestration_events
                `.pipe(Effect.orElseSucceed(() => [{ seq: 0 }]));
                const removedAtSequence = seqRows[0]?.seq ?? 0;
                const roomGenerations = new Map<string, number>();

                for (const membership of activeMemberships) {
                  const roomId = RoomId.make(membership.room_id);
                  const routeRows = yield* sql<{
                    readonly pending_json: string;
                    readonly open_asks_json: string;
                    readonly open_tells_json: string;
                  }>`
                    SELECT pending_json, open_asks_json, open_tells_json
                    FROM room_route_state
                    WHERE room_id = ${roomId}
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
                    WHERE room_id = ${roomId} AND instance_id = ${membership.instance_id}
                  `.pipe(Effect.mapError(mapSqlError));

                  const ownedThreads = yield* sql<{ readonly thread_id: string }>`
                    SELECT thread_id
                    FROM room_instance_threads
                    WHERE room_id = ${roomId} AND instance_id = ${membership.instance_id}
                  `.pipe(Effect.mapError(mapSqlError));

                  yield* sql`
                    UPDATE room_instance_threads
                    SET binding_status = 'detached'
                    WHERE room_id = ${roomId} AND instance_id = ${membership.instance_id}
                  `.pipe(Effect.mapError(mapSqlError));

                  let memberThreadsToStop: Array<string> = ownedThreads.map((t) => t.thread_id);
                  for (const owned of ownedThreads) {
                    if (!owned.thread_id.startsWith("pending:")) {
                      revokeThreads.push(ThreadId.make(owned.thread_id));
                      yield* sql`
                        INSERT OR IGNORE INTO room_deleted_tombstoned_threads (
                          thread_id, room_id, instance_id, deleted_at
                        ) VALUES (${owned.thread_id}, ${roomId}, ${membership.instance_id}, ${now})
                      `.pipe(Effect.mapError(mapSqlError));
                    }
                    yield* sql`
                      DELETE FROM room_timeline_run_owners
                      WHERE room_id = ${roomId} AND thread_id = ${owned.thread_id}
                    `.pipe(Effect.mapError(mapSqlError));
                  }

                  yield* sql`
                    DELETE FROM room_member_pending_model_sync
                    WHERE room_id = ${roomId} AND instance_id = ${membership.instance_id}
                  `.pipe(Effect.mapError(mapSqlError));
                  yield* sql`
                    DELETE FROM room_member_pending_mode_raise
                    WHERE room_id = ${roomId} AND instance_id = ${membership.instance_id}
                  `.pipe(Effect.mapError(mapSqlError));
                  yield* sql`
                    DELETE FROM room_delivered_entries
                    WHERE room_id = ${roomId} AND member_id = ${membership.instance_id}
                  `.pipe(Effect.mapError(mapSqlError));

                  if (routeRows[0] !== undefined) {
                    yield* sql`
                      UPDATE room_route_state
                      SET
                        pending_json = ${filterRouteStateArray(routeRows[0].pending_json, membership.instance_id, ["targetMemberId", "senderMemberId"], true, input.botId)},
                        open_asks_json = ${filterRouteStateArray(routeRows[0].open_asks_json, membership.instance_id, ["targetMemberId", "askerMemberId"])},
                        open_tells_json = ${filterRouteStateArray(routeRows[0].open_tells_json, membership.instance_id, ["targetMemberId", "senderMemberId"])},
                        updated_at = ${now}
                      WHERE room_id = ${roomId}
                    `.pipe(Effect.mapError(mapSqlError));
                  }

                  yield* sql`
                    UPDATE rooms
                    SET route_generation = route_generation + 1, updated_at = ${now}
                    WHERE room_id = ${roomId}
                  `.pipe(Effect.mapError(mapSqlError));
                  const nextRouteGeneration =
                    (roomGenerations.get(membership.room_id) ?? membership.route_generation) + 1;
                  roomGenerations.set(membership.room_id, nextRouteGeneration);

                  const roomDispatchRows = yield* collectAndTombstoneRoomDispatchThreads(sql, {
                    roomId,
                    nowIso: now,
                  }).pipe(Effect.mapError(mapSqlError));
                  if (roomDispatchRows.length > 0) {
                    memberThreadsToStop = [
                      ...new Set([
                        ...memberThreadsToStop,
                        ...roomDispatchRows.map((entry) => entry.thread_id),
                      ]),
                    ];
                  }

                  const cancelledRounds = yield* cancelRoomRoundsInTransaction(sql, {
                    roomId,
                    stopReason: "member_removed",
                    nowIso: now,
                    onlyInvolvingInstanceId: membership.instance_id,
                  }).pipe(Effect.mapError(mapSqlError));
                  if (cancelledRounds.cancelledRoundIds.length > 0) {
                    const existingTarget = stopIsolatedByRoom.get(roomId);
                    if (existingTarget === undefined) {
                      stopIsolatedByRoom.set(roomId, {
                        routeGeneration: nextRouteGeneration,
                        cancelledRoundIds: [...cancelledRounds.cancelledRoundIds],
                      });
                    } else {
                      existingTarget.routeGeneration = nextRouteGeneration;
                      for (const roundId of cancelledRounds.cancelledRoundIds) {
                        if (!existingTarget.cancelledRoundIds.includes(roundId)) {
                          existingTarget.cancelledRoundIds.push(roundId);
                        }
                      }
                    }
                  } else {
                    const existingTarget = stopIsolatedByRoom.get(roomId);
                    if (existingTarget !== undefined) {
                      existingTarget.routeGeneration = nextRouteGeneration;
                    }
                  }
                  if (cancelledRounds.affectedThreadIds.length > 0) {
                    memberThreadsToStop = [
                      ...new Set([...memberThreadsToStop, ...cancelledRounds.affectedThreadIds]),
                    ];
                  }

                  for (const threadId of memberThreadsToStop) {
                    if (threadId.startsWith("pending:")) continue;
                    const fence = yield* captureFenceForThread(ThreadId.make(threadId), {
                      roomId,
                      epoch: membership.epoch,
                      routeGeneration: nextRouteGeneration,
                    });
                    stopFences.push(fence);
                    yield* persistThreadStopIntent(sql, fence, {
                      stopDelegatedTasks: true,
                      reason: "Bot deleted",
                      nowIso: now,
                    }).pipe(Effect.mapError(mapSqlError));
                  }
                }
              }
            }

            if (row.status !== "deleted") {
              yield* sql`UPDATE bots SET status = 'deleted', deleted_at = ${now}, updated_at = ${now} WHERE bot_id = ${input.botId}`.pipe(
                Effect.mapError(mapSqlError),
              );
            }
            const deletedAt = row.status === "deleted" ? row.deleted_at : now;
            const stopIsolatedRooms: Array<StopIsolatedRoomTarget> = [
              ...stopIsolatedByRoom.entries(),
            ].map(([roomId, target]) => ({
              roomId,
              routeGeneration: target.routeGeneration,
              cancelledRoundIds: target.cancelledRoundIds,
            }));
            return {
              value: { botId: input.botId, mode: "soft" as const, deletedAt },
              ...(stopFences.length > 0 || revokeThreads.length > 0 || stopIsolatedRooms.length > 0
                ? {
                    postCommit: {
                      botId: input.botId,
                      memberships: [],
                      standalone: null,
                      stopFences,
                      revokeThreads: Array.from(new Set(revokeThreads)),
                      stopIsolatedRooms,
                      stopReason: "Bot deleted",
                    },
                  }
                : {}),
            };
          }),
        });

        const runWithLockedRooms: (
          knownRoomIds: ReadonlyArray<string>,
          attempt?: number,
        ) => Effect.Effect<ReceiptOutcome<BotRemoveResult>, RoomError> = Effect.fnUntraced(
          function* (knownRoomIds: ReadonlyArray<string>, attempt = 0) {
            const sortedRoomIds = Array.from(new Set(knownRoomIds)).sort();
            const lockedSet = new Set(sortedRoomIds);
            const step = yield* withRoomWrites(
              sortedRoomIds,
              Effect.gen(function* () {
                const refreshedRows = yield* sql<{ readonly room_id: string }>`
                  SELECT DISTINCT room_id
                  FROM room_member_instances
                  WHERE source_bot_id = ${input.botId} AND status <> 'removed'
                  ORDER BY room_id ASC
                `.pipe(Effect.mapError(mapSqlError));
                const missing = refreshedRows
                  .map((entry) => entry.room_id)
                  .filter((roomId) => !lockedSet.has(roomId));
                if (missing.length > 0 && attempt < 4) {
                  return { _tag: "retry" as const, nextRoomIds: [...sortedRoomIds, ...missing] };
                }
                const outcome = yield* executeRemoveOutcome;
                return { _tag: "done" as const, outcome };
              }),
            );
            if (step._tag === "retry") {
              return yield* runWithLockedRooms(step.nextRoomIds, attempt + 1);
            }
            return step.outcome;
          },
        );

        const outcome =
          mode === "soft" && removeFromRooms
            ? yield* sql<{ readonly room_id: string }>`
                SELECT DISTINCT room_id
                FROM room_member_instances
                WHERE source_bot_id = ${input.botId} AND status <> 'removed'
                ORDER BY room_id ASC
              `.pipe(
                Effect.mapError(mapSqlError),
                Effect.flatMap((rows) => runWithLockedRooms(rows.map((entry) => entry.room_id))),
              )
            : yield* executeRemoveOutcome;

        if (outcome.postCommit !== undefined) {
          yield* applyClampPlan(outcome.postCommit, { replayed: outcome.replayed });
        }
        return outcome.value;
      }),
    );
  });

  const restore: BotServiceShape["restore"] = Effect.fn("BotService.restore")(function* (input) {
    yield* authorize(BOT_WS_METHODS.botsRestore);
    const name = input.newName === undefined ? undefined : yield* normalizeName(input.newName);
    return yield* lockBot(input.botId, () =>
      Effect.gen(function* () {
        const outcome = yield* withReceiptOutcome<Bot>({
          commandId: input.commandId,
          scopeId: input.botId,
          action: BOT_WS_METHODS.botsRestore,
          requestPayload: { botId: input.botId, newName: name ?? null },
          execute: Effect.fnUntraced(function* (now) {
            const row = yield* loadRow(sql, input.botId);
            if (row === undefined)
              return yield* fail("not_found", `Bot '${input.botId}' was not found.`);
            if (row.status !== "deleted")
              return yield* fail("conflict", `Bot '${input.botId}' is not deleted.`);
            const previous = yield* botFromRow(row);
            const nextName = name ?? previous.name;
            const conflict = yield* sql<{ readonly bot_id: string }>`
                SELECT bot_id FROM bots
                WHERE name_key = ${nextName.toLowerCase()} AND status <> 'deleted' AND bot_id <> ${input.botId}
                LIMIT 1
              `.pipe(Effect.mapError(mapSqlError));
            if (conflict.length > 0)
              return yield* fail("conflict", `A Bot named ${nextName} already exists.`);
            yield* sql`
                UPDATE bots
                SET status = 'active', deleted_at = NULL, name = ${nextName},
                    name_key = ${nextName.toLowerCase()}, updated_at = ${now}
                WHERE bot_id = ${input.botId}
              `.pipe(Effect.mapError(mapSqlError));
            const bot = yield* hydrateBotRow(sql, {
              ...row,
              name: nextName,
              name_key: nextName.toLowerCase(),
              status: "active",
              deleted_at: null,
              updated_at: now,
            });
            if (name !== undefined) {
              const sync = yield* syncMemberships(sql, {
                botId: input.botId,
                previousBaseline: previous.baseline,
                previousOverrides: previous.overrides,
                previousPinnedVersion: Number(row.pinned_version),
                previousTemplateId: row.template_id,
                previousName: previous.name,
                nextBaseline: previous.baseline,
                nextOverrides: previous.overrides,
                nextPinnedVersion: Number(row.pinned_version),
                nextTemplateId: row.template_id,
                nextName,
                nextBaselineJson: row.baseline_json,
                nextOverridesJson: row.overrides_json,
                now,
                orgCeiling: serverSettings.managedPolicy?.limits?.maxRuntimeMode,
                threads: resolveThreads(),
                validationDeps: modelValidationDeps,
              });
              return {
                value: bot,
                postCommit: {
                  botId: input.botId,
                  memberships: sync.clamps,
                  standalone: null,
                  stopFences: sync.stopFences,
                },
              };
            }
            return { value: bot };
          }),
        });
        if (outcome.postCommit !== undefined) {
          yield* applyClampPlan(outcome.postCommit, { replayed: outcome.replayed });
        }
        return outcome.value;
      }),
    );
  });

  const previewUpgrade: BotServiceShape["previewUpgrade"] = Effect.fn("BotService.previewUpgrade")(
    function* (input) {
      yield* authorize(BOT_WS_METHODS.botsPreviewUpgrade);
      const bot = yield* requireActiveBotRow(input.botId);
      const template = yield* loadTemplate(sql, bot.templateId, input.targetVersion);
      return diffTemplateUpgrade(bot.baseline, template.spec, bot.overrides, {
        roomCeiling: "full-access",
        ...(serverSettings.managedPolicy?.limits?.maxRuntimeMode === undefined
          ? {}
          : { orgCeiling: serverSettings.managedPolicy.limits.maxRuntimeMode }),
      });
    },
  );

  const upgrade: BotServiceShape["upgrade"] = Effect.fn("BotService.upgrade")(function* (input) {
    yield* authorize(BOT_WS_METHODS.botsUpgrade);
    return yield* lockBot(input.botId, () =>
      Effect.gen(function* () {
        const outcome = yield* withReceiptOutcome<Bot>({
          commandId: input.commandId,
          scopeId: input.botId,
          action: BOT_WS_METHODS.botsUpgrade,
          requestPayload: {
            botId: input.botId,
            targetVersion: input.targetVersion ?? null,
            expectedPinnedVersion: input.expectedPinnedVersion,
            resolutions: input.resolutions ?? [],
          },
          execute: Effect.fnUntraced(function* (now) {
            const row = yield* loadRow(sql, input.botId);
            if (row === undefined)
              return yield* fail("not_found", `Bot '${input.botId}' was not found.`);
            if (row.status === "deleted")
              return yield* fail("conflict", `Bot '${input.botId}' is deleted.`);
            const previous = yield* botFromRow(row);
            if (previous.pinnedVersion !== input.expectedPinnedVersion) {
              return yield* fail(
                "conflict",
                `Bot '${input.botId}' is pinned to version ${previous.pinnedVersion}, not ${input.expectedPinnedVersion}.`,
              );
            }
            const template = yield* loadTemplate(sql, previous.templateId, input.targetVersion);
            const applied = yield* applyUpgradeResolutions(
              previous.baseline,
              template.spec,
              previous.overrides,
              (input.resolutions ?? []) as ReadonlyArray<RoomMemberUpgradeResolution>,
            ).pipe(
              Effect.mapError(
                (error) => new RoomError({ code: "conflict", message: error.message }),
              ),
            );
            const previousEffective = effectiveConfig(
              previous.baseline,
              previous.overrides,
            ).defaultModel;
            const normalized = yield* normalizeBotModel(
              modelValidationDeps,
              template.spec,
              applied.nextOverrides,
              previousEffective,
            );
            const nextBaseline = normalized.baseline;
            const nextOverrides = normalized.overrides;
            const nextBaselineJson =
              nextBaseline === template.spec ? template.specJson : json(nextBaseline);
            const nextOverridesJson = json(nextOverrides);
            yield* sql`
                UPDATE bots
                SET pinned_version = ${template.version}, baseline_json = ${nextBaselineJson},
                    overrides_json = ${nextOverridesJson}, updated_at = ${now}
                WHERE bot_id = ${input.botId}
              `.pipe(Effect.mapError(mapSqlError));
            const sync = yield* syncMemberships(sql, {
              botId: input.botId,
              previousBaseline: previous.baseline,
              previousOverrides: previous.overrides,
              previousPinnedVersion: Number(row.pinned_version),
              previousTemplateId: row.template_id,
              previousName: previous.name,
              nextBaseline,
              nextOverrides,
              nextPinnedVersion: template.version,
              nextTemplateId: row.template_id,
              nextName: previous.name,
              nextBaselineJson,
              nextOverridesJson,
              now,
              orgCeiling: serverSettings.managedPolicy?.limits?.maxRuntimeMode,
              threads: resolveThreads(),
              validationDeps: modelValidationDeps,
            });
            const bot = yield* hydrateBotRow(sql, {
              ...row,
              pinned_version: template.version,
              baseline_json: nextBaselineJson,
              overrides_json: nextOverridesJson,
              updated_at: now,
            });
            const standalone = standaloneClampPlan(
              row.standalone_thread_id,
              previous.baseline,
              previous.overrides,
              nextBaseline,
              nextOverrides,
            );
            return {
              value: bot,
              postCommit: {
                botId: input.botId,
                memberships: sync.clamps,
                standalone,
                stopFences: sync.stopFences,
              },
            };
          }),
        });
        if (outcome.postCommit !== undefined) {
          yield* applyClampPlan(outcome.postCommit, { replayed: outcome.replayed });
        }
        return outcome.value;
      }),
    );
  });

  const listNotes: BotServiceShape["listNotes"] = Effect.fn("BotService.listNotes")(
    function* (input) {
      yield* authorize(BOT_WS_METHODS.botsListNotes);
      yield* requireBotRow(input.botId);
      const notes = yield* readBotNotes(input.botId);
      return { notes };
    },
  );

  const addNote: BotServiceShape["addNote"] = Effect.fn("BotService.addNote")(function* (input) {
    yield* authorize(BOT_WS_METHODS.botsAddNote);
    const outcome = yield* withReceiptOutcome<BotNote>({
      commandId: input.commandId,
      scopeId: input.botId,
      action: BOT_WS_METHODS.botsAddNote,
      requestPayload: {
        botId: input.botId,
        text: input.text.trim(),
        source: input.source ?? "person",
      },
      execute: Effect.fnUntraced(function* (now) {
        const row = yield* loadRow(sql, input.botId);
        if (row === undefined)
          return yield* fail("not_found", `Bot '${input.botId}' was not found.`);
        if (row.status === "deleted")
          return yield* fail("conflict", `Bot '${input.botId}' is deleted.`);
        const notes = yield* readBotNotes(input.botId);
        const text = input.text.trim();
        if (text.length === 0) return yield* fail("invalid_request", "Bot memory text is empty.");
        const duplicate = notes.find((note) => note.text === text);
        if (duplicate !== undefined) return { value: duplicate };
        const total = notes.reduce((sum, note) => sum + byteLength(note.text), 0);
        if (total + byteLength(text) > BOT_MEMORY_MAX_BYTES) {
          return yield* fail(
            "invalid_request",
            `Bot memory is limited to ${BOT_MEMORY_MAX_BYTES} bytes.`,
          );
        }
        const note: BotNote = {
          noteId: `note:${NodeCrypto.randomUUID()}`,
          botId: input.botId,
          text,
          source: input.source ?? "person",
          createdAt: now,
        };
        yield* sql`
          INSERT INTO bot_memory_notes (note_id, bot_id, text, source, created_at)
          VALUES (${note.noteId}, ${note.botId}, ${note.text}, ${note.source}, ${note.createdAt})
        `.pipe(Effect.mapError(mapSqlError));
        return { value: note };
      }),
    });
    return outcome.value;
  });

  const updateNote: BotServiceShape["updateNote"] = Effect.fn("BotService.updateNote")(
    function* (input) {
      yield* authorize(BOT_WS_METHODS.botsUpdateNote);
      const outcome = yield* withReceiptOutcome<BotNote>({
        commandId: input.commandId,
        scopeId: input.botId,
        action: BOT_WS_METHODS.botsUpdateNote,
        requestPayload: {
          botId: input.botId,
          noteId: input.noteId,
          text: input.text.trim(),
        },
        execute: Effect.fnUntraced(function* () {
          const row = yield* loadRow(sql, input.botId);
          if (row === undefined)
            return yield* fail("not_found", `Bot '${input.botId}' was not found.`);
          if (row.status === "deleted")
            return yield* fail("conflict", `Bot '${input.botId}' is deleted.`);
          const text = input.text.trim();
          if (text.length === 0) return yield* fail("invalid_request", "Bot memory text is empty.");
          const notes = yield* readBotNotes(input.botId);
          const existing = notes.find((note) => note.noteId === input.noteId);
          if (existing === undefined) {
            return yield* fail("not_found", `Bot note '${input.noteId}' was not found.`);
          }
          if (notes.some((note) => note.noteId !== input.noteId && note.text === text)) {
            return yield* fail("conflict", "An identical Bot memory note already exists.");
          }
          const otherBytes = notes
            .filter((note) => note.noteId !== input.noteId)
            .reduce((sum, note) => sum + byteLength(note.text), 0);
          if (otherBytes + byteLength(text) > BOT_MEMORY_MAX_BYTES) {
            return yield* fail(
              "invalid_request",
              `Bot memory is limited to ${BOT_MEMORY_MAX_BYTES} bytes.`,
            );
          }
          yield* sql`
            UPDATE bot_memory_notes
            SET text = ${text}
            WHERE note_id = ${input.noteId} AND bot_id = ${input.botId}
          `.pipe(Effect.mapError(mapSqlError));
          return { value: { ...existing, text } };
        }),
      });
      return outcome.value;
    },
  );

  const removeNote: BotServiceShape["removeNote"] = Effect.fn("BotService.removeNote")(
    function* (input) {
      yield* authorize(BOT_WS_METHODS.botsRemoveNote);
      const outcome = yield* withReceiptOutcome<boolean>({
        commandId: input.commandId,
        scopeId: input.botId,
        action: BOT_WS_METHODS.botsRemoveNote,
        requestPayload: { botId: input.botId, noteId: input.noteId },
        execute: Effect.fnUntraced(function* () {
          const row = yield* loadRow(sql, input.botId);
          if (row === undefined)
            return yield* fail("not_found", `Bot '${input.botId}' was not found.`);
          const deleted = yield* sql<{ readonly note_id: string }>`
            DELETE FROM bot_memory_notes
            WHERE note_id = ${input.noteId} AND bot_id = ${input.botId}
            RETURNING note_id
          `.pipe(Effect.mapError(mapSqlError));
          return { value: deleted.length > 0 };
        }),
      });
      return outcome.value;
    },
  );

  const sendMessage: BotServiceShape["sendMessage"] = Effect.fn("BotService.sendMessage")(
    function* (input) {
      yield* authorize(BOT_WS_METHODS.botsSendMessage);
      return yield* lockBot(input.botId, () =>
        Effect.gen(function* () {
          const commandId = input.commandId?.trim();
          const requestHash = canonicalJsonDigest({
            botId: input.botId,
            text: input.text,
            projectId: input.projectId ?? null,
          });
          const replayed = (yield* checkReceipt(
            commandId,
            input.botId,
            BOT_WS_METHODS.botsSendMessage,
            requestHash,
          )) as BotSendMessageResult | undefined;
          if (replayed !== undefined) return replayed;
          const bot = yield* requireActiveBotRow(input.botId);
          const threads = resolveThreads();
          if (threads === undefined)
            return yield* fail(
              "internal",
              "ThreadManagementService is not available on this server.",
            );
          let threadId = bot.standaloneThreadId;
          let target: StandaloneTarget | null = null;
          if (threadId === null) {
            target = yield* allocateStandaloneThread(bot, input.projectId);
            threadId = target.threadId;
          } else {
            const shell = yield* getThreadShellInfo(threads, threadId);
            if (shell !== undefined && (shell === null || shell.deletedAt != null)) {
              const rows = yield* sql<{ readonly project_id: string | null }>`
                SELECT project_id FROM bot_threads
                WHERE bot_id = ${input.botId} AND thread_id = ${threadId}
                LIMIT 1
              `.pipe(Effect.mapError(mapSqlError));
              const rememberedProjectId = rows[0]?.project_id ?? null;
              let rebuildProjectId = input.projectId;
              if (rebuildProjectId === undefined && rememberedProjectId !== null) {
                const projectRows = yield* sql<{ readonly project_id: string }>`
                  SELECT project_id FROM projection_projects
                  WHERE project_id = ${rememberedProjectId} AND deleted_at IS NULL
                  LIMIT 1
                `.pipe(Effect.mapError(mapSqlError));
                if (projectRows.length > 0)
                  rebuildProjectId = ProjectId.make(projectRows[0]!.project_id);
              }
              target = yield* allocateStandaloneThread(bot, rebuildProjectId);
              threadId = target.threadId;
            }
          }
          if (threadId === null)
            return yield* fail("internal", "Could not resolve a thread for the Bot session.");
          if (target !== null) yield* createStandaloneThread(threads, bot, target);
          const notes = yield* readBotMemoryNotes(bot.botId as BotId).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.mapError(toRoomError("read Bot memory")),
          );
          const contextRecord = renderBotContext(bot, notes);
          const messageId = MessageId.make(
            `bot-message:${NodeCrypto.createHash("sha256")
              .update(`${bot.botId}\0${commandId ?? NodeCrypto.randomUUID()}`)
              .digest("hex")
              .slice(0, 24)}`,
          );
          yield* threads
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`bot-message:${messageId}`),
              threadId,
              messageId,
              text: input.text,
              attachments: [],
              context: {
                version: 1,
                records: [contextRecord],
              } as unknown as OrchestrationMessageContext,
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "server",
            })
            .pipe(Effect.mapError(toRoomError("deliver a Bot message")));
          const result: BotSendMessageResult = { botId: input.botId, threadId, messageId };
          const now = yield* nowIso;
          if (commandId !== undefined && commandId.length > 0) {
            yield* saveReceipt({
              commandId,
              scopeId: input.botId,
              action: BOT_WS_METHODS.botsSendMessage,
              requestHash,
              result,
              createdAt: now,
            });
          }
          return result;
        }),
      );
    },
  );

  const rotateSession: BotServiceShape["rotateSession"] = Effect.fn("BotService.rotateSession")(
    function* (input) {
      yield* authorize(BOT_WS_METHODS.botsRotateSession);
      return yield* lockBot(input.botId, () =>
        Effect.gen(function* () {
          const commandId = input.commandId?.trim();
          const requestHash = canonicalJsonDigest({
            botId: input.botId,
            projectId: input.projectId ?? null,
          });
          const replayed = (yield* checkReceipt(
            commandId,
            input.botId,
            BOT_WS_METHODS.botsRotateSession,
            requestHash,
          )) as BotRotateSessionResult | undefined;
          if (replayed !== undefined) return replayed;
          const bot = yield* requireActiveBotRow(input.botId);
          const threads = resolveThreads();
          if (threads === undefined)
            return yield* fail(
              "internal",
              "ThreadManagementService is not available on this server.",
            );
          const previousThreadId = bot.standaloneThreadId;
          const target = yield* allocateStandaloneThread(bot, input.projectId);
          yield* createStandaloneThread(threads, bot, target);
          const result: BotRotateSessionResult = {
            botId: input.botId,
            threadId: target.threadId,
            previousThreadId,
          };
          const now = yield* nowIso;
          if (commandId !== undefined && commandId.length > 0) {
            yield* saveReceipt({
              commandId,
              scopeId: input.botId,
              action: BOT_WS_METHODS.botsRotateSession,
              requestHash,
              result,
              createdAt: now,
            });
          }
          return result;
        }),
      );
    },
  );

  const service = {
    list,
    get,
    create,
    update,
    remove,
    restore,
    previewUpgrade,
    upgrade,
    listNotes,
    addNote,
    updateNote,
    removeNote,
    sendMessage,
    rotateSession,
  } satisfies BotServiceShape;
  botServiceDependencies.set(service, {
    threads: Option.getOrUndefined(maybeThreads),
    orchestrator: Option.getOrUndefined(maybeOrchestrator),
    managedFolders: Option.getOrUndefined(maybeManagedFolders),
    providerSessions: Option.getOrUndefined(maybeProviderSessions),
  });
  return service;
});

export const layer = Layer.effect(BotService, makeBotService);
