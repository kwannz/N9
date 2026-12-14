// 职责：重建 effect outbox 领取索引，使 worker 按状态与可领取时间顺序扫描。
// 边界：只调整 orchestration_v2_effect_outbox 的索引，不改表结构与数据。
// 不变量：先删除旧定义再创建，索引列顺序与 claimNext 排序键一致。

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`DROP INDEX IF EXISTS orchestration_v2_effect_outbox_claim_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_effect_outbox_claim_idx
    ON orchestration_v2_effect_outbox(status, available_at, created_at, effect_id)
  `;
});
