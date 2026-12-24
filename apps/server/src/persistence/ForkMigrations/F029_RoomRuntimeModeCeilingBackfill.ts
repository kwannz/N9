// 职责：把已有房间的 runtime_mode_ceiling 从 approval-required 提升到活跃 bot 成员 raw runtimeModeLimit 的最大值。
// 边界：只读取 rooms 与 room_member_instances 并更新 rooms.runtime_mode_ceiling；不修改线程、成员或模板。
// 不变量：只升不降；只处理当前为 approval-required 的房间；忽略 removed 成员与损坏 JSON；重复执行安全。
import { RuntimeMode, isRuntimeModeAbove } from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const decodeRuntimeMode = Schema.decodeUnknownOption(RuntimeMode);
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const decodeRecord = (raw: string): Record<string, unknown> | null => {
  const parsed = decodeUnknownJson(raw);
  if (Option.isNone(parsed)) return null;
  const value = parsed.value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
};

const rawRuntimeModeLimitOf = (baselineJson: string, overridesJson: string): RuntimeMode => {
  const overrides = decodeRecord(overridesJson);
  const override = overrides?.runtimeModeLimit;
  if (typeof override === "object" && override !== null && !Array.isArray(override)) {
    const entry = override as { readonly mode?: unknown; readonly value?: unknown };
    if (entry.mode === "override") {
      const decoded = decodeRuntimeMode(entry.value);
      return Option.isSome(decoded) ? decoded.value : "approval-required";
    }
  }
  const baseline = decodeRecord(baselineJson);
  const baselineLimit = decodeRuntimeMode(baseline?.runtimeModeLimit);
  return Option.isSome(baselineLimit) ? baselineLimit.value : "approval-required";
};

export const applyF029RoomRuntimeModeCeilingBackfill = Effect.fn(
  "F029.applyRoomRuntimeModeCeilingBackfill",
)(function* (sql: SqlClient.SqlClient) {
  const rooms = yield* sql<{ readonly room_id: string }>`
      SELECT room_id FROM rooms WHERE runtime_mode_ceiling = 'approval-required'
    `;
  for (const room of rooms) {
    const members = yield* sql<{
      readonly baseline_json: string;
      readonly overrides_json: string;
    }>`
        SELECT baseline_json, overrides_json
        FROM room_member_instances
        WHERE room_id = ${room.room_id} AND status = 'active'
      `;
    let resolved: RuntimeMode = "approval-required";
    for (const member of members) {
      const raw = rawRuntimeModeLimitOf(member.baseline_json, member.overrides_json);
      if (isRuntimeModeAbove(raw, resolved)) resolved = raw;
    }
    if (isRuntimeModeAbove(resolved, "approval-required")) {
      yield* sql`
          UPDATE rooms SET runtime_mode_ceiling = ${resolved}
          WHERE room_id = ${room.room_id} AND runtime_mode_ceiling = 'approval-required'
        `;
    }
  }
});

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* applyF029RoomRuntimeModeCeilingBackfill(sql);
});
