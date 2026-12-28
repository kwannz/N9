// 职责：验证 F026 Bot 生命周期迁移的全新安装与升级路径。
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import { runHarnessMigrations } from "../HarnessMigrations.ts";

const specJson = JSON.stringify({
  persona: "Engineer",
  defaultModel: { instanceId: "n9", model: "deepseek-chat" },
  runtimeModeLimit: "approval-required",
  allowMcp: true,
  skills: [],
  seedNotes: ["seed note"],
});
const now = "2026-01-01T00:00:00.000Z";

const insertRoom = (sql: SqlClient.SqlClient, roomId: string) =>
  sql`
    INSERT INTO rooms (
      room_id, name, human_name, host_thread_id, reply_policy, handoff_limit,
      runtime_mode_ceiling, orchestration_json, epoch, route_generation,
      metadata_version, paused, archived_at, created_at, updated_at
    ) VALUES (
      ${roomId}, 'Room', 'User', NULL, 'mentions', 4, 'approval-required',
      '{"mode":"router","replyPolicy":"mentions","handoffLimit":4}',
      0, 0, 0, 0, NULL, ${now}, ${now}
    )
  `;

const insertTemplate = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* sql`
      INSERT INTO bot_templates (
        template_id, name, name_key, status, head_version, source_json, created_at, updated_at, deleted_at
      ) VALUES ('tpl:f026', 'Tester', 'tester', 'active', 1, '{"kind":"manual"}', ${now}, ${now}, NULL)
    `;
    yield* sql`
      INSERT INTO bot_template_versions (
        template_id, version, spec_json, content_hash, change_note, created_at
      ) VALUES ('tpl:f026', 1, ${specJson}, '0123456789abcdef', NULL, ${now})
    `;
  });

const insertMember = (
  sql: SqlClient.SqlClient,
  roomId: string,
  botId: string,
  instanceId: string,
) =>
  sql`
    INSERT INTO room_member_instances (
      instance_id, room_id, legacy_member_id, template_id, pinned_version, status,
      display_name, baseline_json, overrides_json, folder_access_json, capabilities_json,
      current_thread_id, heartbeat_json, joined_at, removed_at, removed_at_sequence,
      created_at, updated_at, source_bot_id
    ) VALUES (
      ${instanceId}, ${roomId}, NULL, 'tpl:f026', 1, 'active', 'Member', ${specJson},
      '{}', '{"kind":"all_mounted"}', '["room.read_timeline"]', NULL, NULL, ${now},
      NULL, NULL, ${now}, ${now}, ${botId}
    )
  `;

