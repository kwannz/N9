// 职责：建 trigger_address_changes 表，记下访问结束时换掉了哪些触发地址、因谁而换，供界面给出新地址。
// 边界：只新增一张表；由 ForkMigrations 按 F019 执行，写入方只有 persistence/TriggerAddresses。
// 不变量：每个触发器只留最近一次；不存地址或密钥本身；重复执行安全。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS trigger_address_changes (
      kind TEXT NOT NULL,
      id TEXT NOT NULL,
      client_label TEXT,
      reason TEXT NOT NULL,
      changed_at TEXT NOT NULL,
      PRIMARY KEY (kind, id)
    )
  `;
});
