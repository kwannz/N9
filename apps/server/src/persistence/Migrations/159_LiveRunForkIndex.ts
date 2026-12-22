// 职责：为存活的 run 分叉线程按来源线程建立部分表达式索引。
// 边界：供 ProjectionMaintenance 与 storageCleanup 的保留线程查询使用。
// 不变量：编号与名称沿用上游主账本，发布后不可改号、改名或改内容；表达式与 WHERE 必须与查询逐字一致。

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Lets thread purges and checkpoint cleanup visit live run forks instead of every live thread.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_live_run_fork_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.forkedFrom.threadId') END
    )
    WHERE deleted_at IS NULL
      AND (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.forkedFrom.type') END) = 'run'
  `;
});
