// 职责：dispatch 域状态的 SQL 读写与事务原语（bindings/attempts/evidence/inputs/facts/receipts/cursors + command receipt）。
// 边界：只含 SQL 与编解码；不做授权判断、不直接执行副作用（入队走 EventSink/EffectOutbox）。
import {
  DispatchBindingState,
  DispatchDeathEvidence,
  DispatchEvidence,
  DispatchFactStatus,
  DispatchRoute,
  DispatchSourceRecord,
  DispatchStopRecord,
  canonicalJsonDigest,
  type DispatchAttemptId,
  type DispatchBindingId,
  type DispatchTaskId,
  type ThreadId,
  type RoomId,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import { DispatchRefusal } from "./model.ts";

export type DispatchStoreError = SqlError.SqlError | DispatchRefusal;

export const DISPATCH_CLEANUP_MAX_GENERATION = 5;
export const DISPATCH_CLEANUP_EXHAUSTED_CODE = "cleanup_exhausted";
const ACTIVE_SYNC_PHASES: ReadonlySet<string> = new Set([
  "placing",
  "running",
  "rest",
  "cancel_requested",
  "stop_unknown",
  "lost",
  "review_pending",
]);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJsonOption = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const PersistedStateSchema = Schema.Struct({
  binding: DispatchBindingState,
  stops: Schema.Array(DispatchStopRecord),
});
export type PersistedBindingState = typeof PersistedStateSchema.Type;

const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(PersistedStateSchema));
const decodeEvidence = Schema.decodeUnknownOption(Schema.fromJsonString(DispatchEvidence));
const decodeDeath = Schema.decodeUnknownOption(Schema.fromJsonString(DispatchDeathEvidence));
const encodeDeath = Schema.encodeSync(Schema.fromJsonString(DispatchDeathEvidence));
const decodeSourceRecord = Schema.decodeUnknownOption(DispatchSourceRecord);

const encodeState = Schema.encodeSync(Schema.fromJsonString(PersistedStateSchema));
const encodeRoute = Schema.encodeSync(Schema.fromJsonString(DispatchRoute));
const encodeSourceRecord = Schema.encodeSync(Schema.fromJsonString(DispatchSourceRecord));

export interface BindingRow {
  readonly binding_id: string;
  readonly room_id: string;
  readonly owner: string;
  readonly owner_instance_id: string | null;
  readonly route_generation: number;
  readonly run: string;
  readonly plan: number;
  readonly version: number;
  readonly closed: number;
  readonly state_json: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface AttemptRow {
  readonly dispatch_id: string;
  readonly binding_id: string;
  readonly room_id: string;
  readonly instance_id: string | null;
  readonly task_id: string;
  readonly epoch: number;
  readonly phase: string;
  readonly live: number;
  readonly lease_owner: string | null;
  readonly lease_epoch: number;
  readonly lease_expires_at: string | null;
  readonly route_generation: number;
  readonly route_json: string;
  readonly project_id: string | null;
  readonly thread_id: string | null;
  readonly run_id: string | null;
  readonly provider_session_id: string | null;
  readonly provider_turn_id: string | null;
  readonly worktree_path: string | null;
  readonly thread_owned: number;
  readonly worktree_owned: number;
  readonly placement_status: string;
  readonly death_evidence_json: string | null;
  readonly cleanup_state: string;
  readonly cleanup_generation: number;
  readonly error_code: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface InputRow {
  readonly grant_id: string;
  readonly fingerprint: string;
  readonly room_id: string;
  readonly binding_id: string;
  readonly scope: string;
  readonly version: number;
  readonly run: string | null;
  readonly plan: number;
  readonly task_id: string;
  readonly epoch: number;
  readonly reader: string;
  readonly pointer: string;
  readonly digest: string;
  readonly required: number;
  readonly bytes: number;
  readonly expires_at: string;
  readonly content: string | null;
  readonly dispatch_id: string | null;
  readonly previous_offset: number | null;
  readonly next_offset: number;
  readonly created_at: string;
}

export interface FactRow {
  readonly source: string;
  readonly sequence: number;
  readonly binding_id: string;
  readonly room_id: string;
  readonly route_generation: number;
  readonly dispatch_id: string;
  readonly task_id: string;
  readonly event: string;
  readonly kind: string;
  readonly status: string;
  readonly record_json: string;
  readonly created_at: string;
}

export interface ReceiptRow {
  readonly receipt_id: number;
  readonly source: string;
  readonly event: string;
  readonly sequence: number;
  readonly target: "timeline" | "hub";
  readonly destination: string;
  readonly room_id: string;
  readonly route_generation: number;
  readonly binding_id: string;
  readonly dispatch_id: string;
  readonly task_id: string;
  readonly status: string;
  readonly visible: number;
  readonly summary: string | null;
  readonly denial_code: string | null;
  readonly seal: string;
  readonly record_json: string;
  readonly created_at: string;
}

export interface CommandReceiptRow {
  readonly domain: string;
  readonly scope_id: string;
  readonly action: string;
  readonly request_hash: string;
  readonly result_json: string;
}

export function decodeBindingState(
  row: BindingRow,
): Effect.Effect<PersistedBindingState, DispatchRefusal> {
  const decoded = decodeState(row.state_json);
  if (decoded._tag === "None") return Effect.fail(new DispatchRefusal({ code: "invalid_state" }));
  return Effect.succeed(decoded.value);
}

function encodeBindingState(state: PersistedBindingState): string {
  try {
    return encodeState(state);
  } catch {
    throw new DispatchRefusal({ code: "invalid_state" });
  }
}

function decodeEvidenceRow(row: { readonly proof_json: string }): DispatchEvidence | undefined {
  const decoded = decodeEvidence(row.proof_json);
  return decoded._tag === "Some" ? decoded.value : undefined;
}

export function decodeDeathEvidenceJson(raw: string | null): DispatchDeathEvidence | undefined {
  if (raw === null) return undefined;
  const decoded = decodeDeath(raw);
  return decoded._tag === "Some" ? decoded.value : undefined;
}

export function encodeFactRecord(record: DispatchSourceRecord): string {
  return encodeSourceRecord(record);
}

export const loadBindingRow = Effect.fn("DispatchStore.loadBindingRow")(function* (
  sql: SqlClient.SqlClient,
  roomId: RoomId | string,
  bindingId: DispatchBindingId | string,
) {
  const rows = yield* sql<BindingRow>`
      SELECT * FROM room_dispatch_bindings
      WHERE room_id = ${roomId} AND binding_id = ${bindingId}
      LIMIT 1
    `;
  return rows[0];
});

export function listBindingRows(sql: SqlClient.SqlClient, roomId: RoomId | string) {
  return sql<BindingRow>`
    SELECT * FROM room_dispatch_bindings
    WHERE room_id = ${roomId}
    ORDER BY updated_at DESC, binding_id ASC
  `;
}

export function insertBindingRow(
  sql: SqlClient.SqlClient,
  input: {
    readonly binding: DispatchBindingState;
    readonly routeGeneration: number;
    readonly ownerInstanceId: string | null;
    readonly nowIso: string;
  },
) {
  const state: PersistedBindingState = { binding: input.binding, stops: [] };
  const ownerInstanceId = input.binding.owner === "owner" ? null : input.binding.owner;
  return sql`
    INSERT INTO room_dispatch_bindings (
      binding_id, room_id, owner, owner_instance_id, route_generation, run, plan,
      version, closed, state_json, created_at, updated_at
    ) VALUES (
      ${input.binding.root.bindingId},
      ${input.binding.root.roomId},
      ${input.binding.owner},
      ${ownerInstanceId},
      ${input.routeGeneration},
      ${input.binding.run},
      ${input.binding.plan},
      ${input.binding.version},
      ${input.binding.closed ? 1 : 0},
      ${encodeBindingState(state)},
      ${input.nowIso},
      ${input.nowIso}
    )
  `.pipe(Effect.asVoid);
}

export const saveBindingState = Effect.fn("DispatchStore.saveBindingState")(function* (
  sql: SqlClient.SqlClient,
  row: BindingRow,
  state: PersistedBindingState,
  nowIso: string,
) {
  const expectedPrevious = state.binding.version - 1;
  const routeGeneration = state.binding.tasks.reduce(
    (latest, task) => Math.max(latest, task.current?.lease.route?.routeGeneration ?? 0),
    row.route_generation,
  );
  const rows = yield* sql<{ readonly binding_id: string }>`
      UPDATE room_dispatch_bindings
      SET
        version = ${state.binding.version},
        closed = ${state.binding.closed ? 1 : 0},
        route_generation = ${routeGeneration},
        state_json = ${encodeBindingState(state)},
        updated_at = ${nowIso}
      WHERE binding_id = ${row.binding_id}
        AND version = ${expectedPrevious}
      RETURNING binding_id
    `;
  if (rows.length !== 1) return yield* new DispatchRefusal({ code: "stale_version" });
});

export const loadAttemptRow = Effect.fn("DispatchStore.loadAttemptRow")(function* (
  sql: SqlClient.SqlClient,
  dispatchId: DispatchAttemptId | string,
) {
  const rows = yield* sql<AttemptRow>`
      SELECT * FROM room_dispatch_attempts WHERE dispatch_id = ${dispatchId} LIMIT 1
    `;
  return rows[0];
});

export const loadAttemptForThread = Effect.fn("DispatchStore.loadAttemptForThread")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId | string,
) {
  const rows = yield* sql<AttemptRow>`
      SELECT * FROM room_dispatch_attempts
      WHERE thread_id = ${threadId} AND live = 1
      ORDER BY updated_at DESC
      LIMIT 1
    `;
  return rows[0];
});

