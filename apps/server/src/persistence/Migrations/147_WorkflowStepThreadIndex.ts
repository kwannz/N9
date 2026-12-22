// 职责：为带线程的 workflow 步骤建立部分索引。
// 边界：供 WorkflowStore.latestThreads 查找每个运行最近的线程。
// 不变量：编号与名称沿用上游主账本，发布后不可改号、改名或改内容；查询必须写出 thread_id IS NOT NULL 才能命中。

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // latestThreads otherwise reads every step row of each run, and those rows carry results.
  yield* sql`
    CREATE INDEX IF NOT EXISTS workflow_steps_thread
    ON workflow_steps (run_id, started_at)
    WHERE thread_id IS NOT NULL
  `;
});
