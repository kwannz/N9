// 职责：F023/F024 账本迁移/幂等升级/orphan cursor/used_ids 保留、dispatch 表外键级联、输入与终态 retention prune 回归。
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import {
  forkMigrationManifest,
  forkMigrations,
  runForkMigrations,
} from "../persistence/ForkMigrations.ts";
import { BUILD_MIGRATION_HEAD, runMigrations } from "../persistence/Migrations.ts";
import F025_RoomDispatchLiveNormalize from "../persistence/ForkMigrations/F025_RoomDispatchLiveNormalize.ts";
import { R3_DISPATCH_SCHEMA_STATEMENTS } from "./r3DispatchSchemaFixture.ts";
import {
  claimUsedDispatchId,
  loadAttemptRow,
  pruneDispatchData,
  setAttemptOwnership,
  usedDispatchIdExists,
} from "./DispatchStore.ts";
import { seedDispatchRoom } from "./testHarness.ts";

const EXPECTED_TABLES = [
  "room_dispatch_attempts",
  "room_dispatch_bindings",
  "room_dispatch_evidence",
  "room_dispatch_facts",
  "room_dispatch_inputs",
  "room_dispatch_receipts",
  "room_dispatch_stream_cursors",
  "room_dispatch_used_ids",
];

describe("F023/F024 dispatch schema", () => {
  it.effect(
    "registers F023 and F024, creates tables idempotently, and expands receipts preserving rows",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;
        assert.deepStrictEqual(
          forkMigrationManifest.find(([, name]) => name === "F023_RoomDispatch"),
          [23, "F023_RoomDispatch"],
        );
        assert.deepStrictEqual(
          forkMigrationManifest.find(([, name]) => name === "F024_RoomDispatchUpgrade"),
          [24, "F024_RoomDispatchUpgrade"],
        );
        assert.deepStrictEqual(
          forkMigrationManifest.find(([, name]) => name === "F025_RoomDispatchLiveNormalize"),
          [25, "F025_RoomDispatchLiveNormalize"],
        );
        const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'room_dispatch_%'
        ORDER BY name
      `;
        assert.deepEqual(
          tables.map((row) => row.name),
          EXPECTED_TABLES,
        );
        const indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_room_dispatch_%'
      `;
        assert.isTrue(indexes.length >= 8);

        // Rebuild the old two-domain receipt table and re-run the fork ledger from F022.
        yield* sql`DROP TABLE room_command_receipts`;
        yield* sql`
        CREATE TABLE room_command_receipts (
          command_id TEXT PRIMARY KEY,
          domain TEXT NOT NULL CHECK (domain IN ('bot_template', 'room')),
          scope_id TEXT NOT NULL,
          action TEXT NOT NULL,
          request_hash TEXT NOT NULL,
          result_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        )
      `;
        yield* sql`
        INSERT INTO room_command_receipts (
          command_id, domain, scope_id, action, request_hash, result_json, created_at
        ) VALUES ('legacy-cmd', 'room', 'room-1', 'rooms.create', 'hash', '{}', '2026-01-01T00:00:00.000Z')
      `;
        yield* sql`DELETE FROM fork_sql_migrations WHERE migration_id >= 23`;
        yield* runForkMigrations();
        const rows = yield* sql<{ readonly command_id: string; readonly domain: string }>`
        SELECT command_id, domain FROM room_command_receipts
      `;
        assert.deepEqual(
          rows.map((row) => [row.command_id, row.domain]),
          [["legacy-cmd", "room"]],
        );
        yield* sql`
        INSERT INTO room_command_receipts (
          command_id, domain, scope_id, action, request_hash, result_json, created_at
        ) VALUES ('dispatch-cmd', 'dispatch', 'room-1', 'dispatch.bind', 'hash', '{}', '2026-01-01T00:00:00.000Z')
      `;
        const bad = yield* Effect.exit(
          sql`
          INSERT INTO room_command_receipts (
            command_id, domain, scope_id, action, request_hash, result_json, created_at
          ) VALUES ('bad-cmd', 'other', 'room-1', 'x', 'h', '{}', '2026-01-01T00:00:00.000Z')
        `,
        );
        assert.isTrue(Exit.isFailure(bad));
        const fk = yield* sql`PRAGMA foreign_key_check`;
        assert.deepEqual([...fk], []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "cascades dispatch rows on room delete, keeps used_ids, and prunes terminal live=0 attempts",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA foreign_keys = ON`;
        yield* seedDispatchRoom({});
        const now = "2026-09-01T00:00:00.000Z";
        const cutoff = "2026-08-25T00:00:00.000Z";
        const old = "2026-08-01T00:00:00.000Z";
        yield* sql`
        INSERT INTO room_dispatch_bindings (
          binding_id, room_id, owner, owner_instance_id, route_generation, run, plan,
          version, closed, state_json, created_at, updated_at
        ) VALUES ('b1', 'room-1', 'owner', NULL, 1, 'run-1', 1, 1, 0, '{}', ${old}, ${old})
      `;
        yield* sql`
        INSERT INTO room_dispatch_attempts (
          dispatch_id, binding_id, room_id, instance_id, task_id, epoch, phase, live,
          lease_owner, lease_epoch, route_generation, route_json, project_id, thread_id,
          placement_status, cleanup_state, created_at, updated_at
        ) VALUES
          ('att-old', 'b1', 'room-1', NULL, 'A', 1, 'failed', 0, NULL, 0, 1, '{}', 'proj-1', NULL, 'placed', 'none', ${old}, ${old}),
          ('att-accepted-live', 'b1', 'room-1', NULL, 'B', 1, 'accepted', 1, NULL, 0, 1, '{}', 'proj-1', NULL, 'placed', 'done', ${old}, ${old}),
          ('att-review-old', 'b1', 'room-1', NULL, 'C', 1, 'review_pending', 1, NULL, 0, 1, '{}', 'proj-1', NULL, 'placed', 'none', ${old}, ${old}),
          ('att-lost-old', 'b1', 'room-1', NULL, 'D', 1, 'lost', 1, NULL, 0, 1, '{}', 'proj-1', NULL, 'placed', 'none', ${old}, ${old}),
          ('att-cleanup-pending', 'b1', 'room-1', NULL, 'E', 1, 'failed', 1, NULL, 0, 1, '{}', 'proj-1', NULL, 'placed', 'pending', ${old}, ${old}),
          ('att-live', 'b1', 'room-1', NULL, 'A', 2, 'running', 1, 'boot', 0, 1, '{}', 'proj-1', NULL, 'placed', 'none', ${now}, ${now})
      `;
        yield* sql`
        INSERT INTO room_dispatch_inputs (
          grant_id, fingerprint, room_id, binding_id, scope, version, run, plan, task_id,
          epoch, reader, pointer, digest, required, bytes, expires_at, content, created_at
        ) VALUES
          ('g-old', 'f1', 'room-1', 'b1', 'scope', 1, 'run-1', 1, 'A', 1, 'r',
           'ctx://input_old', ${"a".repeat(64)}, 1, 3, ${old}, 'old', ${old}),
          ('g-expired-recent', 'f2', 'room-1', 'b1', 'scope', 1, 'run-1', 1, 'A', 1, 'r',
           'ctx://input_recent', ${"a".repeat(64)}, 1, 3, '2026-08-31T23:59:00.000Z', 'new', ${now})
      `;
        yield* sql`
        INSERT INTO room_dispatch_receipts (
          source, event, sequence, target, destination, room_id, route_generation,
          binding_id, dispatch_id, task_id, status, visible, summary, denial_code,
          seal, record_json, created_at
        ) VALUES
          ('src', 'old-tomb', 1, 'timeline', 'room:room-1', 'room-1', 1, 'b1', 'att-old', 'A',
           'tombstone', 0, NULL, 'gap_abandoned', 'seal', '{}', ${old})
      `;

        yield* sql`
        INSERT INTO room_dispatch_stream_cursors (
          source, target, destination, room_id, route_generation, next_sequence, updated_at
        ) VALUES ('src', 'timeline', 'room:room-1', 'room-1', 1, 2, ${old})
      `;
        yield* sql`
        INSERT INTO room_dispatch_used_ids (dispatch_id, room_id, binding_id, created_at)
        VALUES ('att-used-before-delete', 'room-1', 'b1', ${old})
      `;
        const pruned = yield* pruneDispatchData(sql, {
          nowIso: now,
          cutoffIso: cutoff,
          batch: 100,
        });
        assert.equal(pruned.inputs, 1);
        assert.equal(pruned.attempts, 1);
        assert.equal(pruned.tombstones, 1);
        const recent = yield* sql<{ readonly content: string | null }>`
        SELECT content FROM room_dispatch_inputs WHERE grant_id = 'g-expired-recent'
      `;
        assert.isNull(recent[0]!.content);
        const live = yield* sql<{ readonly dispatch_id: string }>`
        SELECT dispatch_id FROM room_dispatch_attempts WHERE dispatch_id = 'att-live'
      `;
        assert.equal(live.length, 1);
        const kept = yield* sql<{ readonly dispatch_id: string }>`
        SELECT dispatch_id FROM room_dispatch_attempts
        WHERE dispatch_id IN (
          'att-accepted-live', 'att-review-old', 'att-lost-old', 'att-cleanup-pending'
        )
        ORDER BY dispatch_id
      `;
        assert.deepEqual(
          kept.map((row) => row.dispatch_id),
          ["att-accepted-live", "att-cleanup-pending", "att-lost-old", "att-review-old"],
        );
        const accepted = yield* sql<{ readonly live: number; readonly thread_id: string | null }>`
        SELECT live, thread_id FROM room_dispatch_attempts WHERE dispatch_id = 'att-accepted-live'
      `;
        assert.equal(accepted.length, 1);
        assert.equal(accepted[0]?.live, 1);
        const oldInput = yield* sql`SELECT 1 FROM room_dispatch_inputs WHERE grant_id = 'g-old'`;
        assert.equal(oldInput.length, 0);
        const oldReceipt =
          yield* sql`SELECT 1 FROM room_dispatch_receipts WHERE event = 'old-tomb'`;
        assert.equal(oldReceipt.length, 0);

        yield* sql`DELETE FROM rooms WHERE room_id = 'room-1'`;
        const remainingBindings = yield* sql`SELECT 1 FROM room_dispatch_bindings`;
        const remainingAttempts = yield* sql`SELECT 1 FROM room_dispatch_attempts`;
        const remainingInputs = yield* sql`SELECT 1 FROM room_dispatch_inputs`;
        const remainingReceipts = yield* sql`SELECT 1 FROM room_dispatch_receipts`;
        const remainingCursors = yield* sql`SELECT 1 FROM room_dispatch_stream_cursors`;
        assert.equal(remainingBindings.length, 0);
        assert.equal(remainingAttempts.length, 0);
        assert.equal(remainingInputs.length, 0);
        assert.equal(remainingReceipts.length, 0);
        assert.equal(remainingCursors.length, 0);
        // Dispatch ids stay globally reserved after a room is deleted.
        const remainingUsedIds = yield* sql<{ readonly dispatch_id: string }>`
        SELECT dispatch_id FROM room_dispatch_used_ids
      `;
        assert.deepEqual(
          remainingUsedIds.map((row) => row.dispatch_id),
          ["att-used-before-delete"],
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "upgrades an R1 ledger schema through runForkMigrations, cleans orphan cursors, and backfills used ids",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;
        yield* seedDispatchRoom({});
        yield* sql`PRAGMA foreign_keys = ON`;
        const now = "2026-09-01T00:00:00.000Z";
        yield* sql`
        INSERT INTO room_dispatch_bindings (
          binding_id, room_id, owner, owner_instance_id, route_generation, run, plan,
          version, closed, state_json, created_at, updated_at
        ) VALUES ('b1', 'room-1', 'owner', NULL, 1, 'run-1', 1, 1, 0, '{}', ${now}, ${now})
      `;
        // R1 databases upgraded via ALTER TABLE have thread_owned/worktree_owned/cleanup_generation
        // appended after updated_at; fresh F023 tables place them mid-table. Column order differs,
        // but access is by name and the schema parity below checks column names/types/order per path.
        // Rewind the fork ledger to F023 (what an R1/R2/R3 database has recorded).
        yield* sql`DELETE FROM fork_sql_migrations WHERE migration_id >= 24`;
        yield* sql`DROP TABLE room_dispatch_attempts`;
        yield* sql`DROP TABLE room_dispatch_stream_cursors`;
        yield* sql`DROP TABLE room_dispatch_used_ids`;
        yield* sql`
        CREATE TABLE room_dispatch_attempts (
          dispatch_id TEXT PRIMARY KEY,
          binding_id TEXT NOT NULL,
          room_id TEXT NOT NULL,
          instance_id TEXT,
          task_id TEXT NOT NULL,
          epoch INTEGER NOT NULL CHECK (epoch >= 1),
          phase TEXT NOT NULL CHECK (phase IN (
            'placing','running','rest','lost','completed_unreported','failed',
            'review_pending','accepted','cancel_requested','stop_unknown','canceled'
          )),
          live INTEGER NOT NULL DEFAULT 1 CHECK (live IN (0,1)),
          lease_owner TEXT,
          lease_epoch INTEGER NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
          lease_expires_at TEXT,
          route_generation INTEGER NOT NULL DEFAULT 0 CHECK (route_generation >= 0),
          route_json TEXT NOT NULL,
          project_id TEXT,
          thread_id TEXT,
          run_id TEXT,
          provider_session_id TEXT,
          provider_turn_id TEXT,
          worktree_path TEXT,
          placement_status TEXT NOT NULL DEFAULT 'pending'
            CHECK (placement_status IN ('pending','placed','failed')),
          death_evidence_json TEXT,
          cleanup_state TEXT NOT NULL DEFAULT 'none'
            CHECK (cleanup_state IN ('none','pending','done','failed')),
          error_code TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (binding_id, task_id, epoch),
          FOREIGN KEY (binding_id) REFERENCES room_dispatch_bindings(binding_id) ON DELETE CASCADE,
          FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
        )
      `;
        yield* sql`
        INSERT INTO room_dispatch_attempts (
          dispatch_id, binding_id, room_id, instance_id, task_id, epoch, phase, live,
          lease_owner, lease_epoch, route_generation, route_json, project_id, thread_id,
          placement_status, cleanup_state, created_at, updated_at
        ) VALUES (
          'att-r1', 'b1', 'room-1', NULL, 'A', 1, 'failed', 0,
          NULL, 0, 1, '{}', 'proj-1', NULL, 'placed', 'none', ${now}, ${now}
        )
      `;
        yield* sql`
        CREATE TABLE room_dispatch_stream_cursors (
          source TEXT NOT NULL,
          target TEXT NOT NULL CHECK (target IN ('timeline','hub')),
          destination TEXT NOT NULL,
          room_id TEXT NOT NULL,
          route_generation INTEGER NOT NULL CHECK (route_generation >= 0),
          next_sequence INTEGER NOT NULL DEFAULT 1 CHECK (next_sequence >= 1),
          updated_at TEXT NOT NULL,
          PRIMARY KEY (source, target, destination, room_id, route_generation)
        )
      `;
        yield* sql`
        INSERT INTO room_dispatch_stream_cursors (
          source, target, destination, room_id, route_generation, next_sequence, updated_at
        ) VALUES
          ('src', 'timeline', 'room:room-1', 'room-1', 1, 5, ${now}),
          ('orphan', 'timeline', 'room:gone-room', 'gone-room', 1, 9, ${now})
      `;
        const executed = yield* runForkMigrations();
        assert.deepEqual(
          executed.map(([, name]) => name),
          [
            "F024_RoomDispatchUpgrade",
            "F025_RoomDispatchLiveNormalize",
            "F026_BotLifecycle",
            "F027_ActiveShellIndexCovering",
            "F028_RoomProjectBinding",
            "F029_RoomRuntimeModeCeilingBackfill",
            "F030_MemberModelSyncAndWakeProgress",
            "F031_RoomPendingModeRaise",
            "F032_BotBerserkClaudeInstances",
          ],
        );
        const columns = yield* sql<{ readonly name: string }>`
        PRAGMA table_info(room_dispatch_attempts)
      `;
        const names = new Set(columns.map((column) => column.name));
        assert.isTrue(names.has("thread_owned"));
        assert.isTrue(names.has("worktree_owned"));
        assert.isTrue(names.has("cleanup_generation"));
        const cursorFks = yield* sql<{ readonly table: string }>`
        PRAGMA foreign_key_list(room_dispatch_stream_cursors)
      `;
        assert.isTrue(cursorFks.some((fk) => fk.table === "rooms"));
        const cursors = yield* sql<{ readonly source: string; readonly next_sequence: number }>`
        SELECT source, next_sequence FROM room_dispatch_stream_cursors ORDER BY source
      `;
        assert.deepEqual(
          cursors.map((row) => [row.source, row.next_sequence]),
          [["src", 5]],
        );
        const usedFks = yield* sql<{ readonly table: string }>`
        PRAGMA foreign_key_list(room_dispatch_used_ids)
      `;
        assert.deepEqual([...usedFks], []);
        const used = yield* sql<{ readonly dispatch_id: string }>`
        SELECT dispatch_id FROM room_dispatch_used_ids ORDER BY dispatch_id
      `;
        assert.deepEqual(
          used.map((row) => row.dispatch_id),
          ["att-r1"],
        );
        // The upgraded schema supports launch/place SQL operations directly.
        assert.equal(
          (yield* claimUsedDispatchId(sql, {
            dispatchId: "att-live-upgrade",
            roomId: "room-1",
            bindingId: "b1",
            nowIso: now,
          })).length,
          1,
        );
        assert.isTrue(yield* usedDispatchIdExists(sql, "att-live-upgrade"));
        assert.equal(
          (yield* setAttemptOwnership(sql, {
            dispatchId: "att-r1",
            epoch: 1,
            threadId: "dispatch-thread:att-r1",
            worktreePath: "/tmp/wt-att-r1",
            nowIso: now,
          })).length,
          1,
        );
        const upgraded = yield* loadAttemptRow(sql, "att-r1");
        assert.equal(upgraded?.thread_owned, 1);
        assert.equal(upgraded?.worktree_owned, 1);
        assert.equal(upgraded?.worktree_path, "/tmp/wt-att-r1");
        const fk = yield* sql`PRAGMA foreign_key_check`;
        assert.deepEqual([...fk], []);
        // Re-running F024/F025 on an already partially upgraded DB stays idempotent.
        yield* sql`DELETE FROM fork_sql_migrations WHERE migration_id >= 24`;
        yield* runForkMigrations();
        const after = yield* loadAttemptRow(sql, "att-r1");
        assert.equal(after?.thread_owned, 1);
        assert.isTrue(yield* usedDispatchIdExists(sql, "att-r1"));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rebuilds an R3 used_ids table without room cascade and keeps rows", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* seedDispatchRoom({});
      yield* sql`PRAGMA foreign_keys = ON`;
      yield* sql`DROP TABLE room_dispatch_used_ids`;
      yield* sql`
        CREATE TABLE room_dispatch_used_ids (
          dispatch_id TEXT PRIMARY KEY,
          room_id TEXT NOT NULL,
          binding_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
        )
      `;
      const now = "2026-09-01T00:00:00.000Z";
      yield* sql`
        INSERT INTO room_dispatch_used_ids (dispatch_id, room_id, binding_id, created_at)
        VALUES ('att-r3', 'room-1', 'b1', ${now})
      `;
      yield* sql`DELETE FROM fork_sql_migrations WHERE migration_id >= 24`;
      yield* runForkMigrations();
      const rows = yield* sql<{ readonly dispatch_id: string }>`
        SELECT dispatch_id FROM room_dispatch_used_ids ORDER BY dispatch_id
      `;
      assert.deepEqual(
        rows.map((row) => row.dispatch_id),
        ["att-r3"],
      );
      const fks = yield* sql<{ readonly table: string }>`
        PRAGMA foreign_key_list(room_dispatch_used_ids)
      `;
      assert.deepEqual([...fks], []);
      yield* sql`DELETE FROM rooms WHERE room_id = 'room-1'`;
      const after = yield* sql`SELECT 1 FROM room_dispatch_used_ids`;
      assert.equal(after.length, 1);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "upgrades the literal R3 DDL fixture through production runMigrations with schema parity and row normalization",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;
        const capture = Effect.gen(function* () {
          const attempts = yield* sql<{
            readonly name: string;
            readonly type: string;
            readonly notnull: number;
            readonly dflt_value: string | null;
            readonly pk: number;
          }>`PRAGMA table_info(room_dispatch_attempts)`;
          const used = yield* sql<{
            readonly name: string;
            readonly type: string;
            readonly notnull: number;
            readonly dflt_value: string | null;
            readonly pk: number;
          }>`PRAGMA table_info(room_dispatch_used_ids)`;
          const cursors = yield* sql<{
            readonly name: string;
            readonly type: string;
            readonly notnull: number;
            readonly dflt_value: string | null;
            readonly pk: number;
          }>`PRAGMA table_info(room_dispatch_stream_cursors)`;
          const fks = yield* sql<{
            readonly table: string;
            readonly from: string;
            readonly to: string | null;
          }>`
          SELECT "table", "from", "to" FROM pragma_foreign_key_list('room_dispatch_attempts')
          UNION ALL
          SELECT "table", "from", "to" FROM pragma_foreign_key_list('room_dispatch_used_ids')
          UNION ALL
          SELECT "table", "from", "to" FROM pragma_foreign_key_list('room_dispatch_stream_cursors')
          ORDER BY "table", "from"
        `;
          const indexes = yield* sql<{ readonly name: string; readonly sql: string | null }>`
          SELECT name, sql FROM sqlite_master
          WHERE type = 'index' AND name LIKE 'idx_room_dispatch_%'
          ORDER BY name
        `;
          const columns = (rows: typeof attempts) =>
            rows.map((row) => [row.name, row.type, row.notnull, row.dflt_value, row.pk]);
          return {
            attempts: columns(attempts),
            used: columns(used),
            cursors: columns(cursors),
            fks: fks.map((row) => [row.table, row.from, row.to]),
            indexes: indexes.map((row) => [
              row.name,
              row.sql?.replace(/\s+/gu, " ").trim() ?? null,
            ]),
          };
        });
        const fresh = yield* capture;

        for (const table of [
          "room_dispatch_used_ids",
          "room_dispatch_stream_cursors",
          "room_dispatch_receipts",
          "room_dispatch_facts",
          "room_dispatch_inputs",
          "room_dispatch_evidence",
          "room_dispatch_attempts",
          "room_dispatch_bindings",
        ]) {
          yield* sql`DROP TABLE IF EXISTS ${sql(table)}`;
        }
        for (const statement of R3_DISPATCH_SCHEMA_STATEMENTS) {
          yield* sql.unsafe(statement);
        }
        yield* seedDispatchRoom({});
        yield* sql`PRAGMA foreign_keys = ON`;
        const now = "2026-09-01T00:00:00.000Z";
        yield* sql`
          INSERT INTO room_dispatch_bindings (
            binding_id, room_id, owner, owner_instance_id, route_generation, run, plan,
            version, closed, state_json, created_at, updated_at
          ) VALUES ('b1', 'room-1', 'owner', NULL, 1, 'run-1', 1, 1, 0, '{}', ${now}, ${now})
        `;
        yield* sql`
          INSERT INTO room_dispatch_attempts (
            dispatch_id, binding_id, room_id, instance_id, task_id, epoch, phase, live,
            lease_owner, lease_epoch, route_generation, route_json, project_id, thread_id,
            placement_status, cleanup_state, created_at, updated_at
          ) VALUES
            ('att-accepted-live', 'b1', 'room-1', NULL, 'A', 1, 'accepted', 1, NULL, 0, 1,
             'null', 'proj-1', NULL, 'placed', 'done', ${now}, ${now}),
            ('att-accepted-live-none', 'b1', 'room-1', NULL, 'B', 1, 'accepted', 1, NULL, 0,
             1, 'null', 'proj-1', NULL, 'placed', 'none', ${now}, ${now}),
            ('att-failed-done', 'b1', 'room-1', NULL, 'C', 1, 'failed', 1, NULL, 0, 1,
             'null', 'proj-1', NULL, 'placed', 'done', ${now}, ${now}),
            ('att-canceled-done', 'b1', 'room-1', NULL, 'D', 1, 'canceled', 1, NULL, 0, 1,
             'null', 'proj-1', NULL, 'placed', 'done', ${now}, ${now}),
            ('att-completed-done', 'b1', 'room-1', NULL, 'E', 1, 'completed_unreported', 1,
             NULL, 0, 1, 'null', 'proj-1', NULL, 'placed', 'done', ${now}, ${now}),
            ('att-running-live', 'b1', 'room-1', NULL, 'F', 1, 'running', 1, NULL, 0, 1,
             'null', 'proj-1', NULL, 'placed', 'none', ${now}, ${now}),
            ('att-failed-terminal', 'b1', 'room-1', NULL, 'G', 1, 'failed', 0, NULL, 0, 1,
             'null', 'proj-1', NULL, 'placed', 'done', ${now}, ${now})
        `;
        yield* sql`DELETE FROM fork_sql_migrations WHERE migration_id >= 24`;
        yield* runMigrations();

        const forkLedger = yield* sql<{ readonly migration_id: number }>`
          SELECT migration_id FROM fork_sql_migrations WHERE migration_id >= 24 ORDER BY migration_id
        `;
        assert.deepEqual(
          forkLedger.map((row) => Number(row.migration_id)),
          [24, 25, 26, 27, 28, 29, 30, 31, 32],
        );
        assert.deepEqual(yield* capture, fresh);
        const rows = yield* sql<{ readonly dispatch_id: string; readonly live: number }>`
          SELECT dispatch_id, live FROM room_dispatch_attempts ORDER BY dispatch_id
        `;
        assert.deepEqual(
          rows.map((row) => [row.dispatch_id, Number(row.live)]),
          [
            ["att-accepted-live", 1],
            ["att-accepted-live-none", 1],
            ["att-canceled-done", 0],
            ["att-completed-done", 0],
            ["att-failed-done", 0],
            ["att-failed-terminal", 0],
            ["att-running-live", 1],
          ],
        );
        const usedRows = yield* sql<{ readonly dispatch_id: string }>`
          SELECT dispatch_id FROM room_dispatch_used_ids ORDER BY dispatch_id
        `;
        assert.include(
          usedRows.map((row) => row.dispatch_id),
          "att-failed-done",
        );
        const fk = yield* sql`PRAGMA foreign_key_check`;
        assert.deepEqual([...fk], []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "F025 normalizes resurrected terminal attempts for a ledger at F024 via production migrations",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD - 1 });
        const entriesBeforeF025 = forkMigrations.filter(
          ([name]) =>
            name !== "F025_RoomDispatchLiveNormalize" &&
            name !== "F026_BotLifecycle" &&
            name !== "F027_ActiveShellIndexCovering" &&
            name !== "F028_RoomProjectBinding" &&
            name !== "F029_RoomRuntimeModeCeilingBackfill" &&
            name !== "F030_MemberModelSyncAndWakeProgress" &&
            name !== "F031_RoomPendingModeRaise" &&
            name !== "F032_BotBerserkClaudeInstances",
        );
        assert.deepEqual(
          entriesBeforeF025.map(([name]) => name),
          [
            "F001_ForkLedgerBaseline",
            "F002_LocalIssues",
            "F003_Rooms",
            "F004_RoomContext",
            "F005_DynamicWorkflows",
            "F006_RoomSummaryPins",
            "F007_SummaryOpenAsks",
            "F008_RoomTimelineIndex",
            "F009_OrchHotPathIndexes",
            "F010_RoomTimelineSourceMessageId",
            "F011_RoomFoldersAdminBots",
            "F012_RoomArchive",
            "F013_ScheduledTaskRoomTarget",
            "F014_RoomMemberHeartbeat",
            "F015_RoomPosts",
            "F016_BotTemplates",
            "F017_RoomMemberInstancesAndZeroFolder",
            "F018_RoomRoundsWave1",
            "F019_ContextHub",
            "F020_ContextHubSkillExpiry",
            "F021_ContextHubSkillSources",
            "F022_DropLegacyTables",
            "F023_RoomDispatch",
            "F024_RoomDispatchUpgrade",
          ],
        );
        yield* runForkMigrations(entriesBeforeF025);
        const ledgerBefore = yield* sql<{ readonly migration_id: number; readonly name: string }>`
          SELECT migration_id, name FROM fork_sql_migrations
          WHERE migration_id >= 24
          ORDER BY migration_id
        `;
        assert.deepEqual(
          ledgerBefore.map((row) => [Number(row.migration_id), row.name]),
          [[24, "F024_RoomDispatchUpgrade"]],
        );
        yield* seedDispatchRoom({});
        const now = "2026-09-01T00:00:00.000Z";
        yield* sql`
          INSERT INTO room_dispatch_bindings (
            binding_id, room_id, owner, owner_instance_id, route_generation, run, plan,
            version, closed, state_json, created_at, updated_at
          ) VALUES ('b1', 'room-1', 'owner', NULL, 1, 'run-1', 1, 1, 0, '{}', ${now}, ${now})
        `;
        yield* sql`
          INSERT INTO room_dispatch_attempts (
            dispatch_id, binding_id, room_id, instance_id, task_id, epoch, phase, live,
            lease_owner, lease_epoch, route_generation, route_json, project_id, thread_id,
            placement_status, cleanup_state, created_at, updated_at
          ) VALUES
            ('att-failed-done', 'b1', 'room-1', NULL, 'A', 1, 'failed', 1, NULL, 0, 1,
             'null', 'proj-1', NULL, 'placed', 'done', ${now}, ${now}),
            ('att-canceled-done', 'b1', 'room-1', NULL, 'B', 1, 'canceled', 1, NULL, 0, 1,
             'null', 'proj-1', NULL, 'placed', 'done', ${now}, ${now}),
            ('att-completed-done', 'b1', 'room-1', NULL, 'C', 1, 'completed_unreported', 1,
             NULL, 0, 1, 'null', 'proj-1', NULL, 'placed', 'done', ${now}, ${now}),
            ('att-accepted-live', 'b1', 'room-1', NULL, 'D', 1, 'accepted', 1, NULL, 0, 1,
             'null', 'proj-1', NULL, 'placed', 'done', ${now}, ${now}),
            ('att-running-live', 'b1', 'room-1', NULL, 'E', 1, 'running', 1, NULL, 0, 1,
             'null', 'proj-1', NULL, 'placed', 'done', ${now}, ${now}),
            ('att-failed-pending', 'b1', 'room-1', NULL, 'F', 1, 'failed', 1, NULL, 0, 1,
             'null', 'proj-1', NULL, 'placed', 'pending', ${now}, ${now})
        `;
        const expected: ReadonlyArray<readonly [string, number]> = [
          ["att-accepted-live", 1],
          ["att-canceled-done", 0],
          ["att-completed-done", 0],
          ["att-failed-done", 0],
          ["att-failed-pending", 1],
          ["att-running-live", 1],
        ];
        const readLives = Effect.gen(function* () {
          const rows = yield* sql<{ readonly dispatch_id: string; readonly live: number }>`
            SELECT dispatch_id, live FROM room_dispatch_attempts ORDER BY dispatch_id
          `;
          return rows.map((row) => [row.dispatch_id, Number(row.live)] as const);
        });
        yield* runMigrations();
        assert.deepEqual(yield* readLives, expected);
        const ledgerAfter = yield* sql<{ readonly migration_id: number }>`
          SELECT migration_id FROM fork_sql_migrations WHERE migration_id >= 24 ORDER BY migration_id
        `;
        assert.deepEqual(
          ledgerAfter.map((row) => Number(row.migration_id)),
          [24, 25, 26, 27, 28, 29, 30, 31, 32],
        );
        const normalized = yield* readLives;
        yield* F025_RoomDispatchLiveNormalize;
        yield* F025_RoomDispatchLiveNormalize;
        assert.deepEqual(yield* readLives, normalized);
        assert.deepEqual(yield* runMigrations(), []);
        assert.deepEqual(yield* runForkMigrations(), []);
        assert.deepEqual(yield* readLives, normalized);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