export function listActiveAttemptRows(
  sql: SqlClient.SqlClient,
  limit = 32,
  after?: { readonly updatedAt: string; readonly dispatchId: string },
) {
  return sql<AttemptRow>`
    SELECT * FROM room_dispatch_attempts
    WHERE live = 1
      AND phase IN (
        'placing','running','rest','cancel_requested','stop_unknown','lost','review_pending'
      )
      AND NOT (phase = 'review_pending' AND death_evidence_json IS NOT NULL)
      ${
        after === undefined
          ? sql``
          : sql`AND (updated_at > ${after.updatedAt} OR (updated_at = ${after.updatedAt} AND dispatch_id > ${after.dispatchId}))`
      }
    ORDER BY updated_at ASC, dispatch_id ASC
    LIMIT ${limit}
  `;
}

export function listCleanupRetryAttemptRows(sql: SqlClient.SqlClient, limit = 32) {
  return sql<AttemptRow>`
    SELECT * FROM room_dispatch_attempts
    WHERE cleanup_state IN ('pending','failed')
      AND COALESCE(error_code, '') != ${DISPATCH_CLEANUP_EXHAUSTED_CODE}
    ORDER BY updated_at ASC, dispatch_id ASC
    LIMIT ${limit}
  `;
}

export function listProcessLostAttemptRows(
  sql: SqlClient.SqlClient,
  currentBootId: string,
  limit = 64,
  after?: { readonly updatedAt: string; readonly dispatchId: string },
) {
  return sql<AttemptRow>`
    SELECT * FROM room_dispatch_attempts
    WHERE live = 1
      AND phase IN (
        'placing','running','rest','cancel_requested','stop_unknown','lost','review_pending'
      )
      AND lease_owner IS NOT NULL
      AND lease_owner != ${currentBootId}
      ${
        after === undefined
          ? sql``
          : sql`AND (updated_at > ${after.updatedAt} OR (updated_at = ${after.updatedAt} AND dispatch_id > ${after.dispatchId}))`
      }
    ORDER BY updated_at ASC, dispatch_id ASC
    LIMIT ${limit}
  `;
}

