// 职责：收集房间内仍活跃的 dispatch attempt 线程，并写入删除墓碑。
// 边界：只做 SQL 读取与墓碑写入；授权、停线程动作仍由调用方在事务内完成。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export interface RoomDispatchThreadRow {
  readonly thread_id: string;
  readonly instance_id: string | null;
  readonly dispatch_id: string;
  readonly project_id: string | null;
}

export const listActiveRoomDispatchThreads = Effect.fn("RoomDispatchThreads.list")(function* (
  sql: SqlClient.SqlClient,
  roomId: string,
) {
  const rows = yield* sql<RoomDispatchThreadRow>`
      SELECT thread_id, instance_id, dispatch_id, project_id
      FROM room_dispatch_attempts
      WHERE room_id = ${roomId}
        AND thread_id IS NOT NULL
        AND (
          live = 1
          OR (thread_owned = 1 AND cleanup_state IN ('pending','failed'))
        )
      ORDER BY created_at ASC, dispatch_id ASC
    `;
  return rows;
});

export const roomDispatchTombstoneInstanceId = (row: {
  readonly instance_id: string | null;
  readonly dispatch_id: string;
}) => row.instance_id ?? `rmi:dispatch:${row.dispatch_id}`;

const tombstoneRoomDispatchThreads = Effect.fn("RoomDispatchThreads.tombstone")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly roomId: string;
    readonly nowIso: string;
    readonly rows: ReadonlyArray<RoomDispatchThreadRow>;
    readonly instanceId?: string;
  },
) {
  for (const row of input.rows) {
    if (row.thread_id.startsWith("pending:")) continue;
    yield* sql`
      INSERT OR IGNORE INTO room_deleted_tombstoned_threads (
        thread_id, room_id, instance_id, deleted_at
      ) VALUES (
        ${row.thread_id},
        ${input.roomId},
        ${input.instanceId ?? roomDispatchTombstoneInstanceId(row)},
        ${input.nowIso}
      )
    `;
    yield* sql`
      DELETE FROM room_timeline_run_owners
      WHERE room_id = ${input.roomId} AND thread_id = ${row.thread_id}
    `;
  }
});

export const collectAndTombstoneRoomDispatchThreads = Effect.fn(
  "RoomDispatchThreads.collectAndTombstone",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly roomId: string;
    readonly nowIso: string;
    readonly instanceId?: string;
  },
) {
  const rows = yield* listActiveRoomDispatchThreads(sql, input.roomId);
  yield* tombstoneRoomDispatchThreads(sql, {
    roomId: input.roomId,
    nowIso: input.nowIso,
    rows,
    ...(input.instanceId === undefined ? {} : { instanceId: input.instanceId }),
  });
  return rows;
});
