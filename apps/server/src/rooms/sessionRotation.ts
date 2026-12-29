// 职责：决定房间 bot 何时在回合边界换新 provider 会话，并维护跨轮换的唤醒计数与投递字节。
// 边界：纯决策函数加 room_member_sessions 的读写；不打断进行中的回合，不触碰路由的待投队列。
// 不变量：回合进行中永不轮换；轮换只重置计数，pending 队列逐项不变（I39）；用量阈值取在 provider 自动压缩之前。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

/** Rotate before the provider's own auto-compaction, not after it. */
const ROOM_ROTATION_USAGE_RATIO = 0.7;
export const ROOM_ROTATION_MAX_WAKES = 24;
export const ROOM_ROTATION_MAX_DELIVERY_BYTES = 96 * 1024;
/** Provider 只上报 token 却未给出真实窗口时的保守上限，避免活锁与无限增长。 */
export const ROOM_ROTATION_FALLBACK_CONTEXT_TOKENS = 128 * 1024;

export interface RoomMemberSessionCounters {
  readonly wakesSinceRotation: number;
  readonly deliveredBytesSinceRotation: number;
  readonly rotationCount: number;
  readonly lastRotationAt: string | null;
}

export const emptySessionCounters: RoomMemberSessionCounters = {
  wakesSinceRotation: 0,
  deliveredBytesSinceRotation: 0,
  rotationCount: 0,
  lastRotationAt: null,
};

export interface RoomSessionUsage {
  readonly usedTokens: number;
  readonly maxTokens?: number | null;
  readonly autoCompactThreshold?: number | null;
}

export type RoomRotationReason = "usage" | "wake_count" | "delivery_bytes" | "compaction";

export interface RoomRotationInput {
  /** A member with a run or request in flight is mid-turn; a turn boundary is required (I39). */
  readonly turnActive: boolean;
  /** Null when the provider reported no usage; counts then decide instead. */
  readonly usage: RoomSessionUsage | null;
  /** True when the thread's stored turns include a completed provider compaction. */
  readonly observedCompaction: boolean;
  readonly counters: RoomMemberSessionCounters;
  readonly limits?: {
    readonly usageRatio?: number;
    readonly maxWakes?: number;
    readonly maxDeliveryBytes?: number;
  };
}

export type RoomRotationDecision =
  | { readonly rotate: false }
  | { readonly rotate: true; readonly reason: RoomRotationReason };

/** Provider 声称的可用上限；null 表示只有用量、没有可信窗口，需要保守默认值。 */
function declaredUsageCeiling(usage: RoomSessionUsage | null): number | null {
  if (usage === null) return null;
  for (const candidate of [usage.autoCompactThreshold, usage.maxTokens]) {
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
      return candidate;
    }
  }
  return null;
}

/** 真实窗口用 provider 阈值；缺失或非正时退回保守默认上限，保证用量触发可达。 */
function usageExceeded(input: RoomRotationInput): boolean {
  const usage = input.usage;
  if (usage === null) return false;
  const ceiling = declaredUsageCeiling(usage) ?? ROOM_ROTATION_FALLBACK_CONTEXT_TOKENS;
  const ratio = input.limits?.usageRatio ?? ROOM_ROTATION_USAGE_RATIO;
  return usage.usedTokens >= Math.floor(ceiling * ratio);
}

export function rotationDecision(input: RoomRotationInput): RoomRotationDecision {
  if (input.turnActive) return { rotate: false };
  if (usageExceeded(input)) return { rotate: true, reason: "usage" };
  // A provider compaction is a bonus signal: it may arrive late or never, so it never gates correctness.
  if (input.observedCompaction) return { rotate: true, reason: "compaction" };
  // 没有可信窗口时，计数与默认用量阈值共同提供有界兜底；有真实窗口时计数不参与。
  if (declaredUsageCeiling(input.usage) === null) {
    if (input.counters.wakesSinceRotation >= (input.limits?.maxWakes ?? ROOM_ROTATION_MAX_WAKES)) {
      return { rotate: true, reason: "wake_count" };
    }
    if (
      input.counters.deliveredBytesSinceRotation >=
      (input.limits?.maxDeliveryBytes ?? ROOM_ROTATION_MAX_DELIVERY_BYTES)
    ) {
      return { rotate: true, reason: "delivery_bytes" };
    }
  }
  return { rotate: false };
}

/** One delivery to the member: count it as a wake and add its UTF-8 size. */
export function recordDelivery(
  counters: RoomMemberSessionCounters,
  deliveredBytes: number,
): RoomMemberSessionCounters {
  return {
    ...counters,
    wakesSinceRotation: counters.wakesSinceRotation + 1,
    deliveredBytesSinceRotation:
      counters.deliveredBytesSinceRotation + Math.max(0, Math.floor(deliveredBytes)),
  };
}

export function recordRotation(
  counters: RoomMemberSessionCounters,
  rotatedAt: string,
): RoomMemberSessionCounters {
  return {
    wakesSinceRotation: 0,
    deliveredBytesSinceRotation: 0,
    rotationCount: counters.rotationCount + 1,
    lastRotationAt: rotatedAt,
  };
}

