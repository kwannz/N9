// 职责：把主页小组件工具的调用标记为随线程历史内联下发。
// 边界：N9 未移植该工具，正常数据库中没有匹配行；保留它只为主账本编号连续。
// 不变量：编号与名称沿用上游主账本，发布后不可改号、改名或改内容；只会把 inline_work_output 从 0 改为 1。

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // updated_at is an ISO UTC string, so the date and inline terms skip older or already-inline rows
  // before LIKE reads their payload.
  yield* sql`
    UPDATE orchestration_v2_projection_turn_items
    SET inline_work_output = 1
    WHERE updated_at >= '2026-12-15' AND type = 'dynamic_tool' AND inline_work_output = 0
      AND payload_json LIKE '%"toolName":"%n9_widget_set"%'
  `;
});
