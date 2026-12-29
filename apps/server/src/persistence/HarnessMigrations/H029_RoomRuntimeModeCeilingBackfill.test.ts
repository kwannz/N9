// 职责：验证 F029 Room runtime mode ceiling 回填迁移的全新安装、从 F028 升级、幂等、既有线程升级与边界守卫。
// 边界：直接在 SQLite 上构造房间、挂载、成员、成员线程与线程投影/事件；不启动 RoomService。
// 不变量：只提升 approval-required 房间；只从有效授权为 read-write 的成员取 max raw；只升级仍停在旧 effective 的线程；重复执行安全。
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import { runHarnessMigrations } from "../HarnessMigrations.ts";
import { applyF029RoomRuntimeModeCeilingBackfill } from "./H029_RoomRuntimeModeCeilingBackfill.ts";

const now = "2026-01-01T00:00:00.000Z";
const boundProjectId = (roomId: string) => `proj:${roomId}`;

const insertProjectionThread = (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: string;
    readonly runtimeMode: string;
    readonly projectId: string;
    readonly deletedAt?: string | null;
  },
) => sql`
  INSERT INTO orchestration_v2_projection_threads (
    thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
    active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
  ) VALUES (
    ${input.threadId}, ${input.projectId}, ${input.threadId}, 'n9', ${input.runtimeMode},
    'default', NULL, ${now}, ${now}, NULL, ${input.deletedAt ?? null},
    ${JSON.stringify({ id: input.threadId, title: "Keep title", runtimeMode: input.runtimeMode })}
  )
`;

const insertRoom = (
  sql: SqlClient.SqlClient,
  input: {
    readonly roomId: string;
    readonly ceiling: string;
    readonly archivedAt?: string | null;
    readonly projectBinding?: "project" | "legacy";
    readonly hostRuntimeMode?: string | null;
    readonly folderAccess?: "read-only" | "read-write";
  },
) =>
  Effect.gen(function* () {
    const hostThreadId = `thread:${input.roomId}:host`;
    yield* sql`
      INSERT INTO rooms (
        room_id, name, human_name, host_thread_id, reply_policy, handoff_limit,
        runtime_mode_ceiling, orchestration_json, epoch, route_generation,
        metadata_version, paused, archived_at, project_binding, created_at, updated_at
      ) VALUES (
        ${input.roomId}, ${input.roomId}, 'User', ${hostThreadId}, 'mentions', 4,
        ${input.ceiling}, '{"mode":"router","replyPolicy":"mentions","handoffLimit":4}',
        0, 0, 0, 0, ${input.archivedAt ?? null}, ${input.projectBinding ?? "project"},
        ${now}, ${now}
      )
    `;
    yield* sql`
      INSERT INTO room_folders (room_id, project_id, access, mounted_at, sort_order)
      VALUES (
        ${input.roomId}, ${boundProjectId(input.roomId)}, ${input.folderAccess ?? "read-write"},
        ${now}, 0
      )
    `;
    if (input.hostRuntimeMode !== null) {
      yield* insertProjectionThread(sql, {
        threadId: hostThreadId,
        runtimeMode: input.hostRuntimeMode ?? "full-access",
        projectId: boundProjectId(input.roomId),
      });
    }
  });

