// 职责：为实例化 Bot 独立生命周期建立 bots、bot_memory_notes、bot_threads 表，并给 room_member_instances 增加 source_bot_id 外键与去重索引。
// 边界：只新增 Bot 域表、列和索引，不提升已有 room_member_instances 行为 bot_member；幂等可重跑。
// 不变量：source_bot_id 为空表示 template_member；同一房间活跃 Bot 成员唯一。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bots (
      bot_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      name_key TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deleted')),
      template_id TEXT NOT NULL,
      pinned_version INTEGER NOT NULL DEFAULT 1 CHECK (pinned_version >= 1),
      baseline_json TEXT NOT NULL,
      overrides_json TEXT NOT NULL DEFAULT '{}',
      standalone_thread_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      CHECK ((status = 'deleted') = (deleted_at IS NOT NULL)),
      FOREIGN KEY (template_id) REFERENCES bot_templates(template_id),
      FOREIGN KEY (template_id, pinned_version)
        REFERENCES bot_template_versions(template_id, version)
    )
  `;

  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_bots_active_name
    ON bots (name_key)
    WHERE status <> 'deleted'
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_bots_template
    ON bots (template_id)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_memory_notes (
      note_id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      text TEXT NOT NULL CHECK (length(trim(text)) > 0),
      source TEXT NOT NULL CHECK (source IN ('person', 'bot', 'seed')),
      created_at TEXT NOT NULL,
      UNIQUE (bot_id, text),
      FOREIGN KEY (bot_id) REFERENCES bots(bot_id) ON DELETE CASCADE
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_bot_memory_notes_bot
    ON bot_memory_notes (bot_id, created_at)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_threads (
      bot_id TEXT NOT NULL,
      thread_id TEXT NOT NULL UNIQUE,
      project_id TEXT,
      binding_kind TEXT NOT NULL DEFAULT 'scratch' CHECK (binding_kind IN ('mounted', 'scratch')),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'rotated')),
      created_at TEXT NOT NULL,
      rotated_at TEXT,
      PRIMARY KEY (bot_id, thread_id),
      FOREIGN KEY (bot_id) REFERENCES bots(bot_id) ON DELETE CASCADE
    )
  `;

  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_threads_active
    ON bot_threads (bot_id)
    WHERE status = 'active'
  `;

  const memberInstancesTable = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name = 'room_member_instances'
    LIMIT 1
  `;
  if (memberInstancesTable.length > 0) {
    const columns = yield* sql<{ readonly name: string }>`
      SELECT name FROM pragma_table_info('room_member_instances') WHERE name = 'source_bot_id' LIMIT 1
    `;
    if (columns.length === 0) {
      yield* sql`
        ALTER TABLE room_member_instances ADD COLUMN source_bot_id TEXT REFERENCES bots(bot_id)
      `;
    }
    yield* sql`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_room_member_instances_source_bot
      ON room_member_instances (room_id, source_bot_id)
      WHERE source_bot_id IS NOT NULL AND status <> 'removed'
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_room_member_instances_source_bot_lookup
      ON room_member_instances (source_bot_id)
    `;
  }
});
