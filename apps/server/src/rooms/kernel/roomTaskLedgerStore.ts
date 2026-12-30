// 职责：封装 room_events、room_tasks、room_decisions 的 SQLite 读写、编解码与房间/成员归属校验查询。
// 边界：只依赖 SqlClient 与共享契约，不持有写锁或事务边界（由 RoomTaskLedgerService 统一编排）。
// 不变量：所有行解码均经过 Schema 校验；saveTask 在 SQL 层二次校验 version；房间/成员/任务/决策归属严格按 room_id 隔离。
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ROOM_ACTIVE_TASK_STATUSES,
  ROOM_TASK_EVENTS_MAX_LIMIT,
  RoomDecisionId,
  RoomDecisionStatus,
  RoomEventId,
  RoomId,
  RoomLedgerActor,
  RoomMemberId,
  RoomTaskDeliverableRef,
  RoomTaskEventKind,
  RoomTaskId,
  RoomTaskStatus,
  TrimmedNonEmptyString,
  type RoomDecision,
  type RoomTask,
  type RoomTaskEvent,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { ledgerError } from "./roomTaskLedgerReducer.ts";

export const HUMAN_ROOM_MEMBER_ID = RoomMemberId.make("human:room");

const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeActor = Schema.decodeUnknownOption(RoomLedgerActor);
const decodeDeliverableRefs = Schema.decodeUnknownOption(Schema.Array(RoomTaskDeliverableRef));
const decodeOptions = Schema.decodeUnknownOption(Schema.Array(TrimmedNonEmptyString));
const decodeTaskStatus = Schema.decodeUnknownOption(RoomTaskStatus);
const decodeDecisionStatus = Schema.decodeUnknownOption(RoomDecisionStatus);
const decodeEventKind = Schema.decodeUnknownOption(RoomTaskEventKind);

const parseJson = (raw: string | null | undefined): unknown => {
  if (!raw) return null;
  const parsed = decodeUnknownJson(raw);
  return Option.isSome(parsed) ? parsed.value : null;
};

const parseRecord = (raw: string): Record<string, unknown> => {
  const parsed = parseJson(raw);
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return {};
};

const toStoreError = (operation: string) => (error: SqlError.SqlError) =>
  ledgerError("INTERNAL", `Failed to ${operation}: ${error.message}`);

export interface RoomGuardRow {
  readonly room_id: string;
  readonly human_name: string;
  readonly archived_at: string | null;
}

interface RoomEventRow {
  readonly event_id: string;
  readonly room_id: string;
  readonly task_id: string | null;
  readonly seq: number;
  readonly kind: string;
  readonly actor_json: string;
  readonly payload_json: string;
  readonly idempotency_key: string | null;
  readonly created_at: string;
}

