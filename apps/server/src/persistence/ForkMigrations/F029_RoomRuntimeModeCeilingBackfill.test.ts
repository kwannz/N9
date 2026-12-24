// 职责：验证 F029 Room runtime mode ceiling 回填迁移的全新安装、从 F028 升级、幂等与边界行为。
// 边界：直接在 SQLite 上构造房间与活跃/移除成员；不启动 RoomService。
// 不变量：只提升 approval-required 且存在 raw runtimeModeLimit 更高的房间；移除成员与损坏 JSON 被忽略；重复执行安全。
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import { runForkMigrations } from "../ForkMigrations.ts";
import { applyF029RoomRuntimeModeCeilingBackfill } from "./F029_RoomRuntimeModeCeilingBackfill.ts";

const now = "2026-01-01T00:00:00.000Z";

const insertRoom = (
  sql: SqlClient.SqlClient,
  input: { readonly roomId: string; readonly ceiling: string },
) => sql`
  INSERT INTO rooms (
    room_id, name, human_name, host_thread_id, reply_policy, handoff_limit,
    runtime_mode_ceiling, orchestration_json, epoch, route_generation,
    metadata_version, paused, archived_at, project_binding, created_at, updated_at
  ) VALUES (
    ${input.roomId}, ${input.roomId}, 'User', ${`thread:${input.roomId}`}, 'mentions', 4,
    ${input.ceiling}, '{"mode":"router","replyPolicy":"mentions","handoffLimit":4}',
    0, 0, 0, 0, NULL, 'project', ${now}, ${now}
  )
`;

const insertTemplate = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* sql`
      INSERT OR IGNORE INTO bot_templates (
        template_id, name, name_key, status, head_version, source_json, created_at, updated_at, deleted_at
      ) VALUES ('tpl:f029', 'F029', 'f029', 'active', 1, '{"kind":"manual"}', ${now}, ${now}, NULL)
    `;
    yield* sql`
      INSERT OR IGNORE INTO bot_template_versions (
        template_id, version, spec_json, content_hash, change_note, created_at
      ) VALUES ('tpl:f029', 1, '{}', 'f029-hash', NULL, ${now})
    `;
  });

const insertMember = (
  sql: SqlClient.SqlClient,
  input: {
    readonly roomId: string;
    readonly instanceId: string;
    readonly baselineJson: string;
    readonly overridesJson?: string;
    readonly status?: "active" | "removed";
  },
) => sql`
  INSERT INTO room_member_instances (
    instance_id, room_id, legacy_member_id, template_id, pinned_version, status,
    display_name, baseline_json, overrides_json, folder_access_json, capabilities_json,
    current_thread_id, heartbeat_json, joined_at, removed_at, removed_at_sequence,
    created_at, updated_at
  ) VALUES (
    ${input.instanceId}, ${input.roomId}, NULL, 'tpl:f029', 1, ${input.status ?? "active"},
    ${input.instanceId}, ${input.baselineJson}, ${input.overridesJson ?? "{}"},
    '{"kind":"all_mounted"}', '["room.read_timeline"]', NULL, NULL, ${now},
    NULL, NULL, ${now}, ${now}
  )
`;

const ceilingOf = (sql: SqlClient.SqlClient, roomId: string) =>
  Effect.map(
    sql<{ readonly runtime_mode_ceiling: string }>`
      SELECT runtime_mode_ceiling FROM rooms WHERE room_id = ${roomId}
    `,
    (rows) => rows[0]?.runtime_mode_ceiling,
  );

