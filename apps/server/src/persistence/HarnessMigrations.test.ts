// 职责：覆盖双账本分离（fork_sql_migrations + harness_sql_migrations）全部升级路径（S1 新库、S2 老 fork 库 F028/F032 原子切分、S3 上游 0.6.0 F015、S4 上游 0.7.0 F020）以及降级/空洞/改名拦截。
// 边界：在内存 SQLite 上直接驱动真实 Migrations / ForkMigrations / HarnessMigrations 链路，不启动 HTTP/WS 服务。
// 不变量：老库切分必须严格白名单校验、在单事务内完成且幂等；异常历史必须 fail closed 且不改写原账本。
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import {
  FORK_MIGRATIONS_TABLE,
  checkForkMigrations,
  forkMigrationManifest,
  forkMigrations,
  hasPendingForkMigrations,
  runForkMigrations,
} from "./ForkMigrations.ts";
import {
  HARNESS_MIGRATIONS_TABLE,
  checkHarnessMigrations,
  harnessMigrationManifest,
  harnessMigrations,
  hasPendingHarnessMigrations,
  legacyHarnessForkManifest,
  migrateLegacyHarnessLedger,
  runHarnessMigrations,
} from "./HarnessMigrations.ts";
import { BUILD_MIGRATION_HEAD, hasPendingMigrations, runMigrations } from "./Migrations.ts";