const insertMember = (
  sql: SqlClient.SqlClient,
  input: {
    readonly roomId: string;
    readonly instanceId: string;
    readonly baselineJson: string;
    readonly overridesJson?: string;
    readonly status?: "active" | "removed";
    readonly folderAccessJson?: string;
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
    ${input.folderAccessJson ?? '{"kind":"all_mounted"}'}, '["room.read_timeline"]',
    NULL, NULL, ${now}, NULL, NULL, ${now}, ${now}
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

const insertThread = (
  sql: SqlClient.SqlClient,
  input: {
    readonly roomId: string;
    readonly instanceId: string;
    readonly threadId: string;
    readonly projectId?: string;
    readonly bindingKind?: "mounted" | "scratch";
    readonly bindingStatus?: "active" | "detached";
    readonly runtimeMode?: string;
    readonly deletedAt?: string | null;
  },
) =>
  Effect.gen(function* () {
    const projectId = input.projectId ?? boundProjectId(input.roomId);
    const runtimeMode = input.runtimeMode ?? "approval-required";
    yield* sql`
      INSERT INTO room_instance_threads (
        room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
        scratch_dir, created_at
      ) VALUES (
        ${input.roomId}, ${input.instanceId}, ${projectId}, ${input.bindingKind ?? "mounted"},
        ${input.bindingStatus ?? "active"}, ${input.threadId}, NULL, ${now}
      )
    `;
    yield* insertProjectionThread(sql, {
      threadId: input.threadId,
      runtimeMode,
      projectId,
      ...(input.deletedAt === undefined ? {} : { deletedAt: input.deletedAt }),
    });
    yield* sql`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
        actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`event:${input.threadId}`}, 'thread', ${input.threadId}, 0, 'thread.created', ${now},
        'user',
        ${JSON.stringify({ id: input.threadId, title: "Keep title", runtimeMode })},
        '{}', 2
      )
    `;
  });

const ceilingOf = (sql: SqlClient.SqlClient, roomId: string) =>
  Effect.map(
    sql<{ readonly runtime_mode_ceiling: string }>`
      SELECT runtime_mode_ceiling FROM rooms WHERE room_id = ${roomId}
    `,
    (rows) => rows[0]?.runtime_mode_ceiling,
  );

const threadModeOf = (sql: SqlClient.SqlClient, threadId: string) =>
  Effect.map(
    sql<{ readonly runtime_mode: string }>`
      SELECT runtime_mode FROM orchestration_v2_projection_threads
      WHERE thread_id = ${threadId}
      LIMIT 1
    `,
    (rows) => rows[0]?.runtime_mode,
  );

const payloadOf = (sql: SqlClient.SqlClient, threadId: string) =>
  Effect.map(
    sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM orchestration_events WHERE stream_id = ${threadId} LIMIT 1
    `,
    (rows) => JSON.parse(rows[0]?.payload_json ?? "null") as Record<string, unknown>,
  );

const eventPayloadOf = (sql: SqlClient.SqlClient, eventId: string) =>
  Effect.map(
    sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM orchestration_events WHERE event_id = ${eventId} LIMIT 1
    `,
    (rows) => JSON.parse(rows[0]?.payload_json ?? "null") as Record<string, unknown>,
  );

const payloadModeOf = (sql: SqlClient.SqlClient, threadId: string) =>
  Effect.map(
    sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_projection_threads
      WHERE thread_id = ${threadId}
      LIMIT 1
    `,
    (rows) =>
      (JSON.parse(rows[0]?.payload_json ?? "null") as { readonly runtimeMode?: string })
        .runtimeMode,
  );

describe("F029 Room runtime mode ceiling backfill", () => {
  it.effect("backfills existing approval-required rooms and enforces host and folder guards", () =>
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

      yield* insertRoom(sql, {
        roomId: "room:archived",
        ceiling: "approval-required",
        archivedAt: "2026-01-02T00:00:00.000Z",
      });
      yield* insertMember(sql, {
        roomId: "room:archived",
        instanceId: "rmi:archived-one",
        baselineJson: JSON.stringify({ runtimeModeLimit: "full-access" }),
      });

      yield* insertRoom(sql, {
        roomId: "room:legacy",
        ceiling: "approval-required",
        projectBinding: "legacy",
      });
      yield* insertMember(sql, {
        roomId: "room:legacy",
        instanceId: "rmi:legacy-one",
        baselineJson: JSON.stringify({ runtimeModeLimit: "full-access" }),
      });

      yield* insertRoom(sql, {
        roomId: "room:readonly-room",
        ceiling: "approval-required",
        folderAccess: "read-only",
      });
      yield* insertMember(sql, {
        roomId: "room:readonly-room",
        instanceId: "rmi:readonly-room-one",
        baselineJson: JSON.stringify({ runtimeModeLimit: "full-access" }),
      });

      yield* insertRoom(sql, { roomId: "room:readonly-member", ceiling: "approval-required" });
      yield* insertMember(sql, {
        roomId: "room:readonly-member",
        instanceId: "rmi:readonly-member-one",
        baselineJson: JSON.stringify({ runtimeModeLimit: "full-access" }),
        folderAccessJson: JSON.stringify({
          kind: "subset",
          folders: [{ projectId: boundProjectId("room:readonly-member"), access: "read-only" }],
        }),
      });

      yield* insertRoom(sql, { roomId: "room:mixed", ceiling: "approval-required" });
      yield* insertMember(sql, {
        roomId: "room:mixed",
        instanceId: "rmi:mixed-readonly",
        baselineJson: JSON.stringify({ runtimeModeLimit: "full-access" }),
        folderAccessJson: JSON.stringify({
          kind: "subset",
          folders: [{ projectId: boundProjectId("room:mixed"), access: "read-only" }],
        }),
      });
      yield* insertMember(sql, {
        roomId: "room:mixed",
        instanceId: "rmi:mixed-auto",
        baselineJson: JSON.stringify({ runtimeModeLimit: "auto" }),
      });

      yield* applyF029RoomRuntimeModeCeilingBackfill(sql);
      yield* applyF029RoomRuntimeModeCeilingBackfill(sql);

      assert.strictEqual(yield* ceilingOf(sql, "room:full"), "full-access");
      assert.strictEqual(yield* ceilingOf(sql, "room:auto"), "auto");
      assert.strictEqual(yield* ceilingOf(sql, "room:removed"), "approval-required");
      assert.strictEqual(yield* ceilingOf(sql, "room:corrupt"), "approval-required");
      assert.strictEqual(yield* ceilingOf(sql, "room:explicit"), "auto");
      assert.strictEqual(yield* ceilingOf(sql, "room:empty"), "approval-required");
      assert.strictEqual(yield* ceilingOf(sql, "room:archived"), "approval-required");
      assert.strictEqual(yield* ceilingOf(sql, "room:legacy"), "approval-required");
      assert.strictEqual(yield* ceilingOf(sql, "room:readonly-room"), "approval-required");
      assert.strictEqual(yield* ceilingOf(sql, "room:readonly-member"), "approval-required");
      assert.strictEqual(yield* ceilingOf(sql, "room:mixed"), "auto");
      assert.lengthOf(yield* sql`PRAGMA foreign_key_check`, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "upgrades only eligible mounted member threads and their projection/event payloads",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;
        yield* insertTemplate(sql);

        const roomId = "room:upgrade";
        const roProject = "proj:room:upgrade:readonly";
        yield* insertRoom(sql, { roomId, ceiling: "approval-required" });
        yield* sql`
        INSERT INTO room_folders (room_id, project_id, access, mounted_at, sort_order)
        VALUES (${roomId}, ${roProject}, 'read-only', ${now}, 1)
      `;

        yield* insertMember(sql, {
          roomId,
          instanceId: "rmi:main",
          baselineJson: JSON.stringify({ runtimeModeLimit: "full-access" }),
        });
        yield* insertThread(sql, {
          roomId,
          instanceId: "rmi:main",
          threadId: "thread:upgrade-mounted",
        });
        yield* insertThread(sql, {
          roomId,
          instanceId: "rmi:main",
          threadId: "thread:upgrade-readonly-folder",
          projectId: roProject,
        });

        yield* insertMember(sql, {
          roomId,
          instanceId: "rmi:scratch",
          baselineJson: JSON.stringify({ runtimeModeLimit: "full-access" }),
        });
        yield* insertThread(sql, {
          roomId,
          instanceId: "rmi:scratch",
          threadId: "thread:upgrade-scratch",
          bindingKind: "scratch",
        });

        yield* insertMember(sql, {
          roomId,
          instanceId: "rmi:manual",
          baselineJson: JSON.stringify({ runtimeModeLimit: "full-access" }),
        });
        yield* insertThread(sql, {
          roomId,
          instanceId: "rmi:manual",
          threadId: "thread:upgrade-manual",
          runtimeMode: "auto",
        });

        yield* insertMember(sql, {
          roomId,
          instanceId: "rmi:pending",
          baselineJson: JSON.stringify({ runtimeModeLimit: "full-access" }),
        });
        yield* insertThread(sql, {
          roomId,
          instanceId: "rmi:pending",
          threadId: "pending:upgrade-pending",
        });

        yield* insertMember(sql, {
          roomId,
          instanceId: "rmi:detached",
          baselineJson: JSON.stringify({ runtimeModeLimit: "full-access" }),
        });
        yield* insertThread(sql, {
          roomId,
          instanceId: "rmi:detached",
          threadId: "thread:upgrade-detached",
          bindingStatus: "detached",
        });

        yield* insertMember(sql, {
          roomId,
          instanceId: "rmi:removed",
          baselineJson: JSON.stringify({ runtimeModeLimit: "full-access" }),
          status: "removed",
        });
        yield* insertThread(sql, {
          roomId,
          instanceId: "rmi:removed",
          threadId: "thread:upgrade-removed-member",
        });

        yield* insertMember(sql, {
          roomId,
          instanceId: "rmi:readonly-member",
          baselineJson: JSON.stringify({ runtimeModeLimit: "full-access" }),
          folderAccessJson: JSON.stringify({
            kind: "subset",
            folders: [{ projectId: boundProjectId(roomId), access: "read-only" }],
          }),
        });
        yield* insertThread(sql, {
          roomId,
          instanceId: "rmi:readonly-member",
          threadId: "thread:upgrade-readonly-member",
        });

        yield* insertMember(sql, {
          roomId,
          instanceId: "rmi:deleted",
          baselineJson: JSON.stringify({ runtimeModeLimit: "full-access" }),
        });
        yield* insertThread(sql, {
          roomId,
          instanceId: "rmi:deleted",
          threadId: "thread:upgrade-deleted",
          deletedAt: "2026-01-02T00:00:00.000Z",
        });

        yield* insertRoom(sql, {
          roomId: "room:host-cap",
          ceiling: "approval-required",
          hostRuntimeMode: "approval-required",
        });
        yield* insertMember(sql, {
          roomId: "room:host-cap",
          instanceId: "rmi:host-cap",
          baselineJson: JSON.stringify({ runtimeModeLimit: "full-access" }),
        });
        yield* insertThread(sql, {
          roomId: "room:host-cap",
          instanceId: "rmi:host-cap",
          threadId: "thread:host-cap-mounted",
        });

        yield* insertRoom(sql, {
          roomId: "room:host-missing",
          ceiling: "approval-required",
          hostRuntimeMode: null,
        });
        yield* insertMember(sql, {
          roomId: "room:host-missing",
          instanceId: "rmi:host-missing",
          baselineJson: JSON.stringify({ runtimeModeLimit: "full-access" }),
        });
        yield* insertThread(sql, {
          roomId: "room:host-missing",
          instanceId: "rmi:host-missing",
          threadId: "thread:host-missing-mounted",
        });

        yield* insertRoom(sql, {
          roomId: "room:archived",
          ceiling: "approval-required",
          archivedAt: "2026-01-02T00:00:00.000Z",
        });
        yield* insertMember(sql, {
          roomId: "room:archived",
          instanceId: "rmi:archived",
          baselineJson: JSON.stringify({ runtimeModeLimit: "full-access" }),
        });
        yield* insertThread(sql, {
          roomId: "room:archived",
          instanceId: "rmi:archived",
          threadId: "thread:archived-mounted",
        });

        yield* insertRoom(sql, {
          roomId: "room:legacy",
          ceiling: "approval-required",
          projectBinding: "legacy",
        });
        yield* insertMember(sql, {
          roomId: "room:legacy",
          instanceId: "rmi:legacy",
          baselineJson: JSON.stringify({ runtimeModeLimit: "full-access" }),
        });
        yield* insertThread(sql, {
          roomId: "room:legacy",
          instanceId: "rmi:legacy",
          threadId: "thread:legacy-mounted",
        });

        yield* insertRoom(sql, {
          roomId: "room:readonly-room",
          ceiling: "approval-required",
          folderAccess: "read-only",
        });
        yield* insertMember(sql, {
          roomId: "room:readonly-room",
          instanceId: "rmi:readonly-room",
          baselineJson: JSON.stringify({ runtimeModeLimit: "full-access" }),
        });
        yield* insertThread(sql, {
          roomId: "room:readonly-room",
          instanceId: "rmi:readonly-room",
          threadId: "thread:readonly-room-mounted",
        });

        yield* applyF029RoomRuntimeModeCeilingBackfill(sql);
        yield* applyF029RoomRuntimeModeCeilingBackfill(sql);

        assert.strictEqual(yield* ceilingOf(sql, roomId), "full-access");
        assert.strictEqual(yield* threadModeOf(sql, "thread:upgrade-mounted"), "full-access");
        assert.strictEqual(yield* payloadModeOf(sql, "thread:upgrade-mounted"), "full-access");
        assert.strictEqual((yield* payloadOf(sql, "thread:upgrade-mounted")).title, "Keep title");
        assert.strictEqual(
          yield* threadModeOf(sql, "thread:upgrade-readonly-folder"),
          "approval-required",
        );
        assert.strictEqual(
          (yield* payloadOf(sql, "thread:upgrade-readonly-folder")).runtimeMode,
          "approval-required",
        );
        assert.strictEqual(yield* threadModeOf(sql, "thread:upgrade-scratch"), "approval-required");
        assert.strictEqual(yield* threadModeOf(sql, "thread:upgrade-manual"), "auto");
        assert.strictEqual((yield* payloadOf(sql, "thread:upgrade-manual")).runtimeMode, "auto");
        assert.strictEqual(
          yield* threadModeOf(sql, "pending:upgrade-pending"),
          "approval-required",
        );
        assert.strictEqual(
          yield* threadModeOf(sql, "thread:upgrade-detached"),
          "approval-required",
        );
        assert.strictEqual(
          yield* threadModeOf(sql, "thread:upgrade-removed-member"),
          "approval-required",
        );
        assert.strictEqual(
          yield* threadModeOf(sql, "thread:upgrade-readonly-member"),
          "approval-required",
        );
        assert.strictEqual(yield* threadModeOf(sql, "thread:upgrade-deleted"), "approval-required");

        assert.strictEqual(yield* ceilingOf(sql, "room:host-cap"), "full-access");
        assert.strictEqual(
          yield* threadModeOf(sql, "thread:host-cap-mounted"),
          "approval-required",
        );
        assert.strictEqual(yield* ceilingOf(sql, "room:host-missing"), "full-access");
        assert.strictEqual(
          yield* threadModeOf(sql, "thread:host-missing-mounted"),
          "approval-required",
        );
        assert.strictEqual(yield* ceilingOf(sql, "room:archived"), "approval-required");
        assert.strictEqual(
          yield* threadModeOf(sql, "thread:archived-mounted"),
          "approval-required",
        );
        assert.strictEqual(yield* ceilingOf(sql, "room:legacy"), "approval-required");
        assert.strictEqual(yield* threadModeOf(sql, "thread:legacy-mounted"), "approval-required");
        assert.strictEqual(yield* ceilingOf(sql, "room:readonly-room"), "approval-required");
        assert.strictEqual(
          yield* threadModeOf(sql, "thread:readonly-room-mounted"),
          "approval-required",
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades from F028, records the ledger row, and stays idempotent", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* insertTemplate(sql);
      yield* sql`DELETE FROM harness_sql_migrations WHERE migration_id >= 29`;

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

      const executed = yield* runHarnessMigrations();
      assert.include(
        executed.map(([, name]) => name),
        "H029_RoomRuntimeModeCeilingBackfill",
      );
      assert.strictEqual(yield* ceilingOf(sql, "room:override-wins"), "auto");
      assert.strictEqual(yield* ceilingOf(sql, "room:invalid-override"), "approval-required");
      const ledger = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM harness_sql_migrations
        WHERE name = 'H029_RoomRuntimeModeCeilingBackfill'
        LIMIT 1
      `;
      assert.strictEqual(ledger[0]?.migration_id, 29);
      assert.strictEqual(ledger[0]?.name, "H029_RoomRuntimeModeCeilingBackfill");
      assert.deepStrictEqual(yield* runHarnessMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("caps F029 upgrades by managed policy and updates every v2 thread event", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* insertTemplate(sql);
      const roomId = "room:org-cap";
      yield* insertRoom(sql, { roomId, ceiling: "approval-required" });
      yield* insertMember(sql, {
        roomId,
        instanceId: "rmi:org-member",
        baselineJson: JSON.stringify({ runtimeModeLimit: "full-access" }),
      });
      yield* insertMember(sql, {
        roomId,
        instanceId: "rmi:org-archived-member",
        baselineJson: JSON.stringify({ runtimeModeLimit: "full-access" }),
      });
      yield* insertThread(sql, {
        roomId,
        instanceId: "rmi:org-member",
        threadId: "thread:org-cap",
      });
      yield* insertThread(sql, {
        roomId,
        instanceId: "rmi:org-archived-member",
        threadId: "thread:org-archived-cap",
      });
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET archived_at = '2026-01-02T00:00:00.000Z'
        WHERE thread_id = 'thread:org-archived-cap'
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES
          ('event:org-mode', 'thread', 'thread:org-cap', 1, 'thread.runtime-mode-updated', ${now},
           'user', ${JSON.stringify({ id: "thread:org-cap", title: "Second", runtimeMode: "approval-required" })}, '{}', 2),
          ('event:org-meta', 'thread', 'thread:org-cap', 2, 'thread.metadata-updated', ${now},
           'user', ${JSON.stringify({ id: "thread:org-cap", title: "Meta", runtimeMode: "approval-required" })}, '{}', 2),
          ('event:org-auto', 'thread', 'thread:org-cap', 3, 'thread.runtime-mode-updated', ${now},
           'user', ${JSON.stringify({ id: "thread:org-cap", runtimeMode: "auto" })}, '{}', 2),
          ('event:org-v1', 'thread', 'thread:org-cap', 4, 'thread.created', ${now},
           'user', ${JSON.stringify({ id: "thread:org-cap", runtimeMode: "approval-required" })}, '{}', 1)
      `;
      yield* applyF029RoomRuntimeModeCeilingBackfill(sql, { managedMaxRuntimeMode: "auto" });
      assert.strictEqual(yield* ceilingOf(sql, roomId), "auto");
      assert.strictEqual(yield* threadModeOf(sql, "thread:org-cap"), "auto");
      assert.strictEqual(yield* threadModeOf(sql, "thread:org-archived-cap"), "approval-required");
      assert.strictEqual((yield* eventPayloadOf(sql, "event:thread:org-cap")).runtimeMode, "auto");
      assert.strictEqual((yield* eventPayloadOf(sql, "event:thread:org-cap")).title, "Keep title");
      assert.strictEqual((yield* eventPayloadOf(sql, "event:org-mode")).runtimeMode, "auto");
      assert.strictEqual((yield* eventPayloadOf(sql, "event:org-mode")).title, "Second");
      assert.strictEqual((yield* eventPayloadOf(sql, "event:org-meta")).runtimeMode, "auto");
      assert.strictEqual((yield* eventPayloadOf(sql, "event:org-meta")).title, "Meta");
      assert.strictEqual((yield* eventPayloadOf(sql, "event:org-auto")).runtimeMode, "auto");
      assert.strictEqual(
        (yield* eventPayloadOf(sql, "event:org-v1")).runtimeMode,
        "approval-required",
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
