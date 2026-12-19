// 职责：为 Wave 2 Context Hub 新增房间隔离的条目、SSOT 与分层 skill 索引表及 FTS5 同步触发器。
// 边界：只创建 context_hub_* 表与索引/触发器，不修改 F001–F018 或上游表。
// 不变量：条目/SSOT/skill 行以 room_id 强制隔离；删除 rooms 行时级联清理房间域数据与 FTS 索引。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS context_hub_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id TEXT NOT NULL,
      owner TEXT NOT NULL DEFAULT '',
      scope TEXT NOT NULL,
      key TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      content TEXT NOT NULL,
      sections_json TEXT NOT NULL,
      char_count INTEGER NOT NULL,
      author_instance_id TEXT,
      item_ref TEXT,
      expires_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE,
      UNIQUE (room_id, owner, scope, key)
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_context_hub_entries_room_updated
    ON context_hub_entries (room_id, updated_at DESC)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_context_hub_entries_expires
    ON context_hub_entries (expires_at)
    WHERE expires_at IS NOT NULL
  `;

  yield* sql`
    CREATE VIRTUAL TABLE IF NOT EXISTS context_hub_entries_fts USING fts5(
      scope,
      key,
      title,
      summary,
      content,
      content='context_hub_entries',
      content_rowid='id'
    )
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS context_hub_entries_insert AFTER INSERT ON context_hub_entries BEGIN
      INSERT INTO context_hub_entries_fts(rowid, scope, key, title, summary, content)
      VALUES (new.id, new.scope, new.key, new.title, new.summary, new.content);
    END
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS context_hub_entries_delete AFTER DELETE ON context_hub_entries BEGIN
      INSERT INTO context_hub_entries_fts(context_hub_entries_fts, rowid, scope, key, title, summary, content)
      VALUES ('delete', old.id, old.scope, old.key, old.title, old.summary, old.content);
    END
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS context_hub_entries_update AFTER UPDATE ON context_hub_entries BEGIN
      INSERT INTO context_hub_entries_fts(context_hub_entries_fts, rowid, scope, key, title, summary, content)
      VALUES ('delete', old.id, old.scope, old.key, old.title, old.summary, old.content);
      INSERT INTO context_hub_entries_fts(rowid, scope, key, title, summary, content)
      VALUES (new.id, new.scope, new.key, new.title, new.summary, new.content);
    END
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS context_hub_ssot (
      room_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
      record_json TEXT NOT NULL,
      updated_by_instance_id TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (room_id, scope),
      FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS context_hub_skills_index (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id TEXT NOT NULL DEFAULT '',
      source_layer TEXT NOT NULL
        CHECK (source_layer IN ('session', 'role', 'global', 'builtin')),
      owner_instance_id TEXT NOT NULL DEFAULT '',
      skill_id TEXT NOT NULL DEFAULT '',
      skill_name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      sections_json TEXT NOT NULL DEFAULT '[]',
      char_count INTEGER NOT NULL DEFAULT 0,
      source_path TEXT,
      expires_at TEXT,
      source_entry_id INTEGER REFERENCES context_hub_entries(id) ON DELETE CASCADE,
      updated_at TEXT NOT NULL DEFAULT '',
      UNIQUE (room_id, source_layer, owner_instance_id, skill_name),
      CHECK (room_id <> '' OR source_layer IN ('global', 'builtin'))
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_context_hub_skills_room_layer
    ON context_hub_skills_index (room_id, source_layer)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_context_hub_skills_expires
    ON context_hub_skills_index (expires_at)
    WHERE expires_at IS NOT NULL
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_context_hub_skills_owner
    ON context_hub_skills_index (owner_instance_id)
  `;

  yield* sql`
    CREATE VIRTUAL TABLE IF NOT EXISTS context_hub_skills_fts USING fts5(
      skill_name,
      description,
      content,
      content='context_hub_skills_index',
      content_rowid='id'
    )
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS context_hub_skills_insert AFTER INSERT ON context_hub_skills_index BEGIN
      INSERT INTO context_hub_skills_fts(rowid, skill_name, description, content)
      VALUES (new.id, new.skill_name, new.description, new.content);
    END
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS context_hub_skills_delete AFTER DELETE ON context_hub_skills_index BEGIN
      INSERT INTO context_hub_skills_fts(context_hub_skills_fts, rowid, skill_name, description, content)
      VALUES ('delete', old.id, old.skill_name, old.description, old.content);
    END
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS context_hub_skills_update AFTER UPDATE ON context_hub_skills_index BEGIN
      INSERT INTO context_hub_skills_fts(context_hub_skills_fts, rowid, skill_name, description, content)
      VALUES ('delete', old.id, old.skill_name, old.description, old.content);
      INSERT INTO context_hub_skills_fts(rowid, skill_name, description, content)
      VALUES (new.id, new.skill_name, new.description, new.content);
    END
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS context_hub_skills_room_delete AFTER DELETE ON rooms BEGIN
      DELETE FROM context_hub_skills_index WHERE room_id = old.room_id;
    END
  `;
});
