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
import { canonicalJsonDigest } from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import f017Migration from "./HarnessMigrations/H017_RoomMemberInstancesAndZeroFolder.ts";
import f018Migration from "./HarnessMigrations/H018_RoomRoundsWave1.ts";
import f019Migration from "./HarnessMigrations/H019_ContextHub.ts";
import { BUILD_MIGRATION_HEAD, migrationManifest, runMigrations } from "./Migrations.ts";
import {
  FORK_MIGRATIONS_TABLE,
  forkMigrationManifest,
  hasPendingForkMigrations,
} from "./ForkMigrations.ts";
import { HARNESS_MIGRATIONS_TABLE, harnessMigrationManifest } from "./HarnessMigrations.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const legacyTableNames = [
  "_legacy_room_member_threads",
  "_legacy_room_member_sessions",
  "_legacy_room_members",
  "_legacy_bot_notes",
  "_legacy_bots",
  "_legacy_rooms",
] as const;

const createPreF017Tables = Effect.fn("SqliteTest.createPreF017Tables")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS rooms (
      room_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      project_id TEXT NOT NULL,
      host_thread_id TEXT NOT NULL,
      reply_policy TEXT NOT NULL CHECK (reply_policy IN ('mentions', 'all')),
      handoff_limit INTEGER NOT NULL CHECK (handoff_limit >= 0),
      epoch INTEGER NOT NULL DEFAULT 0 CHECK (epoch >= 0),
      paused INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      folders_json TEXT NOT NULL DEFAULT '[]',
      archived_at TEXT
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS bots (
      bot_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      name_key TEXT NOT NULL UNIQUE,
      persona TEXT NOT NULL DEFAULT '',
      default_model_json TEXT NOT NULL,
      runtime_mode_limit TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      admin INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS room_members (
      room_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('human', 'bot')),
      bot_id TEXT,
      thread_id TEXT NOT NULL,
      name TEXT NOT NULL,
      joined_at TEXT NOT NULL,
      heartbeat_json TEXT,
      PRIMARY KEY (room_id, member_id),
      UNIQUE (room_id, thread_id)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS room_member_threads (
      room_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (room_id, member_id, project_id),
      UNIQUE (room_id, thread_id)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS room_member_sessions (
      room_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      wakes_since_rotation INTEGER NOT NULL DEFAULT 0 CHECK (wakes_since_rotation >= 0),
      delivered_bytes_since_rotation INTEGER NOT NULL DEFAULT 0 CHECK (delivered_bytes_since_rotation >= 0),
      rotation_count INTEGER NOT NULL DEFAULT 0 CHECK (rotation_count >= 0),
      last_rotation_at TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (room_id, member_id)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_notes (
      note_id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      text TEXT NOT NULL CHECK (length(trim(text)) > 0),
      source TEXT NOT NULL CHECK (source IN ('person', 'bot')),
      created_at TEXT NOT NULL
    )
  `;
});

const assertLegacyTablesDropped = Effect.fn("SqliteTest.assertLegacyTablesDropped")(function* (
  sql: SqlClient.SqlClient,
) {
  const legacyObjects = yield* sql<{ readonly type: string; readonly name: string }>`
    SELECT type, name FROM sqlite_master
    WHERE name IN ${sql.in([...legacyTableNames])}
       OR name GLOB 'sqlite_autoindex__legacy_*'
    ORDER BY name
  `;
  assert.deepStrictEqual(legacyObjects, []);
});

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

  it.effect(
    "refuses a future fork migration committed only in the WAL without checkpointing it",
    () =>
      Effect.gen(function* () {
        const { dbPath } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        yield* migrateTo();
        const futureForkId = forkMigrationManifest.at(-1)![0] + 1;
        const futureForkName = `F${String(futureForkId).padStart(3, "0")}_FutureForkInWal`;
        const { main, wal } = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA journal_mode = WAL`;
          const main = yield* fs.readFile(dbPath);
          yield* sql`INSERT INTO fork_sql_migrations (migration_id, name)
          VALUES (${futureForkId}, ${futureForkName})`;
          return { main, wal: yield* fs.readFile(`${dbPath}-wal`) };
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
        yield* fs.writeFile(dbPath, main);
        yield* fs.writeFile(`${dbPath}-wal`, wal);

        const startedBefore = workerData.length;
        const exit = yield* Effect.void.pipe(
          Effect.provide(SqlitePersistence.layerCliConfig),
          Effect.exit,
        );
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) {
          const error = Cause.squash(exit.cause);
          assert.instanceOf(error, Error);
          if (error instanceof Error) {
            assert.include(error.message, futureForkName);
            assert.include(error.message, "N9CODE_HOME");
          }
        }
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
  "automatically executes pending fork migrations (F016–F022) on a file-backed DB already at BUILD_MIGRATION_HEAD + F015",
  () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-sqlite-fork-f016-"));
    const dbPath = NodePath.join(tempDir, "state.sqlite");

    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL;`;
        yield* runMigrations();
        yield* sql`DROP TRIGGER IF EXISTS room_timeline_message_updated`;
        yield* sql`DROP TABLE IF EXISTS room_round_turns`;
        yield* sql`DROP TABLE IF EXISTS room_rounds`;
        yield* sql`DROP TABLE IF EXISTS room_human_utterances`;
        yield* sql`DROP TABLE IF EXISTS room_instance_sessions`;
        yield* sql`DROP TABLE IF EXISTS room_instance_notes`;
        yield* sql`DROP TABLE IF EXISTS room_instance_threads`;
        yield* sql`DROP TABLE IF EXISTS room_member_instances`;
        yield* sql`DROP TABLE IF EXISTS room_folders`;
        yield* sql`DROP TABLE IF EXISTS context_hub_skills_fts`;
        yield* sql`DROP TABLE IF EXISTS context_hub_skills_index`;
        yield* sql`DROP TABLE IF EXISTS context_hub_ssot`;
        yield* sql`DROP TABLE IF EXISTS context_hub_entries_fts`;
        yield* sql`DROP TABLE IF EXISTS context_hub_entries`;
        yield* sql`DROP TABLE IF EXISTS rooms`;
        yield* sql`DROP TABLE IF EXISTS bot_threads`;
        yield* sql`DROP TABLE IF EXISTS bot_memory_notes`;
        yield* sql`DROP TABLE IF EXISTS bots`;
        yield* createPreF017Tables(sql);
        yield* sql`DROP TABLE IF EXISTS bot_template_versions`;
        yield* sql`DROP TABLE IF EXISTS bot_templates`;
        yield* sql`DROP TABLE IF EXISTS room_command_receipts`;
        yield* sql`DELETE FROM ${sql(FORK_MIGRATIONS_TABLE)} WHERE migration_id >= 16`;
        yield* sql`DROP TABLE IF EXISTS ${sql(HARNESS_MIGRATIONS_TABLE)}`;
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

        yield* assertLegacyTablesDropped(sql);
        assert.strictEqual((yield* sql`PRAGMA foreign_key_check`).length, 0);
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

it.effect(
  "automatically executes F017 on a file-backed DB at BUILD_MIGRATION_HEAD + F012..F016 closing all 6 legacy traps",
  () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-sqlite-fork-f017-"));
    const dbPath = NodePath.join(tempDir, "state.sqlite");

    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL;`;
        yield* runMigrations();
        yield* sql`DROP TRIGGER IF EXISTS room_timeline_message_updated`;
        yield* sql`DROP TABLE IF EXISTS room_round_turns`;
        yield* sql`DROP TABLE IF EXISTS room_rounds`;
        yield* sql`DROP TABLE IF EXISTS room_human_utterances`;
        yield* sql`DROP TABLE IF EXISTS room_instance_sessions`;
        yield* sql`DROP TABLE IF EXISTS room_instance_notes`;
        yield* sql`DROP TABLE IF EXISTS room_instance_threads`;
        yield* sql`DROP TABLE IF EXISTS room_member_instances`;
        yield* sql`DROP TABLE IF EXISTS room_folders`;
        yield* sql`DROP TABLE IF EXISTS context_hub_skills_fts`;
        yield* sql`DROP TABLE IF EXISTS context_hub_skills_index`;
        yield* sql`DROP TABLE IF EXISTS context_hub_ssot`;
        yield* sql`DROP TABLE IF EXISTS context_hub_entries_fts`;
        yield* sql`DROP TABLE IF EXISTS context_hub_entries`;
        yield* sql`DROP TABLE IF EXISTS rooms`;
        yield* sql`DROP TABLE IF EXISTS bot_threads`;
        yield* sql`DROP TABLE IF EXISTS bot_memory_notes`;
        yield* sql`DROP TABLE IF EXISTS bots`;
        yield* createPreF017Tables(sql);
        yield* sql`DELETE FROM ${sql(HARNESS_MIGRATIONS_TABLE)} WHERE migration_id >= 17`;

        // Trap 1: post-F016 bots row + pre-F016 edited bot (head_version advances to 2, pinned_version = 2) + orphan bot_id.
        yield* sql`
          INSERT INTO bot_templates (
            template_id, name, name_key, status, head_version, source_json, created_at, updated_at, deleted_at
          ) VALUES (
            'tpl:legacy:bot-post-f016', 'PostF016Admin', 'postf016admin', 'active', 1,
            '{"kind":"legacy_bot","legacyBotId":"bot-post-f016"}',
            '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL
          )
        `;
        yield* sql`
          INSERT INTO bot_template_versions (
            template_id, version, spec_json, content_hash, change_note, created_at
          ) VALUES (
            'tpl:legacy:bot-post-f016', 1,
            '{"persona":"Old v1 persona","defaultModel":{"instanceId":"n9","model":"deepseek-chat"},"runtimeModeLimit":"full-access","allowMcp":true,"skills":[],"seedNotes":[]}',
            'old-v1-hash', 'F016 backfill', '2026-01-01T00:00:00.000Z'
          )
        `;
        yield* sql`
          INSERT INTO bots (
            bot_id, name, name_key, persona, default_model_json, runtime_mode_limit, admin, created_at, updated_at
          ) VALUES (
            'bot-post-f016', 'PostF016Admin', 'postf016admin', 'Admin bot updated post-F016',
            '{"instanceId":"n9","model":"deepseek-chat"}', 'full-access', 1,
            '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z'
          )
        `;

        // Trap 2 & 3: duplicate rooms.host_thread_id (room-new wins over room-old) + duplicate home in folders_json.
        yield* sql`
          INSERT INTO rooms (
            room_id, name, project_id, folders_json, host_thread_id, reply_policy, handoff_limit,
            epoch, paused, archived_at, created_at, updated_at
          ) VALUES
            ('room-old', 'Old Room', 'proj-a', '["proj-a","proj-b"]', 'thread-dup-host', 'all', 8,
             0, 0, NULL, '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z'),
            ('room-new', 'New Room', 'proj-a', '["proj-a"]', 'thread-dup-host', 'mentions', 8,
             0, 0, NULL, '2026-01-03T00:00:00.000Z', '2026-01-05T00:00:00.000Z')
        `;

        // F014 heartbeat_json preserved + orphan bot_id + cross-room shared thread_id + out-of-room admin thread.
        yield* sql`
          INSERT INTO room_members (
            room_id, member_id, kind, bot_id, thread_id, name, joined_at, heartbeat_json
          ) VALUES
            ('room-new', 'human:1', 'human', NULL, 'thread-dup-host', 'Alice', '2026-01-03T00:00:00.000Z', NULL),
            ('room-new', 'bot:post', 'bot', 'bot-post-f016', 'thread-shared', 'PostF016Admin', '2026-01-03T00:00:00.000Z', '{"enabled":true,"preset":"mornings","weekdaysOnly":true}'),
            ('room-old', 'bot:post', 'bot', 'bot-post-f016', 'thread-shared', 'PostF016Admin', '2026-01-01T00:00:00.000Z', NULL),
            ('room-old', 'bot:orphan', 'bot', 'bot-missing-999', 'thread-orphan', 'GhostBot', '2026-01-01T00:00:00.000Z', NULL)
        `;
        yield* sql`
          INSERT INTO room_member_threads (room_id, member_id, project_id, thread_id, created_at)
          VALUES
            ('room-new', 'bot:post', 'proj-a', 'thread-shared', '2026-01-03T00:00:00.000Z'),
            ('room-new', 'bot:post', 'proj-outside', 'thread-admin-outside', '2026-01-03T00:01:00.000Z'),
            ('room-old', 'bot:post', 'proj-a', 'thread-shared', '2026-01-01T00:00:00.000Z'),
            ('room-old', 'bot:orphan', 'proj-a', 'thread-orphan', '2026-01-01T00:00:00.000Z')
        `;

        // Trap 4: Timeline rows on BOTH rooms for thread-shared (room-new seq=50, room-old seq=10).
        yield* sql`
          INSERT INTO room_timeline_messages (
            room_id, message_id, thread_id, run_id, role, source_message_id, event_sequence, created_at
          ) VALUES
            ('room-new', 'msg-shared-new', 'thread-shared', 'run-new', 'assistant', NULL, 50, '2026-01-04T00:00:00.000Z'),
            ('room-old', 'msg-shared-old', 'thread-shared', 'run-old', 'assistant', NULL, 10, '2026-01-02T00:00:00.000Z')
        `;

        // F015 room_posts preserved.
        yield* sql`
          INSERT INTO room_posts (
            room_id, message_id, member_id, author_json, text, event_sequence, created_at
          ) VALUES (
            'room-new', 'post-1', 'bot:post', '{"kind":"bot","botId":"bot-post-f016","name":"PostF016Admin"}',
            'Status update', 55, '2026-01-04T00:01:00.000Z'
          )
        `;

        // Trap 6a: Duplicate bot_notes text.
        yield* sql`
          INSERT INTO bot_notes (note_id, bot_id, text, source, created_at)
          VALUES
            ('n1', 'bot-post-f016', '  Keep diffs small  ', 'person', '2026-01-01T00:00:00.000Z'),
            ('n2', 'bot-post-f016', 'Keep diffs small', 'bot', '2026-01-02T00:00:00.000Z')
        `;

        // Trap 6b: >205 human utterances (200 in ring + 6 pre-ring in room_timeline_messages + projection messages).
        const ring = Array.from({ length: 200 }, (_, idx) => ({
          utteranceNumber: idx + 7,
          messageId: `hu-ring-${idx + 7}`,
          authorName: "Alice",
          text: `Ring utterance ${idx + 7}`,
          eventSequence: idx + 100,
          createdAt: "2026-01-04T00:00:00.000Z",
        }));
        yield* sql`
          INSERT INTO room_route_state (
            room_id, epoch, last_sequence, human_utterance_count, handoff_count, handoff_limit,
            paused, stop_reason, watermarks_json, pending_json, open_asks_json, open_tells_json,
            human_utterances_json, delivered_json, command_receipts_json, updated_at
          ) VALUES (
            'room-new', 0, 300, 206, 0, 8, 0, NULL, '{"human:1":10,"bot:post":20}',
            '[{"deliveryId":"del-out","sequence":1,"sourceKey":"s","sourceMessageId":"m","targetMemberId":"bot:post","projectId":"proj-outside","kind":"human","text":"strip","author":{"kind":"human","name":"Alice"},"runtimeModeCeiling":null,"status":"pending","epoch":0,"createdAt":"2026-01-04T00:00:00.000Z"}]',
            '[]', '[]', ${JSON.stringify(ring)}, '[]', '{}', '2026-01-04T00:00:00.000Z'
          )
        `;
        for (let u = 1; u <= 6; u += 1) {
          const msgId = `hu-prering-${u}`;
          const payload = JSON.stringify({
            id: msgId,
            threadId: "thread-shared",
            role: "user",
            text: `[Room New Room] Alice: Pre-ring ${u}`,
            context: {
              version: 1,
              records: [
                {
                  version: 1,
                  contextId: "room-marker",
                  label: "New Room",
                  kind: "n9-room",
                  payload: {
                    roomId: "room-new",
                    epoch: 0,
                    kind: "human",
                    utteranceNumber: u,
                    author: { kind: "human", name: "Alice" },
                  },
                },
              ],
            },
          });
          yield* sql`
            INSERT INTO orchestration_v2_projection_messages (
              message_id, thread_id, run_id, node_id, role, streaming, payload_json, created_at, updated_at
            ) VALUES (
              ${msgId}, 'thread-shared', NULL, NULL, 'user', 0, ${payload},
              '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z'
            )
          `;
          yield* sql`
            INSERT INTO room_timeline_messages (
              room_id, message_id, thread_id, run_id, role, source_message_id, event_sequence, created_at
            ) VALUES (
              'room-new', ${msgId}, 'thread-shared', NULL, 'user', NULL, ${u}, '2026-01-03T00:00:00.000Z'
            )
          `;
        }
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const fkViolations = yield* sql`PRAGMA foreign_key_check`;
        assert.strictEqual(fkViolations.length, 0);

        const postTpl = yield* sql<{ readonly status: string; readonly head_version: number }>`
          SELECT status, head_version FROM bot_templates WHERE template_id = 'tpl:legacy:bot-post-f016'
        `;
        assert.strictEqual(postTpl[0]?.status, "active");
        assert.strictEqual(postTpl[0]?.head_version, 2);
        const postInst = yield* sql<{ readonly pinned_version: number }>`
          SELECT pinned_version FROM room_member_instances
          WHERE room_id = 'room-new' AND template_id = 'tpl:legacy:bot-post-f016'
        `;
        assert.strictEqual(postInst[0]?.pinned_version, 2);
        const orphanTpl = yield* sql<{ readonly status: string }>`
          SELECT status FROM bot_templates WHERE template_id = 'tpl:legacy:bot-missing-999'
        `;
        assert.strictEqual(orphanTpl[0]?.status, "deleted");

        const rooms = yield* sql<{
          readonly room_id: string;
          readonly host_thread_id: string | null;
        }>`
          SELECT room_id, host_thread_id FROM rooms ORDER BY room_id
        `;
        assert.deepStrictEqual(rooms, [
          { room_id: "room-new", host_thread_id: "thread-dup-host" },
          { room_id: "room-old", host_thread_id: null },
        ]);

        const oldFolders = yield* sql<{ readonly project_id: string; readonly sort_order: number }>`
          SELECT project_id, sort_order FROM room_folders WHERE room_id = 'room-old' ORDER BY sort_order
        `;
        assert.deepStrictEqual(oldFolders, [
          { project_id: "proj-a", sort_order: 0 },
          { project_id: "proj-b", sort_order: 1 },
        ]);

        const displacedTimeline = yield* sql<{ readonly author_json: string | null }>`
          SELECT author_json FROM room_timeline_messages
          WHERE room_id = 'room-old' AND message_id = 'msg-shared-old'
        `;
        assert.strictEqual(displacedTimeline.length, 1);
        assert.isNotNull(displacedTimeline[0]?.author_json);

        const bindings = yield* sql<{
          readonly room_id: string;
          readonly thread_id: string;
          readonly binding_status: string;
        }>`
          SELECT room_id, thread_id, binding_status FROM room_instance_threads ORDER BY thread_id
        `;
        assert.deepStrictEqual(
          bindings.find((b) => b.thread_id === "thread-shared"),
          { room_id: "room-new", thread_id: "thread-shared", binding_status: "active" },
        );
        assert.deepStrictEqual(
          bindings.find((b) => b.thread_id === "thread-admin-outside"),
          { room_id: "room-new", thread_id: "thread-admin-outside", binding_status: "detached" },
        );
        const hbRows = yield* sql<{ readonly heartbeat_json: string | null }>`
          SELECT heartbeat_json FROM room_member_instances WHERE room_id = 'room-new'
        `;
        assert.isNotNull(hbRows[0]?.heartbeat_json);

        const posts = yield* sql<{ readonly instance_id: string | null }>`
          SELECT instance_id FROM room_posts WHERE room_id = 'room-new' AND message_id = 'post-1'
        `;
        assert.isNotNull(posts[0]?.instance_id);

        const notes = yield* sql<{ readonly room_id: string; readonly text: string }>`
          SELECT room_id, text FROM room_instance_notes WHERE room_id = 'room-new'
        `;
        assert.strictEqual(notes.length, 1);
        assert.strictEqual(notes[0]?.text, "Keep diffs small");

        const utterances = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM room_human_utterances WHERE room_id = 'room-new'
        `;
        assert.strictEqual(utterances[0]?.count, 206);
        const preRing1 = yield* sql<{ readonly text: string }>`
          SELECT text FROM room_human_utterances WHERE room_id = 'room-new' AND utterance_number = 1
        `;
        assert.strictEqual(preRing1[0]?.text, "Pre-ring 1");
        const routeRow = yield* sql<{
          readonly pending_json: string;
          readonly route_state_version: number;
        }>`
          SELECT pending_json, route_state_version FROM room_route_state WHERE room_id = 'room-new'
        `;
        assert.strictEqual(routeRow[0]?.route_state_version, 2);
        assert.strictEqual(routeRow[0]?.pending_json, "[]");
        yield* assertLegacyTablesDropped(sql);
        assert.strictEqual((yield* sql`PRAGMA foreign_key_check`).length, 0);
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

it.effect(
  "F017 catches up same-timestamp _legacy_bots edits/renames with unified suffix format and enforces fast-path trigger + FK checks",
  () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-sqlite-fork-f017-r3-"));
    const dbPath = NodePath.join(tempDir, "state.sqlite");

    return Effect.gen(function* () {
      const sameTs = "2026-01-10T12:00:00.000Z";
      const renameOnlySpec = {
        persona: "Stable persona",
        defaultModel: { instanceId: "n9", model: "deepseek-chat" },
        runtimeModeLimit: "approval-required",
        allowMcp: true,
        skills: [],
        seedNotes: [],
      };
      const renameOnlySpecJson = JSON.stringify(renameOnlySpec);
      const renameOnlyHash = canonicalJsonDigest(renameOnlySpec);

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL;`;
        yield* runMigrations();
        yield* sql`DROP TRIGGER IF EXISTS room_timeline_message_updated`;
        yield* sql`DROP TABLE IF EXISTS room_round_turns`;
        yield* sql`DROP TABLE IF EXISTS room_rounds`;
        yield* sql`DROP TABLE IF EXISTS room_human_utterances`;
        yield* sql`DROP TABLE IF EXISTS room_instance_sessions`;
        yield* sql`DROP TABLE IF EXISTS room_instance_notes`;
        yield* sql`DROP TABLE IF EXISTS room_instance_threads`;
        yield* sql`DROP TABLE IF EXISTS room_member_instances`;
        yield* sql`DROP TABLE IF EXISTS room_folders`;
        yield* sql`DROP TABLE IF EXISTS context_hub_skills_fts`;
        yield* sql`DROP TABLE IF EXISTS context_hub_skills_index`;
        yield* sql`DROP TABLE IF EXISTS context_hub_ssot`;
        yield* sql`DROP TABLE IF EXISTS context_hub_entries_fts`;
        yield* sql`DROP TABLE IF EXISTS context_hub_entries`;
        yield* sql`DROP TABLE IF EXISTS rooms`;
        yield* sql`DROP TABLE IF EXISTS bot_threads`;
        yield* sql`DROP TABLE IF EXISTS bot_memory_notes`;
        yield* sql`DROP TABLE IF EXISTS bots`;
        yield* createPreF017Tables(sql);
        yield* sql`DELETE FROM ${sql(HARNESS_MIGRATIONS_TABLE)} WHERE migration_id >= 17`;

        // 1. Existing template colliding with rename target 'Beta'.
        yield* sql`
          INSERT INTO bot_templates (
            template_id, name, name_key, status, head_version, source_json, created_at, updated_at, deleted_at
          ) VALUES (
            'tpl:existing-beta', 'Beta', 'beta', 'active', 1,
            '{"kind":"user"}', ${sameTs}, ${sameTs}, NULL
          )
        `;
        yield* sql`
          INSERT INTO bot_template_versions (
            template_id, version, spec_json, content_hash, change_note, created_at
          ) VALUES (
            'tpl:existing-beta', 1, ${renameOnlySpecJson}, ${renameOnlyHash}, 'init', ${sameTs}
          )
        `;

        // 2. Same-timestamp spec + name edit in legacy bots.
        yield* sql`
          INSERT INTO bot_templates (
            template_id, name, name_key, status, head_version, source_json, created_at, updated_at, deleted_at
          ) VALUES (
            'tpl:legacy:bot-same-ts', 'OldName', 'oldname', 'active', 1,
            '{"kind":"legacy_bot","legacyBotId":"bot-same-ts"}', ${sameTs}, ${sameTs}, NULL
          )
        `;
        yield* sql`
          INSERT INTO bot_template_versions (
            template_id, version, spec_json, content_hash, change_note, created_at
          ) VALUES (
            'tpl:legacy:bot-same-ts', 1, ${renameOnlySpecJson}, ${renameOnlyHash}, 'F016 backfill', ${sameTs}
          )
        `;
        yield* sql`
          INSERT INTO bots (
            bot_id, name, name_key, persona, default_model_json, runtime_mode_limit, admin, created_at, updated_at
          ) VALUES (
            'bot-same-ts', 'RenamedBot', 'renamedbot', 'Updated persona same timestamp',
            '{"instanceId":"n9","model":"deepseek-chat"}', 'approval-required', 0, ${sameTs}, ${sameTs}
          )
        `;

        // 3. Same-timestamp rename-only (spec unchanged) colliding with 'Beta'.
        yield* sql`
          INSERT INTO bot_templates (
            template_id, name, name_key, status, head_version, source_json, created_at, updated_at, deleted_at
          ) VALUES (
            'tpl:legacy:bot-rename-only', 'Alpha', 'alpha', 'active', 1,
            '{"kind":"legacy_bot","legacyBotId":"bot-rename-only"}', ${sameTs}, ${sameTs}, NULL
          )
        `;
        yield* sql`
          INSERT INTO bot_template_versions (
            template_id, version, spec_json, content_hash, change_note, created_at
          ) VALUES (
            'tpl:legacy:bot-rename-only', 1, ${renameOnlySpecJson}, ${renameOnlyHash}, 'F016 backfill', ${sameTs}
          )
        `;
        yield* sql`
          INSERT INTO bots (
            bot_id, name, name_key, persona, default_model_json, runtime_mode_limit, admin, created_at, updated_at
          ) VALUES (
            'bot-rename-only', 'Beta', 'beta', 'Stable persona',
            '{"instanceId":"n9","model":"deepseek-chat"}', 'approval-required', 0, ${sameTs}, ${sameTs}
          )
        `;

        // 4. Duplicate member display names in same legacy room -> unified suffix 'Reviewer 2'.
        yield* sql`
          INSERT INTO rooms (
            room_id, name, project_id, folders_json, host_thread_id, reply_policy, handoff_limit,
            epoch, paused, archived_at, created_at, updated_at
          ) VALUES (
            'room-dup-names', 'Dup Names', 'proj-a', '["proj-a"]', 'thread-host-dup', 'mentions', 4,
            0, 0, NULL, ${sameTs}, ${sameTs}
          )
        `;
        yield* sql`
          INSERT INTO room_members (
            room_id, member_id, kind, bot_id, thread_id, name, joined_at, heartbeat_json
          ) VALUES
            ('room-dup-names', 'bot:1', 'bot', 'bot-same-ts', 'thread-b1', 'Reviewer', ${sameTs}, NULL),
            ('room-dup-names', 'bot:2', 'bot', 'bot-rename-only', 'thread-b2', 'Reviewer', ${sameTs}, NULL)
        `;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* assertLegacyTablesDropped(sql);
        assert.strictEqual((yield* sql`PRAGMA foreign_key_check`).length, 0);

        const sameTsTpl = yield* sql<{
          readonly name: string;
          readonly name_key: string;
          readonly head_version: number;
          readonly spec_json: string;
        }>`
          SELECT t.name, t.name_key, t.head_version, v.spec_json
          FROM bot_templates t
          JOIN bot_template_versions v
            ON v.template_id = t.template_id AND v.version = t.head_version
          WHERE t.template_id = 'tpl:legacy:bot-same-ts'
        `;
        assert.strictEqual(sameTsTpl[0]?.head_version, 2);
        assert.strictEqual(sameTsTpl[0]?.name, "RenamedBot");
        assert.strictEqual(sameTsTpl[0]?.name_key, "renamedbot");
        assert.include(sameTsTpl[0]?.spec_json ?? "", "Updated persona same timestamp");

        const renameOnlyTpl = yield* sql<{
          readonly name: string;
          readonly name_key: string;
          readonly head_version: number;
        }>`
          SELECT name, name_key, head_version
          FROM bot_templates
          WHERE template_id = 'tpl:legacy:bot-rename-only'
        `;
        assert.strictEqual(renameOnlyTpl[0]?.head_version, 1);
        assert.strictEqual(renameOnlyTpl[0]?.name, "Beta (bot-rename-only)");
        assert.strictEqual(renameOnlyTpl[0]?.name_key, "beta (bot-rename-only)");

        const displayNames = yield* sql<{ readonly display_name: string }>`
          SELECT display_name
          FROM room_member_instances
          WHERE room_id = 'room-dup-names'
          ORDER BY display_name ASC
        `;
        assert.deepStrictEqual(
          displayNames.map((r) => r.display_name),
          ["Reviewer", "Reviewer 2"],
        );

        // Fast-path test 1: Dropping trigger and re-running F017 restores the trigger.
        yield* sql`DROP TRIGGER room_timeline_message_updated`;
        yield* f017Migration;
        const triggers = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'trigger' AND name = 'room_timeline_message_updated'
        `;
        assert.strictEqual(triggers.length, 1);

        // Fast-path test 2: FK violation is caught by PRAGMA foreign_key_check on re-run.
        yield* sql`PRAGMA foreign_keys = OFF`;
        yield* sql`
          INSERT INTO room_folders (room_id, project_id, access, mounted_at, sort_order)
          VALUES ('room-missing-fk', 'proj-orphan', 'read-write', ${sameTs}, 0)
        `;
        yield* sql`PRAGMA foreign_keys = ON`;
        const fkExit = yield* Effect.exit(f017Migration);
        assert.isTrue(Exit.isFailure(fkExit));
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

it.effect(
  "automatically executes F018 on a DB at BUILD_MIGRATION_HEAD + F017 and enforces room_rounds active/needs_user exclusivity, CHECKs, attempt_key uniqueness, and idempotency",
  () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-sqlite-fork-f018-"));
    const dbPath = NodePath.join(tempDir, "state.sqlite");
    const ts = "2026-03-01T00:00:00.000Z";
    const leaseExp = "2026-03-01T00:05:00.000Z";

    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL;`;
        yield* runMigrations();
        yield* sql`DROP TABLE IF EXISTS room_round_turns`;
        yield* sql`DROP TABLE IF EXISTS room_rounds`;
        yield* sql`DELETE FROM ${sql(HARNESS_MIGRATIONS_TABLE)} WHERE migration_id >= 18`;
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
        const harnessRows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
          SELECT migration_id, name FROM ${sql(HARNESS_MIGRATIONS_TABLE)} ORDER BY migration_id
        `;
        assert.deepStrictEqual(
          harnessRows.map((row) => [row.migration_id, row.name] as const),
          harnessMigrationManifest,
        );

        yield* sql`
          INSERT INTO rooms (
            room_id, name, human_name, host_thread_id, reply_policy, handoff_limit,
            runtime_mode_ceiling, orchestration_json, epoch, route_generation, metadata_version,
            paused, archived_at, created_at, updated_at
          ) VALUES (
            'room-f018', 'Round Room', 'User', NULL, 'mentions', 8,
            'approval-required', '{"mode":"group_engine","engineMode":"moderated","moderatorInstanceId":"rmi:mod","maxTurnsPerRound":3}',
            0, 0, 0, 0, NULL, ${ts}, ${ts}
          )
        `;

        // 1. Insert active round.
        yield* sql`
          INSERT INTO room_rounds (
            round_id, room_id, trigger_utterance_number, engine_mode, moderator_instance_id,
            max_turns, turns_used, status, budget_state, route_generation, epoch,
            lease_owner, lease_expires_at, heartbeat_at, created_at, updated_at
          ) VALUES (
            'rnd-1', 'room-f018', 1, 'moderated', 'rmi:mod',
            3, 0, 'active', 'active', 0, 0,
            'server-a', ${leaseExp}, ${ts}, ${ts}, ${ts}
          )
        `;

        // 2. Mutual exclusion: second active round fails idx_room_rounds_one_active.
        const dupActive = yield* Effect.exit(
          sql`
            INSERT INTO room_rounds (
              round_id, room_id, trigger_utterance_number, engine_mode, moderator_instance_id,
              max_turns, turns_used, status, budget_state, route_generation, epoch,
              created_at, updated_at
            ) VALUES (
              'rnd-2', 'room-f018', 2, 'moderated', 'rmi:mod',
              3, 0, 'active', 'active', 0, 0, ${ts}, ${ts}
            )
          `,
        );
        assert.isTrue(Exit.isFailure(dupActive));

        // 3. Mutual exclusion: needs_user round while active round exists fails idx_room_rounds_one_active.
        const needsUserWhileActive = yield* Effect.exit(
          sql`
            INSERT INTO room_rounds (
              round_id, room_id, trigger_utterance_number, engine_mode, moderator_instance_id,
              max_turns, turns_used, status, budget_state, pending_question, route_generation, epoch,
              created_at, updated_at
            ) VALUES (
              'rnd-3', 'room-f018', 3, 'moderated', 'rmi:mod',
              3, 0, 'needs_user', 'active', 'Which branch?', 0, 0, ${ts}, ${ts}
            )
          `,
        );
        assert.isTrue(Exit.isFailure(needsUserWhileActive));

        // 4. Transition rnd-1 to needs_user; another active round must still be blocked.
        yield* sql`
          UPDATE room_rounds
          SET status = 'needs_user', pending_question = 'Need confirmation',
              lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL, updated_at = ${ts}
          WHERE round_id = 'rnd-1'
        `;
        const activeWhileNeedsUser = yield* Effect.exit(
          sql`
            INSERT INTO room_rounds (
              round_id, room_id, trigger_utterance_number, engine_mode, moderator_instance_id,
              max_turns, turns_used, status, budget_state, route_generation, epoch,
              created_at, updated_at
            ) VALUES (
              'rnd-4', 'room-f018', 4, 'free_form', NULL,
              2, 0, 'active', 'active', 0, 0, ${ts}, ${ts}
            )
          `,
        );
        assert.isTrue(Exit.isFailure(activeWhileNeedsUser));

        // 5. Complete rnd-1 -> new active round succeeds.
        yield* sql`
          UPDATE room_rounds
          SET status = 'completed', ended_at = ${ts}, updated_at = ${ts}
          WHERE round_id = 'rnd-1'
        `;
        yield* sql`
          INSERT INTO room_rounds (
            round_id, room_id, trigger_utterance_number, engine_mode, moderator_instance_id,
            max_turns, turns_used, status, budget_state, route_generation, epoch,
            created_at, updated_at
          ) VALUES (
            'rnd-5', 'room-f018', 2, 'moderated', 'rmi:mod',
            2, 2, 'active', 'moderator_final_decision', 1, 0, ${ts}, ${ts}
          )
        `;

        // 6. CHECK constraints: budget_state='moderator_final_decision' forbidden for free_form & round_robin;
        //    both directions of unpaired lease_owner/lease_expires_at and heartbeat without lease_owner rejected.
        for (const nonModeratedMode of ["free_form", "round_robin"] as const) {
          const badBudget = yield* Effect.exit(
            sql`
              INSERT INTO room_rounds (
                round_id, room_id, trigger_utterance_number, engine_mode,
                max_turns, turns_used, status, budget_state, route_generation, epoch,
                created_at, updated_at
              ) VALUES (
                ${`rnd-bad-budget-${nonModeratedMode}`}, 'room-f018', ${nonModeratedMode === "free_form" ? 99 : 98}, ${nonModeratedMode},
                2, 2, 'completed', 'moderator_final_decision', 0, 0, ${ts}, ${ts}
              )
            `,
          );
          assert.isTrue(
            Exit.isFailure(badBudget),
            `${nonModeratedMode} must reject moderator_final_decision`,
          );
        }

        const badLeaseOwnerOnly = yield* Effect.exit(
          sql`
            INSERT INTO room_rounds (
              round_id, room_id, trigger_utterance_number, engine_mode,
              max_turns, turns_used, status, budget_state, lease_owner, route_generation, epoch,
              created_at, updated_at
            ) VALUES (
              'rnd-bad-lease', 'room-f018', 100, 'free_form',
              2, 0, 'completed', 'active', 'owner-without-expiry', 0, 0, ${ts}, ${ts}
            )
          `,
        );
        assert.isTrue(Exit.isFailure(badLeaseOwnerOnly));

        const badLeaseExpiryOnly = yield* Effect.exit(
          sql`
            INSERT INTO room_rounds (
              round_id, room_id, trigger_utterance_number, engine_mode,
              max_turns, turns_used, status, budget_state, lease_expires_at, route_generation, epoch,
              created_at, updated_at
            ) VALUES (
              'rnd-bad-lease-rev', 'room-f018', 102, 'free_form',
              2, 0, 'completed', 'active', ${leaseExp}, 0, 0, ${ts}, ${ts}
            )
          `,
        );
        assert.isTrue(
          Exit.isFailure(badLeaseExpiryOnly),
          "lease_expires_at without lease_owner must be rejected",
        );

        const badHeartbeat = yield* Effect.exit(
          sql`
            INSERT INTO room_rounds (
              round_id, room_id, trigger_utterance_number, engine_mode,
              max_turns, turns_used, status, budget_state, heartbeat_at, route_generation, epoch,
              created_at, updated_at
            ) VALUES (
              'rnd-bad-hb', 'room-f018', 101, 'free_form',
              2, 0, 'completed', 'active', ${ts}, 0, 0, ${ts}, ${ts}
            )
          `,
        );
        assert.isTrue(Exit.isFailure(badHeartbeat));

        // 7. room_round_turns attempt_key uniqueness.
        const attemptKey = "rr:rnd-5:2:moderator_final_decision:rmi:mod:1";
        yield* sql`
          INSERT INTO room_round_turns (
            turn_id, round_id, room_id, ordinal, role, instance_id, isolation_mode,
            attempt, attempt_key, fencing_token, status, created_at, updated_at
          ) VALUES (
            'turn-1', 'rnd-5', 'room-f018', 2, 'moderator_final_decision', 'rmi:mod', 'reply_only',
            1, ${attemptKey}, 1, 'dispatching', ${ts}, ${ts}
          )
        `;
        const dupAttemptKey = yield* Effect.exit(
          sql`
            INSERT INTO room_round_turns (
              turn_id, round_id, room_id, ordinal, role, instance_id, isolation_mode,
              attempt, attempt_key, fencing_token, status, created_at, updated_at
            ) VALUES (
              'turn-2', 'rnd-5', 'room-f018', 2, 'moderator_final_decision', 'rmi:mod', 'reply_only',
              2, ${attemptKey}, 1, 'dispatching', ${ts}, ${ts}
            )
          `,
        );
        assert.isTrue(Exit.isFailure(dupAttemptKey));

        // 8. Idempotent re-apply of F018 preserves existing rows and foreign key integrity.
        const roundsBeforeReapply = yield* sql<{ readonly round_id: string }>`
          SELECT round_id FROM room_rounds WHERE room_id = 'room-f018' ORDER BY round_id
        `;
        const turnsBeforeReapply = yield* sql<{ readonly turn_id: string }>`
          SELECT turn_id FROM room_round_turns WHERE room_id = 'room-f018' ORDER BY turn_id
        `;
        yield* f018Migration;
        const roundsAfterReapply = yield* sql<{ readonly round_id: string }>`
          SELECT round_id FROM room_rounds WHERE room_id = 'room-f018' ORDER BY round_id
        `;
        const turnsAfterReapply = yield* sql<{ readonly turn_id: string }>`
          SELECT turn_id FROM room_round_turns WHERE room_id = 'room-f018' ORDER BY turn_id
        `;
        assert.deepStrictEqual(roundsAfterReapply, roundsBeforeReapply);
        assert.deepStrictEqual(turnsAfterReapply, turnsBeforeReapply);
        const fkViolations = yield* sql`PRAGMA foreign_key_check`;
        assert.strictEqual(fkViolations.length, 0);

        // 9. FK ON DELETE CASCADE: deleting a round cascades its turns; deleting a room cascades all rounds & turns.
        yield* sql`
          INSERT INTO room_rounds (
            round_id, room_id, trigger_utterance_number, engine_mode,
            max_turns, turns_used, status, budget_state, route_generation, epoch,
            created_at, updated_at
          ) VALUES (
            'rnd-cascade-1', 'room-f018', 50, 'free_form',
            2, 0, 'completed', 'active', 0, 0, ${ts}, ${ts}
          )
        `;
        yield* sql`
          INSERT INTO room_round_turns (
            turn_id, round_id, room_id, ordinal, role, instance_id,
            attempt, attempt_key, fencing_token, status, created_at, updated_at
          ) VALUES (
            'turn-cascade-1', 'rnd-cascade-1', 'room-f018', 0, 'speaker', 'rmi:alpha',
            1, 'rr:rnd-cascade-1:0:speaker:rmi:alpha:1', 0, 'completed', ${ts}, ${ts}
          )
        `;
        yield* sql`DELETE FROM room_rounds WHERE round_id = 'rnd-cascade-1'`;
        const remainingRoundTurns = yield* sql<{ readonly turn_id: string }>`
          SELECT turn_id FROM room_round_turns WHERE round_id = 'rnd-cascade-1'
        `;
        assert.strictEqual(remainingRoundTurns.length, 0);

        yield* sql`DELETE FROM rooms WHERE room_id = 'room-f018'`;
        const remainingRoomRounds = yield* sql<{ readonly round_id: string }>`
          SELECT round_id FROM room_rounds WHERE room_id = 'room-f018'
        `;
        const remainingRoomTurns = yield* sql<{ readonly turn_id: string }>`
          SELECT turn_id FROM room_round_turns WHERE room_id = 'room-f018'
        `;
        assert.strictEqual(remainingRoomRounds.length, 0);
        assert.strictEqual(remainingRoomTurns.length, 0);
        assert.strictEqual((yield* sql`PRAGMA foreign_key_check`).length, 0);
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

it.effect(
  "automatically executes F019 on a DB at BUILD_MIGRATION_HEAD + F018 and enforces FTS5 triggers and room cascade",
  () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-sqlite-fork-f019-"));
    const dbPath = NodePath.join(tempDir, "state.sqlite");
    const ts = "2026-03-01T00:00:00.000Z";

    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL;`;
        yield* runMigrations();
        yield* sql`DROP TABLE IF EXISTS context_hub_skills_fts`;
        yield* sql`DROP TABLE IF EXISTS context_hub_skills_index`;
        yield* sql`DROP TABLE IF EXISTS context_hub_ssot`;
        yield* sql`DROP TABLE IF EXISTS context_hub_entries_fts`;
        yield* sql`DROP TABLE IF EXISTS context_hub_entries`;
        yield* sql`DELETE FROM ${sql(HARNESS_MIGRATIONS_TABLE)} WHERE migration_id >= 19`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assert.deepStrictEqual(
          (yield* sql<{ readonly migration_id: number; readonly name: string }>`
            SELECT migration_id, name FROM ${sql(FORK_MIGRATIONS_TABLE)} ORDER BY migration_id
          `).map((row) => [Number(row.migration_id), row.name] as const),
          forkMigrationManifest,
        );
        assert.deepStrictEqual(
          (yield* sql<{ readonly migration_id: number; readonly name: string }>`
            SELECT migration_id, name FROM ${sql(HARNESS_MIGRATIONS_TABLE)} ORDER BY migration_id
          `).map((row) => [Number(row.migration_id), row.name] as const),
          harnessMigrationManifest,
        );
        yield* sql`PRAGMA foreign_keys = ON;`;
        yield* f019Migration;
        yield* f019Migration;

        yield* sql`
          INSERT INTO rooms (
            room_id, name, human_name, host_thread_id, reply_policy, handoff_limit,
            runtime_mode_ceiling, orchestration_json, epoch, route_generation,
            metadata_version, paused, archived_at, created_at, updated_at
          ) VALUES (
            'room-f019', 'Context Room', 'User', NULL, 'mentions', 8,
            'approval-required', '{"mode":"router","replyPolicy":"mentions","handoffLimit":8}',
            0, 0, 0, 0, NULL, ${ts}, ${ts}
          )
        `;
        yield* sql`
          INSERT INTO context_hub_entries (
            room_id, owner, scope, key, title, summary, content, sections_json,
            char_count, author_instance_id, item_ref, expires_at, created_at, updated_at
          ) VALUES (
            'room-f019', '', 'shared', 'entry', 'Alpha title', 'alpha summary',
            'alpha body', '[]', 10, 'rmi:f019', NULL, NULL, ${ts}, ${ts}
          )
        `;
        yield* sql`
          INSERT INTO context_hub_skills_index (
            room_id, source_layer, owner_instance_id, skill_id, skill_name,
            description, content, sections_json, char_count, source_path, updated_at
          ) VALUES (
            'room-f019', 'session', 'rmi:f019', 'skill-1', 'skill-one',
            'desc', 'skill body', '[]', 10, NULL, ${ts}
          )
        `;

        const entryHits = yield* sql<{ readonly rowid: number }>`
          SELECT rowid FROM context_hub_entries_fts WHERE context_hub_entries_fts MATCH '"alpha"'
        `;
        assert.strictEqual(entryHits.length, 1);
        yield* sql`
          INSERT INTO context_hub_ssot (
            room_id, scope, version, record_json, updated_by_instance_id, updated_at
          ) VALUES (
            'room-f019', 'main', 1, '{"scope":"main","goal":"ship","decisions":[],"constraints":[],"open_questions":[]}',
            'rmi:f019', ${ts}
          )
        `;
        const skillHits = yield* sql<{ readonly rowid: number }>`
          SELECT rowid FROM context_hub_skills_fts WHERE context_hub_skills_fts MATCH '"skill"'
        `;
        assert.strictEqual(skillHits.length, 1);

        yield* sql`DELETE FROM rooms WHERE room_id = 'room-f019'`;
        const remainingEntries = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM context_hub_entries WHERE room_id = 'room-f019'
        `;
        const remainingSsot = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM context_hub_ssot WHERE room_id = 'room-f019'
        `;
        const remainingSkills = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM context_hub_skills_index WHERE room_id = 'room-f019'
        `;
        assert.strictEqual(Number(remainingEntries[0]!.count), 0);
        assert.strictEqual(Number(remainingSsot[0]!.count), 0);
        assert.strictEqual(Number(remainingSkills[0]!.count), 0);
        assert.strictEqual((yield* sql`PRAGMA foreign_key_check`).length, 0);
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