function insertAttemptRow(
  sql: SqlClient.SqlClient,
  input: {
    readonly bindingId: string;
    readonly roomId: string;
    readonly instanceId: string | null;
    readonly taskId: string;
    readonly lease: import("@n9tools/contracts").DispatchLease;
    readonly phase: string;
    readonly leaseOwner: string | null;
    readonly routeGeneration: number;
    readonly placementStatus: string;
    readonly worktreePath?: string | null;
    readonly live?: boolean;
    readonly threadOwned?: boolean;
    readonly worktreeOwned?: boolean;
    readonly nowIso: string;
  },
) {
  const lease = input.lease;
  return Effect.gen(function* () {
    yield* sql`
      UPDATE room_dispatch_attempts
      SET live = 0, updated_at = ${input.nowIso}
      WHERE binding_id = ${input.bindingId} AND task_id = ${input.taskId} AND live = 1
        AND (
          cleanup_state = 'done'
          OR (cleanup_state = 'none' AND thread_owned = 0 AND worktree_owned = 0)
        )
    `;
    yield* sql`
      INSERT INTO room_dispatch_attempts (
        dispatch_id, binding_id, room_id, instance_id, task_id, epoch, phase, live,
        lease_owner, lease_epoch, route_generation, route_json, project_id, thread_id,
        worktree_path, thread_owned, worktree_owned,
        placement_status, cleanup_state, created_at, updated_at
      ) VALUES (
        ${lease.dispatchId},
        ${input.bindingId},
        ${input.roomId},
        ${input.instanceId},
        ${input.taskId},
        ${lease.epoch},
        ${input.phase},
        ${input.live === false ? 0 : 1},
        ${input.leaseOwner},
        0,
        ${input.routeGeneration},
        ${encodeRouteJson(lease.route)},
        ${lease.placement.projectId},
        ${lease.route?.threadId ?? null},
        ${input.worktreePath ?? null},
        ${input.threadOwned === true ? 1 : 0},
        ${input.worktreeOwned === true ? 1 : 0},
        ${input.placementStatus},
        'none',
        ${input.nowIso},
        ${input.nowIso}
      )
    `;
  });
}

function encodeRouteJson(route: DispatchRoute | null): string {
  return route === null ? "null" : encodeRoute(route);
}

export const syncAttemptRow = Effect.fn("DispatchStore.syncAttemptRow")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly bindingRow: BindingRow;
    readonly state: PersistedBindingState;
    readonly taskId: DispatchTaskId | string;
    readonly nowIso: string;
    readonly errorCode?: string | null;
    readonly leaseOwner?: string | null;
    readonly deathEvidence?: DispatchDeathEvidence | null;
  },
) {
  const task = input.state.binding.tasks.find((entry) => entry.node.task === input.taskId);
  const current = task?.current;
  if (task === undefined || current === undefined) return;
  const lease = current.lease;
  const deathJson =
    input.deathEvidence === undefined
      ? current.deathEvidence === undefined || current.deathEvidence === null
        ? null
        : encodeDeath(current.deathEvidence)
      : input.deathEvidence === null
        ? null
        : encodeDeath(input.deathEvidence);
  const rows = yield* sql<{ readonly dispatch_id: string }>`
      UPDATE room_dispatch_attempts
      SET
        phase = ${task.phase},
        route_generation = ${lease.route?.routeGeneration ?? input.bindingRow.route_generation},
        route_json = ${encodeRouteJson(lease.route)},
        project_id = ${lease.placement.projectId},
        instance_id = ${lease.route?.instanceId ?? null},
        thread_id = ${lease.route?.threadId ?? null},
        placement_status = ${current.placementStatus ?? (task.phase === "placing" ? "pending" : "placed")},
        death_evidence_json = ${deathJson},
        error_code = COALESCE(${input.errorCode ?? null}, error_code),
        updated_at = ${input.nowIso}
        ${input.leaseOwner === undefined ? sql`` : sql`, lease_owner = ${input.leaseOwner}`}
      WHERE dispatch_id = ${lease.dispatchId}
        AND binding_id = ${input.bindingRow.binding_id}
      RETURNING dispatch_id
    `;
  if (rows.length === 0) {
    const placementStatus = current.placementStatus ?? "pending";
    const placed = placementStatus === "placed";
    const worktreePath = current.worktreePath ?? null;
    yield* insertAttemptRow(sql, {
      live: ACTIVE_SYNC_PHASES.has(task.phase),
      bindingId: input.bindingRow.binding_id,
      roomId: input.bindingRow.room_id,
      instanceId: lease.route?.instanceId ?? null,
      taskId: task.node.task,
      lease,
      phase: task.phase,
      leaseOwner: input.leaseOwner ?? null,
      routeGeneration: lease.route?.routeGeneration ?? input.bindingRow.route_generation,
      placementStatus,
      worktreePath,
      threadOwned: placed && lease.route?.threadId != null,
      worktreeOwned: placed && worktreePath !== null,
      nowIso: input.nowIso,
    });
  }
});

export function casAttemptRow(
  sql: SqlClient.SqlClient,
  input: {
    readonly dispatchId: string;
    readonly epoch: number;
    readonly leaseOwner: string;
    readonly leaseEpoch: number;
    readonly phase: string;
    readonly nextPhase: string;
    readonly placementStatus: string;
    readonly deathEvidence: DispatchDeathEvidence | null;
    readonly nowIso: string;
  },
) {
  return sql<{ readonly dispatch_id: string }>`
    UPDATE room_dispatch_attempts
    SET
      phase = ${input.nextPhase},
      placement_status = ${input.placementStatus},
      death_evidence_json = ${input.deathEvidence === null ? null : encodeDeath(input.deathEvidence)},
      lease_owner = NULL,
      lease_epoch = lease_epoch + 1,
      updated_at = ${input.nowIso}
    WHERE dispatch_id = ${input.dispatchId}
      AND epoch = ${input.epoch}
      AND lease_owner = ${input.leaseOwner}
      AND lease_epoch = ${input.leaseEpoch}
      AND phase = ${input.phase}
      AND live = 1
    RETURNING dispatch_id
  `;
}

