// 职责：为 workflow 运行按名称与开始时间建立索引。
// 边界：供 WorkflowStore.runsWhere 分页读取某个 workflow 的运行。
// 不变量：编号与名称沿用上游主账本，发布后不可改号、改名或改内容；只加索引，不改行。

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// A page of one workflow's runs, newest first, otherwise sorts every run that workflow ever had.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS workflow_runs_workflow_started
    ON workflow_runs (workflow, started_at)
  `;
});
