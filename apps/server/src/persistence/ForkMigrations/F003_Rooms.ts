// 职责：为本分支的 Bot 与 Room 后端新增 bots、rooms、room_members、room_route_state 四张表。
// 边界：只建房间域的表与索引，不改上游表；由 ForkMigrations.ts 的分支账本按 F003 执行。
// 不变量：bot 名称在环境内大小写不敏感唯一；同一房间内线程至多属于一个成员；路由计数、水位与队列全部落在 room_route_state。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const postF017 = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'room_member_instances'
  `;
  if (postF017.length > 0) return;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bots (
      bot_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      name_key TEXT NOT NULL UNIQUE,
      persona TEXT NOT NULL DEFAULT '',
      default_model_json TEXT NOT NULL,
      runtime_mode_limit TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS rooms (
      room_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      project_id TEXT NOT NULL,
      host_thread_id TEXT NOT NULL,
      reply_policy TEXT NOT NULL CHECK (reply_policy IN ('mentions', 'all')),
      handoff_limit INTEGER NOT NULL CHECK (handoff_limit >= 0),
      epoch INTEGER NOT NULL DEFAULT 0 CHECK (epoch >= 0),
      paused INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_rooms_project ON rooms (project_id, created_at DESC)`;

  yield* sql`
    CREATE TABLE IF NOT EXISTS room_members (
      room_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('human', 'bot')),
      bot_id TEXT,
      thread_id TEXT NOT NULL,
      name TEXT NOT NULL,
      joined_at TEXT NOT NULL,
      PRIMARY KEY (room_id, member_id),
      UNIQUE (room_id, thread_id)
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_room_members_thread ON room_members (thread_id)`;

  yield* sql`
    CREATE TABLE IF NOT EXISTS room_route_state (
      room_id TEXT PRIMARY KEY,
      epoch INTEGER NOT NULL CHECK (epoch >= 0),
      last_sequence INTEGER NOT NULL CHECK (last_sequence >= 0),
      human_utterance_count INTEGER NOT NULL CHECK (human_utterance_count >= 0),
      handoff_count INTEGER NOT NULL CHECK (handoff_count >= 0),
      handoff_limit INTEGER NOT NULL CHECK (handoff_limit >= 0),
      paused INTEGER NOT NULL DEFAULT 0,
      stop_reason TEXT CHECK (stop_reason IS NULL OR stop_reason IN ('user', 'handoff_limit')),
      watermarks_json TEXT NOT NULL DEFAULT '{}',
      pending_json TEXT NOT NULL DEFAULT '[]',
      open_asks_json TEXT NOT NULL DEFAULT '[]',
      human_utterances_json TEXT NOT NULL DEFAULT '[]',
      delivered_json TEXT NOT NULL DEFAULT '[]',
      command_receipts_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL
    )
  `;
});
