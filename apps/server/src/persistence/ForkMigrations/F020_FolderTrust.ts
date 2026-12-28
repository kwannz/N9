// 职责：建 folder_trust 表，并登记升级前已有对话跑过的文件夹，让它们升级后不必再问。
// 边界：由 ForkMigrations 按 F020 执行；“信任”本身写在机主的 Git 全局配置里，不在这张表。
// 不变量：这里登记的行 files 为 NULL（尚未记指纹），FolderTrust 启动时补记或删除，补记前不当作可用。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS folder_trust (
      folder TEXT PRIMARY KEY,
      state TEXT NOT NULL CHECK (state IN ('undecided', 'trusted', 'declined', 'in-use')),
      files TEXT,
      -- Set for a worktree that brings someone else's commits: the main checkout, whose answer it
      -- does not share.
      separate_from TEXT
    )
  `;
  // Only the agents that loaded a folder's own settings unasked; a thread that never reached one
  // of them proves nothing about its folder.
  yield* sql`
    INSERT OR IGNORE INTO folder_trust (folder, state)
    SELECT DISTINCT folder, 'in-use'
    FROM (
      SELECT COALESCE(
        CASE WHEN json_valid(thread.payload_json)
          THEN json_extract(thread.payload_json, '$.worktreePath') END,
        project.workspace_root
      ) AS folder
      FROM orchestration_v2_projection_provider_threads AS provider_thread
      JOIN orchestration_v2_projection_threads AS thread
        ON thread.thread_id = provider_thread.thread_id
      LEFT JOIN projection_projects AS project ON project.project_id = thread.project_id
      WHERE provider_thread.driver IN ('claudeAgent', 'opencode', 'muse', 'antigravity')
        AND provider_thread.last_run_ordinal IS NOT NULL
    )
    WHERE folder IS NOT NULL
  `;
  // Agents are given the folders a project tracks elsewhere too, and loaded those the same way.
  yield* sql`
    INSERT OR IGNORE INTO folder_trust (folder, state)
    SELECT DISTINCT
      CASE
        WHEN tracked.path LIKE '/%' OR tracked.path LIKE '_:%' OR tracked.path LIKE '\\%'
          THEN tracked.path
        ELSE project.workspace_root || '/' || tracked.path
      END,
      'in-use'
    FROM projection_projects AS project
    JOIN (
      SELECT owner.project_id, json_extract(entry.value, '$.path') AS path
      FROM projection_projects AS owner,
        json_each(
          CASE WHEN json_valid(owner.tracked_folders_json)
            THEN owner.tracked_folders_json ELSE '[]' END
        ) AS entry
    ) AS tracked ON tracked.project_id = project.project_id
    WHERE tracked.path IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM orchestration_v2_projection_provider_threads AS provider_thread
        JOIN orchestration_v2_projection_threads AS thread
          ON thread.thread_id = provider_thread.thread_id
        WHERE thread.project_id = project.project_id
          AND provider_thread.driver IN ('claudeAgent', 'opencode', 'muse', 'antigravity')
          AND provider_thread.last_run_ordinal IS NOT NULL
      )
  `;
});
