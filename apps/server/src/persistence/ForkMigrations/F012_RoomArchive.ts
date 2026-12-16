// 职责：给分支房间表加 archived_at，支持归档与恢复房间。
// 边界：只改 rooms 表；由 ForkMigrations 按 F012 执行。
// 不变量：已有房间回填为未归档（NULL）；重复执行安全。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('rooms') WHERE name = 'archived_at'
  `;
  if (columns.length === 0) {
    yield* sql`ALTER TABLE rooms ADD COLUMN archived_at TEXT`;
  }
});
