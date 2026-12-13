// 职责：给房间摘要补上「生成时仍开放的提问 id」，提问关闭后即使没有新消息也能触发重建。
// 边界：只加一列，不改写已发布的 F003–F006；旧行默认空数组。
// 不变量：列值与摘要文本同一次写入；重建仍受水位单调约束。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // 账本被重建时旧表可能已带这一列；先看再改，保持重复执行安全。
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(room_summaries)`;
  if (!columns.some((column) => column.name === "open_ask_ids_json")) {
    yield* sql`
      ALTER TABLE room_summaries
      ADD COLUMN open_ask_ids_json TEXT NOT NULL DEFAULT '[]'
    `;
  }
});
