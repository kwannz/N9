// 职责：给 rooms 增加显式 project_binding 状态位，并无损回填已经满足单项目 + 真实 host + 成员/线程约束的旧房间。
// 边界：只新增列与回填标记；不创建/删除 host、成员线程或 room_folders，不猜测 0/多目录房间的项目。
// 不变量：project_binding 默认为 legacy 以容忍旧版本回滚新建的房间；分类条件不满足时保持 legacy 交给 bindProject；重复执行安全。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const folderAccessIncludesProject = (raw: string, projectId: string): boolean => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null) return false;
  const record = parsed as { readonly kind?: unknown; readonly folders?: unknown };
  if (record.kind === "all_mounted") return true;
  if (record.kind !== "subset" || !Array.isArray(record.folders)) return false;
  return record.folders.some(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      (entry as { readonly projectId?: unknown }).projectId === projectId,
  );
};

export const applyF028RoomProjectBinding = Effect.fn("F028.applyRoomProjectBinding")(function* (
  sql: SqlClient.SqlClient,
) {
  const columns = yield* sql<{ readonly name: string }>`
      SELECT name FROM pragma_table_info('rooms') WHERE name = 'project_binding'
    `;
  if (columns.length === 0) {
    yield* sql`
        ALTER TABLE rooms ADD COLUMN project_binding TEXT NOT NULL DEFAULT 'legacy'
          CHECK (project_binding IN ('project', 'legacy'))
      `;
  }

  // A room is only already bound when its single mount + real host are joined by active members
  // whose grants include that project and by no active scratch/out-of-project member threads.
  // Anything else stays legacy so bindProject can normalize grants and detach stale threads.
  const candidates = yield* sql<{ readonly room_id: string; readonly project_id: string }>`
      SELECT r.room_id, f.project_id
      FROM rooms r
      JOIN room_folders f ON f.room_id = r.room_id
      WHERE r.host_thread_id IS NOT NULL
        AND (SELECT COUNT(*) FROM room_folders all_f WHERE all_f.room_id = r.room_id) = 1
    `;
  for (const candidate of candidates) {
    const memberRows = yield* sql<{ readonly folder_access_json: string }>`
        SELECT folder_access_json
        FROM room_member_instances
        WHERE room_id = ${candidate.room_id} AND status <> 'removed'
      `;
    const grantsValid = memberRows.every((row) =>
      folderAccessIncludesProject(row.folder_access_json, candidate.project_id),
    );
    if (!grantsValid) continue;
    const activeForeignThreads = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM room_instance_threads
        WHERE room_id = ${candidate.room_id}
          AND binding_status = 'active'
          AND (binding_kind <> 'mounted' OR project_id <> ${candidate.project_id})
        LIMIT 1
      `;
    if (activeForeignThreads.length > 0) continue;
    yield* sql`
        UPDATE rooms SET project_binding = 'project' WHERE room_id = ${candidate.room_id}
      `;
  }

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

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* applyF028RoomProjectBinding(sql);
});
