// oxlint-disable effecttsgo/node-builtin-import -- makes temp database dirs synchronously; worker_threads is a type-only import for a mock
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as NodeWorkerThreads from "node:worker_threads";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { BUILD_MIGRATION_HEAD, migrationManifest, runMigrations } from "./Migrations.ts";
import {
  FORK_MIGRATIONS_TABLE,
  forkMigrationManifest,
  hasPendingForkMigrations,
} from "./ForkMigrations.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const workerData = vi.hoisted((): Array<unknown> => []);

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeWorkerThreads>();
  class RecordedWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(...args);
      workerData.push(args[1]?.workerData);
    }
  }
  return { ...actual, Worker: RecordedWorker };
});

it.effect("upgrades an existing database on a read-write worker connection", () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-sqlite-upgrade-"));
  const dbPath = NodePath.join(tempDir, "state.sqlite");

  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL;`;
      yield* runMigrations({ toMigrationInclusive: 81 });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
    const startedBefore = workerData.length;

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        rows.map((row) => [row.migration_id, row.name] as const),
        migrationManifest,
      );
      assert.deepStrictEqual(
        yield* sql`
          SELECT name FROM sqlite_schema WHERE type = 'index' AND name IN (
            'orchestration_v2_projection_nodes_parent_idx',
            'orchestration_v2_projection_nodes_provider_turn_idx',
            'orchestration_v2_projection_turn_items_provider_turn_idx'
          )
        `,
        [],
      );
    }).pipe(
      Effect.provide(
        SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer)),
      ),
    );
    assert.deepInclude(workerData.slice(startedBefore), {
      filename: dbPath,
      readOnly: false,
      requireWal: false,
      allowExtension: false,
      prepareCacheSize: 200,
    });
  }).pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
  );
});

const ownN9Home = Effect.fn(function* () {
  const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
  // An empty home, so no boot service installed on this machine is read.
  const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  yield* ServerOwnership.acquireServerOwnership(serverRuntimeStatePath).pipe(
    Effect.provide(ProcessRunner.layer),
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provideService(HostProcess.Environment, {}),
  );
});

const migrateTo = (toMigrationInclusive?: number) =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    yield* runMigrations({ toMigrationInclusive }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
    );
  });

const latestRecordedMigrationId = Effect.gen(function* () {
  const { dbPath } = yield* ServerConfig.ServerConfig;
  const rows = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly id: number }>`
      SELECT MAX(migration_id) AS id FROM effect_sql_migrations
    `;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
  return rows[0]?.id;
});

const layerN9Home = ServerConfig.layerTest(process.cwd(), { prefix: "n9-sqlite-cli-" });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("layerCliConfig", (it) => {
  it.effect("does not migrate an N9 home a running server owns", () =>
    Effect.gen(function* () {
      const recorded = BUILD_MIGRATION_HEAD - 1;
      yield* migrateTo(recorded);
      yield* ownN9Home();

      const opened = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.result,
      );

      assert.equal(yield* latestRecordedMigrationId, recorded);
      assert.equal(opened._tag, "Failure");
      if (opened._tag === "Failure") {
        assert.instanceOf(opened.failure, SqlitePersistence.ServerOwnsDatabaseError);
      }
    }).pipe(Effect.scoped, Effect.provide(layerN9Home)),
  );

  it.effect("rejects a newer schema before changing the journal mode or clearing statistics", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* migrateTo();
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (${BUILD_MIGRATION_HEAD + 1}, 'FutureLayout')`;
        yield* sql`ANALYZE`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

      const before = yield* fs.readFile(dbPath);
      const failure = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.flip,
      );
      assert.include(failure.message, "FutureLayout");
      assert.deepEqual(yield* fs.readFile(dbPath), before);
    }).pipe(Effect.scoped, Effect.provide(layerN9Home)),
  );

  it.effect("refuses a migration committed only in the WAL without checkpointing it", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* migrateTo();
      // Save a crash snapshot before closing the last connection checkpoints the WAL.
      const { main, wal } = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL`;
        const main = yield* fs.readFile(dbPath);
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (${BUILD_MIGRATION_HEAD + 1}, 'FutureInWal')`;
        return { main, wal: yield* fs.readFile(`${dbPath}-wal`) };
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
      yield* fs.writeFile(dbPath, main);
      yield* fs.writeFile(`${dbPath}-wal`, wal);

      const startedBefore = workerData.length;
      const failure = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.flip,
      );
      assert.include(failure.message, "FutureInWal");
      expect(workerData.slice(startedBefore)).not.toContainEqual(
        expect.objectContaining({ filename: dbPath, readOnly: false }),
      );
      assert.deepEqual(yield* fs.readFile(dbPath), main);
      assert.deepEqual(yield* fs.readFile(`${dbPath}-wal`), wal);
    }).pipe(Effect.scoped, Effect.provide(layerN9Home)),
  );

  it.effect("runs pending fork migrations when the main ledger is current", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      yield* migrateTo();
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DROP TABLE ${sql(FORK_MIGRATIONS_TABLE)}`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

      const pending = yield* hasPendingForkMigrations().pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
      );
      assert.isFalse(pending);
    }).pipe(Effect.scoped, Effect.provide(layerN9Home)),
  );

  it.effect("opens a current N9 home while a running server owns it", () =>
    Effect.gen(function* () {
      yield* migrateTo();
      yield* ownN9Home();

      yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerCliConfig));
    }).pipe(Effect.scoped, Effect.provide(layerN9Home)),
  );
});

it.effect(
  "automatically executes pending fork migrations (F016) on a file-backed DB already at BUILD_MIGRATION_HEAD + F015",
  () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-sqlite-fork-f016-"));
    const dbPath = NodePath.join(tempDir, "state.sqlite");

    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL;`;
        yield* runMigrations();
        yield* sql`DROP TABLE IF EXISTS bot_template_versions`;
        yield* sql`DROP TABLE IF EXISTS bot_templates`;
        yield* sql`DROP TABLE IF EXISTS room_command_receipts`;
        yield* sql`DELETE FROM ${sql(FORK_MIGRATIONS_TABLE)} WHERE migration_id >= 16`;
        yield* sql`
          INSERT INTO bots (
            bot_id, name, name_key, persona, default_model_json, runtime_mode_limit, admin, created_at, updated_at
          ) VALUES (
            'bot-legacy-1',
            'LegacyAdmin',
            'legacyadmin',
            'Helpful architect',
            '{"instanceId":"n9","model":"deepseek-chat"}',
            'approval-required',
            1,
            '2026-01-01T00:00:00.000Z',
            '2026-01-02T00:00:00.000Z'
          )
        `;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const forkRows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
          SELECT migration_id, name FROM ${sql(FORK_MIGRATIONS_TABLE)} ORDER BY migration_id
        `;
        assert.deepStrictEqual(
          forkRows.map((row) => [row.migration_id, row.name] as const),
          forkMigrationManifest,
        );

        const templates = yield* sql<{
          readonly template_id: string;
          readonly name: string;
          readonly status: string;
          readonly head_version: number;
          readonly spec_json: string;
        }>`
          SELECT t.template_id, t.name, t.status, t.head_version, v.spec_json
          FROM bot_templates t
          JOIN bot_template_versions v
            ON v.template_id = t.template_id AND v.version = t.head_version
          WHERE t.template_id = 'tpl:legacy:bot-legacy-1'
        `;
        assert.strictEqual(templates.length, 1);
        assert.strictEqual(templates[0]!.name, "LegacyAdmin");
        assert.strictEqual(templates[0]!.status, "active");
        assert.strictEqual(templates[0]!.head_version, 1);
        const spec = JSON.parse(templates[0]!.spec_json) as Record<string, unknown>;
        assert.strictEqual("admin" in spec, false);
        assert.strictEqual(spec.persona, "Helpful architect");

        const legacyBots = yield* sql<{ readonly bot_id: string; readonly admin: number }>`
          SELECT bot_id, admin FROM bots WHERE bot_id = 'bot-legacy-1'
        `;
        assert.deepStrictEqual(legacyBots, [{ bot_id: "bot-legacy-1", admin: 1 }]);
      }).pipe(
        Effect.provide(
          SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer)),
        ),
      );
    }).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
    );
  },
);
