// 职责：验证 F028 Room 项目绑定迁移的全新安装、从 F027 升级回填与幂等执行。
// 边界：直接在 SQLite 上构造 0/单/多目录、无 host、归档与暂停房间；不启动 RoomService。
// 不变量：只有单目录 + 真实 host + 成员授权含该项目 + 无 active scratch/异项目线程的旧房间回填为 project；其余保持 legacy；重复执行安全。
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import { applyF028RoomProjectBinding } from "./H028_RoomProjectBinding.ts";
import { runHarnessMigrations } from "../HarnessMigrations.ts";

const now = "2026-01-01T00:00:00.000Z";

const insertRoom = (
  sql: SqlClient.SqlClient,
  input: {
    readonly roomId: string;
    readonly hostThreadId: string | null;
    readonly archivedAt?: string | null;
    readonly paused?: boolean;
  },
) => sql`
  INSERT INTO rooms (
    room_id, name, human_name, host_thread_id, reply_policy, handoff_limit,
    runtime_mode_ceiling, orchestration_json, epoch, route_generation,
    metadata_version, paused, archived_at, created_at, updated_at
  ) VALUES (
    ${input.roomId}, ${input.roomId}, 'User', ${input.hostThreadId}, 'mentions', 4,
    'approval-required',
    '{"mode":"router","replyPolicy":"mentions","handoffLimit":4}',
    0, 0, 0, ${input.paused === true ? 1 : 0}, ${input.archivedAt ?? null}, ${now}, ${now}
  )
`;

const insertFolder = (
  sql: SqlClient.SqlClient,
  roomId: string,
  projectId: string,
  sortOrder: number,
) => sql`
  INSERT INTO room_folders (room_id, project_id, access, mounted_at, sort_order)
  VALUES (${roomId}, ${projectId}, 'read-write', ${now}, ${sortOrder})
`;

const insertUtterance = (sql: SqlClient.SqlClient, roomId: string, number: number) => sql`
  INSERT INTO room_human_utterances (
    room_id, utterance_number, message_id, author_name, text, event_sequence, created_at
  ) VALUES (
    ${roomId}, ${number}, ${`msg:${roomId}:${number}`}, 'User', 'hello', ${number}, ${now}
  )
`;

const insertTemplate = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* sql`
      INSERT OR IGNORE INTO bot_templates (
        template_id, name, name_key, status, head_version, source_json, created_at, updated_at, deleted_at
      ) VALUES ('tpl:f028', 'F028', 'f028', 'active', 1, '{"kind":"manual"}', ${now}, ${now}, NULL)
    `;
    yield* sql`
      INSERT OR IGNORE INTO bot_template_versions (
        template_id, version, spec_json, content_hash, change_note, created_at
      ) VALUES ('tpl:f028', 1, '{}', 'f028-hash', NULL, ${now})
    `;
  });

const insertMember = (
  sql: SqlClient.SqlClient,
  input: {
    readonly roomId: string;
    readonly instanceId: string;
    readonly folderAccessJson: string;
    readonly status?: "active" | "removed";
  },
) => sql`
  INSERT INTO room_member_instances (
    instance_id, room_id, legacy_member_id, template_id, pinned_version, status,
    display_name, baseline_json, overrides_json, folder_access_json, capabilities_json,
    current_thread_id, heartbeat_json, joined_at, removed_at, removed_at_sequence,
    created_at, updated_at
  ) VALUES (
    ${input.instanceId}, ${input.roomId}, NULL, 'tpl:f028', 1, ${input.status ?? "active"},
    ${input.instanceId}, '{}', '{}', ${input.folderAccessJson}, '["room.read_timeline"]',
    NULL, NULL, ${now}, NULL, NULL, ${now}, ${now}
  )
`;

const insertMemberThread = (
  sql: SqlClient.SqlClient,
  input: {
    readonly roomId: string;
    readonly instanceId: string;
    readonly projectId: string;
    readonly bindingKind: "mounted" | "scratch";
    readonly threadId: string;
  },
) => sql`
  INSERT INTO room_instance_threads (
    room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
  ) VALUES (
    ${input.roomId}, ${input.instanceId}, ${input.projectId}, ${input.bindingKind},
    'active', ${input.threadId}, NULL, ${now}
  )
`;

const bindingOf = (sql: SqlClient.SqlClient, roomId: string) =>
  Effect.map(
    sql<{ readonly project_binding: string }>`
      SELECT project_binding FROM rooms WHERE room_id = ${roomId}
    `,
    (rows) => rows[0]?.project_binding,
  );

