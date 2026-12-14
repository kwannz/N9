// 职责：为关联 issue 的线程列表查询增加部分索引，避免扫描并解析全部线程 payload。
// 边界：只索引未删除且 issues 首个元素存在的线程，按 updated_at DESC/thread_id ASC 排序。
// 不变量：WHERE 表达式必须与 listLinkedIssueThreads 共享查询的守卫条件一致。

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // listLinkedIssueThreads walks this instead of parsing every thread's payload.
  // Keep the WHERE identical to that query's; (updated_at DESC, thread_id ASC) matches its ORDER BY.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_issues_idx
    ON orchestration_v2_projection_threads(updated_at DESC, thread_id ASC)
    WHERE deleted_at IS NULL
      AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.issues[0]') END) IS NOT NULL
  `;
});
