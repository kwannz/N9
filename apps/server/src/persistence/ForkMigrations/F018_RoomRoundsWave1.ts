// 职责：为 Wave 1 group-engine 建立 room_rounds 与 room_round_turns 表及唯一/租约/幂等约束索引。
// 边界：只新增分支表与索引，不改动 F001-F017 或上游迁移；由 ForkMigrations.ts 按 F018 执行。
// 不变量：同一房间同时最多存在 1 个 active 或 needs_user 轮次；attempt_key 全局唯一；moderator_final_decision 仅允许用于 moderated 模式。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS room_rounds (
      round_id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      trigger_utterance_number INTEGER NOT NULL CHECK (trigger_utterance_number >= 1),
      engine_mode TEXT NOT NULL CHECK (engine_mode IN ('free_form', 'moderated', 'round_robin')),
      moderator_instance_id TEXT,
      max_turns INTEGER NOT NULL CHECK (max_turns >= 1),
      turns_used INTEGER NOT NULL DEFAULT 0 CHECK (turns_used >= 0 AND turns_used <= max_turns),
      status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'needs_user', 'completed', 'cancelled', 'failed')),
      budget_state TEXT NOT NULL DEFAULT 'active'
        CHECK (budget_state IN ('active', 'moderator_final_decision')),
      pending_question TEXT,
      summary TEXT,
      stop_reason TEXT,
      route_generation INTEGER NOT NULL DEFAULT 0 CHECK (route_generation >= 0),
      epoch INTEGER NOT NULL DEFAULT 0 CHECK (epoch >= 0),
      lease_owner TEXT,
      lease_expires_at TEXT,
      heartbeat_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      ended_at TEXT,
      FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE,
      CHECK ((lease_owner IS NULL) = (lease_expires_at IS NULL)),
      CHECK (heartbeat_at IS NULL OR lease_owner IS NOT NULL),
      CHECK (budget_state <> 'moderator_final_decision' OR engine_mode = 'moderated')
    )
  `;

  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_room_rounds_one_active
    ON room_rounds (room_id)
    WHERE status IN ('active', 'needs_user')
  `;

  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_room_rounds_utterance
    ON room_rounds (room_id, trigger_utterance_number)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_room_rounds_lease
    ON room_rounds (status, lease_expires_at, updated_at)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS room_round_turns (
      turn_id TEXT PRIMARY KEY,
      round_id TEXT NOT NULL,
      room_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
      role TEXT NOT NULL CHECK (role IN ('speaker', 'moderator_decision', 'moderator_final_decision')),
      instance_id TEXT NOT NULL,
      isolation_mode TEXT CHECK (isolation_mode IS NULL OR isolation_mode IN ('reply_only', 'read_only_scoped')),
      attempt INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 1),
      attempt_key TEXT NOT NULL UNIQUE,
      fencing_token INTEGER NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
      status TEXT NOT NULL DEFAULT 'planned'
        CHECK (status IN ('planned', 'dispatching', 'running', 'completed', 'failed', 'cancelled')),
      thread_id TEXT,
      run_id TEXT,
      provider_turn_id TEXT,
      provider_session_id TEXT,
      outbox_id TEXT,
      instruction TEXT,
      error_json TEXT,
      started_at TEXT,
      completed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (round_id) REFERENCES room_rounds(round_id) ON DELETE CASCADE,
      FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE,
      UNIQUE (round_id, ordinal, role, instance_id, attempt)
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_room_round_turns_round_ordinal
    ON room_round_turns (round_id, ordinal, attempt)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_room_round_turns_run
    ON room_round_turns (room_id, run_id)
    WHERE run_id IS NOT NULL
  `;
});
