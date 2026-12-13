/**
 * 职责：为动态 workflow（P72）新增运行、重放日志与已记住的许可三张表。
 * 边界：只追加本分支的表与索引，不改 F003/F004 建的表；由 ForkMigrations.ts 的 F005 执行。
 * 不变量：运行行以 run_id 为主键；日志按 (run_id, seq) 唯一且 seq 单调；记住的许可按
 *           （项目路径，名称，脚本摘要）唯一，内容一变就必须重新确认。
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS dynamic_workflow_runs (
      run_id TEXT PRIMARY KEY,
      parent_thread_id TEXT NOT NULL,
      project_path TEXT NOT NULL,
      name TEXT NOT NULL,
      script_path TEXT NOT NULL,
      script_digest TEXT NOT NULL,
      script TEXT NOT NULL,
      args_json TEXT NOT NULL DEFAULT 'null',
      status TEXT NOT NULL CHECK (
        status IN ('awaiting_approval', 'running', 'completed', 'failed', 'stopped', 'denied')
      ),
      approval_required INTEGER NOT NULL DEFAULT 0,
      approval_json TEXT,
      approval_state TEXT NOT NULL DEFAULT 'none' CHECK (
        approval_state IN ('none', 'pending', 'approved', 'denied')
      ),
      resume_of_run_id TEXT,
      result_json TEXT,
      error_json TEXT,
      child_threads_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      started_at TEXT,
      ended_at TEXT,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_dynamic_workflow_runs_parent
      ON dynamic_workflow_runs (parent_thread_id, created_at DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS dynamic_workflow_journal (
      run_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      group_id INTEGER NOT NULL,
      kind TEXT NOT NULL,
      signature TEXT NOT NULL,
      status TEXT NOT NULL,
      prompt TEXT,
      options_json TEXT,
      ref TEXT,
      args_json TEXT,
      outcome TEXT,
      null_reason TEXT,
      result_json TEXT,
      error TEXT,
      usage_json TEXT,
      PRIMARY KEY (run_id, seq)
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS dynamic_workflow_approvals (
      approval_id TEXT PRIMARY KEY,
      project_path TEXT NOT NULL,
      workflow_name TEXT NOT NULL,
      script_digest TEXT NOT NULL,
      granted_at TEXT NOT NULL,
      UNIQUE (project_path, workflow_name, script_digest)
    )
  `;
});