interface RoomTaskRow {
  readonly task_id: string;
  readonly room_id: string;
  readonly title: string;
  readonly done_means: string;
  readonly description: string | null;
  readonly owner_member_id: string | null;
  readonly status: string;
  readonly blocker_reason: string | null;
  readonly deliverable_summary: string | null;
  readonly deliverable_refs_json: string;
  readonly lease_owner: string | null;
  readonly lease_expires_at: string | null;
  readonly version: number;
  readonly last_event_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface RoomDecisionRow {
  readonly decision_id: string;
  readonly room_id: string;
  readonly task_id: string | null;
  readonly asker_member_id: string | null;
  readonly question: string;
  readonly options_json: string;
  readonly recommended_index: number | null;
  readonly status: string;
  readonly answer_text: string | null;
  readonly selected_option_index: number | null;
  readonly answered_by_json: string | null;
  readonly answered_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const decodeEventRow = (row: RoomEventRow): RoomTaskEvent => {
  const actor = Option.getOrElse(decodeActor(parseJson(row.actor_json)), (): RoomLedgerActor => ({
    kind: "system",
    name: TrimmedNonEmptyString.make("system"),
  }));
  const kind = Option.getOrElse(decodeEventKind(row.kind), () => "task.updated" as const);
  return {
    eventId: RoomEventId.make(row.event_id),
    roomId: RoomId.make(row.room_id),
    taskId: row.task_id === null ? null : RoomTaskId.make(row.task_id),
    seq: PositiveInt.make(Number(row.seq)),
    kind,
    actor,
    payload: parseRecord(row.payload_json),
    idempotencyKey:
      row.idempotency_key === null ? null : TrimmedNonEmptyString.make(row.idempotency_key),
    createdAt: IsoDateTime.make(row.created_at),
  };
};

const decodeTaskRow = (row: RoomTaskRow): RoomTask => ({
  taskId: RoomTaskId.make(row.task_id),
  roomId: RoomId.make(row.room_id),
  title: TrimmedNonEmptyString.make(row.title),
  doneMeans: TrimmedNonEmptyString.make(row.done_means),
  description: row.description,
  ownerMemberId: row.owner_member_id === null ? null : RoomMemberId.make(row.owner_member_id),
  status: Option.getOrElse(decodeTaskStatus(row.status), () => "planned" as const),
  blockerReason: row.blocker_reason,
  deliverableSummary: row.deliverable_summary,
  deliverableRefs: Option.getOrElse(
    decodeDeliverableRefs(parseJson(row.deliverable_refs_json)),
    () => [],
  ),
  leaseOwner: row.lease_owner === null ? null : RoomMemberId.make(row.lease_owner),
  leaseExpiresAt: row.lease_expires_at === null ? null : IsoDateTime.make(row.lease_expires_at),
  version: PositiveInt.make(Number(row.version)),
  lastEventId: row.last_event_id === null ? null : RoomEventId.make(row.last_event_id),
  createdAt: IsoDateTime.make(row.created_at),
  updatedAt: IsoDateTime.make(row.updated_at),
});

const decodeDecisionRow = (row: RoomDecisionRow): RoomDecision => ({
  decisionId: RoomDecisionId.make(row.decision_id),
  roomId: RoomId.make(row.room_id),
  taskId: row.task_id === null ? null : RoomTaskId.make(row.task_id),
  askerMemberId: row.asker_member_id === null ? null : RoomMemberId.make(row.asker_member_id),
  question: TrimmedNonEmptyString.make(row.question),
  options: Option.getOrElse(decodeOptions(parseJson(row.options_json)), () => []),
  recommendedIndex:
    row.recommended_index === null ? null : NonNegativeInt.make(Number(row.recommended_index)),
  status: Option.getOrElse(decodeDecisionStatus(row.status), () => "open" as const),
  answerText: row.answer_text,
  selectedOptionIndex:
    row.selected_option_index === null
      ? null
      : NonNegativeInt.make(Number(row.selected_option_index)),
  answeredBy:
    row.answered_by_json === null
      ? null
      : Option.getOrNull(decodeActor(parseJson(row.answered_by_json))),
  answeredAt: row.answered_at === null ? null : IsoDateTime.make(row.answered_at),
  createdAt: IsoDateTime.make(row.created_at),
  updatedAt: IsoDateTime.make(row.updated_at),
});

export const readRoomGuard = (sql: SqlClient.SqlClient, roomId: RoomId) =>
  sql<RoomGuardRow>`
    SELECT room_id, human_name, archived_at
    FROM rooms
    WHERE room_id = ${roomId}
  `.pipe(
    Effect.mapError(toStoreError("read room")),
    Effect.map((rows) => rows[0] ?? null),
  );

export const readActiveRoomMemberName = Effect.fn("roomTaskLedgerStore.readActiveRoomMemberName")(
  function* (sql: SqlClient.SqlClient, roomId: RoomId, memberId: RoomMemberId) {
    if (memberId === HUMAN_ROOM_MEMBER_ID) {
      const room = yield* readRoomGuard(sql, roomId);
      return room === null ? null : room.human_name;
    }
    const rows = yield* sql<{ readonly display_name: string }>`
      SELECT display_name
      FROM room_member_instances
      WHERE room_id = ${roomId}
        AND instance_id = ${memberId}
        AND status <> 'removed'
    `.pipe(Effect.mapError(toStoreError("read room member")));
    return rows[0]?.display_name ?? null;
  },
);

export const readRoomMemberExists = Effect.fn("roomTaskLedgerStore.readRoomMemberExists")(
  function* (
    sql: SqlClient.SqlClient,
    roomId: RoomId,
    memberId: RoomMemberId,
    options?: { readonly includeRemoved?: boolean },
  ) {
    if (memberId === HUMAN_ROOM_MEMBER_ID) {
      const room = yield* readRoomGuard(sql, roomId);
      return room !== null;
    }
    const rows =
      options?.includeRemoved === true
        ? yield* sql<{ readonly present: number }>`
            SELECT 1 AS present
            FROM room_member_instances
            WHERE room_id = ${roomId}
              AND instance_id = ${memberId}
            LIMIT 1
          `.pipe(Effect.mapError(toStoreError("check room member membership")))
        : yield* sql<{ readonly present: number }>`
            SELECT 1 AS present
            FROM room_member_instances
            WHERE room_id = ${roomId}
              AND instance_id = ${memberId}
              AND status <> 'removed'
            LIMIT 1
          `.pipe(Effect.mapError(toStoreError("check active room member membership")));
    return rows.length > 0;
  },
);

export const readLatestRoomSeq = (sql: SqlClient.SqlClient, roomId: RoomId) =>
  sql<{ readonly max_seq: number }>`
    SELECT COALESCE(MAX(seq), 0) AS max_seq
    FROM room_events
    WHERE room_id = ${roomId}
  `.pipe(
    Effect.mapError(toStoreError("read latest room event sequence")),
    Effect.map((rows) => NonNegativeInt.make(Number(rows[0]?.max_seq ?? 0))),
  );

export const findEventByIdempotencyKey = (
  sql: SqlClient.SqlClient,
  roomId: RoomId,
  idempotencyKey: string,
) =>
  sql<RoomEventRow>`
    SELECT
      event_id,
      room_id,
      task_id,
      seq,
      kind,
      actor_json,
      payload_json,
      idempotency_key,
      created_at
    FROM room_events
    WHERE room_id = ${roomId}
      AND idempotency_key = ${idempotencyKey}
  `.pipe(
    Effect.mapError(toStoreError("lookup idempotency event")),
    Effect.map((rows) => (rows[0] === undefined ? null : decodeEventRow(rows[0]))),
  );

export const insertRoomEvent = (sql: SqlClient.SqlClient, event: RoomTaskEvent) =>
  sql`
    INSERT INTO room_events (
      event_id,
      room_id,
      task_id,
      seq,
      kind,
      actor_json,
      payload_json,
      idempotency_key,
      created_at
    ) VALUES (
      ${event.eventId},
      ${event.roomId},
      ${event.taskId},
      ${event.seq},
      ${event.kind},
      ${encodeUnknownJson(event.actor)},
      ${encodeUnknownJson(event.payload)},
      ${event.idempotencyKey},
      ${event.createdAt}
    )
  `.pipe(Effect.mapError(toStoreError("insert room event")), Effect.asVoid);

export const readTaskById = (sql: SqlClient.SqlClient, taskId: RoomTaskId) =>
  sql<RoomTaskRow>`
    SELECT
      task_id,
      room_id,
      title,
      done_means,
      description,
      owner_member_id,
      status,
      blocker_reason,
      deliverable_summary,
      deliverable_refs_json,
      lease_owner,
      lease_expires_at,
      version,
      last_event_id,
      created_at,
      updated_at
    FROM room_tasks
    WHERE task_id = ${taskId}
  `.pipe(
    Effect.mapError(toStoreError("read room task")),
    Effect.map((rows) => (rows[0] === undefined ? null : decodeTaskRow(rows[0]))),
  );

export const insertTask = (sql: SqlClient.SqlClient, task: RoomTask) =>
  sql`
    INSERT INTO room_tasks (
      task_id,
      room_id,
      title,
      done_means,
      description,
      owner_member_id,
      status,
      blocker_reason,
      deliverable_summary,
      deliverable_refs_json,
      lease_owner,
      lease_expires_at,
      version,
      last_event_id,
      created_at,
      updated_at
    ) VALUES (
      ${task.taskId},
      ${task.roomId},
      ${task.title},
      ${task.doneMeans},
      ${task.description},
      ${task.ownerMemberId},
      ${task.status},
      ${task.blockerReason},
      ${task.deliverableSummary},
      ${encodeUnknownJson(task.deliverableRefs)},
      ${task.leaseOwner},
      ${task.leaseExpiresAt},
      ${task.version},
      ${task.lastEventId},
      ${task.createdAt},
      ${task.updatedAt}
    )
  `.pipe(Effect.mapError(toStoreError("insert room task")), Effect.asVoid);

export const saveTask = Effect.fn("roomTaskLedgerStore.saveTask")(function* (
  sql: SqlClient.SqlClient,
  task: RoomTask,
  expectedVersion: number,
) {
  const updated = yield* sql<{ readonly task_id: string }>`
    UPDATE room_tasks
    SET
      title = ${task.title},
      done_means = ${task.doneMeans},
      description = ${task.description},
      owner_member_id = ${task.ownerMemberId},
      status = ${task.status},
      blocker_reason = ${task.blockerReason},
      deliverable_summary = ${task.deliverableSummary},
      deliverable_refs_json = ${encodeUnknownJson(task.deliverableRefs)},
      lease_owner = ${task.leaseOwner},
      lease_expires_at = ${task.leaseExpiresAt},
      version = ${task.version},
      last_event_id = ${task.lastEventId},
      updated_at = ${task.updatedAt}
    WHERE task_id = ${task.taskId}
      AND room_id = ${task.roomId}
      AND version = ${expectedVersion}
    RETURNING task_id
  `.pipe(Effect.mapError(toStoreError("update room task")));
  if (updated.length === 0) {
    const latest = yield* readTaskById(sql, task.taskId);
    return yield* ledgerError(
      "VERSION_CONFLICT",
      `Task ${task.taskId} version conflict during persistence: expected ${expectedVersion}${latest === null ? "" : `, current version is ${latest.version}`}.`,
      {
        ...(latest === null ? {} : { currentVersion: latest.version }),
        howToFix:
          latest === null
            ? "Re-read tasks in this room; the task may have been deleted."
            : `Read the latest task state and retry with expectedVersion=${latest.version}.`,
      },
    );
  }
});

export const listRoomTasks = (
  sql: SqlClient.SqlClient,
  roomId: RoomId,
  filters?: {
    readonly statuses?: ReadonlyArray<RoomTaskStatus> | undefined;
    readonly ownerMemberId?: RoomMemberId | undefined;
  },
) =>
  sql<RoomTaskRow>`
    SELECT
      task_id,
      room_id,
      title,
      done_means,
      description,
      owner_member_id,
      status,
      blocker_reason,
      deliverable_summary,
      deliverable_refs_json,
      lease_owner,
      lease_expires_at,
      version,
      last_event_id,
      created_at,
      updated_at
    FROM room_tasks
    WHERE room_id = ${roomId}
    ORDER BY updated_at DESC, created_at ASC, task_id ASC
  `.pipe(
    Effect.mapError(toStoreError("list room tasks")),
    Effect.map((rows) => {
      const decoded = rows.map(decodeTaskRow);
      const statusSet =
        filters?.statuses !== undefined && filters.statuses.length > 0
          ? new Set(filters.statuses)
          : null;
      return decoded.filter((task) => {
        if (statusSet !== null && !statusSet.has(task.status)) return false;
        if (filters?.ownerMemberId !== undefined && task.ownerMemberId !== filters.ownerMemberId) {
          return false;
        }
        return true;
      });
    }),
  );

export const listRoomEvents = (sql: SqlClient.SqlClient, roomId: RoomId, limit = 100) => {
  const safeLimit = Math.min(Math.max(1, Math.trunc(limit)), ROOM_TASK_EVENTS_MAX_LIMIT);
  return sql<RoomEventRow>`
    SELECT
      event_id,
      room_id,
      task_id,
      seq,
      kind,
      actor_json,
      payload_json,
      idempotency_key,
      created_at
    FROM room_events
    WHERE room_id = ${roomId}
    ORDER BY seq DESC
    LIMIT ${safeLimit}
  `.pipe(
    Effect.mapError(toStoreError("list room events")),
    Effect.map((rows) => rows.map(decodeEventRow).reverse()),
  );
};

export const readDecisionById = (sql: SqlClient.SqlClient, decisionId: RoomDecisionId) =>
  sql<RoomDecisionRow>`
    SELECT
      decision_id,
      room_id,
      task_id,
      asker_member_id,
      question,
      options_json,
      recommended_index,
      status,
      answer_text,
      selected_option_index,
      answered_by_json,
      answered_at,
      created_at,
      updated_at
    FROM room_decisions
    WHERE decision_id = ${decisionId}
  `.pipe(
    Effect.mapError(toStoreError("read room decision")),
    Effect.map((rows) => (rows[0] === undefined ? null : decodeDecisionRow(rows[0]))),
  );

export const hasOtherOpenDecisionsForTask = (
  sql: SqlClient.SqlClient,
  roomId: RoomId,
  taskId: RoomTaskId,
  excludeDecisionId: RoomDecisionId,
) =>
  sql<{ readonly present: number }>`
    SELECT 1 AS present
    FROM room_decisions
    WHERE room_id = ${roomId}
      AND task_id = ${taskId}
      AND status = 'open'
      AND decision_id <> ${excludeDecisionId}
    LIMIT 1
  `.pipe(
    Effect.mapError(toStoreError("check remaining open decisions for task")),
    Effect.map((rows) => rows.length > 0),
  );

export const cancelOpenDecisionsForTask = (
  sql: SqlClient.SqlClient,
  roomId: RoomId,
  taskId: RoomTaskId,
  nowIso: IsoDateTime,
) =>
  sql<{ readonly decision_id: string }>`
    UPDATE room_decisions
    SET
      status = 'canceled',
      updated_at = ${nowIso}
    WHERE room_id = ${roomId}
      AND task_id = ${taskId}
      AND status = 'open'
    RETURNING decision_id
  `.pipe(
    Effect.mapError(toStoreError("cancel open decisions for terminal task")),
    Effect.map((rows) => rows.map((row) => RoomDecisionId.make(row.decision_id))),
  );

export const insertDecision = (sql: SqlClient.SqlClient, decision: RoomDecision) =>
  sql`
    INSERT INTO room_decisions (
      decision_id,
      room_id,
      task_id,
      asker_member_id,
      question,
      options_json,
      recommended_index,
      status,
      answer_text,
      selected_option_index,
      answered_by_json,
      answered_at,
      created_at,
      updated_at
    ) VALUES (
      ${decision.decisionId},
      ${decision.roomId},
      ${decision.taskId},
      ${decision.askerMemberId},
      ${decision.question},
      ${encodeUnknownJson(decision.options)},
      ${decision.recommendedIndex},
      ${decision.status},
      ${decision.answerText},
      ${decision.selectedOptionIndex},
      ${decision.answeredBy === null ? null : encodeUnknownJson(decision.answeredBy)},
      ${decision.answeredAt},
      ${decision.createdAt},
      ${decision.updatedAt}
    )
  `.pipe(Effect.mapError(toStoreError("insert room decision")), Effect.asVoid);

export const saveDecision = (sql: SqlClient.SqlClient, decision: RoomDecision) =>
  sql`
    UPDATE room_decisions
    SET
      status = ${decision.status},
      answer_text = ${decision.answerText},
      selected_option_index = ${decision.selectedOptionIndex},
      answered_by_json = ${decision.answeredBy === null ? null : encodeUnknownJson(decision.answeredBy)},
      answered_at = ${decision.answeredAt},
      updated_at = ${decision.updatedAt}
    WHERE decision_id = ${decision.decisionId}
      AND room_id = ${decision.roomId}
  `.pipe(Effect.mapError(toStoreError("update room decision")), Effect.asVoid);

export const listRoomDecisions = (
  sql: SqlClient.SqlClient,
  roomId: RoomId,
  filters?: {
    readonly statuses?: ReadonlyArray<RoomDecisionStatus> | undefined;
    readonly taskId?: RoomTaskId | undefined;
  },
) =>
  sql<RoomDecisionRow>`
    SELECT
      decision_id,
      room_id,
      task_id,
      asker_member_id,
      question,
      options_json,
      recommended_index,
      status,
      answer_text,
      selected_option_index,
      answered_by_json,
      answered_at,
      created_at,
      updated_at
    FROM room_decisions
    WHERE room_id = ${roomId}
    ORDER BY updated_at DESC, created_at ASC, decision_id ASC
  `.pipe(
    Effect.mapError(toStoreError("list room decisions")),
    Effect.map((rows) => {
      const decoded = rows.map(decodeDecisionRow);
      const statusSet =
        filters?.statuses !== undefined && filters.statuses.length > 0
          ? new Set(filters.statuses)
          : null;
      return decoded.filter((decision) => {
        if (statusSet !== null && !statusSet.has(decision.status)) return false;
        if (filters?.taskId !== undefined && decision.taskId !== filters.taskId) return false;
        return true;
      });
    }),
  );

/** Fast projection query for roomContextBlock: active tasks + open decisions only. */
export const readRoomContextLedgerProjection = Effect.fn(
  "roomTaskLedgerStore.readRoomContextLedgerProjection",
)(function* (sql: SqlClient.SqlClient, roomId: RoomId) {
  const hasTables = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name IN ('room_tasks', 'room_decisions')
  `.pipe(Effect.mapError(toStoreError("check room task ledger tables")));
  if (hasTables.length < 2) {
    return {
      activeTasks: [] as ReadonlyArray<RoomTask>,
      openDecisions: [] as ReadonlyArray<RoomDecision>,
    };
  }
  const [tasks, decisions] = yield* Effect.all([
    listRoomTasks(sql, roomId, { statuses: [...ROOM_ACTIVE_TASK_STATUSES] }),
    listRoomDecisions(sql, roomId, { statuses: ["open"] }),
  ]);
  return { activeTasks: tasks, openDecisions: decisions };
});
