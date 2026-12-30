// 职责：新增房间事件溯源任务账本与 Needs-you 决策卡表（room_events、room_tasks、room_decisions）及查询索引。
// 边界：只通过 harness_sql_migrations 增量建表与建索引，不修改 fork_sql_migrations 或既有房间表。
// 不变量：重复执行幂等；(room_id, seq) 唯一保证房间内事件严格单调序；(room_id, idempotency_key) 部分唯一索引防止幂等重放重复落库。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS room_events (
      event_id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      task_id TEXT,
      seq INTEGER NOT NULL CHECK (seq >= 1),
      kind TEXT NOT NULL,
      actor_json TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      idempotency_key TEXT,
      created_at TEXT NOT NULL,
      UNIQUE (room_id, seq),
      FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_room_events_room_idempotency
    ON room_events (room_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_room_events_room_task
    ON room_events (room_id, task_id, seq)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS room_tasks (
      task_id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      title TEXT NOT NULL,
      done_means TEXT NOT NULL,
      description TEXT,
      owner_member_id TEXT,
      status TEXT NOT NULL CHECK (status IN (
        'planned',
        'working',
        'waiting_member',
        'waiting_owner',
        'blocked',
        'done',
        'failed',
        'canceled'
      )),
      blocker_reason TEXT,
      deliverable_summary TEXT,
      deliverable_refs_json TEXT NOT NULL DEFAULT '[]',
      lease_owner TEXT,
      lease_expires_at TEXT,
      version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
      last_event_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_room_tasks_room_status_updated
    ON room_tasks (room_id, status, updated_at DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_room_tasks_room_owner
    ON room_tasks (room_id, owner_member_id, updated_at DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS room_decisions (
      decision_id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      task_id TEXT,
      asker_member_id TEXT,
      question TEXT NOT NULL,
      options_json TEXT NOT NULL DEFAULT '[]',
      recommended_index INTEGER,
      status TEXT NOT NULL CHECK (status IN ('open', 'answered', 'canceled', 'expired')),
      answer_text TEXT,
      selected_option_index INTEGER,
      answered_by_json TEXT,
      answered_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE,
      FOREIGN KEY (task_id) REFERENCES room_tasks(task_id) ON DELETE SET NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_room_decisions_room_status_updated
    ON room_decisions (room_id, status, updated_at DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_room_decisions_room_task
    ON room_decisions (room_id, task_id, updated_at DESC)
  `;
});
