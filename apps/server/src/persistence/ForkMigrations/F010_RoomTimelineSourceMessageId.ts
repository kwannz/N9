// 职责：为 room_timeline_messages 增补 source_message_id 列与覆盖索引，并重建同步写入该列的触发器。
// 边界：只改分支索引表 room_timeline_messages 与 F008 触发器，不改上游投影表；由 ForkMigrations 按 F010 执行。
// 不变量：列存在检查幂等；历史行按 n9-room 标记回填；触发器与应用层直写产生相同的 source_message_id；索引覆盖 priorSources 谓词。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const postF017 = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'room_member_instances'
  `;
  if (postF017.length > 0) return;

  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('room_timeline_messages') WHERE name = 'source_message_id'
  `;
  if (columns.length === 0) {
    yield* sql`
      ALTER TABLE room_timeline_messages ADD COLUMN source_message_id TEXT
    `;
  }

  // 历史行没有直接列，只能用标记里的 sourceMessageId 回填一次；只处理带标记的非 assistant 行。
  yield* sql`
    UPDATE room_timeline_messages
    SET source_message_id = (
      SELECT json_extract(record.value, '$.payload.sourceMessageId')
      FROM orchestration_v2_projection_messages m,
           json_each(
             CASE WHEN json_valid(m.payload_json) THEN m.payload_json ELSE '[]' END,
             '$.context.records'
           ) AS record
      WHERE m.message_id = room_timeline_messages.message_id
        AND json_valid(m.payload_json)
        AND json_extract(record.value, '$.kind') = 'n9-room'
        AND json_extract(record.value, '$.payload.sourceMessageId') IS NOT NULL
      LIMIT 1
    )
    WHERE source_message_id IS NULL
      AND role <> 'assistant'
  `;

  // 覆盖 priorSources 的 room_id + source_message_id IN (...) + event_sequence <= ? + role 谓词。
  yield* sql`
    CREATE INDEX IF NOT EXISTS room_timeline_messages_room_source_idx
    ON room_timeline_messages (room_id, source_message_id, event_sequence, role)
    WHERE role <> 'assistant'
  `;

  yield* sql`DROP TRIGGER IF EXISTS room_timeline_message_updated`;
  yield* sql`
    CREATE TRIGGER room_timeline_message_updated
    AFTER INSERT ON orchestration_events
    WHEN NEW.application_event_version = 2
      AND NEW.event_type = 'message.updated'
      AND json_valid(NEW.payload_json)
      AND EXISTS (SELECT 1 FROM room_members rm WHERE rm.thread_id = NEW.stream_id)
    BEGIN
      INSERT OR IGNORE INTO room_timeline_run_owners (thread_id, run_id, room_id, created_at)
      SELECT NEW.stream_id, json_extract(NEW.payload_json, '$.runId'), marker.room_id, NEW.occurred_at
      FROM (
        SELECT json_extract(record.value, '$.payload.roomId') AS room_id
        FROM json_each(NEW.payload_json, '$.context.records') AS record
        WHERE json_extract(record.value, '$.kind') = 'n9-room'
        LIMIT 1
      ) AS marker
      WHERE marker.room_id IS NOT NULL
        AND json_extract(NEW.payload_json, '$.runId') IS NOT NULL
        AND json_extract(NEW.payload_json, '$.role') <> 'assistant'
        AND EXISTS (
          SELECT 1 FROM room_members rm
          WHERE rm.room_id = marker.room_id AND rm.thread_id = NEW.stream_id
        );

      INSERT INTO room_timeline_messages (
        room_id, message_id, thread_id, run_id, role, source_message_id, event_sequence, created_at
      )
      SELECT
        COALESCE(owner.room_id, marker.room_id),
        json_extract(NEW.payload_json, '$.id'),
        NEW.stream_id,
        json_extract(NEW.payload_json, '$.runId'),
        json_extract(NEW.payload_json, '$.role'),
        CASE
          WHEN json_extract(NEW.payload_json, '$.role') = 'assistant' THEN NULL
          ELSE marker.source_message_id
        END,
        NEW.sequence,
        COALESCE(json_extract(NEW.payload_json, '$.createdAt'), NEW.occurred_at)
      FROM (SELECT 1) AS seed
      LEFT JOIN (
        SELECT
          json_extract(record.value, '$.payload.roomId') AS room_id,
          json_extract(record.value, '$.payload.sourceMessageId') AS source_message_id
        FROM json_each(NEW.payload_json, '$.context.records') AS record
        WHERE json_extract(record.value, '$.kind') = 'n9-room'
        LIMIT 1
      ) AS marker ON 1 = 1
      LEFT JOIN room_timeline_run_owners owner
        ON owner.thread_id = NEW.stream_id
        AND owner.run_id = json_extract(NEW.payload_json, '$.runId')
      WHERE json_extract(NEW.payload_json, '$.id') IS NOT NULL
        AND (
          json_extract(NEW.payload_json, '$.role') <> 'assistant'
          OR owner.room_id IS NOT NULL
        )
        AND COALESCE(owner.room_id, marker.room_id) IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM room_members rm
          WHERE rm.room_id = COALESCE(owner.room_id, marker.room_id)
            AND rm.thread_id = NEW.stream_id
        )
      ON CONFLICT(room_id, message_id) DO UPDATE SET
        event_sequence = MIN(room_timeline_messages.event_sequence, excluded.event_sequence),
        run_id = COALESCE(excluded.run_id, room_timeline_messages.run_id),
        role = excluded.role,
        source_message_id = COALESCE(excluded.source_message_id, room_timeline_messages.source_message_id),
        created_at = excluded.created_at;
    END
  `;
});
