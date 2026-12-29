// 职责：提供 room_rounds / room_round_turns 表的原子读取、幂等键构造与事务内级联取消辅助。
// 边界：只依赖 SqlClient 与契约类型，不依赖 ProviderAdapter 或 RoomService，供 RoomRoundEngine、RoomService、RoomMemberService 共享。
// 不变量：attempt_key 格式固定为 rr:<round_id>:<ordinal>:<role>:<instance_id>:<attempt>；级联取消总在调用方事务内同时递增 route_generation/fencing_token 并释放租约。
import {
  type RoomGroupEngineMode,
  RoomId,
  RoomMemberInstanceId,
  ThreadId,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export type RoomRoundStatus = "active" | "needs_user" | "completed" | "cancelled" | "failed";
export type RoomRoundBudgetState = "active" | "moderator_final_decision";
export type RoomRoundTurnRole = "speaker" | "moderator_decision" | "moderator_final_decision";
export type RoomRoundTurnStatus =
  | "planned"
  | "dispatching"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export interface RoomRoundRow {
  readonly round_id: string;
  readonly room_id: string;
  readonly trigger_utterance_number: number;
  readonly engine_mode: RoomGroupEngineMode;
  readonly moderator_instance_id: string | null;
  readonly max_turns: number;
  readonly turns_used: number;
  readonly status: RoomRoundStatus;
  readonly budget_state: RoomRoundBudgetState;
  readonly pending_question: string | null;
  readonly summary: string | null;
  readonly stop_reason: string | null;
  readonly route_generation: number;
  readonly epoch: number;
  readonly lease_owner: string | null;
  readonly lease_expires_at: string | null;
  readonly heartbeat_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly ended_at: string | null;
}

export interface RoomRoundTurnRow {
  readonly turn_id: string;
  readonly round_id: string;
  readonly room_id: string;
  readonly ordinal: number;
  readonly role: RoomRoundTurnRole;
  readonly instance_id: string;
  readonly isolation_mode: "reply_only" | "read_only_scoped" | null;
  readonly attempt: number;
  readonly attempt_key: string;
  readonly fencing_token: number;
  readonly status: RoomRoundTurnStatus;
  readonly thread_id: string | null;
  readonly run_id: string | null;
  readonly provider_turn_id: string | null;
  readonly provider_session_id: string | null;
  readonly outbox_id: string | null;
  readonly instruction: string | null;
  readonly error_json: string | null;
  readonly started_at: string | null;
  readonly completed_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface RoomRoundTurnSnapshot {
  readonly turnId: string;
  readonly roundId: string;
  readonly roomId: RoomId;
  readonly ordinal: number;
  readonly role: RoomRoundTurnRole;
  readonly instanceId: RoomMemberInstanceId;
  readonly isolationMode: "reply_only" | "read_only_scoped" | null;
  readonly attempt: number;
  readonly attemptKey: string;
  readonly fencingToken: number;
  readonly status: RoomRoundTurnStatus;
  readonly threadId: ThreadId | null;
  readonly runId: string | null;
  readonly providerTurnId: string | null;
  readonly providerSessionId: string | null;
  readonly instruction: string | null;
  readonly errorJson: string | null;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RoomRoundSnapshot {
  readonly roundId: string;
  readonly roomId: RoomId;
  readonly triggerUtteranceNumber: number;
  readonly engineMode: RoomGroupEngineMode;
  readonly moderatorInstanceId: RoomMemberInstanceId | null;
  readonly maxTurns: number;
  readonly turnsUsed: number;
  readonly status: RoomRoundStatus;
  readonly budgetState: RoomRoundBudgetState;
  readonly pendingQuestion: string | null;
  readonly summary: string | null;
  readonly stopReason: string | null;
  readonly routeGeneration: number;
  readonly epoch: number;
  readonly leaseOwner: string | null;
  readonly leaseExpiresAt: string | null;
  readonly heartbeatAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly endedAt: string | null;
  readonly turns: ReadonlyArray<RoomRoundTurnSnapshot>;
}

export const makeRoundAttemptKey = (input: {
  readonly roundId: string;
  readonly ordinal: number;
  readonly role: RoomRoundTurnRole;
  readonly instanceId: string;
  readonly attempt: number;
}): string =>
  `rr:${input.roundId}:${input.ordinal}:${input.role}:${input.instanceId}:${input.attempt}`;

const mapTurnRow = (row: RoomRoundTurnRow): RoomRoundTurnSnapshot => ({
  turnId: row.turn_id,
  roundId: row.round_id,
  roomId: RoomId.make(row.room_id),
  ordinal: row.ordinal,
  role: row.role,
  instanceId: RoomMemberInstanceId.make(row.instance_id),
  isolationMode: row.isolation_mode,
  attempt: row.attempt,
  attemptKey: row.attempt_key,
  fencingToken: row.fencing_token,
  status: row.status,
  threadId: row.thread_id === null ? null : ThreadId.make(row.thread_id),
  runId: row.run_id,
  providerTurnId: row.provider_turn_id,
  providerSessionId: row.provider_session_id,
  instruction: row.instruction,
  errorJson: row.error_json,
  startedAt: row.started_at,
  completedAt: row.completed_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const mapRoundRow = (
  row: RoomRoundRow,
  turns: ReadonlyArray<RoomRoundTurnRow>,
): RoomRoundSnapshot => ({
  roundId: row.round_id,
  roomId: RoomId.make(row.room_id),
  triggerUtteranceNumber: row.trigger_utterance_number,
  engineMode: row.engine_mode,
  moderatorInstanceId:
    row.moderator_instance_id === null
      ? null
      : RoomMemberInstanceId.make(row.moderator_instance_id),
  maxTurns: row.max_turns,
  turnsUsed: row.turns_used,
  status: row.status,
  budgetState: row.budget_state,
  pendingQuestion: row.pending_question,
  summary: row.summary,
  stopReason: row.stop_reason,
  routeGeneration: row.route_generation,
  epoch: row.epoch,
  leaseOwner: row.lease_owner,
  leaseExpiresAt: row.lease_expires_at,
  heartbeatAt: row.heartbeat_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  endedAt: row.ended_at,
  turns: turns.map(mapTurnRow),
});

export const readRoomRoundById = Effect.fn("roomRoundStore.readRoomRoundById")(function* (
  sql: SqlClient.SqlClient,
  roundId: string,
) {
  const rows = yield* sql<RoomRoundRow>`
    SELECT * FROM room_rounds WHERE round_id = ${roundId} LIMIT 1
  `;
  const row = rows[0];
  if (row === undefined) return null;
  const turns = yield* sql<RoomRoundTurnRow>`
    SELECT * FROM room_round_turns
    WHERE round_id = ${roundId}
    ORDER BY ordinal ASC, attempt ASC, created_at ASC
  `;
  return mapRoundRow(row, turns);
});

export const readActiveRoomRound = Effect.fn("roomRoundStore.readActiveRoomRound")(function* (
  sql: SqlClient.SqlClient,
  roomId: RoomId,
) {
  const rows = yield* sql<RoomRoundRow>`
    SELECT * FROM room_rounds
    WHERE room_id = ${roomId} AND status IN ('active', 'needs_user')
    LIMIT 1
  `;
  const row = rows[0];
  if (row === undefined) return null;
  const turns = yield* sql<RoomRoundTurnRow>`
    SELECT * FROM room_round_turns
    WHERE round_id = ${row.round_id}
    ORDER BY ordinal ASC, attempt ASC, created_at ASC
  `;
  return mapRoundRow(row, turns);
});

export const listRoomRounds = Effect.fn("roomRoundStore.listRoomRounds")(function* (
  sql: SqlClient.SqlClient,
  roomId: RoomId,
  limit = 50,
) {
  const rows = yield* sql<RoomRoundRow>`
    SELECT * FROM room_rounds
    WHERE room_id = ${roomId}
    ORDER BY trigger_utterance_number DESC, created_at DESC
    LIMIT ${limit}
  `;
  if (rows.length === 0) return [];
  const roundIds = rows.map((row) => row.round_id);
  const turns = yield* sql<RoomRoundTurnRow>`
    SELECT * FROM room_round_turns
    WHERE round_id IN ${sql.in(roundIds)}
    ORDER BY ordinal ASC, attempt ASC, created_at ASC
  `;
  const turnsByRound = new Map<string, Array<RoomRoundTurnRow>>();
  for (const turn of turns) {
    const list = turnsByRound.get(turn.round_id);
    if (list === undefined) {
      turnsByRound.set(turn.round_id, [turn]);
    } else {
      list.push(turn);
    }
  }
  return rows.map((row) => mapRoundRow(row, turnsByRound.get(row.round_id) ?? []));
});

export interface CancelRoomRoundsResult {
  readonly cancelledRoundIds: ReadonlyArray<string>;
  readonly affectedThreadIds: ReadonlyArray<string>;
}

/**
 * Atomically cancels active/needs_user rounds for `roomId` inside the caller's SQLite transaction.
 * Bumps `route_generation` and unfinished turn `fencing_token`, marks unfinished turns cancelled,
 * writes `stop_reason`, and clears the lease.
 */
export const cancelRoomRoundsInTransaction = Effect.fn(
  "roomRoundStore.cancelRoomRoundsInTransaction",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly roomId: RoomId;
    readonly stopReason: string;
    readonly nowIso: string;
    /** When set, only cancels rounds where this instance is the moderator or has an active/pending turn. */
    readonly onlyInvolvingInstanceId?: string;
  },
) {
  const candidates = yield* sql<RoomRoundRow>`
    SELECT * FROM room_rounds
    WHERE room_id = ${input.roomId}
      AND status IN ('active', 'needs_user')
  `;
  if (candidates.length === 0) {
    return { cancelledRoundIds: [], affectedThreadIds: [] } satisfies CancelRoomRoundsResult;
  }

  const cancelledRoundIds: Array<string> = [];
  const affectedThreadIds = new Set<string>();

  for (const round of candidates) {
    const unfinishedTurns = yield* sql<
      Pick<RoomRoundTurnRow, "turn_id" | "instance_id" | "thread_id" | "status">
    >`
      SELECT turn_id, instance_id, thread_id, status
      FROM room_round_turns
      WHERE round_id = ${round.round_id}
        AND status IN ('planned', 'dispatching', 'running')
    `;

    if (input.onlyInvolvingInstanceId !== undefined) {
      const isModerator = round.moderator_instance_id === input.onlyInvolvingInstanceId;
      const isActiveSpeaker = unfinishedTurns.some(
        (turn) => turn.instance_id === input.onlyInvolvingInstanceId,
      );
      if (!isModerator && !isActiveSpeaker) {
        continue;
      }
    }

    const nextFencingToken = round.route_generation + 1;
    yield* sql`
      UPDATE room_rounds
      SET
        status = 'cancelled',
        stop_reason = ${input.stopReason},
        route_generation = ${nextFencingToken},
        lease_owner = NULL,
        lease_expires_at = NULL,
        heartbeat_at = NULL,
        updated_at = ${input.nowIso},
        ended_at = ${input.nowIso}
      WHERE round_id = ${round.round_id}
        AND status IN ('active', 'needs_user')
    `;
    yield* sql`
      UPDATE room_round_turns
      SET
        status = 'cancelled',
        fencing_token = ${nextFencingToken},
        completed_at = ${input.nowIso},
        updated_at = ${input.nowIso}
      WHERE round_id = ${round.round_id}
        AND status IN ('planned', 'dispatching', 'running')
    `;
    cancelledRoundIds.push(round.round_id);
    for (const turn of unfinishedTurns) {
      if (turn.thread_id !== null && turn.thread_id.length > 0) {
        affectedThreadIds.add(turn.thread_id);
      }
    }
  }

  return {
    cancelledRoundIds,
    affectedThreadIds: [...affectedThreadIds],
  } satisfies CancelRoomRoundsResult;
});
