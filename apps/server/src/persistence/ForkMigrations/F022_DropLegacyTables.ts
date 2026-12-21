// 职责：删除 F017 为只读回溯保留的 6 张 _legacy_* 旧表（F022 迁移）。
// 边界：只 DROP 这 6 张历史归档表；不改 F017–F021 新表、索引或触发器。
// 不变量：IF EXISTS 幂等；缺失/重复执行安全；6 张表无 FK/触发器/视图绑定，删除顺序无约束。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`DROP TABLE IF EXISTS _legacy_room_member_threads`;
  yield* sql`DROP TABLE IF EXISTS _legacy_room_member_sessions`;
  yield* sql`DROP TABLE IF EXISTS _legacy_room_members`;
  yield* sql`DROP TABLE IF EXISTS _legacy_bot_notes`;
  yield* sql`DROP TABLE IF EXISTS _legacy_bots`;
  yield* sql`DROP TABLE IF EXISTS _legacy_rooms`;
});