export function updateAttemptAfterPlace(
  sql: SqlClient.SqlClient,
  input: {
    readonly dispatchId: string;
    readonly epoch: number;
    readonly threadId?: string | null;
    readonly worktreePath?: string | null;
    readonly runId?: string | null;
    readonly providerSessionId?: string | null;
    readonly phase: string;
    readonly placementStatus: string;
    readonly nowIso: string;
  },
) {
  return sql<{ readonly dispatch_id: string }>`
    UPDATE room_dispatch_attempts
    SET
      phase = ${input.phase},
      placement_status = ${input.placementStatus},
      thread_id = COALESCE(${input.threadId ?? null}, thread_id),
      worktree_path = COALESCE(${input.worktreePath ?? null}, worktree_path),
      run_id = COALESCE(${input.runId ?? null}, run_id),
      provider_session_id = COALESCE(${input.providerSessionId ?? null}, provider_session_id),
      updated_at = ${input.nowIso}
    WHERE dispatch_id = ${input.dispatchId} AND epoch = ${input.epoch} AND live = 1
    RETURNING dispatch_id
  `;
}

// Gate before creating resources: a cancel/cleanup that already moved the row out of the active
// placing state must win, so place never launches a thread for an attempt cleanup already finished.
export function claimPlaceGate(
  sql: SqlClient.SqlClient,
  input: {
    readonly dispatchId: string;
    readonly epoch: number;
    readonly nowIso: string;
  },
) {
  return sql<{ readonly dispatch_id: string }>`
    UPDATE room_dispatch_attempts
    SET updated_at = ${input.nowIso}
    WHERE dispatch_id = ${input.dispatchId}
      AND epoch = ${input.epoch}
      AND live = 1
      AND phase = 'placing'
      AND cleanup_state = 'none'
    RETURNING dispatch_id
  `;
}

export function setAttemptOwnership(
  sql: SqlClient.SqlClient,
  input: {
    readonly dispatchId: string;
    readonly epoch: number;
    readonly threadId: string;
    readonly worktreePath: string | null;
    readonly nowIso: string;
    /** Normal placement only: refuse once cleanup was requested or the attempt left placing. */
    readonly activeOnly?: boolean;
  },
) {
  return sql<{ readonly dispatch_id: string }>`
    UPDATE room_dispatch_attempts
    SET
      thread_id = ${input.threadId},
      thread_owned = 1,
      worktree_path = COALESCE(${input.worktreePath}, worktree_path),
      worktree_owned = CASE
        WHEN ${input.worktreePath} IS NOT NULL THEN 1
        ELSE worktree_owned
      END,
      cleanup_state = CASE
        WHEN cleanup_state = 'done' THEN 'pending'
        ELSE cleanup_state
      END,
      live = CASE
        WHEN cleanup_state IN ('done','pending','failed') THEN 1
        ELSE live
      END,
      updated_at = ${input.nowIso}
    WHERE dispatch_id = ${input.dispatchId} AND epoch = ${input.epoch}
      ${input.activeOnly === true ? sql`AND live = 1 AND phase = 'placing' AND cleanup_state = 'none'` : sql``}
    RETURNING dispatch_id
  `;
}

export function setAttemptWorktreeOwnership(
  sql: SqlClient.SqlClient,
  input: {
    readonly dispatchId: string;
    readonly epoch: number;
    readonly worktreePath: string;
    readonly nowIso: string;
    readonly activeOnly?: boolean;
  },
) {
  return sql<{ readonly dispatch_id: string }>`
    UPDATE room_dispatch_attempts
    SET
      worktree_path = ${input.worktreePath},
      worktree_owned = 1,
      updated_at = ${input.nowIso}
    WHERE dispatch_id = ${input.dispatchId} AND epoch = ${input.epoch}
      ${input.activeOnly === true ? sql`AND live = 1 AND phase = 'placing' AND cleanup_state = 'none'` : sql``}
    RETURNING dispatch_id
  `;
}

export function claimUsedDispatchId(
  sql: SqlClient.SqlClient,
  input: {
    readonly dispatchId: string;
    readonly roomId: string;
    readonly bindingId: string;
    readonly nowIso: string;
  },
) {
  return sql<{ readonly dispatch_id: string }>`
    INSERT INTO room_dispatch_used_ids (dispatch_id, room_id, binding_id, created_at)
    VALUES (${input.dispatchId}, ${input.roomId}, ${input.bindingId}, ${input.nowIso})
    ON CONFLICT(dispatch_id) DO NOTHING
    RETURNING dispatch_id
  `;
}

export const usedDispatchIdExists = Effect.fn("DispatchStore.usedDispatchIdExists")(function* (
  sql: SqlClient.SqlClient,
  dispatchId: string,
) {
  const rows = yield* sql<{ readonly dispatch_id: string }>`
      SELECT dispatch_id FROM room_dispatch_used_ids WHERE dispatch_id = ${dispatchId} LIMIT 1
    `;
  return rows.length > 0;
});

export const launchReceiptAccepted = Effect.fn("DispatchStore.launchReceiptAccepted")(function* (
  sql: SqlClient.SqlClient,
  commandId: string,
  threadId: string,
) {
  const rows = yield* sql<{ readonly status: string; readonly aggregate_id: string }>`
      SELECT status, aggregate_id FROM orchestration_command_receipts
      WHERE command_id = ${commandId}
      LIMIT 1
    `;
  const row = rows[0];
  return row !== undefined && row.status === "accepted" && row.aggregate_id === threadId;
});

