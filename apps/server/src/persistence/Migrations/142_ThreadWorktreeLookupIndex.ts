// 职责：为 worktree 路径查询增加部分覆盖索引，避免扫描非 worktree 线程与解析 payload。
// 边界：只覆盖未删除且 worktreePath 非空的线程，并附带 project_id/thread_id/archived_at。
// 不变量：表达式必须与 getThreadWorktreePaths / KnownWorkspaces 的查询拼写一致。

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Serves KnownWorkspaces.contains and ProjectionStore.getThreadWorktreePaths from the index
  // without scanning non-worktree threads, parsing payload_json, or building a temp DISTINCT tree.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_worktree_lookup_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END,
      project_id,
      thread_id,
      archived_at
    )
    WHERE deleted_at IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END IS NOT NULL
  `;
});