describe("F029 Room runtime mode ceiling backfill", () => {
  it.effect("backfills existing approval-required rooms from active members' raw limits", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* insertTemplate(sql);

      yield* insertRoom(sql, { roomId: "room:full", ceiling: "approval-required" });
      yield* insertMember(sql, {
        roomId: "room:full",
        instanceId: "rmi:full-one",
        baselineJson: JSON.stringify({ runtimeModeLimit: "full-access" }),
      });

      yield* insertRoom(sql, { roomId: "room:auto", ceiling: "approval-required" });
      yield* insertMember(sql, {
        roomId: "room:auto",
        instanceId: "rmi:auto-one",
        baselineJson: JSON.stringify({ runtimeModeLimit: "approval-required" }),
        overridesJson: JSON.stringify({
          runtimeModeLimit: { mode: "override", value: "auto" },
        }),
      });

      yield* insertRoom(sql, { roomId: "room:removed", ceiling: "approval-required" });
      yield* insertMember(sql, {
        roomId: "room:removed",
        instanceId: "rmi:removed-one",
        baselineJson: JSON.stringify({ runtimeModeLimit: "full-access" }),
        status: "removed",
      });

      yield* insertRoom(sql, { roomId: "room:corrupt", ceiling: "approval-required" });
      yield* insertMember(sql, {
        roomId: "room:corrupt",
        instanceId: "rmi:corrupt-one",
        baselineJson: "{",
      });

      yield* insertRoom(sql, { roomId: "room:explicit", ceiling: "auto" });
      yield* insertMember(sql, {
        roomId: "room:explicit",
        instanceId: "rmi:explicit-one",
        baselineJson: JSON.stringify({ runtimeModeLimit: "full-access" }),
      });

      yield* insertRoom(sql, { roomId: "room:empty", ceiling: "approval-required" });

      yield* applyF029RoomRuntimeModeCeilingBackfill(sql);
      yield* applyF029RoomRuntimeModeCeilingBackfill(sql);

      assert.strictEqual(yield* ceilingOf(sql, "room:full"), "full-access");
      assert.strictEqual(yield* ceilingOf(sql, "room:auto"), "auto");
      assert.strictEqual(yield* ceilingOf(sql, "room:removed"), "approval-required");
      assert.strictEqual(yield* ceilingOf(sql, "room:corrupt"), "approval-required");
      assert.strictEqual(yield* ceilingOf(sql, "room:explicit"), "auto");
      assert.strictEqual(yield* ceilingOf(sql, "room:empty"), "approval-required");
      assert.lengthOf(yield* sql`PRAGMA foreign_key_check`, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades from F028, records the ledger row, and stays idempotent", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* insertTemplate(sql);
      yield* sql`DELETE FROM fork_sql_migrations WHERE migration_id >= 29`;

      yield* insertRoom(sql, { roomId: "room:override-wins", ceiling: "approval-required" });
      yield* insertMember(sql, {
        roomId: "room:override-wins",
        instanceId: "rmi:override-one",
        baselineJson: JSON.stringify({ runtimeModeLimit: "approval-required" }),
        overridesJson: JSON.stringify({
          runtimeModeLimit: { mode: "override", value: "auto" },
        }),
      });
      yield* insertRoom(sql, { roomId: "room:invalid-override", ceiling: "approval-required" });
      yield* insertMember(sql, {
        roomId: "room:invalid-override",
        instanceId: "rmi:invalid-one",
        baselineJson: JSON.stringify({ runtimeModeLimit: "full-access" }),
        overridesJson: JSON.stringify({
          runtimeModeLimit: { mode: "override", value: "not-a-mode" },
        }),
      });

      const executed = yield* runForkMigrations();
      assert.deepStrictEqual(
        executed.map(([, name]) => name),
        ["F029_RoomRuntimeModeCeilingBackfill"],
      );
      assert.strictEqual(yield* ceilingOf(sql, "room:override-wins"), "auto");
      assert.strictEqual(yield* ceilingOf(sql, "room:invalid-override"), "approval-required");
      const ledger = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM fork_sql_migrations ORDER BY migration_id DESC LIMIT 1
      `;
      assert.strictEqual(ledger[0]?.migration_id, 29);
      assert.strictEqual(ledger[0]?.name, "F029_RoomRuntimeModeCeilingBackfill");
      assert.deepStrictEqual(yield* runForkMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
