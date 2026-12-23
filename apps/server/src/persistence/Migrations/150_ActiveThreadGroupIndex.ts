// 职责：为活跃线程按分组 id 建立表达式索引。
// 边界：供 ProjectionStore 按 groupId 读取线程列表。
// 不变量：编号与名称沿用上游主账本，发布后不可改号、改名或改内容；表达式必须与 indexedField('$.group.id') 逐字一致。

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_active_group_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.group.id') END,
      updated_at, thread_id
    )
    WHERE deleted_at IS NULL AND archived_at IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.group.id') END IS NOT NULL
  `;
});
