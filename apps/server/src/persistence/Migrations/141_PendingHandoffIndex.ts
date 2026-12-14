// 职责：为启动时待恢复的线程 move 增加部分索引，避免读取全量线程 shell。
// 边界：只索引未删除、未归档且 handoff 处于 pending/departing 的线程。
// 不变量：索引 WHERE 表达式必须与 ProjectionStore.getPendingHandoffSnapshot 查询一致。

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Match getPendingHandoffSnapshot so startup only visits moves that need recovery.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_pending_handoff_idx
    ON orchestration_v2_projection_threads(updated_at, thread_id)
    WHERE deleted_at IS NULL AND archived_at IS NULL
      AND (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.handoff.state') END)
        IN ('pending', 'departing')
  `;
});
