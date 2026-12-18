// 职责：多文件夹房间与管理员 bot：bots.admin、rooms.folders_json、每个成员按文件夹一条线程的 room_member_threads，并让时间线触发器按它识别成员线程。
// 边界：只改分支房间表与 F010 触发器，不改上游表；由 ForkMigrations 按 F011 执行。
// 不变量：旧 bot 回填为非管理员；旧房间的唯一文件夹就是 project_id；旧成员线程回填为其房间主文件夹下的线程；重复执行安全。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const postF017 = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'room_member_instances'
  `;
  if (postF017.length > 0) return;

  const botColumns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('bots') WHERE name = 'admin'
  `;
  if (botColumns.length === 0) {
    yield* sql`ALTER TABLE bots ADD COLUMN admin INTEGER NOT NULL DEFAULT 0`;
  }

  const roomColumns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('rooms') WHERE name = 'folders_json'
  `;
  if (roomColumns.length === 0) {
    yield* sql`ALTER TABLE rooms ADD COLUMN folders_json TEXT NOT NULL DEFAULT '[]'`;
  }
  yield* sql`UPDATE rooms SET folders_json = json_array(project_id) WHERE folders_json = '[]'`;

  yield* sql`
    CREATE TABLE IF NOT EXISTS room_member_threads (
      room_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (room_id, member_id, project_id),
      UNIQUE (room_id, thread_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_room_member_threads_thread ON room_member_threads (thread_id)
  `;
  yield* sql`
    INSERT OR IGNORE INTO room_member_threads (room_id, member_id, project_id, thread_id, created_at)
    SELECT m.room_id, m.member_id, r.project_id, m.thread_id, m.joined_at
    FROM room_members m
    JOIN rooms r ON r.room_id = m.room_id
  `;

  // 成员换文件夹后旧线程不再是 room_members.thread_id，迟到的消息仍要进时间线，所以触发器按全部成员线程判断。
  yield* sql`DROP TRIGGER IF EXISTS room_timeline_message_updated`;
  yield* sql`
    CREATE TRIGGER room_timeline_message_updated
    AFTER INSERT ON orchestration_events
    WHEN NEW.application_event_version = 2
      AND NEW.event_type = 'message.updated'
      AND json_valid(NEW.payload_json)
      AND EXISTS (SELECT 1 FROM room_member_threads rm WHERE rm.thread_id = NEW.stream_id)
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
          SELECT 1 FROM room_member_threads rm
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
          SELECT 1 FROM room_member_threads rm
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
