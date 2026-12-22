// 职责：把 workflow 运行的父级索引换成（父运行，等待名）复合索引。
// 边界：供 WorkflowStore.untold 定位子运行；仅按父运行查询时使用前缀。
// 不变量：编号与名称沿用上游主账本，发布后不可改号、改名或改内容；先删旧索引再建新索引，同一事务内完成。

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The sweep for finished children looks each open wait's child up by parent and wait; on the
// parent alone it reads every sibling for every wait. Lookups by parent alone use the prefix.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`DROP INDEX IF EXISTS workflow_runs_parent`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS workflow_runs_parent_wait
    ON workflow_runs (parent_run_id, parent_wait)
  `;
});
