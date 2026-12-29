// 职责：为房间上下文块、bot 记事与会话轮换补充落库结构：收到未回应的移交、bot_notes、成员会话计数。
// 边界：只追加 F003 之后的新表与新列，不改写已发布的 F003；由 ForkMigrations.ts 按 F004 执行。
// 不变量：open_tells_json 默认为空数组，旧库升级后路由状态仍可解码；每条 bot 记事带来源与时间且正文非空。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const postF017 = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'room_member_instances'
  `;
  if (postF017.length > 0) return;

  // SQLite 没有 ADD COLUMN IF NOT EXISTS；分支账本被重建时列可能已在，重复执行必须安全。
  const existing = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('room_route_state') WHERE name = 'open_tells_json'
  `;
  if (existing.length === 0) {
    yield* sql`
      ALTER TABLE room_route_state ADD COLUMN open_tells_json TEXT NOT NULL DEFAULT '[]'
    `;
  }

  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_notes (
      note_id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      text TEXT NOT NULL CHECK (length(trim(text)) > 0),
      source TEXT NOT NULL CHECK (source IN ('person', 'bot')),
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_bot_notes_bot ON bot_notes (bot_id, created_at)`;

  yield* sql`
    CREATE TABLE IF NOT EXISTS room_member_sessions (
      room_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      wakes_since_rotation INTEGER NOT NULL DEFAULT 0 CHECK (wakes_since_rotation >= 0),
      delivered_bytes_since_rotation INTEGER NOT NULL DEFAULT 0 CHECK (delivered_bytes_since_rotation >= 0),
      rotation_count INTEGER NOT NULL DEFAULT 0 CHECK (rotation_count >= 0),
      last_rotation_at TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (room_id, member_id)
    )
  `;
});