export function setAttemptCleanupState(
  sql: SqlClient.SqlClient,
  input: {
    readonly dispatchId: string;
    readonly cleanupState: "none" | "pending" | "done" | "failed";
    readonly nowIso: string;
    readonly phase?: string | null;
    readonly placementStatus?: string | null;
    readonly deathEvidence?: DispatchDeathEvidence | null;
    readonly errorCode?: string | null;
    readonly leaseOwner?: string | null;
    readonly live?: 0 | 1;
    readonly cleanupGeneration?: number;
    readonly requireNotDone?: boolean;
  },
) {
  return sql<{ readonly dispatch_id: string }>`
    UPDATE room_dispatch_attempts
    SET
      cleanup_state = ${input.cleanupState},
      phase = COALESCE(${input.phase ?? null}, phase),
      placement_status = COALESCE(${input.placementStatus ?? null}, placement_status),
      death_evidence_json = CASE WHEN ${input.deathEvidence === undefined ? 0 : 1} = 1
        THEN ${input.deathEvidence === undefined || input.deathEvidence === null ? null : encodeDeath(input.deathEvidence)}
        ELSE death_evidence_json END,
      error_code = CASE
        WHEN ${input.errorCode === undefined ? 0 : 1} = 1 THEN ${input.errorCode ?? null}
        WHEN ${input.cleanupState} = 'done' AND error_code = ${DISPATCH_CLEANUP_EXHAUSTED_CODE} THEN NULL
        ELSE error_code
      END,
      lease_owner = CASE WHEN ${input.leaseOwner === undefined ? 0 : 1} = 1 THEN ${input.leaseOwner ?? null} ELSE lease_owner END,
      live = CASE WHEN ${input.live === undefined ? 0 : 1} = 1 THEN ${input.live ?? 0} ELSE live END,
      cleanup_generation = CASE WHEN ${input.cleanupGeneration === undefined ? 0 : 1} = 1
        THEN ${input.cleanupGeneration ?? 0} ELSE cleanup_generation END,
      updated_at = ${input.nowIso}
    WHERE dispatch_id = ${input.dispatchId}
      ${input.requireNotDone === true ? sql`AND cleanup_state != 'done'` : sql``}
    RETURNING dispatch_id
  `;
}

export function incrementCleanupGeneration(
  sql: SqlClient.SqlClient,
  input: {
    readonly dispatchId: string;
    readonly epoch: number;
    readonly nowIso: string;
    readonly expectedGeneration?: number;
  },
) {
  return sql<{ readonly cleanup_generation: number }>`
    UPDATE room_dispatch_attempts
    SET
      cleanup_generation = cleanup_generation + 1,
      cleanup_state = 'pending',
      updated_at = ${input.nowIso}
    WHERE dispatch_id = ${input.dispatchId}
      AND epoch = ${input.epoch}
      AND cleanup_state != 'done'
      AND cleanup_generation < ${DISPATCH_CLEANUP_MAX_GENERATION}
      ${input.expectedGeneration === undefined ? sql`` : sql`AND cleanup_generation = ${input.expectedGeneration}`}
    RETURNING cleanup_generation
  `;
}

export function exhaustAttemptCleanup(
  sql: SqlClient.SqlClient,
  input: {
    readonly dispatchId: string;
    readonly nowIso: string;
  },
) {
  return sql<{ readonly dispatch_id: string }>`
    UPDATE room_dispatch_attempts
    SET
      cleanup_state = 'failed',
      error_code = ${DISPATCH_CLEANUP_EXHAUSTED_CODE},
      updated_at = ${input.nowIso}
    WHERE dispatch_id = ${input.dispatchId}
      AND cleanup_state != 'done'
      AND COALESCE(error_code, '') != ${DISPATCH_CLEANUP_EXHAUSTED_CODE}
    RETURNING dispatch_id
  `;
}

export function setAttemptThreadBinding(
  sql: SqlClient.SqlClient,
  input: {
    readonly dispatchId: string;
    readonly epoch: number;
    readonly threadId: string;
    readonly projectId: string;
    readonly nowIso: string;
  },
) {
  return sql<{ readonly dispatch_id: string }>`
    UPDATE room_dispatch_attempts
    SET
      thread_id = ${input.threadId},
      project_id = ${input.projectId},
      updated_at = ${input.nowIso}
    WHERE dispatch_id = ${input.dispatchId}
      AND epoch = ${input.epoch}
      AND live = 1
    RETURNING dispatch_id
  `;
}

export function insertEvidenceRow(
  sql: SqlClient.SqlClient,
  input: {
    readonly bindingId: string;
    readonly dispatchId: string;
    readonly evidence: DispatchEvidence;
    readonly nowIso: string;
  },
) {
  return sql`
    INSERT INTO room_dispatch_evidence (binding_id, dispatch_id, ref, proof_json, created_at)
    VALUES (
      ${input.bindingId},
      ${input.dispatchId},
      ${input.evidence.ref},
      ${encodeJson(input.evidence)},
      ${input.nowIso}
    )
    ON CONFLICT(binding_id, dispatch_id, ref) DO UPDATE SET
      proof_json = excluded.proof_json,
      created_at = excluded.created_at
  `.pipe(Effect.asVoid);
}

export const loadEvidenceRows = Effect.fn("DispatchStore.loadEvidenceRows")(function* (
  sql: SqlClient.SqlClient,
  bindingId: string,
  dispatchId?: string | null,
) {
  const rows =
    dispatchId === undefined || dispatchId === null
      ? yield* sql<{ readonly proof_json: string }>`
            SELECT proof_json FROM room_dispatch_evidence WHERE binding_id = ${bindingId}
          `
      : yield* sql<{ readonly proof_json: string }>`
            SELECT proof_json FROM room_dispatch_evidence
            WHERE binding_id = ${bindingId} AND dispatch_id = ${dispatchId}
          `;
  const evidence: DispatchEvidence[] = [];
  for (const row of rows) {
    const decoded = decodeEvidenceRow(row);
    if (decoded !== undefined) evidence.push(decoded);
  }
  return evidence;
});

