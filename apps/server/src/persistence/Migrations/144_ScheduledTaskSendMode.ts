// 职责：为 scheduled_tasks 增加 send_mode 与 last_run_queued 两列。
// 边界：N9 未移植对应的发送模式功能，目前没有读写方；保留它只为主账本编号连续。
// 不变量：编号与名称沿用上游主账本，发布后不可改号、改名或改内容；两列都有默认值，旧行与旧写入语句不受影响。

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN send_mode TEXT NOT NULL DEFAULT 'queue'`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN last_run_queued INTEGER NOT NULL DEFAULT 0`;
});
