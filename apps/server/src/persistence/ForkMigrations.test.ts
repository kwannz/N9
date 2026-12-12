import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t4tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import { migrationManifest, runMigrations } from "./Migrations.ts";
import {
  FORK_MIGRATIONS_TABLE,
  forkMigrationManifest,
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
      yield* runMigrations({ toMigrationInclusive: 54 });

      assert.deepStrictEqual(yield* runForkMigrations(extraMigrations), [
        [101, "F101_CreateFirst"],
        [102, "F102_CreateSecond"],
      ]);
      assert.deepStrictEqual(yield* forkHistory, [
        [1, "F001_ForkLedgerBaseline"],
        [101, "F101_CreateFirst"],
        [102, "F102_CreateSecond"],
      ]);
      assert.deepStrictEqual(yield* runForkMigrations(extraMigrations), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("leaves the fork ledger alone when the main ledger later adds a migration", () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 134 });
      yield* runForkMigrations(extraMigrations);
      const before = yield* forkHistory;

      const latestMain = migrationManifest.at(-1)!;
      assert.deepStrictEqual(yield* runMigrations(), [latestMain]);
      assert.deepStrictEqual(yield* forkHistory, before);
      assert.deepStrictEqual(yield* runForkMigrations(extraMigrations), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects a duplicate fork migration number", () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 54 });
      const exit = yield* Effect.exit(
        runForkMigrations([
          ["F101_First", createTable("fork_dup_first")],
          ["F101_Duplicate", createTable("fork_dup_second")],
        ]),
      );

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "Found duplicate migration id's");
      assert.deepStrictEqual(yield* forkHistory, [[1, "F001_ForkLedgerBaseline"]]);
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

  it("keeps fork migration names numbered from F001", () => {
    for (const [id, name] of forkMigrationManifest) {
      assert.match(name, /^F\d{3}_/);
      assert.strictEqual(Number(name.slice(1, 4)), id);
    }
  });
});