export function insertInputGrantRow(
  sql: SqlClient.SqlClient,
  input: {
    readonly grantId: string;
    readonly fingerprint: string;
    readonly roomId: string;
    readonly bindingId: string;
    readonly scope: string;
    readonly version: number;
    readonly run: string | null;
    readonly plan: number;
    readonly taskId: string;
    readonly epoch: number;
    readonly reader: string;
    readonly pointer: string;
    readonly digest: string;
    readonly required: boolean;
    readonly bytes: number;
    readonly expiresAt: string;
    readonly content: string;
    readonly nowIso: string;
  },
) {
  return sql`
    INSERT INTO room_dispatch_inputs (
      grant_id, fingerprint, room_id, binding_id, scope, version, run, plan, task_id,
      epoch, reader, pointer, digest, required, bytes, expires_at, content, created_at
    ) VALUES (
      ${input.grantId}, ${input.fingerprint}, ${input.roomId}, ${input.bindingId},
      ${input.scope}, ${input.version}, ${input.run}, ${input.plan}, ${input.taskId},
      ${input.epoch}, ${input.reader}, ${input.pointer}, ${input.digest},
      ${input.required ? 1 : 0}, ${input.bytes}, ${input.expiresAt}, ${input.content},
      ${input.nowIso}
    )
  `.pipe(Effect.asVoid);
}

export function expireInputRows(
  sql: SqlClient.SqlClient,
  input: { readonly scope: string; readonly nowIso: string },
) {
  return sql`
    UPDATE room_dispatch_inputs
    SET content = NULL, previous_offset = NULL, next_offset = 0
    WHERE scope = ${input.scope} AND content IS NOT NULL AND expires_at <= ${input.nowIso}
  `.pipe(Effect.asVoid);
}

export function listInputRows(
  sql: SqlClient.SqlClient,
  input: { readonly scope: string; readonly nowIso: string },
) {
  return sql<InputRow>`
    SELECT * FROM room_dispatch_inputs
    WHERE scope = ${input.scope} AND content IS NOT NULL AND expires_at > ${input.nowIso}
    ORDER BY expires_at ASC
    LIMIT 128
  `;
}

export function revokeInputRow(sql: SqlClient.SqlClient, grantId: string, scope: string) {
  return sql<{ readonly grant_id: string }>`
    UPDATE room_dispatch_inputs
    SET content = NULL, next_offset = 0, previous_offset = NULL
    WHERE grant_id = ${grantId} AND scope = ${scope}
    RETURNING grant_id
  `;
}

export const loadInputRowForRead = Effect.fn("DispatchStore.loadInputRowForRead")(function* (
  sql: SqlClient.SqlClient,
  input: { readonly pointer: string; readonly dispatchId: string },
) {
  const rows = yield* sql<InputRow>`
      SELECT * FROM room_dispatch_inputs
      WHERE pointer = ${input.pointer} AND dispatch_id = ${input.dispatchId}
      LIMIT 1
    `;
  return rows[0];
});

export function updateInputOffsets(
  sql: SqlClient.SqlClient,
  input: { readonly grantId: string; readonly offset: number; readonly next: number },
) {
  return sql`
    UPDATE room_dispatch_inputs
    SET previous_offset = ${input.offset}, next_offset = ${input.next}
    WHERE grant_id = ${input.grantId}
  `.pipe(Effect.asVoid);
}

export function clearInputContentForDispatch(sql: SqlClient.SqlClient, dispatchId: string) {
  return sql`
    UPDATE room_dispatch_inputs
    SET content = NULL, previous_offset = NULL, next_offset = 0
    WHERE dispatch_id = ${dispatchId} AND content IS NOT NULL
  `.pipe(Effect.asVoid);
}

export const allocateFactSequence = Effect.fn("DispatchStore.allocateFactSequence")(function* (
  sql: SqlClient.SqlClient,
  source: string,
) {
  const rows = yield* sql<{ readonly seq: number }>`
      SELECT COALESCE(MAX(sequence), 0) AS seq FROM room_dispatch_facts WHERE source = ${source}
    `;
  return (rows[0]?.seq ?? 0) + 1;
});

export function insertFactRow(
  sql: SqlClient.SqlClient,
  input: {
    readonly source: string;
    readonly sequence: number;
    readonly bindingId: string;
    readonly roomId: string;
    readonly routeGeneration: number;
    readonly dispatchId: string;
    readonly taskId: string;
    readonly event: string;
    readonly kind: "execution" | "acceptance" | "merge";
    readonly status: DispatchFactStatus;
    readonly recordJson: string;
    readonly nowIso: string;
  },
) {
  return sql`
    INSERT INTO room_dispatch_facts (
      source, sequence, binding_id, room_id, route_generation, dispatch_id, task_id,
      event, kind, status, record_json, created_at
    ) VALUES (
      ${input.source}, ${input.sequence}, ${input.bindingId}, ${input.roomId},
      ${input.routeGeneration}, ${input.dispatchId}, ${input.taskId}, ${input.event},
      ${input.kind}, ${input.status}, ${input.recordJson}, ${input.nowIso}
    )
  `.pipe(Effect.asVoid);
}

export const loadFactRowByEvent = Effect.fn("DispatchStore.loadFactRowByEvent")(function* (
  sql: SqlClient.SqlClient,
  event: string,
) {
  const rows = yield* sql<FactRow>`
      SELECT * FROM room_dispatch_facts WHERE event = ${event} LIMIT 1
    `;
  return rows[0];
});

export function loadStreamReceipts(
  sql: SqlClient.SqlClient,
  input: {
    readonly source: string;
    readonly target: "timeline" | "hub";
    readonly destination: string;
    readonly roomId: string;
    readonly routeGeneration: number;
  },
) {
  return sql<ReceiptRow>`
    SELECT * FROM room_dispatch_receipts
    WHERE source = ${input.source}
      AND target = ${input.target}
      AND destination = ${input.destination}
      AND room_id = ${input.roomId}
      AND route_generation = ${input.routeGeneration}
    ORDER BY sequence ASC, receipt_id ASC
  `;
}

export const loadReceiptByEvent = Effect.fn("DispatchStore.loadReceiptByEvent")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly source: string;
    readonly event: string;
    readonly target: "timeline" | "hub";
    readonly destination: string;
    readonly routeGeneration: number;
  },
) {
  const rows = yield* sql<ReceiptRow>`
      SELECT * FROM room_dispatch_receipts
      WHERE source = ${input.source}
        AND event = ${input.event}
        AND target = ${input.target}
        AND destination = ${input.destination}
        AND route_generation = ${input.routeGeneration}
      LIMIT 1
    `;
  return rows[0];
});

