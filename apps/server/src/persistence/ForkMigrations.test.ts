import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t4tools/shared/nodeSqliteClient";
import {
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
} from "@t4tools/shared/databaseMigrationLog";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Logger from "effect/Logger";
import * as SqlClient from "effect/sql/SqlClient";

import F009_OrchHotPathIndexes from "./ForkMigrations/F009_OrchHotPathIndexes.ts";
import { hasPendingMigrations, migrationManifest, runMigrations } from "./Migrations.ts";
import {
  FORK_MIGRATIONS_TABLE,
  forkMigrationManifest,
  hasPendingForkMigrations,
  runForkMigrations,
  type ForkMigration,
} from "./ForkMigrations.ts";

const forkHistory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM fork_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const createTable = (name: string): ForkMigration[1] =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE ${sql(name)} (value TEXT)`;
  });

const extraMigrations: ReadonlyArray<ForkMigration> = [
  ["F101_CreateFirst", createTable("fork_first")],
  ["F102_CreateSecond", createTable("fork_second")],
];

describe("fork migrations", () => {
  it.effect("runs every fork migration when the fork ledger is empty", () =>
    Effect.gen(function* () {
      yield* runMigrations();

      assert.deepStrictEqual(yield* runForkMigrations(extraMigrations), [
        [101, "F101_CreateFirst"],
        [102, "F102_CreateSecond"],
      ]);
      assert.deepStrictEqual(yield* forkHistory, [
        [1, "F001_ForkLedgerBaseline"],
        [2, "F002_LocalIssues"],
        [3, "F003_Rooms"],
        [4, "F004_RoomContext"],
        [5, "F005_DynamicWorkflows"],
        [6, "F006_RoomSummaryPins"],
        [7, "F007_SummaryOpenAsks"],
        [8, "F008_RoomTimelineIndex"],
        [9, "F009_OrchHotPathIndexes"],
        [101, "F101_CreateFirst"],
        [102, "F102_CreateSecond"],
      ]);
      assert.deepStrictEqual(yield* runForkMigrations(extraMigrations), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses a fork ledger whose numbering or names diverged", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const renamed = yield* runForkMigrations([["F005_Renamed", Effect.void]]).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(renamed));

      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM fork_sql_migrations WHERE migration_id = 5`;
      const hole = yield* hasPendingForkMigrations().pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(hole));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("creates the branch's local issue tables through the fork ledger", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name LIKE 'local_issue%'
        ORDER BY name
      `;
      assert.deepStrictEqual(
        tables.map((table) => table.name),
        ["local_issue_blockers", "local_issue_comments", "local_issues"],
      );
      const columns = yield* sql<{ readonly name: string }>`
        SELECT name FROM pragma_table_info('local_issues')
      `;
      assert.deepStrictEqual(
        columns.map((column) => column.name),
        [
          "project_id",
          "number",
          "title",
          "body",
          "state",
          "author",
          "labels_json",
          "assignees_json",
          "created_at",
          "updated_at",
          "closed_at",
        ],
      );
      assert.deepStrictEqual(yield* forkHistory, [
        [1, "F001_ForkLedgerBaseline"],
        [2, "F002_LocalIssues"],
        [3, "F003_Rooms"],
        [4, "F004_RoomContext"],
        [5, "F005_DynamicWorkflows"],
        [6, "F006_RoomSummaryPins"],
        [7, "F007_SummaryOpenAsks"],
        [8, "F008_RoomTimelineIndex"],
        [9, "F009_OrchHotPathIndexes"],
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("leaves the fork ledger alone when the main ledger later adds a migration", () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 134 });
      yield* runForkMigrations(extraMigrations);
      const before = yield* forkHistory;

      assert.deepStrictEqual(
        yield* runMigrations(),
        migrationManifest.filter(([id]) => id > 134),
      );
      assert.deepStrictEqual(yield* forkHistory, before);
      assert.deepStrictEqual(yield* runForkMigrations(extraMigrations), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("does not run fork migrations during partial main-ledger migrations", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      const tables = yield* sql`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FORK_MIGRATIONS_TABLE}
      `;
      assert.deepStrictEqual(tables, []);
      assert.isTrue(yield* hasPendingMigrations());
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "emits both started and finished migration logs when only fork migrations are pending",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        yield* sql`DROP TABLE ${sql(FORK_MIGRATIONS_TABLE)}`;
        assert.isTrue(yield* hasPendingMigrations());

        const messages: Array<string> = [];
        const captureLogger = Logger.make(({ message }) => {
          messages.push(Array.isArray(message) ? message.map(String).join(" ") : String(message));
        });

        yield* runMigrations().pipe(Effect.provide(Logger.layer([captureLogger])));
        assert.isTrue(
          messages.some((msg) => msg.includes(DATABASE_MIGRATIONS_STARTED_MESSAGE)),
          `expected started log in ${JSON.stringify(messages)}`,
        );
        assert.isTrue(
          messages.some((msg) => msg.includes(DATABASE_MIGRATIONS_FINISHED_MESSAGE)),
          `expected finished log in ${JSON.stringify(messages)}`,
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects a duplicate fork migration number", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const exit = yield* Effect.exit(
        runForkMigrations([
          ["F101_First", createTable("fork_dup_first")],
          ["F101_Duplicate", createTable("fork_dup_second")],
        ]),
      );

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "Found duplicate migration id's");
      assert.deepStrictEqual(yield* forkHistory, [
        [1, "F001_ForkLedgerBaseline"],
        [2, "F002_LocalIssues"],
        [3, "F003_Rooms"],
        [4, "F004_RoomContext"],
        [5, "F005_DynamicWorkflows"],
        [6, "F006_RoomSummaryPins"],
        [7, "F007_SummaryOpenAsks"],
        [8, "F008_RoomTimelineIndex"],
        [9, "F009_OrchHotPathIndexes"],
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("does not run the fork ledger when a main migration fails", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE orchestration_events (broken TEXT)`;

      const exit = yield* Effect.exit(runMigrations());
      assert.isTrue(Exit.isFailure(exit));
      const tables = yield* sql`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FORK_MIGRATIONS_TABLE}
      `;
      assert.deepStrictEqual(tables, []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("creates the F009 hot-path indexes idempotently", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const expected = [
        "orchestration_v2_effect_outbox_first_steer_idx",
        "orchestration_v2_projection_messages_user_activity_idx",
        "orchestration_v2_projection_provider_threads_native_ref_idx",
        "orchestration_v2_projection_threads_older_settled_idx",
      ];
      const indexNames = Effect.gen(function* () {
        const rows = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'index' AND name IN ${sql.in(expected)}
          ORDER BY name
        `;
        return rows.map((row) => row.name);
      });
      assert.deepStrictEqual(yield* indexNames, expected.toSorted());
      yield* F009_OrchHotPathIndexes;
      yield* F009_OrchHotPathIndexes;
      assert.deepStrictEqual(yield* indexNames, expected.toSorted());
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it("keeps fork migration names numbered from F001", () => {
    for (const [id, name] of forkMigrationManifest) {
      assert.match(name, /^F\d{3}_/);
      assert.strictEqual(Number(name.slice(1, 4)), id);
    }
  });
});
