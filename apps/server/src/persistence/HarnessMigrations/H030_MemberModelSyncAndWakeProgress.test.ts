// 职责：验证 F030 对旧 Bot 成员数据的回填、保守保留 override、显示名来源推断与重复执行幂等。
// 边界：直接在 SQLite 上构造 F030 之前的房间、Bot 与成员数据；不启动 RoomService。
// 不变量：既有成员 overrides_json 原样保留；baseline_json 物化 Bot 当前有效基线；自动后缀名标 bot，其余标 custom；重复执行结果一致。
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runHarnessMigrations } from "../HarnessMigrations.ts";
import { runMigrations } from "../Migrations.ts";
import { applyF030MemberModelSync } from "./H030_MemberModelSyncAndWakeProgress.ts";

const now = "2026-01-01T00:00:00.000Z";
const botBaseline = {
  persona: "Base persona",
  defaultModel: { instanceId: "n9", model: "bot-baseline" },
  runtimeModeLimit: "approval-required",
  allowMcp: true,
  skills: [],
  seedNotes: [],
};
const botOverrides = {
  defaultModel: { mode: "override", value: { instanceId: "n9", model: "bot-A" } },
  runtimeModeLimit: { mode: "override", value: "auto" },
};
const legacyOverrides = JSON.stringify({
  defaultModel: { mode: "override", value: { instanceId: "n9", model: "bot-A" } },
  runtimeModeLimit: { mode: "override", value: "auto" },
});
const oldSelection = { instanceId: "n9", model: "bot-baseline" };
const newSelection = { instanceId: "n9", model: "bot-A" };

const memberRows = [
  ["rmi:f030-1", "Scout", legacyOverrides],
  ["rmi:f030-2", "Scout 2", "{}"],
  [
    "rmi:f030-3",
    "Custom Scout",
    JSON.stringify({
      defaultModel: { mode: "override", value: { instanceId: "n9", model: "custom-model" } },
    }),
  ],
  ["rmi:f030-4", "Scout 02", "{}"],
  ["rmi:f030-5", "Scout 10", "{}"],
] as const;

