// 职责：为成员模型延迟同步、投递幂等标记与 Bot 成员显示名来源增加持久化结构，并回填既有 Bot 成员的继承基线。
// 边界：只扩展 room_member_instances 与新增分支表；不触碰旧 _legacy_* 表、不删除既有行。
// 不变量：列/表创建可重入；Bot 成员 baseline_json 保存 Bot 当前有效基线，overrides_json 只保留房间本地覆盖；显示名来源默认 bot。
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const INHERITED_FIELDS = [
  "defaultModel",
  "runtimeModeLimit",
  "avatar",
  "systemPrompt",
  "specialty",
  "allowMcp",
  "allowedTools",
  "persona",
] as const;

const parseObject = (raw: string): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

const canonical = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
    .join(",")}}`;
};

export const applyF030MemberModelSync = Effect.fn("F030.applyMemberModelSync")(function* (
  sql: SqlClient.SqlClient,
) {
  const columns = yield* sql<{ readonly name: string }>`
      SELECT name FROM pragma_table_info('room_member_instances') WHERE name = 'display_name_source'
    `;
  if (columns.length === 0) {
    yield* sql`
        ALTER TABLE room_member_instances
        ADD COLUMN display_name_source TEXT NOT NULL DEFAULT 'bot'
          CHECK (display_name_source IN ('bot', 'custom'))
      `;
  }
  yield* sql`
      UPDATE room_member_instances
      SET display_name_source = 'custom'
      WHERE source_bot_id IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM bots b
          WHERE b.bot_id = room_member_instances.source_bot_id
            AND lower(b.name) <> lower(room_member_instances.display_name)
        )
    `;

  // Move Bot-level overrides into the member baseline so member overrides are strictly local.
  const botMembers = yield* sql<{
    readonly instance_id: string;
    readonly room_id: string;
    readonly baseline_json: string;
    readonly overrides_json: string;
    readonly bot_baseline_json: string;
    readonly bot_overrides_json: string;
  }>`
      SELECT rmi.instance_id, rmi.room_id, rmi.baseline_json, rmi.overrides_json,
             b.baseline_json AS bot_baseline_json, b.overrides_json AS bot_overrides_json
      FROM room_member_instances rmi
      JOIN bots b ON b.bot_id = rmi.source_bot_id
      WHERE rmi.source_bot_id IS NOT NULL
    `;
  for (const row of botMembers) {
    const botBaseline = parseObject(row.bot_baseline_json);
    const botOverrides = parseObject(row.bot_overrides_json);
    const localOverrides = parseObject(row.overrides_json);
    if (botBaseline === null || botOverrides === null || localOverrides === null) continue;
    const memberBaseline = { ...botBaseline };
    for (const field of INHERITED_FIELDS) {
      const entry = botOverrides[field] as
        | { readonly mode?: unknown; readonly value?: unknown }
        | undefined;
      if (entry?.mode === "override") {
        (memberBaseline as Record<string, unknown>)[field] = entry.value;
      }
    }
    const nextLocal: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(localOverrides)) {
      const botEntry = botOverrides[field];
      if (
        (INHERITED_FIELDS as ReadonlyArray<string>).includes(field) &&
        botEntry !== undefined &&
        canonical(value) === canonical(botEntry)
      ) {
        continue;
      }
      nextLocal[field] = value;
    }
    yield* sql`
        UPDATE room_member_instances
        SET baseline_json = ${encodeUnknownJson(memberBaseline)},
            overrides_json = ${encodeUnknownJson(nextLocal)}
        WHERE room_id = ${row.room_id} AND instance_id = ${row.instance_id}
      `;
  }

  yield* sql`
      CREATE TABLE IF NOT EXISTS room_member_pending_model_sync (
        thread_id TEXT PRIMARY KEY,
        previous_json TEXT NOT NULL,
        next_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;
  yield* sql`
      CREATE TABLE IF NOT EXISTS room_delivered_entries (
        room_id TEXT NOT NULL,
        delivery_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (room_id, delivery_id)
      )
    `;
});

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* applyF030MemberModelSync(sql);
});
