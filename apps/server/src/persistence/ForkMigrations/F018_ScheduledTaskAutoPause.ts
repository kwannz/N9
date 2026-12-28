// 职责：给 scheduled_tasks 加连续失败计数与自动暂停记录，并建 scheduled_task_pending_outcomes 逐次记住还没落定的运行。
// 边界：只动定时任务相关的表；由 ForkMigrations 按 F018 执行；原来的 pending_outcome 两列搬进新表后不再使用。
// 不变量：已有任务从零开始数、不会因升级被暂停；搬来的旧运行照常等结果；重复执行安全。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = new Set(
    (yield* sql<{ readonly name: string }>`
      SELECT name FROM pragma_table_info('scheduled_tasks')
    `).map((column) => column.name),
  );
  if (!columns.has("failure_streak")) {
    yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN failure_streak INTEGER NOT NULL DEFAULT 0`;
  }
  if (!columns.has("account_failure_streak")) {
    yield* sql`
      ALTER TABLE scheduled_tasks ADD COLUMN account_failure_streak INTEGER NOT NULL DEFAULT 0
    `;
  }
  if (!columns.has("auto_pause_json")) {
    yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN auto_pause_json TEXT`;
  }
  yield* sql`
    CREATE TABLE IF NOT EXISTS scheduled_task_pending_outcomes (
      message_id TEXT PRIMARY KEY NOT NULL,
      task_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      started_at TEXT NOT NULL,
      counted INTEGER NOT NULL DEFAULT 1
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_scheduled_task_pending_outcomes_task
    ON scheduled_task_pending_outcomes(task_id)
  `;
  yield* sql`
    INSERT OR IGNORE INTO scheduled_task_pending_outcomes (message_id, task_id, thread_id, started_at)
    SELECT pending_outcome_message_id, task_id, pending_outcome_thread_id, last_run_at
    FROM scheduled_tasks
    WHERE pending_outcome_message_id IS NOT NULL AND pending_outcome_thread_id IS NOT NULL
      AND last_run_at IS NOT NULL AND task_id IS NOT NULL
  `;
});