const readLedger = (table: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
      SELECT migration_id, name FROM ${sql(table)} ORDER BY migration_id
    `;
    return rows.map((row) => [Number(row.migration_id), row.name] as const);
  });

const assertAllUpgradedTablesExist = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = new Set(
    (yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table'
    `).map((row) => row.name),
  );
  // Upstream F016..F020 tables
  assert.isTrue(tables.has("scheduled_task_pending_outcomes"));
  assert.isTrue(tables.has("trigger_address_changes"));
  assert.isTrue(tables.has("folder_trust"));
  // Harness H016..H032 tables
  assert.isTrue(tables.has("bot_templates"));
  assert.isTrue(tables.has("room_member_instances"));
  assert.isTrue(tables.has("room_rounds"));
  assert.isTrue(tables.has("context_hub_entries"));
  assert.isTrue(tables.has("room_dispatch_attempts"));
  assert.isTrue(tables.has("bots"));
  assert.isTrue(tables.has("room_member_pending_model_sync"));
  assert.isTrue(tables.has("room_member_pending_mode_raise"));
  // Harness H033 task ledger and Needs-you decision tables
  assert.isTrue(tables.has("room_events"));
  assert.isTrue(tables.has("room_tasks"));
  assert.isTrue(tables.has("room_decisions"));

  const indexes = new Set(
    (yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'index'
    `).map((row) => row.name),
  );
  assert.isTrue(indexes.has("idx_room_events_room_idempotency"));
  assert.isTrue(indexes.has("idx_room_events_room_task"));
  assert.isTrue(indexes.has("idx_room_tasks_room_status_updated"));
  assert.isTrue(indexes.has("idx_room_tasks_room_owner"));
  assert.isTrue(indexes.has("idx_room_decisions_room_status_updated"));
  assert.isTrue(indexes.has("idx_room_decisions_room_task"));

  const taskCols = new Set(
    (yield* sql<{ readonly name: string }>`
      SELECT name FROM pragma_table_info('scheduled_tasks')
    `).map((row) => row.name),
  );
  assert.isTrue(taskCols.has("link_origin_json"));
  assert.isTrue(taskCols.has("failure_streak"));
  assert.isTrue(taskCols.has("auto_pause_json"));

  const workflowCols = new Set(
    (yield* sql<{ readonly name: string }>`
      SELECT name FROM pragma_table_info('workflow_runs')
    `).map((row) => row.name),
  );
  assert.isTrue(workflowCols.has("link_origin_json"));
  assert.deepStrictEqual(yield* sql`PRAGMA foreign_key_check`, []);
});

describe("dual-ledger harness migrations", () => {
  it.effect("S1: fresh database creates both upstream fork ledger and harness ledger", () =>
    Effect.gen(function* () {
      assert.isTrue(yield* hasPendingMigrations());
      yield* runMigrations();
      assert.isFalse(yield* hasPendingMigrations());
      assert.isFalse(yield* hasPendingForkMigrations());
      assert.isFalse(yield* hasPendingHarnessMigrations());
      assert.deepStrictEqual(yield* readLedger(FORK_MIGRATIONS_TABLE), forkMigrationManifest);
      assert.deepStrictEqual(yield* readLedger(HARNESS_MIGRATIONS_TABLE), harnessMigrationManifest);
      yield* assertAllUpgradedTablesExist;
      assert.strictEqual(yield* migrateLegacyHarnessLedger(), false);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "S2a: legacy N9-Harness database at F028 atomically splits into H016..H028, runs upstream F016..F020, and runs H029..H032",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // Build a real legacy DB at main HEAD + F001..F015 + H016..H028 recorded as F016..F028 in fork_sql_migrations.
        yield* runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD - 1 });
        yield* runForkMigrations(forkMigrations.slice(0, 15));
        const harnessUpTo28 = harnessMigrations.filter(([name]) => Number(name.slice(1, 4)) <= 28);
        yield* runHarnessMigrations(harnessUpTo28);

        // Move H016..H028 back into fork_sql_migrations as F016..F028 and drop harness_sql_migrations to replicate pre-split state.
        for (const [id, legacyName] of legacyHarnessForkManifest.filter(([id]) => id <= 28)) {
          yield* sql`
            INSERT INTO fork_sql_migrations (migration_id, created_at, name)
            VALUES (${id}, '2026-04-01 12:00:00', ${legacyName})
          `;
        }
        yield* sql`DROP TABLE ${sql(HARNESS_MIGRATIONS_TABLE)}`;

        // Pre-migration checks must accept the valid legacy DB and report pending work on both ledgers.
        yield* checkForkMigrations();
        yield* checkHarnessMigrations();
        assert.isTrue(yield* hasPendingForkMigrations());
        assert.isTrue(yield* hasPendingHarnessMigrations());
        assert.isTrue(yield* hasPendingMigrations());

        yield* runMigrations();

        assert.isFalse(yield* hasPendingMigrations());
        assert.isFalse(yield* hasPendingForkMigrations());
        assert.isFalse(yield* hasPendingHarnessMigrations());
        assert.deepStrictEqual(yield* readLedger(FORK_MIGRATIONS_TABLE), forkMigrationManifest);
        assert.deepStrictEqual(
          yield* readLedger(HARNESS_MIGRATIONS_TABLE),
          harnessMigrationManifest,
        );
        // Preserved created_at on migrated H016..H028 rows.
        const h16 = yield* sql<{ readonly created_at: string }>`
          SELECT created_at FROM harness_sql_migrations WHERE migration_id = 16
        `;
        assert.strictEqual(h16[0]?.created_at, "2026-04-01 12:00:00");
        yield* assertAllUpgradedTablesExist;

        // Idempotent second run.
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.strictEqual(yield* migrateLegacyHarnessLedger(), false);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "S2b: legacy N9-Harness database at F032 splits into H016..H032 and only runs upstream F016..F020",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD - 1 });
        yield* runForkMigrations(forkMigrations.slice(0, 15));
        yield* runHarnessMigrations(harnessMigrations);

        for (const [id, legacyName] of legacyHarnessForkManifest) {
          yield* sql`
            INSERT INTO fork_sql_migrations (migration_id, name)
            VALUES (${id}, ${legacyName})
          `;
        }
        yield* sql`DROP TABLE ${sql(HARNESS_MIGRATIONS_TABLE)}`;

        assert.isTrue(yield* hasPendingForkMigrations());
        assert.isTrue(yield* hasPendingHarnessMigrations());
        yield* runMigrations();

        assert.deepStrictEqual(yield* readLedger(FORK_MIGRATIONS_TABLE), forkMigrationManifest);
        assert.deepStrictEqual(
          yield* readLedger(HARNESS_MIGRATIONS_TABLE),
          harnessMigrationManifest,
        );
        yield* assertAllUpgradedTablesExist;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "S3: upstream 0.6.0 database (F015) runs upstream F016..F020 and harness H016..H032 cleanly",
    () =>
      Effect.gen(function* () {
        yield* runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD - 1 });
        yield* runForkMigrations(forkMigrations.slice(0, 15));

        assert.isTrue(yield* hasPendingForkMigrations());
        assert.isTrue(yield* hasPendingHarnessMigrations());
        yield* runMigrations();

        assert.deepStrictEqual(yield* readLedger(FORK_MIGRATIONS_TABLE), forkMigrationManifest);
        assert.deepStrictEqual(
          yield* readLedger(HARNESS_MIGRATIONS_TABLE),
          harnessMigrationManifest,
        );
        yield* assertAllUpgradedTablesExist;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "S4: upstream 0.7.0 database (F020) keeps fork ledger untouched and applies harness H016..H032",
    () =>
      Effect.gen(function* () {
        yield* runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD - 1 });
        yield* runForkMigrations(forkMigrations);

        assert.isFalse(yield* hasPendingForkMigrations());
        assert.isTrue(yield* hasPendingHarnessMigrations());
        assert.isTrue(yield* hasPendingMigrations());

        yield* runMigrations();

        assert.isFalse(yield* hasPendingMigrations());
        assert.deepStrictEqual(yield* readLedger(FORK_MIGRATIONS_TABLE), forkMigrationManifest);
        assert.deepStrictEqual(
          yield* readLedger(HARNESS_MIGRATIONS_TABLE),
          harnessMigrationManifest,
        );
        yield* assertAllUpgradedTablesExist;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "fails closed without mutating the database on invalid legacy ledgers (hole, rename, future, missing prefix)",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD - 1 });
        yield* runForkMigrations(forkMigrations.slice(0, 15));

        const cases: ReadonlyArray<{
          readonly label: string;
          readonly setup: Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>;
        }> = [
          {
            label: "hole in legacy harness ids",
            setup: Effect.gen(function* () {
              yield* sql`DELETE FROM fork_sql_migrations WHERE migration_id >= 16`;
              yield* sql`INSERT INTO fork_sql_migrations (migration_id, name) VALUES (16, 'F016_BotTemplates'), (18, 'F018_RoomRoundsWave1')`;
            }),
          },
          {
            label: "renamed legacy harness row",
            setup: Effect.gen(function* () {
              yield* sql`DELETE FROM fork_sql_migrations WHERE migration_id >= 16`;
              yield* sql`INSERT INTO fork_sql_migrations (migration_id, name) VALUES (16, 'F016_BotTemplates'), (17, 'F017_UnexpectedName')`;
            }),
          },
          {
            label: "unknown future legacy harness row beyond F032",
            setup: Effect.gen(function* () {
              yield* sql`DELETE FROM fork_sql_migrations WHERE migration_id >= 16`;
              for (const [id, name] of legacyHarnessForkManifest) {
                yield* sql`INSERT INTO fork_sql_migrations (migration_id, name) VALUES (${id}, ${name})`;
              }
              yield* sql`INSERT INTO fork_sql_migrations (migration_id, name) VALUES (33, 'F033_FutureLegacy')`;
            }),
          },
          {
            label: "missing F015 in prefix before F016_BotTemplates",
            setup: Effect.gen(function* () {
              yield* sql`DELETE FROM fork_sql_migrations WHERE migration_id >= 15`;
              yield* sql`INSERT INTO fork_sql_migrations (migration_id, name) VALUES (16, 'F016_BotTemplates')`;
            }),
          },
        ];

        for (const testCase of cases) {
          yield* testCase.setup;
          const before = yield* readLedger(FORK_MIGRATIONS_TABLE);
          for (const op of [
            checkForkMigrations(),
            checkHarnessMigrations(),
            migrateLegacyHarnessLedger(),
            runMigrations(),
          ]) {
            const exit = yield* Effect.exit(op);
            assert.isTrue(Exit.isFailure(exit), testCase.label);
            if (Exit.isFailure(exit)) {
              const error = Cause.squash(exit.cause);
              assert.instanceOf(error, Error, testCase.label);
              if (error instanceof Error) {
                assert.isTrue(error.message.startsWith("分支迁移账本"), error.message);
              }
            }
          }
          // Must not create harness_sql_migrations or mutate fork_sql_migrations.
          assert.deepStrictEqual(yield* readLedger(FORK_MIGRATIONS_TABLE), before, testCase.label);
          const harnessExists = yield* sql`
            SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${HARNESS_MIGRATIONS_TABLE}
          `;
          assert.deepStrictEqual(harnessExists, [], testCase.label);
        }
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("blocks downgrade, rename, and holes on harness_sql_migrations after split", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const baseline = yield* readLedger(HARNESS_MIGRATIONS_TABLE);

      // Downgrade via truncated manifest.
      const olderManifest = harnessMigrations.slice(0, 5);
      for (const op of [
        checkHarnessMigrations(olderManifest),
        hasPendingHarnessMigrations(olderManifest),
        runHarnessMigrations(olderManifest),
      ]) {
        const exit = yield* Effect.exit(op);
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) {
          const error = Cause.squash(exit.cause);
          assert.instanceOf(error, Error);
          if (error instanceof Error) {
            assert.isTrue(error.message.startsWith("Harness 迁移账本"), error.message);
            assert.include(error.message, "H033_RoomTaskLedger");
            assert.include(error.message, "N9CODE_HOME");
          }
        }
      }

      // Future entry in harness_sql_migrations.
      yield* sql`INSERT INTO harness_sql_migrations (migration_id, name) VALUES (34, 'H034_Future')`;
      const futureExit = yield* Effect.exit(runMigrations());
      assert.isTrue(Exit.isFailure(futureExit));
      yield* sql`DELETE FROM harness_sql_migrations WHERE migration_id = 34`;

      // Hole in harness_sql_migrations.
      yield* sql`DELETE FROM harness_sql_migrations WHERE migration_id = 20`;
      const holeExit = yield* Effect.exit(hasPendingHarnessMigrations());
      assert.isTrue(Exit.isFailure(holeExit));

      // Rename in harness_sql_migrations.
      yield* sql`INSERT INTO harness_sql_migrations (migration_id, name) VALUES (20, 'H020_WrongName')`;
      const renameExit = yield* Effect.exit(checkHarnessMigrations());
      assert.isTrue(Exit.isFailure(renameExit));

      // Restore baseline and verify clean.
      yield* sql`DELETE FROM harness_sql_migrations`;
      for (const [id, name] of baseline) {
        yield* sql`INSERT INTO harness_sql_migrations (migration_id, name) VALUES (${id}, ${name})`;
      }
      yield* checkHarnessMigrations();
      assert.isFalse(yield* hasPendingHarnessMigrations());
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "H033_RoomTaskLedger is idempotent on rerun and stays isolated from fork_sql_migrations",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        const forkBefore = yield* readLedger(FORK_MIGRATIONS_TABLE);
        const harnessBefore = yield* readLedger(HARNESS_MIGRATIONS_TABLE);
        assert.isFalse(forkBefore.some(([, name]) => name.includes("RoomTaskLedger")));
        assert.isTrue(
          harnessBefore.some(([id, name]) => id === 33 && name === "H033_RoomTaskLedger"),
        );

        // Re-running H033 DDL directly must succeed without disturbing existing data or ledgers.
        const { default: runH033 } = yield* Effect.promise(
          () => import("./HarnessMigrations/H033_RoomTaskLedger.ts"),
        );
        yield* runH033;
        yield* runH033;

        assert.deepStrictEqual(yield* readLedger(FORK_MIGRATIONS_TABLE), forkBefore);
        assert.deepStrictEqual(yield* readLedger(HARNESS_MIGRATIONS_TABLE), harnessBefore);
        assert.deepStrictEqual(yield* sql`PRAGMA foreign_key_check`, []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
