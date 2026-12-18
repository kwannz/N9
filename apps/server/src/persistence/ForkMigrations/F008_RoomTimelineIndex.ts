// 职责：为房间时间线建立覆盖索引：按 (room_id, event_sequence) 读消息，按 (thread_id, run_id) 定位回合归属。
// 边界：只新增 room_timeline_* 表、索引与触发器，回填既有投影消息；不改上游投影表结构。
// 不变量：同一消息在一个房间只有一行；一个 (thread_id, run_id) 至多归属一个房间；重复执行迁移不产生重复行。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const postF017 = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'room_member_instances'
  `;
  if (postF017.length > 0) return;

  yield* sql`
    CREATE TABLE IF NOT EXISTS room_timeline_messages (
      room_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      role TEXT NOT NULL,
      event_sequence INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (room_id, message_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS room_timeline_messages_room_sequence_idx
    ON room_timeline_messages (room_id, event_sequence, message_id)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS room_timeline_messages_thread_run_idx
    ON room_timeline_messages (thread_id, run_id)
  `;

  // 共享成员线程可能同时属于多个房间；回合归属必须唯一，否则 assistant 回复会被多个房间抢答。
  yield* sql`
    CREATE TABLE IF NOT EXISTS room_timeline_run_owners (
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      room_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, run_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS room_timeline_run_owners_room_idx
    ON room_timeline_run_owners (room_id, thread_id)
  `;

  // 回填回合归属：带房间标记的投递消息是 run 与房间的唯一权威来源。
  yield* sql`
    INSERT OR IGNORE INTO room_timeline_run_owners (thread_id, run_id, room_id, created_at)
    SELECT m.thread_id, m.run_id, rm.room_id, m.created_at
    FROM orchestration_v2_projection_messages m
    JOIN room_members rm ON rm.thread_id = m.thread_id
    , json_each(m.payload_json, '$.context.records') AS record
    WHERE m.run_id IS NOT NULL
      AND m.role <> 'assistant'
      AND json_extract(record.value, '$.kind') = 'n9-room'
      AND json_extract(record.value, '$.payload.roomId') = rm.room_id
    ORDER BY m.created_at, m.message_id
  `;

  // 回填房间标记消息；事件序取该消息首个 message.updated 事件，与旧查询的 MIN(sequence) 一致。
  yield* sql`
    INSERT INTO room_timeline_messages (
      room_id, message_id, thread_id, run_id, role, event_sequence, created_at
    )
    SELECT
      rm.room_id,
      m.message_id,
      m.thread_id,
      m.run_id,
      m.role,
      COALESCE(MIN(e.sequence), 0),
      m.created_at
    FROM orchestration_v2_projection_messages m
    , json_each(m.payload_json, '$.context.records') AS record
    LEFT JOIN room_timeline_run_owners owner
      ON owner.thread_id = m.thread_id AND owner.run_id = m.run_id
    JOIN room_members rm
      ON rm.thread_id = m.thread_id
      AND rm.room_id = COALESCE(
        owner.room_id,
        json_extract(record.value, '$.payload.roomId')
      )
    LEFT JOIN orchestration_events e
      ON e.aggregate_kind = 'thread'
      AND e.stream_id = m.thread_id
      AND e.application_event_version = 2
      AND e.event_type = 'message.updated'
      AND json_extract(e.payload_json, '$.id') = m.message_id
    WHERE json_extract(record.value, '$.kind') = 'n9-room'
      AND m.role <> 'assistant'
      AND COALESCE(owner.room_id, json_extract(record.value, '$.payload.roomId')) IS NOT NULL
    GROUP BY rm.room_id, m.message_id
    ON CONFLICT(room_id, message_id) DO UPDATE SET
      event_sequence = MIN(room_timeline_messages.event_sequence, excluded.event_sequence),
      run_id = COALESCE(excluded.run_id, room_timeline_messages.run_id),
      role = excluded.role,
      created_at = excluded.created_at
  `;

  // 回填成员线程里的 assistant 回复：只认已登记回合归属的房间，杜绝跨房复制。
  yield* sql`
    INSERT INTO room_timeline_messages (
      room_id, message_id, thread_id, run_id, role, event_sequence, created_at
    )
    SELECT
      owner.room_id,
      m.message_id,
      m.thread_id,
      m.run_id,
      m.role,
      COALESCE(MIN(e.sequence), 0),
      m.created_at
    FROM orchestration_v2_projection_messages m
    JOIN room_members rm ON rm.thread_id = m.thread_id
    JOIN room_timeline_run_owners owner
      ON owner.thread_id = m.thread_id
      AND owner.run_id = m.run_id
      AND owner.room_id = rm.room_id
    LEFT JOIN orchestration_events e
      ON e.aggregate_kind = 'thread'
      AND e.stream_id = m.thread_id
      AND e.application_event_version = 2
      AND e.event_type = 'message.updated'
      AND json_extract(e.payload_json, '$.id') = m.message_id
    WHERE m.role = 'assistant'
      AND m.run_id IS NOT NULL
    GROUP BY owner.room_id, m.message_id
    ON CONFLICT(room_id, message_id) DO UPDATE SET
      event_sequence = MIN(room_timeline_messages.event_sequence, excluded.event_sequence),
      run_id = COALESCE(excluded.run_id, room_timeline_messages.run_id),
      role = excluded.role,
      created_at = excluded.created_at
  `;

  yield* sql`DROP TRIGGER IF EXISTS room_timeline_message_updated`;
  yield* sql`
    CREATE TRIGGER room_timeline_message_updated
    AFTER INSERT ON orchestration_events
    WHEN NEW.application_event_version = 2
      AND NEW.event_type = 'message.updated'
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
        room_id, message_id, thread_id, run_id, role, event_sequence, created_at
      )
      SELECT
        COALESCE(owner.room_id, marker.room_id),
        json_extract(NEW.payload_json, '$.id'),
        NEW.stream_id,
        json_extract(NEW.payload_json, '$.runId'),
        json_extract(NEW.payload_json, '$.role'),
        NEW.sequence,
        COALESCE(json_extract(NEW.payload_json, '$.createdAt'), NEW.occurred_at)
      FROM (SELECT 1) AS seed
      LEFT JOIN (
        SELECT json_extract(record.value, '$.payload.roomId') AS room_id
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
        created_at = excluded.created_at;
    END
  `;
});