describe("F026 Bot lifecycle migration", () => {
  it.effect("creates the Bot schema on a fresh database with foreign keys intact", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table'
      `;
      const names = tables.map((row) => row.name);
      assert.include(names, "bots");
      assert.include(names, "bot_memory_notes");
      assert.include(names, "bot_threads");
      const memberColumns = yield* sql<{ readonly name: string }>`
        SELECT name FROM pragma_table_info('room_member_instances')
      `;
      assert.include(
        memberColumns.map((row) => row.name),
        "source_bot_id",
      );
      const fks = yield* sql<{ readonly from: string; readonly table: string }>`
        SELECT "from", "table" FROM pragma_foreign_key_list('room_member_instances')
      `;
      assert.isTrue(fks.some((fk) => fk.from === "source_bot_id" && fk.table === "bots"));
      assert.lengthOf(yield* sql`PRAGMA foreign_key_check`, 0);

      yield* sql`
        INSERT INTO bot_templates (
          template_id, name, name_key, status, head_version, source_json, created_at, updated_at, deleted_at
        ) VALUES ('tpl:f026', 'Tester', 'tester', 'active', 1, '{"kind":"manual"}', ${now}, ${now}, NULL)
      `;
      yield* sql`
        INSERT INTO bot_template_versions (
          template_id, version, spec_json, content_hash, change_note, created_at
        ) VALUES ('tpl:f026', 1, ${specJson}, '0123456789abcdef', NULL, ${now})
      `;
      yield* sql`
        INSERT INTO bots (
          bot_id, name, name_key, status, template_id, pinned_version,
          baseline_json, overrides_json, standalone_thread_id, created_at, updated_at, deleted_at
        ) VALUES (
          'bot:f026', 'Tester', 'tester', 'active', 'tpl:f026', 1,
          ${specJson}, '{}', NULL, ${now}, ${now}, NULL
        )
      `;
      yield* sql`
        INSERT INTO bot_memory_notes (note_id, bot_id, text, source, created_at)
        VALUES ('note:f026', 'bot:f026', 'seed note', 'seed', ${now})
      `;
      yield* insertRoom(sql, "room:f026");
      yield* insertMember(sql, "room:f026", "bot:f026", "rmi:f026-a");
      const duplicate = yield* Effect.exit(
        insertMember(sql, "room:f026", "bot:f026", "rmi:f026-b"),
      );
      assert.isTrue(Exit.isFailure(duplicate));
      yield* sql`UPDATE room_member_instances SET status = 'removed' WHERE room_id = 'room:f026' AND source_bot_id = 'bot:f026'`;
      yield* insertMember(sql, "room:f026", "bot:f026", "rmi:f026-c");
      yield* sql`DELETE FROM rooms WHERE room_id = 'room:f026'`;
      const bots = yield* sql<{
        readonly bot_id: string;
      }>`SELECT bot_id FROM bots WHERE bot_id = 'bot:f026'`;
      assert.lengthOf(bots, 1);
      const notes = yield* sql<{
        readonly text: string;
      }>`SELECT text FROM bot_memory_notes WHERE bot_id = 'bot:f026'`;
      assert.lengthOf(notes, 1);
      assert.lengthOf(yield* sql`PRAGMA foreign_key_check`, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a pre-F026 database without promoting existing members", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* insertTemplate(sql);
      yield* insertRoom(sql, "room:upgrade");
      yield* sql`
        INSERT INTO room_member_instances (
          instance_id, room_id, legacy_member_id, template_id, pinned_version, status,
          display_name, baseline_json, overrides_json, folder_access_json, capabilities_json,
          current_thread_id, heartbeat_json, joined_at, removed_at, removed_at_sequence,
          created_at, updated_at
        ) VALUES (
          'rmi:upgrade-1', 'room:upgrade', NULL, 'tpl:f026', 1, 'active',
          'Member', ${specJson}, '{}', '{"kind":"all_mounted"}',
          '["room.read_timeline"]', NULL, NULL, ${now}, NULL, NULL, ${now}, ${now}
        )
      `;
      yield* sql`DELETE FROM harness_sql_migrations WHERE migration_id >= 26`;
      yield* sql`DROP INDEX IF EXISTS idx_room_member_instances_source_bot`;
      yield* sql`DROP INDEX IF EXISTS idx_room_member_instances_source_bot_lookup`;
      yield* sql`ALTER TABLE room_member_instances DROP COLUMN source_bot_id`;
      yield* sql`DROP TABLE bot_threads`;
      yield* sql`DROP TABLE bot_memory_notes`;
      yield* sql`DROP TABLE bots`;
      yield* runHarnessMigrations();
      const columns = yield* sql<{ readonly name: string }>`
        SELECT name FROM pragma_table_info('room_member_instances')
      `;
      assert.include(
        columns.map((row) => row.name),
        "source_bot_id",
      );
      const members = yield* sql<{ readonly source_bot_id: string | null }>`
        SELECT source_bot_id FROM room_member_instances WHERE room_id = 'room:upgrade'
      `;
      assert.lengthOf(members, 1);
      assert.isNull(members[0]!.source_bot_id);
      assert.lengthOf(yield* sql`PRAGMA foreign_key_check`, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
