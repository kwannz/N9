// 职责：F023 迁移登记/幂等/回执约束扩容、dispatch 表外键级联、输入与终态 retention prune 回归。
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import F023_RoomDispatch from "../persistence/ForkMigrations/F023_RoomDispatch.ts";
import { forkMigrationManifest } from "../persistence/ForkMigrations.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { pruneDispatchData } from "./DispatchStore.ts";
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

describe("F023 dispatch schema", () => {
  it.effect(
    "is registered, creates tables and indexes idempotently, and expands receipts preserving rows",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;
        assert.deepStrictEqual(
          forkMigrationManifest.find(([, name]) => name === "F023_RoomDispatch"),
          [23, "F023_RoomDispatch"],
        );
        yield* F023_RoomDispatch;
        yield* F023_RoomDispatch;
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

        // Rebuild the old two-domain receipt table and verify F023 preserves rows + widens CHECK.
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
        yield* F023_RoomDispatch;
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
    "cascades dispatch rows on room delete and prunes expired inputs, terminal attempts and tombstones",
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
        const pruned = yield* pruneDispatchData(sql, {
          nowIso: now,
          cutoffIso: cutoff,
          batch: 100,
        });
        assert.equal(pruned.inputs, 1);
        assert.equal(pruned.attempts, 2);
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
          'att-review-old', 'att-lost-old', 'att-cleanup-pending'
        )
        ORDER BY dispatch_id
      `;
        assert.deepEqual(
          kept.map((row) => row.dispatch_id),
          ["att-cleanup-pending", "att-lost-old", "att-review-old"],
        );
        const accepted = yield* sql`
        SELECT 1 FROM room_dispatch_attempts WHERE dispatch_id = 'att-accepted-live'
      `;
        assert.equal(accepted.length, 0);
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
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades an R1 F023 schema in place and backfills used dispatch ids", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* seedDispatchRoom({});
      const now = "2026-09-01T00:00:00.000Z";
      yield* sql`
        INSERT INTO room_dispatch_bindings (
          binding_id, room_id, owner, owner_instance_id, route_generation, run, plan,
          version, closed, state_json, created_at, updated_at
        ) VALUES ('b1', 'room-1', 'owner', NULL, 1, 'run-1', 1, 1, 0, '{}', ${now}, ${now})
      `;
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
          UNIQUE (binding_id, task_id, epoch)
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
        ) VALUES ('src', 'timeline', 'room:room-1', 'room-1', 1, 5, ${now})
      `;
      yield* F023_RoomDispatch;
      yield* F023_RoomDispatch;
      const columns = yield* sql<{ readonly name: string }>`
        PRAGMA table_info(room_dispatch_attempts)
      `;
      const names = new Set(columns.map((column) => column.name));
      assert.isTrue(names.has("thread_owned"));
      assert.isTrue(names.has("worktree_owned"));
      const cursorFks = yield* sql<{ readonly table: string }>`
        PRAGMA foreign_key_list(room_dispatch_stream_cursors)
      `;
      assert.isTrue(cursorFks.some((fk) => fk.table === "rooms"));
      const cursors = yield* sql<{ readonly next_sequence: number }>`
        SELECT next_sequence FROM room_dispatch_stream_cursors WHERE source = 'src'
      `;
      assert.equal(cursors[0]?.next_sequence, 5);
      const used = yield* sql<{ readonly dispatch_id: string }>`
        SELECT dispatch_id FROM room_dispatch_used_ids
      `;
      assert.deepEqual(
        used.map((row) => row.dispatch_id),
        ["att-r1"],
      );
      const fk = yield* sql`PRAGMA foreign_key_check`;
      assert.deepEqual([...fk], []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
