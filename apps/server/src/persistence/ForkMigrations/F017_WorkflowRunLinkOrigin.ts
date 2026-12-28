// 职责：给 workflow_runs 加 link_origin_json，记下运行是哪条机器关联启动的，撤销关联时据此取消。
// 边界：只改 workflow_runs 表；由 ForkMigrations 按 F017 执行。
// 不变量：已有运行为 NULL（来源未知，按本机运行处理）；重复执行安全。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('workflow_runs') WHERE name = 'link_origin_json'
  `;
  if (columns.length === 0) {
    yield* sql`ALTER TABLE workflow_runs ADD COLUMN link_origin_json TEXT`;
  }
});
