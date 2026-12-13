// 职责：为房间滚动摘要与置顶记事补充落库结构：room_summaries 与 room_pins。
// 边界：只追加 F005 之后的新表，不改写已发布的 F003/F004/F005；由 ForkMigrations.ts 按 F006 执行。
// 不变量：摘要水位单调不减由写入方保证；每条置顶正文非空且带作者；旧库升级后既有表照常可读。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS room_summaries (
      room_id TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      watermark_message_count INTEGER NOT NULL CHECK (watermark_message_count >= 0),
      watermark_message_id TEXT,
      covered_message_bytes INTEGER NOT NULL DEFAULT 0 CHECK (covered_message_bytes >= 0),
      summary_bytes INTEGER NOT NULL CHECK (summary_bytes >= 0),
      pointers_json TEXT NOT NULL DEFAULT '[]',
      generated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS room_pins (
      pin_id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      text TEXT NOT NULL CHECK (length(trim(text)) > 0),
      author_kind TEXT NOT NULL CHECK (author_kind IN ('human', 'bot')),
      author_name TEXT NOT NULL,
      author_bot_id TEXT,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_room_pins_room ON room_pins (room_id, created_at)`;
});