export function insertReceiptRow(
  sql: SqlClient.SqlClient,
  input: {
    readonly source: string;
    readonly event: string;
    readonly sequence: number;
    readonly target: "timeline" | "hub";
    readonly destination: string;
    readonly roomId: string;
    readonly routeGeneration: number;
    readonly bindingId: string;
    readonly dispatchId: string;
    readonly taskId: string;
    readonly status: "succeeded" | "failed" | "accepted" | "merged" | "tombstone";
    readonly visible: boolean;
    readonly summary: string | null;
    readonly denialCode: string | null;
    readonly seal: string;
    readonly recordJson: string;
    readonly nowIso: string;
  },
) {
  return sql`
    INSERT INTO room_dispatch_receipts (
      source, event, sequence, target, destination, room_id, route_generation,
      binding_id, dispatch_id, task_id, status, visible, summary, denial_code,
      seal, record_json, created_at
    ) VALUES (
      ${input.source}, ${input.event}, ${input.sequence}, ${input.target},
      ${input.destination}, ${input.roomId}, ${input.routeGeneration},
      ${input.bindingId}, ${input.dispatchId}, ${input.taskId}, ${input.status},
      ${input.visible ? 1 : 0}, ${input.summary}, ${input.denialCode}, ${input.seal},
      ${input.recordJson}, ${input.nowIso}
    )
    ON CONFLICT DO NOTHING
  `.pipe(Effect.asVoid);
}

export function hideVisibleReceiptsForDispatch(
  sql: SqlClient.SqlClient,
  input: {
    readonly source: string;
    readonly target: "timeline" | "hub";
    readonly destination: string;
    readonly routeGeneration: number;
    readonly dispatchId: string;
    readonly exceptSequence: number;
  },
) {
  return sql`
    UPDATE room_dispatch_receipts
    SET visible = 0
    WHERE source = ${input.source}
      AND target = ${input.target}
      AND destination = ${input.destination}
      AND route_generation = ${input.routeGeneration}
      AND dispatch_id = ${input.dispatchId}
      AND sequence != ${input.exceptSequence}
      AND visible = 1
  `.pipe(Effect.asVoid);
}

export const getCursorRow = Effect.fn("DispatchStore.getCursorRow")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly source: string;
    readonly target: "timeline" | "hub";
    readonly destination: string;
    readonly roomId: string;
    readonly routeGeneration: number;
  },
) {
  const rows = yield* sql<{ readonly next_sequence: number }>`
      SELECT next_sequence FROM room_dispatch_stream_cursors
      WHERE source = ${input.source} AND target = ${input.target}
        AND destination = ${input.destination} AND room_id = ${input.roomId}
        AND route_generation = ${input.routeGeneration}
      LIMIT 1
    `;
  return rows[0]?.next_sequence;
});

export function ensureCursorRow(
  sql: SqlClient.SqlClient,
  input: {
    readonly source: string;
    readonly target: "timeline" | "hub";
    readonly destination: string;
    readonly roomId: string;
    readonly routeGeneration: number;
    readonly nowIso: string;
  },
) {
  return sql`
    INSERT INTO room_dispatch_stream_cursors (
      source, target, destination, room_id, route_generation, next_sequence, updated_at
    ) VALUES (
      ${input.source}, ${input.target}, ${input.destination}, ${input.roomId},
      ${input.routeGeneration}, 1, ${input.nowIso}
    )
    ON CONFLICT(source, target, destination, room_id, route_generation) DO NOTHING
  `.pipe(Effect.asVoid);
}

export function advanceCursorCAS(
  sql: SqlClient.SqlClient,
  input: {
    readonly source: string;
    readonly target: "timeline" | "hub";
    readonly destination: string;
    readonly roomId: string;
    readonly routeGeneration: number;
    readonly oldNext: number;
    readonly newNext: number;
    readonly nowIso: string;
  },
) {
  return sql<{ readonly next_sequence: number }>`
    UPDATE room_dispatch_stream_cursors
    SET next_sequence = ${input.newNext}, updated_at = ${input.nowIso}
    WHERE source = ${input.source} AND target = ${input.target}
      AND destination = ${input.destination} AND room_id = ${input.roomId}
      AND route_generation = ${input.routeGeneration}
      AND next_sequence = ${input.oldNext}
    RETURNING next_sequence
  `;
}

export function listReceiptRowsForRoom(
  sql: SqlClient.SqlClient,
  input: {
    readonly roomId: string;
    readonly routeGeneration?: number;
    readonly visibleOnly: boolean;
  },
) {
  return sql<ReceiptRow>`
    SELECT * FROM room_dispatch_receipts
    WHERE room_id = ${input.roomId}
      ${input.visibleOnly ? sql`AND visible = 1` : sql``}
      ${input.routeGeneration === undefined ? sql`` : sql`AND route_generation = ${input.routeGeneration}`}
    ORDER BY created_at DESC, receipt_id DESC
  `;
}

export function insertTombstonedThread(
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: string;
    readonly roomId: string;
    readonly instanceId: string;
    readonly nowIso: string;
  },
) {
  return sql`
    INSERT OR REPLACE INTO room_deleted_tombstoned_threads (thread_id, room_id, instance_id, deleted_at)
    VALUES (${input.threadId}, ${input.roomId}, ${input.instanceId}, ${input.nowIso})
  `.pipe(Effect.asVoid);
}

export function isThreadTombstoned(sql: SqlClient.SqlClient, threadId: string) {
  return sql<{ readonly room_id: string }>`
    SELECT room_id FROM room_deleted_tombstoned_threads WHERE thread_id = ${threadId} LIMIT 1
  `.pipe(Effect.map((rows) => rows.length > 0));
}

