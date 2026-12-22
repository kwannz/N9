// 职责：为访客分享 id 建立表达式索引。
// 边界：供 ProjectionStore.findGuestShareThreadId 直接定位线程。
// 不变量：编号与名称沿用上游主账本，发布后不可改号、改名或改内容；表达式与 IS NOT NULL 条件必须与查询逐字一致。

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Lets ProjectionStore.findGuestShareThreadId seek one share id instead of parsing every thread.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_guest_share_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.guestShare.id') END
    )
    WHERE CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.guestShare.id') END IS NOT NULL
  `;
});
