// 职责：建立空表 home_widgets。
// 边界：N9 未移植主页小组件功能，目前没有读写方；保留它只为主账本编号连续。
// 不变量：编号与名称沿用上游主账本，发布后不可改号、改名或改内容；只建表，不写入数据。

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS home_widgets (
      widget_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      elements_json TEXT NOT NULL,
      thread_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
});
