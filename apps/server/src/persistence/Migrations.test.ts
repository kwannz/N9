import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import * as Ref from "effect/Ref";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as Console from "effect/Console";
import * as NodeUtil from "node:util";
import type { DatabaseMigrationProgress as Progress } from "@n9tools/contracts";
import {
  databaseMigrationProgress,
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
} from "@n9tools/shared/databaseMigrationLog";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";

import { forkMigrationManifest, runForkMigrations } from "./ForkMigrations.ts";
import { harnessMigrationManifest, runHarnessMigrations } from "./HarnessMigrations.ts";
import {
  BUILD_MIGRATION_HEAD,
  hasPendingMigrations,
  migrationManifest,
  runMigrations,
} from "./Migrations.ts";

const v2Migrations = migrationManifest.filter(([id]) => id >= 55);
const newerMigrationId = BUILD_MIGRATION_HEAD + 1;

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const v2TableCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'orchestration_v2_%'
  `;
  return rows.length;
});

describe("runMigrations", () => {
  it.effect("refuses to start when another migration took a V2 id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (55, 'FutureMainMigration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 54 }), []);
      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "55_OrchestrationV2 (recorded: FutureMainMigration)");
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database at exactly 54, then rechecks it without a write lock", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      const current = yield* Ref.make<Progress | null>(null);
      const steps: Array<Progress | null> = [];
      const loggedSteps: Array<Progress | null> = [];
      let output = "";
      const pretty = Logger.consolePretty({ mode: "tty", colors: false });
      const logger = Logger.make((options) => {
        pretty.log(options);
        if (String(options.message).startsWith(DATABASE_MIGRATION_PROGRESS_MESSAGE)) {
          steps.push(Ref.getUnsafe(current));
          loggedSteps.push(databaseMigrationProgress(output.slice(-4_000)));
        }
      });
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args) => {
              output += `${NodeUtil.format(...args)}\n`;
            },
          }),
        ),
        v2Migrations,
      );
      assert.deepStrictEqual(
        steps,
        v2Migrations.map((_, index) => ({ current: index + 1, total: v2Migrations.length })),
      );
      assert.deepStrictEqual(loggedSteps, steps);
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
        [],
      );
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.isAbove(yield* v2TableCount, 0);

      // query_only rejects BEGIN IMMEDIATE, which CLI startup would otherwise take on the live database.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps progress set while only the fork ledger migrates", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`DELETE FROM fork_sql_migrations WHERE migration_id = (
        SELECT MAX(migration_id) FROM fork_sql_migrations
      )`;
      const current = yield* Ref.make<Progress | null>(null);
      const steps: Array<Progress | null> = [];
      const logger = Logger.make((options) => {
        if (String(options.message) === "Running migration") steps.push(Ref.getUnsafe(current));
      });
      yield* runMigrations().pipe(
        Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
        // The last fork migration may not be repeatable; only the progress around it matters.
        Effect.exit,
      );
      assert.deepStrictEqual(steps, [{ current: 1, total: 1 }]);
      assert.isNull(yield* Ref.get(current));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the migrations that finished before a later one failed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 81 });
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_item_counts (thread_id TEXT)`;

      const current = yield* Ref.make<Progress | null>(null);
      const exit = yield* Effect.exit(
        runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
      );

      assert.isTrue(Exit.isFailure(exit));
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* history,
        migrationManifest.filter(([id]) => id <= 84),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects unknown migrations but permits a lower partial target", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 55 }), []);
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerV2Migration')
      `;

      const failure = yield* Effect.flip(runMigrations());
      assert.equal(failure._tag, "MigrationError");
      assert.include(failure.message, `${newerMigrationId}_NewerV2Migration`);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "fails fast on a newer fork migration in runMigrations and hasPendingMigrations even when main ledger is behind",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        const [headForkId, headForkName] = forkMigrationManifest.at(-1)!;
        const futureForkId = headForkId + 1;
        const futureForkName = `F${String(futureForkId).padStart(3, "0")}_FutureForkMigration`;
        yield* sql`
          INSERT INTO fork_sql_migrations (migration_id, name)
          VALUES (${futureForkId}, ${futureForkName})
        `;

        const runExit = yield* Effect.exit(runMigrations());
        assert.isTrue(Exit.isFailure(runExit));
        if (Exit.isFailure(runExit)) {
          const error = Cause.squash(runExit.cause);
          assert.instanceOf(error, Error);
          if (error instanceof Error) {
            assert.include(error.message, futureForkName);
            assert.include(error.message, headForkName);
            assert.include(error.message, "N9CODE_HOME");
          }
        }

        // Even if the main ledger is behind, hasPendingMigrations must still reject the future fork ledger.
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = ${BUILD_MIGRATION_HEAD}`;
        const pendingExit = yield* Effect.exit(hasPendingMigrations());
        assert.isTrue(Exit.isFailure(pendingExit));
        if (Exit.isFailure(pendingExit)) {
          const error = Cause.squash(pendingExit.cause);
          assert.instanceOf(error, Error);
          if (error instanceof Error) {
            assert.include(error.message, futureForkName);
          }
        }
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database at 143 to the same schema as a new one, keeping rows", () =>
    Effect.gen(function* () {
      const quoted = (name: string) => `"${name}"`;
      const columnsOf = (table: string) =>
        Effect.flatMap(SqlClient.SqlClient, (sql) =>
          sql.unsafe<{ readonly name: string; readonly type: string; readonly notnull: number }>(
            `SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_xinfo('${table}') ORDER BY name`,
          ),
        );
      // The two ledgers add scheduled_tasks columns in either order, so compare columns by name.
      const schema = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const objects = yield* sql<{ readonly type: string; readonly name: string; sql: string }>`
          SELECT type, name, sql FROM sqlite_schema ORDER BY type, name
        `;
        return yield* Effect.forEach(objects, (object) =>
          Effect.gen(function* () {
            return object.type === "table"
              ? { name: object.name, columns: yield* columnsOf(object.name) }
              : object;
          }),
        );
      });
      const newSchema = yield* Effect.andThen(runMigrations(), schema).pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
      );

      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 143 });
      yield* runForkMigrations();
      yield* runHarnessMigrations();
      const tables = (yield* sql<{ readonly name: string }>`
        SELECT name FROM pragma_table_list
        WHERE schema = 'main' AND type = 'table'
          AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_sql_migrations'
      `).map((row) => row.name);
      const payload = JSON.stringify({
        type: "dynamic_tool",
        toolName: "mcp__n9__thread_list",
        group: { id: "group" },
        guestShare: { id: "share" },
        forkedFrom: { type: "run", threadId: "source" },
        freshContext: true,
      });
      yield* sql`PRAGMA foreign_keys = OFF`;
      for (const table of tables) {
        const columns = yield* columnsOf(table);
        for (const index of [1, 2, 3]) {
          const values = columns.map(({ name, type }) =>
            name.endsWith("_json")
              ? // The upgrade must also carry payloads that earlier bugs or crashes left malformed.
                index === 3 && table === "orchestration_v2_projection_threads"
                ? "{broken"
                : payload
              : name === "type"
                ? "dynamic_tool"
                : name.endsWith("_at")
                  ? "2026-12-20T00:00:00.000Z"
                  : /INT|REAL/.test(type)
                    ? index
                    : `${name}-${index}`,
          );
          // Tables with CHECK constraints skip these rows; the witnesses below must not be among them.
          yield* sql.unsafe(
            `INSERT OR IGNORE INTO ${quoted(table)} (${columns.map((column) => quoted(column.name)).join(", ")})
             VALUES (${columns.map(() => "?").join(", ")})`,
            values,
          );
        }
      }
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET inline_work_output = 0`;
      const readers = yield* Effect.forEach(tables, (table) =>
        Effect.map(columnsOf(table), (columns) => ({
          table,
          query: `SELECT ${columns.map((column) => quoted(column.name)).join(", ")} FROM ${quoted(table)}`,
        })),
      );
      const readRows = Effect.forEach(readers, ({ table, query }) =>
        Effect.map(sql.unsafe(query), (rows) => ({
          table,
          rows: rows.map((row) => JSON.stringify(row)).sort(),
        })),
      );
      const before = yield* readRows;
      const filled = new Set(
        before.filter(({ rows }) => rows.length > 0).map(({ table }) => table),
      );
      for (const table of [
        "orchestration_events",
        "orchestration_v2_projection_threads",
        "orchestration_v2_projection_runs",
        "orchestration_v2_projection_turn_items",
        "scheduled_tasks",
        "workflow_runs",
        "workflow_steps",
        "dynamic_workflow_journal",
      ]) {
        assert.isTrue(filled.has(table), table);
      }

      assert.deepStrictEqual(
        yield* runMigrations(),
        migrationManifest.filter(([id]) => id > 143),
      );
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.deepStrictEqual(yield* readRows, before);
      assert.deepStrictEqual(yield* schema, newSchema);
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* readRows, before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks one webhook task's claimed deliveries in delivery order", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT delivery_id, task_json, request_json, state FROM scheduled_task_webhook_pending
        WHERE task_id = 'task' AND state IN ('dispatching', 'running', 'completed', 'failed')
        ORDER BY due_at, rowid LIMIT 1
      `;
      const details = rows.map((row) => row.detail);
      assert.isTrue(
        details.some(
          (detail) =>
            detail.includes("idx_webhook_pending_task_due") && detail.includes("task_id=?"),
        ),
        details.join("\n"),
      );
      assert.isFalse(
        details.some((detail) => detail.includes("TEMP B-TREE")),
        details.join("\n"),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("strips image bytes stored before #49136 from tool rows with a viewedImagePath", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 131 });
      const data = "iVBORw0KGgo".padEnd(4096, "A");
      const payload = {
        id: "item-read",
        threadId: "thread-1",
        type: "dynamic_tool",
        status: "completed",
        toolName: "Read",
        viewedImagePath: "/repo/shot.png",
        input: { file_path: "/repo/shot.png" },
        output: {
          content: [{ type: "image", source: { type: "base64", data, media_type: "image/png" } }],
          structuredContent: { type: "image", file: { type: "image/png", sizeBytes: 3072 } },
        },
      };
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
        )
        VALUES (
          'item-read', 'thread-1', 1, 'dynamic_tool', 'completed',
          '2026-12-01T00:00:00.000Z', ${JSON.stringify(payload)}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
          application_event_version
        )
        VALUES (
          'event-read', 'thread', 'thread-1', 0, 'turn-item.updated', '2026-12-01T00:00:00.000Z',
          NULL, NULL, NULL, 'provider', ${JSON.stringify(payload)}, '{}', 2
        )
      `;

      yield* runMigrations();

      const [row] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = 'item-read'
      `;
      const source = JSON.parse(row!.payload_json).output.content[0].source;
      assert.isUndefined(source.data);
      assert.strictEqual(source.sizeBytes, 3072);
      const [event] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE event_id = 'event-read'
      `;
      assert.deepStrictEqual(JSON.parse(event!.payload_json), JSON.parse(row!.payload_json));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

// The npm launcher reads the highest migration id from these file names.
it.effect("registers every migration file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, "Migrations");
    const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      migrationManifest,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

const LOADED_MIGRATIONS_SCRIPT = `
import { registerHooks } from "node:module";
const loaded = [];
registerHooks({
  load(url, context, nextLoad) {
    if (/\\/persistence\\/(?:Fork|Harness)?Migrations\\/[FH]?\\d{3}_/.test(url)) loaded.push(url);
    return nextLoad(url, context);
  },
});
const [Effect, NodeSqliteClient, { hasPendingMigrations, runMigrations }] = await Promise.all([
  import("effect/Effect"),
  import("@n9tools/shared/nodeSqliteClient"),
  import("./src/persistence/Migrations.ts"),
]);
const loadedBy = async (filename) => {
  loaded.length = 0;
  const run = Effect.andThen(hasPendingMigrations(), runMigrations());
  const layer = NodeSqliteClient.layer({ filename });
  await Effect.runPromise(run.pipe(Effect.provide(layer)));
  return loaded.length;
};
const current = await loadedBy(process.argv[1]);
const empty = await loadedBy(":memory:");
process.stdout.write("\\nRESULT:" + JSON.stringify({ current, empty }) + "\\n");
`;

it.live("a database at the head loads no migration module", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const filename = path.join(yield* fs.makeTempDirectoryScoped(), "head.sqlite");
    yield* runMigrations().pipe(Effect.provide(NodeSqliteClient.layer({ filename })));

    const stdout = yield* spawner.string(
      ChildProcess.make(
        yield* HostProcess.ExecutablePath,
        ["--input-type=module", "-e", LOADED_MIGRATIONS_SCRIPT, filename],
        { cwd: path.resolve(import.meta.dirname, "../..") },
      ),
    );
    const result = stdout.split(/\r?\n/).findLast((line) => line.startsWith("RESULT:"));
    assert.isDefined(result, stdout);
    // F001 only marks the fork ledger's start and has no file.
    const files =
      migrationManifest.length + forkMigrationManifest.length - 1 + harnessMigrationManifest.length;
    assert.deepStrictEqual(JSON.parse(result.slice("RESULT:".length)), {
      current: 0,
      empty: files,
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
