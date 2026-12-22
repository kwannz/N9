// 职责：幂等升级 R1/R2/R3 形态的 dispatch 表（补 ownership/cleanup 列、去 used_ids 房间级联、重建 cursor FK 并清理孤儿行、回填 used_ids）。
// 边界：只做分支表结构升级与安全回填；F023 保留全新库建表路径；不触碰主账本与其它域表。
// 不变量：每一步可重跑；orphan cursor 在重建前清理，FK ON 下不会触发 ConstraintError；used_ids 不再随删除房间级联。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { createDispatchTables } from "./F023_RoomDispatch.ts";

// ALTER TABLE appends columns at the end, so R1-upgraded attempt tables keep
// thread_owned/worktree_owned/cleanup_generation after updated_at instead of the fresh F023
// column order; every query addresses columns by name, so this order residual is intentional.
const ensureAttemptColumns = Effect.fn("F024.ensureAttemptColumns")(function* (
  sql: SqlClient.SqlClient,
) {
  const columns = yield* sql<{ readonly name: string }>`
      PRAGMA table_info(room_dispatch_attempts)
    `;
  const names = new Set(columns.map((column) => column.name));
  if (!names.has("thread_owned")) {
    yield* sql`
        ALTER TABLE room_dispatch_attempts
        ADD COLUMN thread_owned INTEGER NOT NULL DEFAULT 0 CHECK (thread_owned IN (0,1))
      `;
  }
  if (!names.has("worktree_owned")) {
    yield* sql`
        ALTER TABLE room_dispatch_attempts
        ADD COLUMN worktree_owned INTEGER NOT NULL DEFAULT 0 CHECK (worktree_owned IN (0,1))
      `;
  }
  if (!names.has("cleanup_generation")) {
    yield* sql`
        ALTER TABLE room_dispatch_attempts
        ADD COLUMN cleanup_generation INTEGER NOT NULL DEFAULT 0 CHECK (cleanup_generation >= 0)
      `;
  }
});

const rebuildUsedIdsWithoutRoomFk = Effect.fn("F024.rebuildUsedIdsWithoutRoomFk")(function* (
  sql: SqlClient.SqlClient,
) {
  const rows = yield* sql<{ readonly table: string }>`
      PRAGMA foreign_key_list(room_dispatch_used_ids)
    `;
  if (rows.length === 0) return;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`DROP TABLE IF EXISTS room_dispatch_used_ids_next`;
      yield* sql`
          CREATE TABLE room_dispatch_used_ids_next (
            dispatch_id TEXT PRIMARY KEY,
            room_id TEXT NOT NULL,
            binding_id TEXT NOT NULL,
            created_at TEXT NOT NULL
          )
        `;
      yield* sql`
          INSERT OR IGNORE INTO room_dispatch_used_ids_next (
            dispatch_id, room_id, binding_id, created_at
          )
          SELECT dispatch_id, room_id, binding_id, created_at FROM room_dispatch_used_ids
        `;
      yield* sql`DROP TABLE room_dispatch_used_ids`;
      yield* sql`ALTER TABLE room_dispatch_used_ids_next RENAME TO room_dispatch_used_ids`;
    }),
  );
});

const rebuildCursorRoomFk = Effect.fn("F024.rebuildCursorRoomFk")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
      DELETE FROM room_dispatch_stream_cursors
      WHERE room_id NOT IN (SELECT room_id FROM rooms)
    `;
  const rows = yield* sql<{ readonly table: string }>`
      PRAGMA foreign_key_list(room_dispatch_stream_cursors)
    `;
  if (rows.some((fk) => fk.table === "rooms")) return;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`DROP TABLE IF EXISTS room_dispatch_stream_cursors_next`;
      yield* sql`
          CREATE TABLE room_dispatch_stream_cursors_next (
            source TEXT NOT NULL,
            target TEXT NOT NULL CHECK (target IN ('timeline','hub')),
            destination TEXT NOT NULL,
            room_id TEXT NOT NULL,
            route_generation INTEGER NOT NULL CHECK (route_generation >= 0),
            next_sequence INTEGER NOT NULL DEFAULT 1 CHECK (next_sequence >= 1),
            updated_at TEXT NOT NULL,
            PRIMARY KEY (source, target, destination, room_id, route_generation),
            FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
          )
        `;
      yield* sql`
          INSERT INTO room_dispatch_stream_cursors_next (
            source, target, destination, room_id, route_generation, next_sequence, updated_at
          )
          SELECT source, target, destination, room_id, route_generation, next_sequence, updated_at
          FROM room_dispatch_stream_cursors
          WHERE room_id IN (SELECT room_id FROM rooms)
        `;
      yield* sql`DROP TABLE room_dispatch_stream_cursors`;
      yield* sql`ALTER TABLE room_dispatch_stream_cursors_next RENAME TO room_dispatch_stream_cursors`;
    }),
  );
});

const backfillUsedIds = Effect.fn("F024.backfillUsedIds")(function* (sql: SqlClient.SqlClient) {
  yield* sql`
      INSERT OR IGNORE INTO room_dispatch_used_ids (dispatch_id, room_id, binding_id, created_at)
      SELECT dispatch_id, room_id, binding_id, created_at FROM room_dispatch_attempts
    `;
});

// R4's syncAttemptRow could resurrect finished rows to live=1; normalize them back to live=0
// while keeping accepted rows live for room thread fencing.
const normalizeResurrectedTerminalAttempts = Effect.fn("F024.normalizeResurrectedTerminalAttempts")(
  function* (sql: SqlClient.SqlClient) {
    yield* sql`
    UPDATE room_dispatch_attempts
    SET live = 0
    WHERE live = 1
      AND cleanup_state = 'done'
      AND phase IN ('failed','canceled','completed_unreported')
  `;
  },
);

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* createDispatchTables(sql);
  yield* rebuildUsedIdsWithoutRoomFk(sql);
  yield* ensureAttemptColumns(sql);
  yield* rebuildCursorRoomFk(sql);
  yield* backfillUsedIds(sql);
  yield* normalizeResurrectedTerminalAttempts(sql);
});
