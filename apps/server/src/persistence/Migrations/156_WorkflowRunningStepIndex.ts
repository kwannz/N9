// 职责：为运行中的 workflow 步骤建立部分索引。
// 边界：供恢复运行时查找最早的未完成步骤。
// 不变量：编号与名称沿用上游主账本，发布后不可改号、改名或改内容；查询必须写出 status = 'running' 才能命中。

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Resuming a run looks up its earliest running step, which otherwise reads and sorts every step
// the run has completed.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS workflow_steps_running
    ON workflow_steps (run_id, started_at)
    WHERE status = 'running'
  `;
});
