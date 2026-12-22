// 职责：为 workflow 邮件与信号回执的到期时间建立索引。
// 边界：供 WorkflowStore.mailExpire 每 15 秒的过期清理使用。
// 不变量：编号与名称沿用上游主账本，发布后不可改号、改名或改内容；只加索引，不改行。

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The workflow expiry sweep runs every 15 seconds; without these it reads every buffered signal
// and every signal receipt even when nothing is due.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS workflow_mail_expires_at
    ON workflow_mail (expires_at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS workflow_signals_kept_until
    ON workflow_signals (kept_until)
  `;
});
