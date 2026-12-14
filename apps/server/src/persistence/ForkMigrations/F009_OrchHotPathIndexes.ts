// 职责：为本地 SQLite 热路径补充精确局部索引（EffectOutbox、EventSink、ThreadSearch）。
// 边界：只新增索引，不改表结构、不复制大字段 payload；索引表达式必须与查询谓词逐字一致。
// 不变量：全部使用 IF NOT EXISTS，重复执行安全；部分索引 WHERE 与查询保留 json_valid 守卫。

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // firstSteer：按线程与消息 id 定位 provider-turn.steer，WHERE 与 EffectOutbox.firstSteer 对齐。
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_effect_outbox_first_steer_idx
    ON orchestration_v2_effect_outbox(
      thread_id,
      effect_type,
      json_extract(payload_json, '$.messageId')
    )
    WHERE effect_type = 'provider-turn.steer'
      AND json_valid(payload_json)
  `;

  // nativeThreadRef 归属检查：覆盖 driver、provider 实例、nativeId 与 thread/provider thread id。
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_threads_native_ref_idx
    ON orchestration_v2_projection_provider_threads(
      driver,
      provider_instance_id,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId') END,
      thread_id,
      provider_thread_id
    )
    WHERE json_valid(payload_json)
      AND (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId') END) IS NOT NULL
  `;

  // latestUserMessageAt：仅覆盖有效普通用户消息，附带表达式列避免回表与查询期 JSON 解析。
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_messages_user_activity_idx
    ON orchestration_v2_projection_messages(
      thread_id,
      updated_at DESC,
      message_id DESC,
      role,
      json_valid(payload_json),
      COALESCE(json_extract(payload_json, '$.createdBy'), 'user'),
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.scheduledTaskId') END
    )
    WHERE role = 'user'
      AND json_valid(payload_json)
      AND COALESCE(json_extract(payload_json, '$.createdBy'), 'user') = 'user'
      AND (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.scheduledTaskId') END) IS NULL
  `;

  // olderSettledTitleCandidates：按 settledAt 范围定位已结线程，避免全表扫描 threads。
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_older_settled_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledAt') END,
      project_id,
      thread_id
    )
    WHERE deleted_at IS NULL
      AND archived_at IS NULL
      AND json_valid(payload_json)
      AND (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END) = 'settled'
  `;
});
