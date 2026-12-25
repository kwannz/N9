// 职责：上游移除 N9 Harness 时把 Berserk 的 `berserk-n9-*` 实例改成 `berserk-claude-*`；这里让 Bot、模板版本与房间成员保存的模型选择跟着改，并为已有成员/独立会话排一条待同步。
// 边界：只改写这类 Berserk 实例；用户自建的 N9 Harness 端点没有对应的新实例，保持原样。会话本身的模型由 rooms/modelPropagation 在空闲且实例可用时切换。
// 不变量：改名规则与 gateway/berserkClaudeInstances 一致；模板版本改写后重算 content_hash；损坏的 JSON 原样保留；重复执行结果不变。
import { canonicalJsonDigest } from "@n9tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const LEGACY_INSTANCE = /^berserk-n9-(\d+)$/u;
const LEGACY_MODEL_PREFIX = "n9-harness/";

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const repoint = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(repoint);
  if (!isRecord(value)) return value;
  const group =
    typeof value.instanceId === "string" ? LEGACY_INSTANCE.exec(value.instanceId)?.[1] : undefined;
  if (group !== undefined && typeof value.model === "string") {
    const model = value.model.startsWith(LEGACY_MODEL_PREFIX)
      ? value.model.slice(LEGACY_MODEL_PREFIX.length)
      : value.model;
    // The option ids belonged to the old driver.
    return { instanceId: `berserk-claude-${group}`, model };
  }
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, repoint(entry)]));
};

/** The rewritten document, or null when nothing in it names an old Berserk instance. */
const repointJson = (raw: string): { readonly value: unknown; readonly json: string } | null => {
  if (!raw.includes("berserk-n9-")) return null;
  try {
    const before: unknown = JSON.parse(raw);
    const value = repoint(before);
    const json = encodeUnknownJson(value);
    return json === encodeUnknownJson(before) ? null : { value, json };
  } catch {
    return null;
  }
};

export const applyF032BotBerserkClaudeInstances = Effect.fn("F032.applyBotBerserkClaudeInstances")(
  function* (sql: SqlClient.SqlClient) {
    const now = DateTime.formatIso(yield* DateTime.now);

    const versions = yield* sql<{
      readonly template_id: string;
      readonly version: number;
      readonly spec_json: string;
    }>`SELECT template_id, version, spec_json FROM bot_template_versions`;
    for (const row of versions) {
      const next = repointJson(row.spec_json);
      if (next === null) continue;
      yield* sql`
      UPDATE bot_template_versions
      SET spec_json = ${next.json}, content_hash = ${canonicalJsonDigest(next.value)}
      WHERE template_id = ${row.template_id} AND version = ${row.version}
    `;
    }

    const bots = yield* sql<{
      readonly bot_id: string;
      readonly baseline_json: string;
      readonly overrides_json: string;
    }>`SELECT bot_id, baseline_json, overrides_json FROM bots`;
    for (const row of bots) {
      const baseline = repointJson(row.baseline_json);
      const overrides = repointJson(row.overrides_json);
      if (baseline === null && overrides === null) continue;
      yield* sql`
      UPDATE bots
      SET baseline_json = ${baseline?.json ?? row.baseline_json},
          overrides_json = ${overrides?.json ?? row.overrides_json}
      WHERE bot_id = ${row.bot_id}
    `;
    }

    const members = yield* sql<{
      readonly instance_id: string;
      readonly baseline_json: string;
      readonly overrides_json: string;
    }>`SELECT instance_id, baseline_json, overrides_json FROM room_member_instances`;
    for (const row of members) {
      const baseline = repointJson(row.baseline_json);
      const overrides = repointJson(row.overrides_json);
      if (baseline === null && overrides === null) continue;
      yield* sql`
      UPDATE room_member_instances
      SET baseline_json = ${baseline?.json ?? row.baseline_json},
          overrides_json = ${overrides?.json ?? row.overrides_json}
      WHERE instance_id = ${row.instance_id}
    `;
    }

    const pending = yield* sql<{ readonly thread_id: string; readonly next_json: string }>`
    SELECT thread_id, next_json FROM room_member_pending_model_sync
  `;
    for (const row of pending) {
      const next = repointJson(row.next_json);
      if (next === null) continue;
      yield* sql`
      UPDATE room_member_pending_model_sync SET next_json = ${next.json}
      WHERE thread_id = ${row.thread_id}
    `;
    }

    // A thread that already waits for another model keeps that choice.
    const threads = yield* sql<{
      readonly thread_id: string;
      readonly room_id: string | null;
      readonly instance_id: string | null;
      readonly selection_json: string | null;
    }>`
    SELECT bound.thread_id, bound.room_id, bound.instance_id,
           json_extract(pt.payload_json, '$.modelSelection') AS selection_json
    FROM (
      SELECT rit.thread_id, rit.room_id, rit.instance_id
      FROM room_instance_threads rit
      JOIN room_member_instances rmi
        ON rmi.room_id = rit.room_id AND rmi.instance_id = rit.instance_id
      WHERE rit.binding_status = 'active' AND rmi.status = 'active'
      UNION ALL
      SELECT standalone_thread_id, NULL, NULL
      FROM bots
      WHERE standalone_thread_id IS NOT NULL AND status = 'active'
    ) bound
    JOIN orchestration_v2_projection_threads pt ON pt.thread_id = bound.thread_id
    WHERE pt.deleted_at IS NULL AND json_valid(pt.payload_json)
  `;
    for (const row of threads) {
      const next = row.selection_json === null ? null : repointJson(row.selection_json);
      if (next === null) continue;
      yield* sql`
      INSERT INTO room_member_pending_model_sync (
        thread_id, room_id, instance_id, previous_json, next_json, created_at, updated_at
      ) VALUES (
        ${row.thread_id}, ${row.room_id}, ${row.instance_id},
        ${row.selection_json}, ${next.json}, ${now}, ${now}
      )
      ON CONFLICT(thread_id) DO NOTHING
    `;
    }
  },
);

export default Effect.gen(function* () {
  yield* applyF032BotBerserkClaudeInstances(yield* SqlClient.SqlClient);
});
