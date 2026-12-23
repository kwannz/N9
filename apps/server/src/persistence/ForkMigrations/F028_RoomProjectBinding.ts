// 职责：给 rooms 增加显式 project_binding 状态位，并无损回填已经满足单项目 + 真实 host 的旧房间。
// 边界：只新增列与回填标记；不创建/删除 host、成员线程或 room_folders，不猜测 0/多目录房间的项目。
// 不变量：project_binding 默认为 legacy 以容忍旧版本回滚新建的房间；重复执行安全。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('rooms') WHERE name = 'project_binding'
  `;
  if (columns.length === 0) {
    yield* sql`
      ALTER TABLE rooms ADD COLUMN project_binding TEXT NOT NULL DEFAULT 'legacy'
        CHECK (project_binding IN ('project', 'legacy'))
    `;
  }
  yield* sql`
    UPDATE rooms SET project_binding = 'project'
    WHERE host_thread_id IS NOT NULL
      AND (SELECT COUNT(*) FROM room_folders f WHERE f.room_id = rooms.room_id) = 1
  `;

  // Keep each historical human utterance on the host thread it was spoken through, so a later
  // legacy bind does not make old synthetic-host messages look openable on the new host thread.
  const utteranceColumns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('room_human_utterances') WHERE name = 'thread_id'
  `;
  if (utteranceColumns.length === 0) {
    yield* sql`ALTER TABLE room_human_utterances ADD COLUMN thread_id TEXT`;
  }
  yield* sql`
    UPDATE room_human_utterances
    SET thread_id = COALESCE(
      (SELECT r.host_thread_id FROM rooms r WHERE r.room_id = room_human_utterances.room_id),
      'room-host:' || room_id
    )
    WHERE thread_id IS NULL
  `;
});
