// 职责：为既有旧账本库补建 context_hub_skill_sources、来源观测路径表及房间删除级联触发器，并补齐 F020 漂移列。
// 边界：只修复 context_hub_skills_index 缺失列与创建 context_hub_skill_source* 表/触发器；重复执行保持幂等。
// 不变量：删除 rooms 行时同 room_id 的来源历史与观测路径同步清理，global/builtin 空 room_id 不受影响。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('context_hub_skills_index')
  `;
  const columnNames = new Set(columns.map((column) => String(column.name)));
  if (!columnNames.has("expires_at")) {
    yield* sql`ALTER TABLE context_hub_skills_index ADD COLUMN expires_at TEXT`;
  }
  if (!columnNames.has("source_entry_id")) {
    yield* sql`
      ALTER TABLE context_hub_skills_index
      ADD COLUMN source_entry_id INTEGER REFERENCES context_hub_entries(id) ON DELETE CASCADE
    `;
  }
  if (!columnNames.has("source_origin")) {
    yield* sql`ALTER TABLE context_hub_skills_index ADD COLUMN source_origin TEXT`;
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_context_hub_skills_expires
    ON context_hub_skills_index (expires_at)
    WHERE expires_at IS NOT NULL
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS context_hub_skill_sources (
      source_layer TEXT NOT NULL,
      room_id TEXT NOT NULL,
      owner_instance_id TEXT NOT NULL,
      configured_root_dir TEXT NOT NULL,
      configured_directory TEXT NOT NULL,
      physical_root_dir TEXT NOT NULL,
      physical_directory TEXT NOT NULL,
      PRIMARY KEY (
        source_layer,
        room_id,
        owner_instance_id,
        configured_root_dir,
        configured_directory,
        physical_root_dir,
        physical_directory
      )
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS context_hub_skill_source_paths (
      source_layer TEXT NOT NULL,
      room_id TEXT NOT NULL,
      owner_instance_id TEXT NOT NULL,
      configured_root_dir TEXT NOT NULL,
      configured_directory TEXT NOT NULL,
      source_path TEXT NOT NULL,
      PRIMARY KEY (
        source_layer,
        room_id,
        owner_instance_id,
        configured_root_dir,
        configured_directory,
        source_path
      )
    )
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS context_hub_skill_sources_room_delete
    AFTER DELETE ON rooms BEGIN
      DELETE FROM context_hub_skill_sources WHERE room_id = old.room_id;
    END
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS context_hub_skill_source_paths_room_delete
    AFTER DELETE ON rooms BEGIN
      DELETE FROM context_hub_skill_source_paths WHERE room_id = old.room_id;
    END
  `;
});
