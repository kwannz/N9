// 职责：为待投递的 webhook 按任务与到期时间建立索引。
// 边界：供 ScheduledTaskService 按投递顺序取某个任务的下一条。
// 不变量：编号与名称沿用上游主账本，发布后不可改号、改名或改内容；只加索引，不改行。

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX idx_webhook_pending_task_due
    ON scheduled_task_webhook_pending(task_id, due_at)
  `;
});
