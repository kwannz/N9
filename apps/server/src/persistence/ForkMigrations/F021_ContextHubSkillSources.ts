// 职责：为既有 R7 账本库补建 context_hub_skill_sources 与来源观测路径表及房间删除级联触发器。
// 边界：只创建 context_hub_skill_source* 表与触发器，不修改 F001–F020 已建表结构；重复执行保持幂等。
// 不变量：删除 rooms 行时同 room_id 的来源历史与观测路径同步清理，global/builtin 空 room_id 不受影响。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS context_hub_skill_sources (
      source_layer TEXT NOT NULL,
      room_id TEXT NOT NULL,
      owner_instance_id TEXT NOT NULL,
      configured_root_dir TEXT NOT NULL,
      configured_directory TEXT NOT NULL,
      physical_root_dir TEXT NOT NULL,
      physical_directory TEXT NOT NULL,
      PRIMARY KEY (
        source_layer,
        room_id,
        owner_instance_id,
        configured_root_dir,
        configured_directory,
        physical_root_dir,
        physical_directory
      )
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS context_hub_skill_source_paths (
      source_layer TEXT NOT NULL,
      room_id TEXT NOT NULL,
      owner_instance_id TEXT NOT NULL,
      configured_root_dir TEXT NOT NULL,
      configured_directory TEXT NOT NULL,
      source_path TEXT NOT NULL,
      PRIMARY KEY (
        source_layer,
        room_id,
        owner_instance_id,
        configured_root_dir,
        configured_directory,
        source_path
      )
    )
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS context_hub_skill_sources_room_delete
    AFTER DELETE ON rooms BEGIN
      DELETE FROM context_hub_skill_sources WHERE room_id = old.room_id;
    END
  `;

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS context_hub_skill_source_paths_room_delete
    AFTER DELETE ON rooms BEGIN
      DELETE FROM context_hub_skill_source_paths WHERE room_id = old.room_id;
    END
  `;
});
