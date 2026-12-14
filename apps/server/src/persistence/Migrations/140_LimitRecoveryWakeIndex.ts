// 职责：为 limit recovery 唤醒时间查询增加部分覆盖索引。
// 边界：只针对未删除且启用 autoResume 的线程提取 resetAt/snoozedUntil。
// 不变量：索引表达式必须与 ProjectionStore.getLimitRecoveryWakeAt 的 json_valid CASE 一致。

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Serves ProjectionStore.getLimitRecoveryWakeAt without scanning every thread payload.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_limit_recovery_wake_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.limitRecovery.resetAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.snoozedUntil') END
    )
    WHERE deleted_at IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.limitRecovery.autoResume') END = 1
  `;
});
