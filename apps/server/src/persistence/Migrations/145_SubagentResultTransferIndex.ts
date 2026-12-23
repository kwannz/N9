// 职责：为 subagent_result 类型的上下文传递建立部分索引。
// 边界：供 ProjectionStore 启动恢复查询先判断子任务结果是否已送达。
// 不变量：编号与名称沿用上游主账本，发布后不可改号、改名或改内容；查询必须写出 type = 'subagent_result' 才能命中。

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_context_transfers_subagent_result_idx
    ON orchestration_v2_projection_context_transfers(source_thread_id, target_thread_id)
    WHERE type = 'subagent_result'
  `;
});
