// 职责：删除三个不再被投影查询使用的索引，让 SQLite 回收其占用空间。
// 边界：仅调整 V2 投影表索引，不修改表结构或数据。
// 不变量：全部使用 IF EXISTS，重复执行安全；祖先遍历与原生提问依赖其他索引前缀。

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Ancestor walks use node_id. Native questions use the (thread_id, type) index prefix.
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_nodes_parent_idx`;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_nodes_provider_turn_idx`;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_provider_turn_idx`;
});
