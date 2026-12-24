// 职责：为成员模型延迟同步、投递幂等标记与 Bot 成员显示名来源增加持久化结构，并回填既有 Bot 成员的继承基线。
// 边界：只扩展 room_member_instances 与新增分支表；不触碰旧 _legacy_* 表、不删除既有行。
// 不变量：列/表创建可重入；Bot 成员 baseline_json 保存 Bot 当前有效基线，overrides_json 保留既有成员覆盖；显示名来源按新建成员规则回填。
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

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const isDefaultBotMemberName = (botName: string, displayName: string): boolean => {
  if (displayName.toLowerCase() === botName.toLowerCase()) return true;
  // New members auto-suffix duplicates starting at 2 ("Scout 2"), never "Scout 1" or "Scout 02".
  const suffixPattern = new RegExp(`^${escapeRegExp(botName)} (?:[2-9]|[1-9][0-9]+)$`, "iu");
  return suffixPattern.test(displayName);
};

export const applyF030MemberModelSync = Effect.fn("F030.applyMemberModelSync")(function* (
  sql: SqlClient.SqlClient,
) {
  const memberColumns = yield* sql<{ readonly name: string }>`
      SELECT name FROM pragma_table_info('room_member_instances') WHERE name = 'display_name_source'
    `;
  const addedDisplayNameColumn = memberColumns.length === 0;
  if (addedDisplayNameColumn) {
    yield* sql`
        ALTER TABLE room_member_instances
        ADD COLUMN display_name_source TEXT NOT NULL DEFAULT 'bot'
          CHECK (display_name_source IN ('bot', 'custom'))
      `;
  }

  // Recompute Bot effective baseline from Bot-level overrides, while preserving existing member
  // overrides verbatim. Old rows cannot distinguish an explicit room override equal to a Bot
  // override from an inherited copy; keeping overrides preserves Room choices (an inherited copy
  // stays pinned instead of being silently deleted).
  const botMembers = yield* sql<{
    readonly instance_id: string;
    readonly room_id: string;
    readonly display_name: string;
    readonly baseline_json: string;
    readonly bot_name: string;
    readonly bot_baseline_json: string;
    readonly bot_overrides_json: string;
  }>`
      SELECT rmi.instance_id, rmi.room_id, rmi.display_name, rmi.baseline_json,
             b.name AS bot_name, b.baseline_json AS bot_baseline_json,
             b.overrides_json AS bot_overrides_json
      FROM room_member_instances rmi
      JOIN bots b ON b.bot_id = rmi.source_bot_id
      WHERE rmi.source_bot_id IS NOT NULL
    `;
  for (const row of botMembers) {
    const displayNameSource = isDefaultBotMemberName(row.bot_name, row.display_name)
      ? "bot"
      : "custom";
    const botBaseline = parseObject(row.bot_baseline_json);
    const botOverrides = parseObject(row.bot_overrides_json);
    if (botBaseline === null || botOverrides === null) {
      if (addedDisplayNameColumn) {
        yield* sql`
          UPDATE room_member_instances
          SET display_name_source = ${displayNameSource}
          WHERE room_id = ${row.room_id} AND instance_id = ${row.instance_id}
        `;
      }
      continue;
    }
    const memberBaseline = { ...botBaseline };
    for (const field of INHERITED_FIELDS) {
      const entry = botOverrides[field] as
        | { readonly mode?: unknown; readonly value?: unknown }
        | undefined;
      if (entry?.mode === "override" && entry.value !== undefined) {
        (memberBaseline as Record<string, unknown>)[field] = entry.value;
      }
    }
    yield* sql`
        UPDATE room_member_instances
        SET display_name_source = CASE WHEN ${addedDisplayNameColumn ? 1 : 0} = 1
              THEN ${displayNameSource} ELSE display_name_source END,
            baseline_json = ${encodeUnknownJson(memberBaseline)}
        WHERE room_id = ${row.room_id} AND instance_id = ${row.instance_id}
      `;
  }

  yield* sql`
      CREATE TABLE IF NOT EXISTS room_member_pending_model_sync (
        thread_id TEXT PRIMARY KEY,
        room_id TEXT,
        instance_id TEXT,
        previous_json TEXT NOT NULL,
        next_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;
  const pendingColumns = yield* sql<{ readonly name: string }>`
      SELECT name FROM pragma_table_info('room_member_pending_model_sync')
    `;
  if (!pendingColumns.some((column) => column.name === "room_id")) {
    yield* sql`ALTER TABLE room_member_pending_model_sync ADD COLUMN room_id TEXT`;
  }
  if (!pendingColumns.some((column) => column.name === "instance_id")) {
    yield* sql`ALTER TABLE room_member_pending_model_sync ADD COLUMN instance_id TEXT`;
  }
  yield* sql`
      UPDATE room_member_pending_model_sync
      SET room_id = COALESCE(
            room_id,
            (SELECT rit.room_id FROM room_instance_threads rit
             WHERE rit.thread_id = room_member_pending_model_sync.thread_id
             LIMIT 1)
          ),
          instance_id = COALESCE(
            instance_id,
            (SELECT rit.instance_id FROM room_instance_threads rit
             WHERE rit.thread_id = room_member_pending_model_sync.thread_id
             LIMIT 1)
          )
      WHERE room_id IS NULL OR instance_id IS NULL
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
  yield* sql`
      CREATE INDEX IF NOT EXISTS idx_room_member_pending_model_sync_room
      ON room_member_pending_model_sync (room_id)
    `;
  yield* sql`
      CREATE INDEX IF NOT EXISTS idx_room_member_pending_model_sync_instance
      ON room_member_pending_model_sync (instance_id)
    `;
  yield* sql`
      CREATE INDEX IF NOT EXISTS idx_room_delivered_entries_member
      ON room_delivered_entries (room_id, member_id)
    `;
});

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* applyF030MemberModelSync(sql);
});
