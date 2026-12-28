// 职责：归一化历史复活终态 attempt 并重建 live 唯一索引，让待清理的旧 attempt 与新 attempt 并存可见。
// 边界：只处理 room_dispatch_attempts 历史行与该表唯一索引；幂等可重跑，不触碰其它域表。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const normalizeResurrectedTerminalAttempts = Effect.fn("F025.normalizeResurrectedTerminalAttempts")(
  function* (sql: SqlClient.SqlClient) {
    yield* sql`
    UPDATE room_dispatch_attempts
    SET live = 0
    WHERE live = 1
      AND cleanup_state = 'done'
      AND phase IN ('failed','canceled','completed_unreported')
  `;
  },
);

// Retained cleanup rows (pending/failed, or never-cleaned owned rows) may share a task with the
// replacement live attempt; only normal live rows participate in the one-live-task uniqueness.
const rebuildLiveTaskIndex = Effect.fn("F025.rebuildLiveTaskIndex")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`DROP INDEX IF EXISTS idx_room_dispatch_attempts_live_task`;
  yield* sql`
    CREATE UNIQUE INDEX idx_room_dispatch_attempts_live_task
    ON room_dispatch_attempts(binding_id, task_id)
    WHERE live = 1
      AND (
        cleanup_state = 'done'
        OR (cleanup_state = 'none' AND thread_owned = 0 AND worktree_owned = 0)
      )
  `;
});

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* normalizeResurrectedTerminalAttempts(sql);
  yield* rebuildLiveTaskIndex(sql);
});