describe("F030 member model sync migration", () => {
  it.effect("backfills legacy merged member overrides conservatively", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM harness_sql_migrations WHERE migration_id >= 30`;
      yield* sql`ALTER TABLE room_member_instances DROP COLUMN display_name_source`;
      yield* sql`DROP TABLE IF EXISTS room_member_pending_model_sync`;
      yield* sql`DROP TABLE IF EXISTS room_delivered_entries`;
      yield* sql`CREATE TABLE room_member_pending_model_sync (thread_id TEXT PRIMARY KEY, previous_json TEXT NOT NULL, next_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`;

      yield* sql`
        INSERT OR IGNORE INTO bot_templates (
          template_id, name, name_key, status, head_version, source_json, created_at, updated_at, deleted_at
        ) VALUES ('tpl:f030', 'F030', 'f030', 'active', 1, '{"kind":"manual"}', ${now}, ${now}, NULL)
      `;
      yield* sql`
        INSERT OR IGNORE INTO bot_template_versions (
          template_id, version, spec_json, content_hash, change_note, created_at
        ) VALUES ('tpl:f030', 1, '{}', 'f030-hash', NULL, ${now})
      `;
      yield* sql`
        INSERT OR IGNORE INTO bots (
          bot_id, name, name_key, status, template_id, pinned_version,
          baseline_json, overrides_json, standalone_thread_id, created_at, updated_at, deleted_at
        ) VALUES (
          'bot:f030', 'Scout', 'scout', 'active', 'tpl:f030', 1,
          ${JSON.stringify(botBaseline)}, ${JSON.stringify(botOverrides)}, NULL,
          ${now}, ${now}, NULL
        )
      `;
      for (const [index, [instanceId, displayName, overridesJson]] of memberRows.entries()) {
        const roomId = `room:f030-${index + 1}`;
        yield* sql`
          INSERT OR IGNORE INTO rooms (
            room_id, name, human_name, host_thread_id, reply_policy, handoff_limit,
            runtime_mode_ceiling, orchestration_json, epoch, route_generation,
            metadata_version, paused, archived_at, created_at, updated_at
          ) VALUES (
            ${roomId}, 'F030 Room', 'User', NULL, 'mentions', 4, 'approval-required',
            '{"mode":"router","replyPolicy":"mentions","handoffLimit":4}',
            0, 0, 0, 0, NULL, ${now}, ${now}
          )
        `;
        yield* sql`
          INSERT INTO room_member_instances (
            instance_id, room_id, legacy_member_id, template_id, pinned_version, status,
            display_name, baseline_json, overrides_json, folder_access_json, capabilities_json,
            current_thread_id, heartbeat_json, joined_at, removed_at, removed_at_sequence,
            created_at, updated_at, source_bot_id
          ) VALUES (
            ${instanceId}, ${roomId}, NULL, 'tpl:f030', 1, 'active',
            ${displayName}, ${JSON.stringify(botBaseline)}, ${overridesJson},
            '{"kind":"all_mounted"}', '["room.read_timeline"]',
            NULL, NULL, ${now}, NULL, NULL,
            ${now}, ${now}, 'bot:f030'
          )
        `;
      }
      yield* sql`
        INSERT OR IGNORE INTO room_instance_threads (
          room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
          scratch_dir, created_at
        ) VALUES (
          'room:f030-1', 'rmi:f030-1', 'proj:f030', 'mounted', 'active', 'thread:f030:1', NULL, ${now}
        )
      `;
      yield* sql`
        INSERT INTO room_member_pending_model_sync (
          thread_id, previous_json, next_json, created_at, updated_at
        ) VALUES
          ('thread:f030:1', ${JSON.stringify(oldSelection)}, ${JSON.stringify(newSelection)}, ${now}, ${now}),
          ('thread:f030:orphan', ${JSON.stringify(oldSelection)}, ${JSON.stringify(newSelection)}, ${now}, ${now})
      `;
      const executed = yield* runHarnessMigrations();
      assert.deepStrictEqual(
        executed.slice(0, 1).map(([, name]) => name),
        ["H030_MemberModelSyncAndWakeProgress"],
      );
      assert.deepStrictEqual(yield* runHarnessMigrations(), []);
      const readMembers = () => sql<{
        readonly instance_id: string;
        readonly display_name: string;
        readonly display_name_source: string;
        readonly baseline_json: string;
        readonly overrides_json: string;
      }>`
        SELECT instance_id, display_name, display_name_source, baseline_json, overrides_json
        FROM room_member_instances
        WHERE room_id LIKE 'room:f030-%'
        ORDER BY instance_id ASC
      `;
      const readPending = () => sql<{
        readonly thread_id: string;
        readonly room_id: string | null;
        readonly instance_id: string | null;
        readonly previous_json: string;
        readonly next_json: string;
      }>`
        SELECT thread_id, room_id, instance_id, previous_json, next_json
        FROM room_member_pending_model_sync
        ORDER BY thread_id ASC
      `;
      const memberData = yield* readMembers();
      assert.deepStrictEqual(
        memberData.map((row) => ({ id: row.instance_id, source: row.display_name_source })),
        [
          { id: "rmi:f030-1", source: "bot" },
          { id: "rmi:f030-2", source: "bot" },
          { id: "rmi:f030-3", source: "custom" },
          { id: "rmi:f030-4", source: "custom" },
          { id: "rmi:f030-5", source: "bot" },
        ],
      );
      const expectedBaseline = {
        ...botBaseline,
        defaultModel: { instanceId: "n9", model: "bot-A" },
        runtimeModeLimit: "auto",
      };
      for (const row of memberData) {
        assert.deepStrictEqual(JSON.parse(row.baseline_json), expectedBaseline);
      }
      assert.deepStrictEqual(
        JSON.parse(memberData[0]!.overrides_json),
        JSON.parse(legacyOverrides),
      );
      assert.deepStrictEqual(JSON.parse(memberData[1]!.overrides_json), {});
      assert.deepStrictEqual(JSON.parse(memberData[2]!.overrides_json), {
        defaultModel: { mode: "override", value: { instanceId: "n9", model: "custom-model" } },
      });
      const pendingData = yield* readPending();
      assert.deepStrictEqual(
        pendingData.map((row) => ({
          id: row.thread_id,
          roomId: row.room_id,
          instanceId: row.instance_id,
        })),
        [
          { id: "thread:f030:1", roomId: "room:f030-1", instanceId: "rmi:f030-1" },
          { id: "thread:f030:orphan", roomId: null, instanceId: null },
        ],
      );
      assert.deepStrictEqual(JSON.parse(pendingData[0]!.next_json), newSelection);
      const pendingColumns = (yield* sql<{ readonly name: string }>`
        SELECT name FROM pragma_table_info('room_member_pending_model_sync')
      `).map((row) => row.name);
      assert.include(pendingColumns, "room_id");
      assert.include(pendingColumns, "instance_id");
      const deliveredColumns = (yield* sql<{ readonly name: string }>`
        SELECT name FROM pragma_table_info('room_delivered_entries')
      `).map((row) => row.name);
      assert.include(deliveredColumns, "room_id");
      const indexes = (yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'index'
      `).map((row) => row.name);
      assert.include(indexes, "idx_room_member_pending_model_sync_room");
      assert.include(indexes, "idx_room_member_pending_model_sync_instance");
      assert.include(indexes, "idx_room_delivered_entries_member");
      const ledger = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM harness_sql_migrations WHERE migration_id = 30
      `;
      assert.deepStrictEqual(
        ledger.map((row) => ({ id: Number(row.migration_id), name: row.name })),
        [{ id: 30, name: "H030_MemberModelSyncAndWakeProgress" }],
      );
      const firstMembers = yield* readMembers();
      const firstPending = yield* readPending();
      yield* applyF030MemberModelSync(sql);
      assert.deepStrictEqual(yield* readMembers(), firstMembers);
      assert.deepStrictEqual(yield* readPending(), firstPending);
      yield* sql`UPDATE room_member_instances SET display_name_source = 'custom' WHERE instance_id = 'rmi:f030-2'`;
      yield* applyF030MemberModelSync(sql);
      const refreshed = yield* readMembers();
      assert.strictEqual(
        refreshed.find((row) => row.instance_id === "rmi:f030-2")?.display_name_source,
        "custom",
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
