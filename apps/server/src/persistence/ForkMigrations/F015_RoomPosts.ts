// 职责：新建 room_posts 表，保存 bot 用 n9_room_post 发到房间时间线的状态更新。
// 边界：只新增 room_posts 表与索引；由 ForkMigrations 按 F015 执行。
// 不变量：状态更新不唤醒任何成员，只按 (room_id, event_sequence) 并入时间线读取；重复执行安全。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS room_posts (
      room_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      author_json TEXT NOT NULL,
      text TEXT NOT NULL,
      event_sequence INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (room_id, message_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS room_posts_room_sequence_idx
    ON room_posts (room_id, event_sequence, message_id)
  `;
});
