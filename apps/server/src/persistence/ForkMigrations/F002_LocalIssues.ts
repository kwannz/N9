// 职责：为本分支新增本地 Issue 追踪器所需的 issue、评论与依赖边三张表。
// 边界：只建 local_* 表与索引，不改上游表；由 ForkMigrations.ts 的分支账本按 F002 执行。
// 不变量：issue 编号按项目分区且唯一；依赖边以 (项目, issue, blocker) 为主键并禁止自环。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS local_issues (
      project_id TEXT NOT NULL,
      number INTEGER NOT NULL CHECK (number > 0),
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'todo',
      author TEXT NOT NULL DEFAULT 'local',
      labels_json TEXT NOT NULL DEFAULT '[]',
      assignees_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      closed_at TEXT,
      PRIMARY KEY (project_id, number)
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_local_issues_project_updated
    ON local_issues (project_id, updated_at DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS local_issue_comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      issue_number INTEGER NOT NULL,
      author TEXT,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_local_issue_comments_issue
    ON local_issue_comments (project_id, issue_number, id)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS local_issue_blockers (
      project_id TEXT NOT NULL,
      issue_number INTEGER NOT NULL,
      blocker_number INTEGER NOT NULL CHECK (blocker_number <> issue_number),
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, issue_number, blocker_number)
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_local_issue_blockers_blocker
    ON local_issue_blockers (project_id, blocker_number)
  `;
});
