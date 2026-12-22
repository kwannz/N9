// 职责：为 V2 线程的 run.updated 事件建立部分索引。
// 边界：供 CodexUsageHistory 以 INDEXED BY 读取；缺少本索引时该查询会直接报错。
// 不变量：编号与名称沿用上游主账本，发布后不可改号、改名或改内容；WHERE 三个条件必须都出现在查询中。

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Codex usage looks up each attempt's first running run.updated event. Without this index
  // that reads every event of the thread, mostly streaming item updates.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_events_v2_run_updated_idx
    ON orchestration_events(stream_id, sequence)
    WHERE application_event_version = 2
      AND aggregate_kind = 'thread'
      AND event_type = 'run.updated'
  `;
});
