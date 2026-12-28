// 职责：给 scheduled_tasks 加 link_origin_json，记下任务是哪条机器关联建的，撤销关联时据此停用。
// 边界：只改 scheduled_tasks 表；由 ForkMigrations 按 F016 执行。
// 不变量：已有任务为 NULL（来源未知，按本机任务处理）；重复执行安全。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('scheduled_tasks') WHERE name = 'link_origin_json'
  `;
  if (columns.length === 0) {
    yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN link_origin_json TEXT`;
  }
});
