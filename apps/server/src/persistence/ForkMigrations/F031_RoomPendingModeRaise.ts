// 职责：新增成员线程权限调高的待办表，让忙碌时被拒绝的调高在重启后仍能补上。
// 边界：只建表；写入、核对与删除由 rooms/RoomThreadModeRaise.ts 负责。
// 不变量：每个线程至多一条待办；event_sequence 之后若出现权限变更事件，待办作废。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS room_member_pending_mode_raise (
      thread_id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      runtime_mode TEXT NOT NULL,
      event_sequence INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_room_member_pending_mode_raise_room
    ON room_member_pending_mode_raise (room_id, instance_id)
  `;
});