interface MemberSessionRow {
  readonly wakes_since_rotation: number;
  readonly delivered_bytes_since_rotation: number;
  readonly rotation_count: number;
  readonly pending_fresh_context: number;
  readonly last_rotation_at: string | null;
}

const rowToCounters = (row: MemberSessionRow): RoomMemberSessionCounters => ({
  wakesSinceRotation: row.wakes_since_rotation,
  deliveredBytesSinceRotation: row.delivered_bytes_since_rotation,
  rotationCount: row.rotation_count,
  lastRotationAt: row.last_rotation_at,
});

export const readMemberSessionCounters = Effect.fn("sessionRotation.read")(function* (input: {
  readonly roomId: string;
  readonly memberId: string;
  readonly threadId?: string;
}): Effect.fn.Return<RoomMemberSessionCounters, SqlError.SqlError, SqlClient.SqlClient> {
  const sql = yield* SqlClient.SqlClient;
  const threadKey = input.threadId ?? "";
  const rows = yield* sql<MemberSessionRow>`
    SELECT wakes_since_rotation, delivered_bytes_since_rotation, rotation_count, pending_fresh_context, last_rotation_at
    FROM room_instance_sessions
    WHERE room_id = ${input.roomId} AND instance_id = ${input.memberId} AND thread_id = ${threadKey}
    LIMIT 1
  `;
  const row = rows[0];
  return row === undefined ? emptySessionCounters : rowToCounters(row);
});

export const saveMemberSessionCounters = Effect.fn("sessionRotation.save")(function* (input: {
  readonly roomId: string;
  readonly memberId: string;
  readonly threadId?: string;
  readonly counters: RoomMemberSessionCounters;
  readonly pendingFreshContext?: boolean;
  readonly updatedAt: string;
}): Effect.fn.Return<void, SqlError.SqlError, SqlClient.SqlClient> {
  const sql = yield* SqlClient.SqlClient;
  const threadKey = input.threadId ?? "";
  const pendingFlag = input.pendingFreshContext === true ? 1 : 0;
  yield* sql`
    INSERT INTO room_instance_sessions (
      room_id, instance_id, thread_id, wakes_since_rotation, delivered_bytes_since_rotation,
      rotation_count, pending_fresh_context, last_rotation_at, updated_at
    ) VALUES (
      ${input.roomId}, ${input.memberId}, ${threadKey}, ${input.counters.wakesSinceRotation},
      ${input.counters.deliveredBytesSinceRotation}, ${input.counters.rotationCount},
      ${pendingFlag}, ${input.counters.lastRotationAt}, ${input.updatedAt}
    )
    ON CONFLICT(room_id, instance_id, thread_id) DO UPDATE SET
      wakes_since_rotation = excluded.wakes_since_rotation,
      delivered_bytes_since_rotation = excluded.delivered_bytes_since_rotation,
      rotation_count = excluded.rotation_count,
      pending_fresh_context = CASE
        WHEN ${input.pendingFreshContext === undefined ? 1 : 0} = 1
          THEN room_instance_sessions.pending_fresh_context
        ELSE excluded.pending_fresh_context
      END,
      last_rotation_at = excluded.last_rotation_at,
      updated_at = excluded.updated_at
  `;
});

export const readPendingFreshContext = Effect.fn("sessionRotation.readPendingFreshContext")(
  function* (input: {
    readonly roomId: string;
    readonly instanceId: string;
    readonly threadId: string;
  }): Effect.fn.Return<boolean, SqlError.SqlError, SqlClient.SqlClient> {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly pending_fresh_context: number }>`
      SELECT pending_fresh_context
      FROM room_instance_sessions
      WHERE room_id = ${input.roomId}
        AND instance_id = ${input.instanceId}
        AND thread_id = ${input.threadId}
      LIMIT 1
    `;
    return (rows[0]?.pending_fresh_context ?? 0) === 1;
  },
);

export const setPendingFreshContext = Effect.fn("sessionRotation.setPendingFreshContext")(
  function* (input: {
    readonly roomId: string;
    readonly instanceId: string;
    readonly threadId: string;
    readonly pending: boolean;
    readonly updatedAt: string;
  }): Effect.fn.Return<void, SqlError.SqlError, SqlClient.SqlClient> {
    const sql = yield* SqlClient.SqlClient;
    const flag = input.pending ? 1 : 0;
    yield* sql`
      INSERT INTO room_instance_sessions (
        room_id, instance_id, thread_id, wakes_since_rotation, delivered_bytes_since_rotation,
        rotation_count, pending_fresh_context, last_rotation_at, updated_at
      ) VALUES (
        ${input.roomId}, ${input.instanceId}, ${input.threadId}, 0, 0, 0, ${flag}, NULL, ${input.updatedAt}
      )
      ON CONFLICT(room_id, instance_id, thread_id) DO UPDATE SET
        pending_fresh_context = excluded.pending_fresh_context,
        updated_at = excluded.updated_at
    `;
  },
);