export const findCommandReceipt = Effect.fn("DispatchStore.findCommandReceipt")(function* (
  sql: SqlClient.SqlClient,
  commandId: string,
) {
  const rows = yield* sql<CommandReceiptRow>`
      SELECT domain, scope_id, action, request_hash, result_json
      FROM room_command_receipts
      WHERE command_id = ${commandId}
      LIMIT 1
    `;
  return rows[0];
});

export function insertCommandReceipt(
  sql: SqlClient.SqlClient,
  input: {
    readonly commandId: string;
    readonly roomId: string;
    readonly action: string;
    readonly requestPayload: unknown;
    readonly result: unknown;
    readonly nowIso: string;
  },
) {
  return sql`
    INSERT INTO room_command_receipts (
      command_id, domain, scope_id, action, request_hash, result_json, created_at
    ) VALUES (
      ${input.commandId}, 'dispatch', ${input.roomId}, ${input.action},
      ${canonicalJsonDigest(input.requestPayload)},
      ${encodeJson(input.result)}, ${input.nowIso}
    )
  `.pipe(Effect.asVoid);
}

export function receiptRequestHash(requestPayload: unknown): string {
  return canonicalJsonDigest(requestPayload);
}

export function decodeStoredJson<T>(raw: string): T | undefined {
  const decoded = decodeJsonOption(raw);
  return decoded._tag === "Some" ? (decoded.value as T) : undefined;
}

export const pruneDispatchData = Effect.fn("DispatchStore.pruneDispatchData")(function* (
  sql: SqlClient.SqlClient,
  input: { readonly nowIso: string; readonly cutoffIso: string; readonly batch: number },
) {
  yield* sql`
      UPDATE room_dispatch_inputs
      SET content = NULL, previous_offset = NULL, next_offset = 0
      WHERE content IS NOT NULL AND expires_at <= ${input.nowIso}
    `;
  const inputs = yield* sql<{ readonly grant_id: string }>`
      DELETE FROM room_dispatch_inputs
      WHERE grant_id IN (
        SELECT grant_id FROM room_dispatch_inputs
        WHERE expires_at < ${input.cutoffIso}
           OR (content IS NULL AND created_at < ${input.cutoffIso})
        LIMIT ${input.batch}
      )
      RETURNING grant_id
    `;
  const attempts = yield* sql<{ readonly dispatch_id: string }>`
      DELETE FROM room_dispatch_attempts
      WHERE dispatch_id IN (
        SELECT dispatch_id FROM room_dispatch_attempts
        WHERE live = 0
          AND phase IN ('failed','canceled','completed_unreported','accepted')
          AND cleanup_state IN ('none','done')
          AND updated_at < ${input.cutoffIso}
        LIMIT ${input.batch}
      )
      RETURNING dispatch_id
    `;
  const tombstones = yield* sql<{ readonly receipt_id: number }>`
      DELETE FROM room_dispatch_receipts
      WHERE receipt_id IN (
        SELECT receipt_id FROM room_dispatch_receipts
        WHERE status = 'tombstone' AND created_at < ${input.cutoffIso}
        LIMIT ${input.batch}
      )
      RETURNING receipt_id
    `;
  return {
    inputs: inputs.length,
    attempts: attempts.length,
    tombstones: tombstones.length,
  };
});

export interface RoomRow {
  readonly room_id: string;
  readonly archived_at: string | null;
  readonly paused: number;
  readonly route_generation: number;
  readonly runtime_mode_ceiling: string;
  readonly host_thread_id: string | null;
  readonly host_runtime_mode: string | null;
  readonly project_binding: string;
  readonly epoch: number;
}

export const loadRoomRow = Effect.fn("DispatchStore.loadRoomRow")(function* (
  sql: SqlClient.SqlClient,
  roomId: string,
) {
  const rows = yield* sql<RoomRow>`
      SELECT r.room_id, r.archived_at, r.paused, r.route_generation, r.runtime_mode_ceiling,
        r.host_thread_id, host_pt.runtime_mode AS host_runtime_mode,
        r.project_binding, r.epoch
      FROM rooms r
      LEFT JOIN orchestration_v2_projection_threads host_pt
        ON host_pt.thread_id = r.host_thread_id AND host_pt.deleted_at IS NULL
      WHERE r.room_id = ${roomId}
      LIMIT 1
    `;
  return rows[0];
});

export function loadRoomMounts(sql: SqlClient.SqlClient, roomId: string) {
  return sql<{ readonly project_id: string; readonly access: string }>`
    SELECT project_id, access FROM room_folders
    WHERE room_id = ${roomId}
    ORDER BY sort_order ASC, project_id ASC
  `;
}

export interface MemberInstanceRow {
  readonly instance_id: string;
  readonly status: string;
  readonly baseline_json: string;
  readonly overrides_json: string;
  readonly folder_access_json: string;
  readonly capabilities_json: string;
  readonly current_thread_id: string | null;
}

export const loadMemberInstanceRow = Effect.fn("DispatchStore.loadMemberInstanceRow")(function* (
  sql: SqlClient.SqlClient,
  roomId: string,
  instanceId: string,
) {
  const rows = yield* sql<MemberInstanceRow>`
      SELECT instance_id, status, baseline_json, overrides_json, folder_access_json,
        capabilities_json, current_thread_id
      FROM room_member_instances
      WHERE room_id = ${roomId} AND instance_id = ${instanceId}
      LIMIT 1
    `;
  return rows[0];
});

export interface ProjectRow {
  readonly project_id: string;
  readonly workspace_root: string;
  readonly default_model_selection_json: string | null;
}

export const loadProjectRow = Effect.fn("DispatchStore.loadProjectRow")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
) {
  const rows = yield* sql<ProjectRow>`
      SELECT project_id, workspace_root, default_model_selection_json
      FROM projection_projects
      WHERE project_id = ${projectId} AND deleted_at IS NULL
      LIMIT 1
    `;
  return rows[0];
});

export function parseSourceRecord(raw: string): DispatchSourceRecord | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const decoded = decodeSourceRecord(value);
  return decoded._tag === "Some" ? decoded.value : undefined;
}
