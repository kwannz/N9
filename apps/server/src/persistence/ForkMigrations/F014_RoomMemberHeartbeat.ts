// 职责：给房间成员表加 heartbeat_json，保存每个 bot 成员的心跳配置（预设、仅工作日、关注点、开关）。
// 边界：只改 room_members 表；由 ForkMigrations 按 F014 执行。
// 不变量：已有成员回填为 NULL（没有心跳）；重复执行安全。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const postF017 = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'room_member_instances'
  `;
  if (postF017.length > 0) return;
  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('room_members') WHERE name = 'heartbeat_json'
  `;
  if (columns.length === 0) {
    yield* sql`ALTER TABLE room_members ADD COLUMN heartbeat_json TEXT`;
  }
});
