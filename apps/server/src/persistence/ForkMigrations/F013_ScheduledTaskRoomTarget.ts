// 职责：给 scheduled_tasks 加 room_id，让定时任务把提示词发进房间。
// 边界：只改 scheduled_tasks 表；由 ForkMigrations 按 F013 执行。
// 不变量：已有任务回填为 NULL（仍发往线程）；重复执行安全。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('scheduled_tasks') WHERE name = 'room_id'
  `;
  if (columns.length === 0) {
    yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN room_id TEXT`;
  }
});
