// 职责：为线程窗口扫描与折叠规划增加部分索引，避免读取整行 payload 与工具输出。
// 边界：只新增投影 turn_items/nodes 索引；查询侧表达式必须与索引逐字一致。
// 不变量：inline_work_output >= 0 覆盖全部行；json_valid 守卫避免非法 payload 解析。

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // A thread open scans its window by ordinal and plans folds from every item of its runs. Read
  // from the table, each row brings its payload, tool output included. The inline flag is never
  // negative: the predicate keeps every row, and only a read that names it can use these indexes.
  // ProjectionStore must spell the predicates and the two expressions the same way.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_turn_items_window_ordinal_idx
    ON orchestration_v2_projection_turn_items(
      thread_id, ordinal, turn_item_id, run_id, type, status, node_id, inline_work_output
    )
    WHERE inline_work_output >= 0
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_turn_items_fold_run_idx
    ON orchestration_v2_projection_turn_items(
      run_id, ordinal, turn_item_id, thread_id, type, status, node_id, parent_item_id,
      inline_work_output,
      CASE WHEN type = 'dynamic_tool' AND json_valid(payload_json) THEN json_extract(payload_json, '$.toolName') END,
      CASE WHEN type = 'command_execution' AND json_valid(payload_json) THEN json_extract(payload_json, '$.input') = 'Preparing workspace' END
    )
    WHERE inline_work_output >= 0
  `;
  // The fold plan finds each item's attempt through its node's root, and node rows carry payloads.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_nodes_root_idx
    ON orchestration_v2_projection_nodes(node_id, root_node_id)
    WHERE root_node_id IS NOT NULL
  `;
});
