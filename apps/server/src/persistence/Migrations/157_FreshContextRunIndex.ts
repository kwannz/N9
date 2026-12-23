// 职责：为 /clear 产生的新上下文运行建立部分索引。
// 边界：供 McpAppModelContext.forThread 查找线程的上下文边界。
// 不变量：编号与名称沿用上游主账本，发布后不可改号、改名或改内容；查询必须同时写出 json_valid 与 freshContext = 1。

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Every send and steer with an MCP app note looks up the thread's newest /clear run
  // (McpAppModelContext.forThread). Without this index that decodes every run of the thread;
  // the query must spell the same WHERE terms.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_fresh_context_idx
    ON orchestration_v2_projection_runs(thread_id, ordinal)
    WHERE json_valid(payload_json)
      AND json_extract(payload_json, '$.freshContext') = 1
  `;
});
