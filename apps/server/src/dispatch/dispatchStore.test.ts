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
});
