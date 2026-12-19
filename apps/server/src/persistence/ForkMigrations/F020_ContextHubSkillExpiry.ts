// 职责：为 R1 的 F019 skill 索引表补充 TTL 与来源条目列、部分索引，并回填/清理既有行。
// 边界：只升级 context_hub_skills_index；不修改 F001–F019 的建表定义，重复执行保持幂等。
// 不变量：session skill 行可从匹配的 context_hub_entries 回填 source_entry_id/expires_at；悬空引用被清空。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('context_hub_skills_index')
  `;
  const names = new Set(columns.map((column) => String(column.name)));
  if (!names.has("expires_at")) {
    yield* sql`ALTER TABLE context_hub_skills_index ADD COLUMN expires_at TEXT`;
  }
  if (!names.has("source_entry_id")) {
    yield* sql`
      ALTER TABLE context_hub_skills_index
      ADD COLUMN source_entry_id INTEGER REFERENCES context_hub_entries(id) ON DELETE CASCADE
    `;
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_context_hub_skills_expires
    ON context_hub_skills_index (expires_at)
    WHERE expires_at IS NOT NULL
  `;
  yield* sql`
    UPDATE context_hub_skills_index
    SET source_entry_id = (
      SELECT e.id
      FROM context_hub_entries e
      WHERE e.room_id = context_hub_skills_index.room_id
        AND e.owner = context_hub_skills_index.owner_instance_id
        AND e.scope LIKE 'skill:session:%'
        AND e.content = context_hub_skills_index.content
      ORDER BY e.updated_at DESC, e.id DESC
      LIMIT 1
    )
    WHERE source_layer = 'session' AND source_entry_id IS NULL
  `;
  yield* sql`
    UPDATE context_hub_skills_index
    SET expires_at = (
      SELECT e.expires_at FROM context_hub_entries e
      WHERE e.id = context_hub_skills_index.source_entry_id
    )
    WHERE source_entry_id IS NOT NULL
  `;
  yield* sql`
    UPDATE context_hub_skills_index
    SET source_entry_id = NULL, expires_at = NULL
    WHERE source_entry_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM context_hub_entries e
        WHERE e.id = context_hub_skills_index.source_entry_id
          AND e.room_id = context_hub_skills_index.room_id
          AND e.owner = context_hub_skills_index.owner_instance_id
      )
  `;
});