describe("F028 Room project binding migration", () => {
  it.effect("adds project_binding and utterance thread_id on a fresh database", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const roomColumns = yield* sql<{ readonly name: string }>`
        SELECT name FROM pragma_table_info('rooms')
      `;
      assert.include(
        roomColumns.map((row) => row.name),
        "project_binding",
      );
      const utteranceColumns = yield* sql<{ readonly name: string }>`
        SELECT name FROM pragma_table_info('room_human_utterances')
      `;
      assert.include(
        utteranceColumns.map((row) => row.name),
        "thread_id",
      );

      yield* insertRoom(sql, { roomId: "room:default", hostThreadId: null });
      assert.strictEqual(yield* bindingOf(sql, "room:default"), "legacy");
      const invalid = yield* Effect.exit(
        sql`INSERT INTO rooms (
          room_id, name, human_name, host_thread_id, reply_policy, handoff_limit,
          runtime_mode_ceiling, orchestration_json, epoch, route_generation,
          metadata_version, paused, archived_at, project_binding, created_at, updated_at
        ) VALUES (
          'room:bad', 'bad', 'User', NULL, 'mentions', 4, 'approval-required', '{}',
          0, 0, 0, 0, NULL, 'other', ${now}, ${now}
        )`,
      );
      assert.isTrue(Exit.isFailure(invalid));
      assert.lengthOf(yield* sql`PRAGMA foreign_key_check`, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database from F027 and classifies legacy shapes losslessly", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM harness_sql_migrations WHERE migration_id >= 28`;
      yield* sql`ALTER TABLE room_human_utterances DROP COLUMN thread_id`;
      yield* sql`ALTER TABLE rooms DROP COLUMN project_binding`;

      yield* insertRoom(sql, {
        roomId: "room:zero",
        hostThreadId: null,
        paused: true,
      });
      yield* insertRoom(sql, { roomId: "room:single-host", hostThreadId: "thread:single" });
      yield* insertFolder(sql, "room:single-host", "project:a", 0);
      yield* insertRoom(sql, { roomId: "room:multi", hostThreadId: "thread:multi" });
      yield* insertFolder(sql, "room:multi", "project:a", 0);
      yield* insertFolder(sql, "room:multi", "project:b", 1);
      yield* insertRoom(sql, { roomId: "room:single-no-host", hostThreadId: null });
      yield* insertFolder(sql, "room:single-no-host", "project:a", 0);
      yield* insertRoom(sql, {
        roomId: "room:archived",
        hostThreadId: "thread:archived",
        archivedAt: "2026-01-02T00:00:00.000Z",
      });
      yield* insertFolder(sql, "room:archived", "project:a", 0);

      yield* insertTemplate(sql);
      yield* insertRoom(sql, { roomId: "room:member-none", hostThreadId: "thread:member-none" });
      yield* insertFolder(sql, "room:member-none", "project:a", 0);
      yield* insertMember(sql, {
        roomId: "room:member-none",
        instanceId: "rmi:member-none",
        folderAccessJson: '{"kind":"none"}',
      });
      yield* insertRoom(sql, {
        roomId: "room:member-empty-subset",
        hostThreadId: "thread:member-empty-subset",
      });
      yield* insertFolder(sql, "room:member-empty-subset", "project:a", 0);
      yield* insertMember(sql, {
        roomId: "room:member-empty-subset",
        instanceId: "rmi:member-empty-subset",
        folderAccessJson: '{"kind":"subset","folders":[]}',
      });
      yield* insertRoom(sql, {
        roomId: "room:member-subset-project",
        hostThreadId: "thread:member-subset-project",
      });
      yield* insertFolder(sql, "room:member-subset-project", "project:a", 0);
      yield* insertMember(sql, {
        roomId: "room:member-subset-project",
        instanceId: "rmi:member-subset-project",
        folderAccessJson:
          '{"kind":"subset","folders":[{"projectId":"project:a","access":"read-only"}]}',
      });
      yield* insertRoom(sql, {
        roomId: "room:scratch-thread",
        hostThreadId: "thread:scratch-host",
      });
      yield* insertFolder(sql, "room:scratch-thread", "project:a", 0);
      yield* insertMember(sql, {
        roomId: "room:scratch-thread",
        instanceId: "rmi:scratch-thread",
        folderAccessJson: '{"kind":"all_mounted"}',
      });
      yield* insertMemberThread(sql, {
        roomId: "room:scratch-thread",
        instanceId: "rmi:scratch-thread",
        projectId: "project:scratch",
        bindingKind: "scratch",
        threadId: "thread:scratch",
      });
      yield* insertRoom(sql, {
        roomId: "room:foreign-mounted-thread",
        hostThreadId: "thread:foreign-host",
      });
      yield* insertFolder(sql, "room:foreign-mounted-thread", "project:a", 0);
      yield* insertMember(sql, {
        roomId: "room:foreign-mounted-thread",
        instanceId: "rmi:foreign-mounted-thread",
        folderAccessJson: '{"kind":"all_mounted"}',
      });
      yield* insertMemberThread(sql, {
        roomId: "room:foreign-mounted-thread",
        instanceId: "rmi:foreign-mounted-thread",
        projectId: "project:b",
        bindingKind: "mounted",
        threadId: "thread:foreign-mounted",
      });
      yield* insertRoom(sql, {
        roomId: "room:removed-member-none",
        hostThreadId: "thread:removed-member-none",
      });
      yield* insertFolder(sql, "room:removed-member-none", "project:a", 0);
      yield* insertMember(sql, {
        roomId: "room:removed-member-none",
        instanceId: "rmi:removed-member-none",
        folderAccessJson: '{"kind":"none"}',
        status: "removed",
      });

      yield* insertUtterance(sql, "room:zero", 1);
      yield* insertUtterance(sql, "room:single-host", 1);
      yield* insertUtterance(sql, "room:multi", 1);

      yield* runHarnessMigrations();

      assert.strictEqual(yield* bindingOf(sql, "room:zero"), "legacy");
      assert.strictEqual(yield* bindingOf(sql, "room:single-host"), "project");
      assert.strictEqual(yield* bindingOf(sql, "room:multi"), "legacy");
      assert.strictEqual(yield* bindingOf(sql, "room:single-no-host"), "legacy");
      assert.strictEqual(yield* bindingOf(sql, "room:archived"), "project");
      assert.strictEqual(yield* bindingOf(sql, "room:member-none"), "legacy");
      assert.strictEqual(yield* bindingOf(sql, "room:member-empty-subset"), "legacy");
      assert.strictEqual(yield* bindingOf(sql, "room:member-subset-project"), "project");
      assert.strictEqual(yield* bindingOf(sql, "room:scratch-thread"), "legacy");
      assert.strictEqual(yield* bindingOf(sql, "room:foreign-mounted-thread"), "legacy");
      assert.strictEqual(yield* bindingOf(sql, "room:removed-member-none"), "project");

      const utterances = yield* sql<{
        readonly room_id: string;
        readonly thread_id: string | null;
      }>`
        SELECT room_id, thread_id FROM room_human_utterances ORDER BY room_id
      `;
      assert.deepStrictEqual(
        utterances.map((row) => [row.room_id, row.thread_id]),
        [
          ["room:multi", "thread:multi"],
          ["room:single-host", "thread:single"],
          ["room:zero", "room-host:room:zero"],
        ],
      );

      // Existing room rows and folders are untouched.
      const folders = yield* sql<{ readonly room_id: string; readonly project_id: string }>`
        SELECT room_id, project_id FROM room_folders ORDER BY room_id, sort_order
      `;
      assert.lengthOf(folders, 11);
      const ledger = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM harness_sql_migrations
        WHERE name = 'H028_RoomProjectBinding'
        LIMIT 1
      `;
      assert.strictEqual(ledger[0]?.migration_id, 28);
      assert.strictEqual(ledger[0]?.name, "H028_RoomProjectBinding");
      assert.lengthOf(yield* sql`PRAGMA foreign_key_check`, 0);
      assert.deepStrictEqual(yield* runHarnessMigrations(), []);

      // Re-running the migration body directly (outside the ledger) is idempotent.
      yield* applyF028RoomProjectBinding(sql);
      yield* applyF028RoomProjectBinding(sql);
      assert.strictEqual(yield* bindingOf(sql, "room:single-host"), "project");
      assert.strictEqual(yield* bindingOf(sql, "room:member-subset-project"), "project");
      assert.strictEqual(yield* bindingOf(sql, "room:member-none"), "legacy");
      assert.strictEqual(yield* bindingOf(sql, "room:member-empty-subset"), "legacy");
      assert.strictEqual(yield* bindingOf(sql, "room:scratch-thread"), "legacy");
      assert.strictEqual(yield* bindingOf(sql, "room:foreign-mounted-thread"), "legacy");
      assert.strictEqual(yield* bindingOf(sql, "room:zero"), "legacy");
      assert.deepStrictEqual(
        (yield* sql<{ readonly room_id: string; readonly thread_id: string | null }>`
          SELECT room_id, thread_id FROM room_human_utterances ORDER BY room_id
        `).map((row) => [row.room_id, row.thread_id]),
        [
          ["room:multi", "thread:multi"],
          ["room:single-host", "thread:single"],
          ["room:zero", "room-host:room:zero"],
        ],
      );
      assert.lengthOf(yield* sql`PRAGMA foreign_key_check`, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
