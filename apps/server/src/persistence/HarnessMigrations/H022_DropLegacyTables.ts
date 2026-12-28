// 职责：删除 F017 为只读回溯保留的 6 张 _legacy_* 旧表（F022 迁移）；删除前把没有随房间实例复制走的 Bot 笔记存进对应模板的 seedNotes。
// 边界：只 DROP 这 6 张历史归档表，并只改仍有未复制笔记的旧 Bot 模板当前版本；不改 F017–F021 新表、索引或触发器。
// 不变量：IF EXISTS 幂等；缺失/重复执行安全；6 张表无 FK/触发器/视图绑定，删除顺序无约束；笔记按创建顺序追加、去重，已有 seedNotes 保留；总量超过 Bot 记忆上限时保留较新的，否则用该模板新建 Bot 会失败。
import { BOT_MEMORY_MAX_BYTES, canonicalJsonDigest } from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const utf8Bytes = (text: string): number => new TextEncoder().encode(text).length;

const parseSpec = (raw: string): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

const keepUncopiedBotNotes = Effect.fn("F022.keepUncopiedBotNotes")(function* (
  sql: SqlClient.SqlClient,
) {
  const tables = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE type = 'table'
      AND name IN ('_legacy_bot_notes', 'room_instance_notes', 'bot_templates', 'bot_template_versions')
  `;
  if (tables.length < 4) return;
  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('_legacy_bot_notes')
    WHERE name IN ('note_id', 'bot_id', 'text', 'created_at')
  `;
  if (columns.length < 4) return;
  // F017 copied a note once per room instance as `<note id>:<instance id>`; a Bot in no room got none.
  const notes = yield* sql<{ readonly bot_id: string; readonly text: string }>`
    SELECT n.bot_id, trim(n.text) AS text
    FROM _legacy_bot_notes n
    WHERE length(trim(n.text)) > 0
      AND NOT EXISTS (
        SELECT 1
        FROM _legacy_bot_notes same
        JOIN room_instance_notes copy
          ON substr(copy.note_id, 1, length(same.note_id) + 1) = same.note_id || ':'
        WHERE same.bot_id = n.bot_id AND trim(same.text) = trim(n.text)
      )
    ORDER BY n.created_at ASC, n.note_id ASC
  `;
  const notesByBot = new Map<string, Array<string>>();
  for (const note of notes) {
    const botId = note.bot_id.trim();
    const texts = notesByBot.get(botId) ?? [];
    if (!texts.includes(note.text)) texts.push(note.text);
    notesByBot.set(botId, texts);
  }
  if (notesByBot.size === 0) return;
  const templates = yield* sql<{
    readonly template_id: string;
    readonly version: number;
    readonly spec_json: string;
    readonly legacy_bot_id: string;
  }>`
    SELECT t.template_id, v.version, v.spec_json,
           json_extract(t.source_json, '$.legacyBotId') AS legacy_bot_id
    FROM bot_templates t
    JOIN bot_template_versions v
      ON v.template_id = t.template_id AND v.version = t.head_version
    WHERE json_valid(t.source_json)
      AND json_extract(t.source_json, '$.kind') = 'legacy_bot'
  `;
  for (const template of templates) {
    const texts = notesByBot.get(template.legacy_bot_id);
    const spec = texts === undefined ? null : parseSpec(template.spec_json);
    if (texts === undefined || spec === null) continue;
    const kept = Array.isArray(spec.seedNotes) ? (spec.seedNotes as ReadonlyArray<unknown>) : [];
    let room =
      BOT_MEMORY_MAX_BYTES -
      kept.reduce<number>((sum, text) => sum + (typeof text === "string" ? utf8Bytes(text) : 0), 0);
    const added: Array<string> = [];
    let skipped = 0;
    for (const text of texts.filter((text) => !kept.includes(text)).toReversed()) {
      const bytes = utf8Bytes(text);
      if (skipped > 0 || bytes > room) {
        skipped += 1;
        continue;
      }
      room -= bytes;
      added.unshift(text);
    }
    if (skipped > 0) {
      yield* Effect.logWarning(
        "F022: a Bot had more notes than a Bot can keep; dropped the oldest",
        {
          templateId: template.template_id,
          dropped: skipped,
        },
      );
    }
    if (added.length === 0) continue;
    const next = { ...spec, seedNotes: [...kept, ...added] };
    yield* sql`
      UPDATE bot_template_versions
      SET spec_json = ${encodeUnknownJson(next)}, content_hash = ${canonicalJsonDigest(next)}
      WHERE template_id = ${template.template_id} AND version = ${template.version}
    `;
  }
});

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* keepUncopiedBotNotes(sql);

  yield* sql`DROP TABLE IF EXISTS _legacy_room_member_threads`;
  yield* sql`DROP TABLE IF EXISTS _legacy_room_member_sessions`;
  yield* sql`DROP TABLE IF EXISTS _legacy_room_members`;
  yield* sql`DROP TABLE IF EXISTS _legacy_bot_notes`;
  yield* sql`DROP TABLE IF EXISTS _legacy_bots`;
  yield* sql`DROP TABLE IF EXISTS _legacy_rooms`;
});
