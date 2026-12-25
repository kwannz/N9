// oxlint-disable effecttsgo/node-builtin-import -- scans the server source tree for legacy table references
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import {
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
} from "@n9tools/shared/databaseMigrationLog";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Logger from "effect/Logger";
import * as SqlClient from "effect/sql/SqlClient";
import * as fc from "fast-check";

import F009_OrchHotPathIndexes from "./ForkMigrations/F009_OrchHotPathIndexes.ts";
import F010_RoomTimelineSourceMessageId from "./ForkMigrations/F010_RoomTimelineSourceMessageId.ts";
import F011_RoomFoldersAdminBots from "./ForkMigrations/F011_RoomFoldersAdminBots.ts";
import F016_BotTemplates from "./ForkMigrations/F016_BotTemplates.ts";
import F019_ContextHub from "./ForkMigrations/F019_ContextHub.ts";
import F020_ContextHubSkillExpiry from "./ForkMigrations/F020_ContextHubSkillExpiry.ts";
import F021_ContextHubSkillSources from "./ForkMigrations/F021_ContextHubSkillSources.ts";
import F022_DropLegacyTables from "./ForkMigrations/F022_DropLegacyTables.ts";
import { hasPendingMigrations, migrationManifest, runMigrations } from "./Migrations.ts";
import {
  FORK_MIGRATIONS_TABLE,
  checkForkMigrations,
  forkMigrationManifest,
  forkMigrations,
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

const createTable =
  (name: string): ForkMigration[1] =>
  () =>
    Promise.resolve({
      default: Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE ${sql(name)} (value TEXT)`;
      }),
    });

const extraMigrations: ReadonlyArray<ForkMigration> = [
  ["F101_CreateFirst", createTable("fork_first")],
  ["F102_CreateSecond", createTable("fork_second")],
];

const rollbackToPreF017 = Effect.fn("ForkMigrationsTest.rollbackToPreF017")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`DROP TRIGGER IF EXISTS room_timeline_message_updated`;
  yield* sql`DROP TABLE IF EXISTS bot_threads`;
  yield* sql`DROP TABLE IF EXISTS bot_memory_notes`;
  yield* sql`DROP TABLE IF EXISTS bots`;
  yield* sql`DROP TABLE IF EXISTS context_hub_skills_fts`;
  yield* sql`DROP TABLE IF EXISTS context_hub_skills_index`;
  yield* sql`DROP TABLE IF EXISTS context_hub_ssot`;
  yield* sql`DROP TABLE IF EXISTS context_hub_entries_fts`;
  yield* sql`DROP TABLE IF EXISTS context_hub_entries`;
  yield* sql`DROP TABLE IF EXISTS room_human_utterances`;
  yield* sql`DROP TABLE IF EXISTS room_instance_sessions`;
  yield* sql`DROP TABLE IF EXISTS room_instance_notes`;
  yield* sql`DROP TABLE IF EXISTS room_instance_threads`;
  yield* sql`DROP TABLE IF EXISTS room_member_instances`;
  yield* sql`DROP TABLE IF EXISTS room_folders`;
  yield* sql`DROP TABLE IF EXISTS rooms`;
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
  yield* F010_RoomTimelineSourceMessageId;
});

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
        [10, "F010_RoomTimelineSourceMessageId"],
        [11, "F011_RoomFoldersAdminBots"],
        [12, "F012_RoomArchive"],
        [13, "F013_ScheduledTaskRoomTarget"],
        [14, "F014_RoomMemberHeartbeat"],
        [15, "F015_RoomPosts"],
        [16, "F016_BotTemplates"],
        [17, "F017_RoomMemberInstancesAndZeroFolder"],
        [18, "F018_RoomRoundsWave1"],
        [19, "F019_ContextHub"],
        [20, "F020_ContextHubSkillExpiry"],
        [21, "F021_ContextHubSkillSources"],
        [22, "F022_DropLegacyTables"],
        [23, "F023_RoomDispatch"],
        [24, "F024_RoomDispatchUpgrade"],
        [25, "F025_RoomDispatchLiveNormalize"],
        [26, "F026_BotLifecycle"],
        [27, "F027_ActiveShellIndexCovering"],
        [28, "F028_RoomProjectBinding"],
        [29, "F029_RoomRuntimeModeCeilingBackfill"],
        [30, "F030_MemberModelSyncAndWakeProgress"],
        [31, "F031_RoomPendingModeRaise"],
        [32, "F032_BotBerserkClaudeInstances"],
        [101, "F101_CreateFirst"],
        [102, "F102_CreateSecond"],
      ]);
      assert.deepStrictEqual(yield* runForkMigrations(extraMigrations), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses a fork ledger whose numbering or names diverged", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const renamed = yield* runForkMigrations([
        ["F005_Renamed", () => Promise.resolve({ default: Effect.void })],
      ]).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(renamed));

      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM fork_sql_migrations WHERE migration_id = 5`;
      const hole = yield* hasPendingForkMigrations().pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(hole));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("property: any renamed or removed non-terminal ledger row fails closed", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const baselineRows = yield* forkHistory;
      const samples = fc.sample(
        fc.array(
          fc.record({
            index: fc.integer({ min: 0, max: baselineRows.length - 2 }),
            mutation: fc.constantFrom("rename" as const, "delete" as const),
          }),
          { minLength: 1, maxLength: 3 },
        ),
        { numRuns: 24, seed: 0x51a7_0509 },
      );
      for (const sample of samples) {
        const renamed = new Map<number, string>();
        const removed = new Set<number>();
        for (const operation of sample) {
          const [id, name] = baselineRows[operation.index]!;
          if (operation.mutation === "rename") renamed.set(id, `${name}_moved`);
          else removed.add(id);
        }
        yield* sql`DELETE FROM fork_sql_migrations`;
        for (const [id, name] of baselineRows) {
          if (removed.has(id)) continue;
          yield* sql`INSERT INTO fork_sql_migrations (migration_id, name) VALUES (${id}, ${renamed.get(id) ?? name})`;
        }
        const outcome = yield* hasPendingForkMigrations().pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(outcome), JSON.stringify(sample));
      }
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("fails closed on a hole even when a higher custom fork id is recorded", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM fork_sql_migrations WHERE migration_id = 5`;
      yield* sql`
        INSERT INTO fork_sql_migrations (migration_id, name)
        VALUES (101, 'F101_CustomFuture')
      `;
      const pending = yield* hasPendingForkMigrations().pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(pending));
      const run = yield* runForkMigrations().pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(run));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("fails fast when the fork ledger is ahead of the running manifest (F028 vs F015)", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM fork_sql_migrations WHERE migration_id > 28`;
      const before = yield* forkHistory;
      assert.strictEqual(before.at(-1)?.[0], 28);
      assert.strictEqual(before.at(-1)?.[1], "F028_RoomProjectBinding");

      const manifestUpToF015 = forkMigrations.slice(0, 15);
      assert.strictEqual(manifestUpToF015.at(-1)?.[0], "F015_RoomPosts");

      for (const check of [
        hasPendingForkMigrations(manifestUpToF015),
        runForkMigrations(manifestUpToF015),
        checkForkMigrations(manifestUpToF015),
      ]) {
        const exit = yield* Effect.exit(check);
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) {
          const error = Cause.squash(exit.cause);
          assert.instanceOf(error, Error);
          if (error instanceof Error) {
            assert.isTrue(error.message.startsWith("分支迁移账本"), error.message);
            assert.include(error.message, "F028");
            assert.include(error.message, "F028_RoomProjectBinding");
            assert.include(error.message, "F015");
            assert.include(error.message, "F015_RoomPosts");
            assert.include(error.message, "N9CODE_HOME");
          }
        }
      }
      assert.deepStrictEqual(yield* forkHistory, before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "allows empty ledger, normal upgrades, equal watermarks, and rejects future default head",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 159 });
        // Empty database without fork_sql_migrations table.
        yield* checkForkMigrations();
        assert.isTrue(yield* hasPendingForkMigrations());

        // Existing fork_sql_migrations table with zero rows.
        yield* sql`
          CREATE TABLE fork_sql_migrations (
            migration_id INTEGER PRIMARY KEY NOT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
            name VARCHAR(255) NOT NULL
          )
        `;
        yield* checkForkMigrations();
        assert.isTrue(yield* hasPendingForkMigrations());

        // Seed F001..F015, then verify real upgrade to F028 (maxRecorded < maxEntryId).
        const manifestF015 = forkMigrations.slice(0, 15);
        const manifestF028 = forkMigrations.slice(0, 28);
        yield* runForkMigrations(manifestF015);
        assert.isFalse(yield* hasPendingForkMigrations(manifestF015));
        yield* checkForkMigrations(manifestF028);
        assert.isTrue(yield* hasPendingForkMigrations(manifestF028));
        const upgraded = yield* runForkMigrations(manifestF028);
        assert.deepStrictEqual(
          upgraded.map(([, name]) => name),
          manifestF028.slice(15).map(([name]) => name),
        );

        // Equal watermark (maxRecorded === maxEntryId).
        yield* checkForkMigrations(manifestF028);
        assert.isFalse(yield* hasPendingForkMigrations(manifestF028));
        assert.deepStrictEqual(yield* runForkMigrations(manifestF028), []);

        // Complete upgrade to head, then verify a future entry beyond default head fails fast.
        yield* runMigrations();
        const [headId, headName] = forkMigrationManifest.at(-1)!;
        const futureId = headId + 1;
        const futureCode = `F${String(futureId).padStart(3, "0")}`;
        const futureName = `${futureCode}_FutureMigration`;
        yield* sql`
          INSERT INTO fork_sql_migrations (migration_id, name)
          VALUES (${futureId}, ${futureName})
        `;
        const exit = yield* Effect.exit(runForkMigrations());
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) {
          const error = Cause.squash(exit.cause);
          assert.instanceOf(error, Error);
          if (error instanceof Error) {
            assert.isTrue(error.message.startsWith("分支迁移账本"), error.message);
            assert.include(error.message, futureName);
            assert.include(error.message, headName);
            assert.include(error.message, "N9CODE_HOME");
          }
        }
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("reports a custom fork ledger as settled after its highest entry is recorded", () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 134 });
      yield* runForkMigrations(extraMigrations);
      // Custom ids 101..102 are above default entries 1..10; the default manifest is not pending.
      assert.isFalse(yield* hasPendingForkMigrations());
      assert.deepStrictEqual(yield* runForkMigrations(extraMigrations), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "logs started and finished together for a custom fork ledger under the default manifest",
    () =>
      Effect.gen(function* () {
        yield* runMigrations({ toMigrationInclusive: 134 });
        yield* runForkMigrations(extraMigrations);
        yield* runMigrations();
        assert.isFalse(yield* hasPendingForkMigrations());

        const messages: Array<string> = [];
        const captureLogger = Logger.make(({ message }) => {
          messages.push(Array.isArray(message) ? message.map(String).join(" ") : String(message));
        });
        assert.deepStrictEqual(
          yield* runMigrations().pipe(Effect.provide(Logger.layer([captureLogger]))),
          [],
        );
        const started = messages.some((msg) => msg.includes(DATABASE_MIGRATIONS_STARTED_MESSAGE));
        const finished = messages.some((msg) => msg.includes(DATABASE_MIGRATIONS_FINISHED_MESSAGE));
        assert.isFalse(
          started && !finished,
          `started without finished in ${JSON.stringify(messages)}`,
        );
        assert.isFalse(started);
        assert.isFalse(finished);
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
        [10, "F010_RoomTimelineSourceMessageId"],
        [11, "F011_RoomFoldersAdminBots"],
        [12, "F012_RoomArchive"],
        [13, "F013_ScheduledTaskRoomTarget"],
        [14, "F014_RoomMemberHeartbeat"],
        [15, "F015_RoomPosts"],
        [16, "F016_BotTemplates"],
        [17, "F017_RoomMemberInstancesAndZeroFolder"],
        [18, "F018_RoomRoundsWave1"],
        [19, "F019_ContextHub"],
        [20, "F020_ContextHubSkillExpiry"],
        [21, "F021_ContextHubSkillSources"],
        [22, "F022_DropLegacyTables"],
        [23, "F023_RoomDispatch"],
        [24, "F024_RoomDispatchUpgrade"],
        [25, "F025_RoomDispatchLiveNormalize"],
        [26, "F026_BotLifecycle"],
        [27, "F027_ActiveShellIndexCovering"],
        [28, "F028_RoomProjectBinding"],
        [29, "F029_RoomRuntimeModeCeilingBackfill"],
        [30, "F030_MemberModelSyncAndWakeProgress"],
        [31, "F031_RoomPendingModeRaise"],
        [32, "F032_BotBerserkClaudeInstances"],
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
        [10, "F010_RoomTimelineSourceMessageId"],
        [11, "F011_RoomFoldersAdminBots"],
        [12, "F012_RoomArchive"],
        [13, "F013_ScheduledTaskRoomTarget"],
        [14, "F014_RoomMemberHeartbeat"],
        [15, "F015_RoomPosts"],
        [16, "F016_BotTemplates"],
        [17, "F017_RoomMemberInstancesAndZeroFolder"],
        [18, "F018_RoomRoundsWave1"],
        [19, "F019_ContextHub"],
        [20, "F020_ContextHubSkillExpiry"],
        [21, "F021_ContextHubSkillSources"],
        [22, "F022_DropLegacyTables"],
        [23, "F023_RoomDispatch"],
        [24, "F024_RoomDispatchUpgrade"],
        [25, "F025_RoomDispatchLiveNormalize"],
        [26, "F026_BotLifecycle"],
        [27, "F027_ActiveShellIndexCovering"],
        [28, "F028_RoomProjectBinding"],
        [29, "F029_RoomRuntimeModeCeilingBackfill"],
        [30, "F030_MemberModelSyncAndWakeProgress"],
        [31, "F031_RoomPendingModeRaise"],
        [32, "F032_BotBerserkClaudeInstances"],
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("records nothing when a fork migration file cannot be loaded", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const before = yield* forkHistory;
      const exit = yield* Effect.exit(
        runForkMigrations([
          ["F101_First", createTable("fork_before_missing")],
          ["F102_Missing", () => Promise.reject(new Error("file was replaced"))],
        ]),
      );
      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), 'Could not import migration "102_F102_Missing"');
      assert.deepStrictEqual(yield* forkHistory, before);
      const sql = yield* SqlClient.SqlClient;
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM sqlite_master WHERE name = 'fork_before_missing'`,
        [],
      );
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

  it.effect("F011 backfills each old room as a single-folder room with non-admin bots", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* rollbackToPreF017(sql);
      // 以 F011 之前的形状写入：rooms 不带 folders_json、bots 不带 admin、成员线程表没有对应行。
      yield* sql`
        INSERT INTO bots (
          bot_id, name, name_key, persona, default_model_json, runtime_mode_limit, created_at, updated_at
        ) VALUES (
          'bot:red', 'red', 'red', '', '{}', 'full-access',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
        )
      `;
      yield* sql`
        INSERT INTO rooms (
          room_id, name, project_id, host_thread_id, reply_policy, handoff_limit,
          epoch, paused, created_at, updated_at
        ) VALUES (
          'room:1', 'daily', 'project:1', 'thread:host', 'all', 10,
          0, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
        )
      `;
      yield* sql`
        INSERT INTO room_members (room_id, member_id, kind, bot_id, thread_id, name, joined_at)
        VALUES
          ('room:1', 'human:thread:host', 'human', NULL, 'thread:host', 'You', '2026-01-01T00:00:00.000Z'),
          ('room:1', 'bot:red', 'bot', 'bot:red', 'thread:member', 'red', '2026-01-01T00:00:01.000Z')
      `;
      yield* F011_RoomFoldersAdminBots;
      yield* F011_RoomFoldersAdminBots;

      const [bot] = yield* sql<{ readonly admin: number }>`SELECT admin FROM bots`;
      assert.strictEqual(bot?.admin, 0);
      const [room] = yield* sql<{ readonly folders_json: string }>`SELECT folders_json FROM rooms`;
      assert.deepStrictEqual(JSON.parse(room!.folders_json), ["project:1"]);
      const threads = yield* sql<{
        readonly member_id: string;
        readonly project_id: string;
        readonly thread_id: string;
      }>`
        SELECT member_id, project_id, thread_id FROM room_member_threads ORDER BY member_id
      `;
      assert.deepStrictEqual(
        threads.map((row) => [row.member_id, row.project_id, row.thread_id]),
        [
          ["bot:red", "project:1", "thread:member"],
          ["human:thread:host", "project:1", "thread:host"],
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("creates the F010 source_message_id column, trigger, and index idempotently", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* rollbackToPreF017(sql);
      const markerPayload = (id: string, sourceMessageId: string) => ({
        id,
        threadId: "thread:member",
        runId: "run:1",
        role: "user",
        text: "delivery",
        context: {
          version: 1,
          records: [
            {
              kind: "n9-room",
              payload: {
                roomId: "room:1",
                epoch: 0,
                kind: "ask",
                author: { kind: "bot", botId: "bot:red", name: "red" },
                sourceMessageId,
              },
            },
          ],
        },
        createdBy: "agent",
        creationSource: "server",
        attachments: [],
        streaming: false,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
      yield* sql`
        INSERT INTO rooms (
          room_id, name, project_id, host_thread_id, reply_policy, handoff_limit,
          epoch, paused, created_at, updated_at
        ) VALUES (
          'room:1', 'daily', 'project:1', 'thread:host', 'all', 10,
          0, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
        )
      `;
      yield* sql`
        INSERT INTO room_members (room_id, member_id, kind, bot_id, thread_id, name, joined_at)
        VALUES ('room:1', 'bot:red', 'bot', 'bot:red', 'thread:member', 'red', '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO room_member_threads (room_id, member_id, project_id, thread_id, created_at)
        VALUES ('room:1', 'bot:red', 'project:1', 'thread:member', '2026-01-01T00:00:00.000Z')
      `;
      const columns = yield* sql<{ readonly name: string }>`
        SELECT name FROM pragma_table_info('room_timeline_messages')
      `;
      assert.include(
        columns.map((column) => column.name),
        "source_message_id",
      );
      const indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND name = 'room_timeline_messages_room_source_idx'
      `;
      assert.lengthOf(indexes, 1);

      const firstPayload = markerPayload("room:delivery-1", "source:first");
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES (
          'room:delivery-1', 'thread:member', 'run:1', NULL, 'user', 0,
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ${JSON.stringify(firstPayload)}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json,
          metadata_json, application_event_version
        ) VALUES (
          'event:delivery-1', 'thread', 'thread:member', 1, 'message.updated',
          '2026-01-01T00:00:00.000Z', NULL, NULL, NULL, 'server',
          ${JSON.stringify(firstPayload)}, '{}', 2
        )
      `;
      const [triggered] = yield* sql<{ readonly source_message_id: string | null }>`
        SELECT source_message_id FROM room_timeline_messages WHERE room_id = 'room:1' AND message_id = 'room:delivery-1'
      `;
      assert.strictEqual(triggered?.source_message_id, "source:first");

      // 模拟升级前的历史行：列为空时重跑 F010 必须从投影标记回填，并保持触发器可用。
      yield* sql`UPDATE room_timeline_messages SET source_message_id = NULL WHERE room_id = 'room:1'`;
      yield* F010_RoomTimelineSourceMessageId;
      yield* F010_RoomTimelineSourceMessageId;
      const [backfilled] = yield* sql<{ readonly source_message_id: string | null }>`
        SELECT source_message_id FROM room_timeline_messages WHERE room_id = 'room:1' AND message_id = 'room:delivery-1'
      `;
      assert.strictEqual(backfilled?.source_message_id, "source:first");
      const secondPayload = markerPayload("room:delivery-2", "source:second");
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES (
          'room:delivery-2', 'thread:member', 'run:1', NULL, 'user', 0,
          '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:01.000Z', ${JSON.stringify(secondPayload)}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json,
          metadata_json, application_event_version
        ) VALUES (
          'event:delivery-2', 'thread', 'thread:member', 2, 'message.updated',
          '2026-01-01T00:00:01.000Z', NULL, NULL, NULL, 'server',
          ${JSON.stringify(secondPayload)}, '{}', 2
        )
      `;
      const [second] = yield* sql<{ readonly source_message_id: string | null }>`
        SELECT source_message_id FROM room_timeline_messages WHERE room_id = 'room:1' AND message_id = 'room:delivery-2'
      `;
      assert.strictEqual(second?.source_message_id, "source:second");
      const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT DISTINCT source_message_id FROM room_timeline_messages
        WHERE room_id = 'room:1' AND source_message_id IN ('source:first', 'source:second')
          AND event_sequence <= 2 AND role <> 'assistant'
      `;
      assert.isTrue(plan.every((row) => !row.detail.includes("SCAN")));
      assert.isTrue(
        plan.some((row) => row.detail.includes("room_timeline_messages_room_source_idx")),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("F010 ignores malformed projection and event payloads", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* rollbackToPreF017(sql);
      yield* F010_RoomTimelineSourceMessageId;
      yield* sql`
        INSERT INTO rooms (
          room_id, name, project_id, host_thread_id, reply_policy, handoff_limit,
          epoch, paused, created_at, updated_at
        ) VALUES (
          'room:corrupt', 'daily', 'project:1', 'thread:host', 'all', 10,
          0, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
        )
      `;
      yield* sql`
        INSERT INTO room_members (room_id, member_id, kind, bot_id, thread_id, name, joined_at)
        VALUES ('room:corrupt', 'bot:red', 'bot', 'bot:red', 'thread:corrupt', 'red', '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO room_member_threads (room_id, member_id, project_id, thread_id, created_at)
        VALUES ('room:corrupt', 'bot:red', 'project:1', 'thread:corrupt', '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES (
          'room:corrupt-message', 'thread:corrupt', 'run:corrupt', NULL, 'user', 0,
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{broken'
        )
      `;
      yield* sql`
        INSERT INTO room_timeline_messages (
          room_id, message_id, thread_id, run_id, role, source_message_id, event_sequence, created_at
        ) VALUES (
          'room:corrupt', 'room:corrupt-message', 'thread:corrupt', 'run:corrupt', 'user',
          NULL, 1, '2026-01-01T00:00:00.000Z'
        )
      `;
      yield* F010_RoomTimelineSourceMessageId;
      const [row] = yield* sql<{ readonly source_message_id: string | null }>`
        SELECT source_message_id FROM room_timeline_messages
        WHERE room_id = 'room:corrupt' AND message_id = 'room:corrupt-message'
      `;
      assert.isNull(row?.source_message_id ?? null);
      // The trigger's json_valid guard skips malformed event payloads instead of failing the insert.
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json,
          metadata_json, application_event_version
        ) VALUES (
          'event:corrupt', 'thread', 'thread:corrupt', 1, 'message.updated',
          '2026-01-01T00:00:00.000Z', NULL, NULL, NULL, 'server',
          '{broken', '{}', 2
        )
      `;
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps F010 priorSources query semantics identical to the legacy json_each scan", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* rollbackToPreF017(sql);
      yield* sql`
        INSERT INTO rooms (
          room_id, name, project_id, host_thread_id, reply_policy, handoff_limit,
          epoch, paused, created_at, updated_at
        ) VALUES (
          'room:1', 'daily', 'project:1', 'thread:host', 'all', 10,
          0, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
        )
      `;
      yield* sql`
        INSERT INTO room_members (room_id, member_id, kind, bot_id, thread_id, name, joined_at)
        VALUES ('room:1', 'bot:red', 'bot', 'bot:red', 'thread:member', 'red', '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO room_member_threads (room_id, member_id, project_id, thread_id, created_at)
        VALUES ('room:1', 'bot:red', 'project:1', 'thread:member', '2026-01-01T00:00:00.000Z')
      `;
      const sources = ["source:a", "source:b", "source:c", "source:d", "source:e", "source:f"];
      for (let sequence = 1; sequence <= 16; sequence += 1) {
        const messageId = `room:delivery-${sequence}`;
        const source = sources[sequence % sources.length]!;
        const assistant = sequence % 5 === 0;
        const payload = {
          id: messageId,
          threadId: "thread:member",
          runId: `run:${sequence}`,
          role: assistant ? "assistant" : "user",
          text: assistant ? "reply" : "delivery",
          ...(assistant
            ? {}
            : {
                context: {
                  version: 1,
                  records: [
                    {
                      kind: "n9-room",
                      payload: {
                        roomId: "room:1",
                        epoch: 0,
                        kind: "ask",
                        author: { kind: "bot", botId: "bot:red", name: "red" },
                        sourceMessageId: source,
                      },
                    },
                  ],
                },
              }),
          createdBy: "agent",
          creationSource: "server",
          attachments: [],
          streaming: false,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        };
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (
            ${messageId}, 'thread:member', ${`run:${sequence}`}, NULL, ${assistant ? "assistant" : "user"}, 0,
            '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ${JSON.stringify(payload)}
          )
        `;
        yield* sql`
          INSERT INTO room_timeline_messages (
            room_id, message_id, thread_id, run_id, role, source_message_id, event_sequence, created_at
          ) VALUES (
            'room:1', ${messageId}, 'thread:member', ${`run:${sequence}`}, ${assistant ? "assistant" : "user"},
            ${assistant ? null : source}, ${sequence}, '2026-01-01T00:00:00.000Z'
          )
        `;
      }
      const samples = fc.sample(
        fc.record({
          cursor: fc.integer({ min: 0, max: 18 }),
          picks: fc.array(fc.integer({ min: 0, max: 8 }), { minLength: 1, maxLength: 4 }),
        }),
        { numRuns: 60, seed: 0x51a7_010 },
      );
      for (const sample of samples) {
        const candidates = [
          ...new Set(sample.picks.map((pick) => sources[pick % sources.length]!)),
        ];
        const oldRows = yield* sql<{ readonly source_message_id: string }>`
          SELECT DISTINCT json_extract(record.value, '$.payload.sourceMessageId') AS source_message_id
          FROM room_timeline_messages i
          JOIN orchestration_v2_projection_messages m ON m.message_id = i.message_id
          , json_each(m.payload_json, '$.context.records') AS record
          WHERE i.room_id = 'room:1'
            AND i.event_sequence <= ${sample.cursor}
            AND i.role <> 'assistant'
            AND json_extract(record.value, '$.kind') = 'n9-room'
            AND json_extract(record.value, '$.payload.sourceMessageId') IN ${sql.in(candidates)}
        `;
        const newRows = yield* sql<{ readonly source_message_id: string }>`
          SELECT DISTINCT source_message_id
          FROM room_timeline_messages
          WHERE room_id = 'room:1'
            AND source_message_id IN ${sql.in(candidates)}
            AND event_sequence <= ${sample.cursor}
            AND role <> 'assistant'
        `;
        assert.deepStrictEqual(
          newRows.map((row) => row.source_message_id).toSorted(),
          oldRows.map((row) => row.source_message_id).toSorted(),
          `cursor=${sample.cursor} candidates=${candidates.join(",")}`,
        );
      }
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "F016 backfills malformed model JSON, whitespace bot_ids, and name collisions idempotently without dropping rows",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;

        yield* sql`
          INSERT INTO bot_templates (
            template_id, name, name_key, status, head_version, source_json, created_at, updated_at, deleted_at
          ) VALUES (
            'tpl:existing-1', 'Alpha', 'alpha', 'active', 1, '{"kind":"manual"}',
            '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL
          )
        `;
        yield* sql`
          INSERT INTO bot_template_versions (
            template_id, version, spec_json, content_hash, change_note, created_at
          ) VALUES (
            'tpl:existing-1', 1,
            '{"persona":"p","defaultModel":{"instanceId":"n9","model":"deepseek-chat"},"runtimeModeLimit":"approval-required","allowMcp":true,"skills":[],"seedNotes":[]}',
            '0123456789abcdef', NULL, '2026-01-01T00:00:00.000Z'
          )
        `;

        yield* sql`DROP TABLE IF EXISTS bots`;
        yield* sql`
          CREATE TABLE IF NOT EXISTS bots (
            bot_id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            name_key TEXT NOT NULL UNIQUE,
            persona TEXT NOT NULL DEFAULT '',
            default_model_json TEXT NOT NULL,
            runtime_mode_limit TEXT NOT NULL,
            admin INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          )
        `;
        yield* sql`
          INSERT INTO bots (
            bot_id, name, name_key, persona, default_model_json, runtime_mode_limit, admin, created_at, updated_at
          ) VALUES
            ('bot 1', '  Alpha  ', 'alpha', 'Colliding bot', '{}', 'invalid-mode', 1, '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z'),
            ('bot-2', '   ', 'blank', 'Blank name bot', 'not-json', 'full-access', 0, '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z')
        `;

        yield* F016_BotTemplates;
        yield* F016_BotTemplates;

        const rows = yield* sql<{
          readonly template_id: string;
          readonly name: string;
          readonly name_key: string;
          readonly spec_json: string;
        }>`
          SELECT t.template_id, t.name, t.name_key, v.spec_json
          FROM bot_templates t
          JOIN bot_template_versions v
            ON v.template_id = t.template_id AND v.version = t.head_version
          WHERE t.template_id LIKE 'tpl:legacy:%'
          ORDER BY t.template_id ASC
        `;
        assert.strictEqual(rows.length, 2);
        assert.strictEqual(rows[0]!.template_id, "tpl:legacy:bot-2");
        assert.strictEqual(rows[0]!.name, "bot-2");
        const spec2 = JSON.parse(rows[0]!.spec_json) as {
          defaultModel: { instanceId: string; model: string };
          runtimeModeLimit: string;
        };
        assert.deepStrictEqual(spec2.defaultModel, { instanceId: "n9", model: "deepseek-chat" });
        assert.strictEqual(spec2.runtimeModeLimit, "full-access");

        assert.strictEqual(rows[1]!.template_id, "tpl:legacy:bot_1");
        assert.strictEqual(rows[1]!.name, "Alpha (bot_1)");
        assert.strictEqual(rows[1]!.name_key, "alpha (bot_1)");
        const spec1 = JSON.parse(rows[1]!.spec_json) as {
          defaultModel: { instanceId: string; model: string };
          runtimeModeLimit: string;
        };
        assert.deepStrictEqual(spec1.defaultModel, { instanceId: "n9", model: "deepseek-chat" });
        assert.strictEqual(spec1.runtimeModeLimit, "approval-required");
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it("keeps fork migration names numbered from F001", () => {
    for (const [id, name] of forkMigrationManifest) {
      assert.match(name, /^F\d{3}_/);
      assert.strictEqual(Number(name.slice(1, 4)), id);
    }
  });

  it.effect(
    "applies F019 Context Hub tables, FTS5 sync triggers, and room cascade idempotently",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA foreign_keys = ON`;
        yield* runMigrations();
        const ts = "2026-03-01T00:00:00.000Z";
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
        const before = yield* sql<{ readonly rowid: number }>`
          SELECT rowid FROM context_hub_entries_fts WHERE context_hub_entries_fts MATCH 'alpha'
        `;
        assert.strictEqual(before.length, 1);
        yield* sql`
          DELETE FROM context_hub_entries WHERE room_id = 'room-f019'
        `;
        const after = yield* sql<{ readonly rowid: number }>`
          SELECT rowid FROM context_hub_entries_fts WHERE context_hub_entries_fts MATCH 'alpha'
        `;
        assert.strictEqual(after.length, 0);

        // Re-apply F019 idempotently.
        yield* F019_ContextHub;
        yield* F019_ContextHub;
        yield* sql`
          INSERT INTO context_hub_ssot (
            room_id, scope, version, record_json, updated_by_instance_id, updated_at
          ) VALUES (
            'room-f019', 'main', 1,
            '{"scope":"main","goal":"ship","decisions":[],"constraints":[],"open_questions":[]}',
            'rmi:f019', ${ts}
          )
        `;
        yield* sql`
          INSERT INTO context_hub_skills_index (
            room_id, source_layer, owner_instance_id, skill_id, skill_name,
            description, content, sections_json, char_count, source_path, updated_at
          ) VALUES (
            'room-f019', 'session', 'rmi:f019', 'skill-f019', 'skill-one',
            'desc', 'skill body', '[]', 10, NULL, ${ts}
          )
        `;
        const skillHits = yield* sql<{ readonly rowid: number }>`
          SELECT rowid FROM context_hub_skills_fts WHERE context_hub_skills_fts MATCH 'skill'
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
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "F020 upgrades a fresh F019 schema with skill expiry columns and partial index idempotently",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        const columns = yield* sql<{ readonly name: string }>`
          SELECT name FROM pragma_table_info('context_hub_skills_index')
        `;
        const names = columns.map((column) => column.name);
        assert.include(names, "expires_at");
        assert.include(names, "source_entry_id");
        const indexes = yield* sql<{ readonly sql: string | null }>`
          SELECT sql FROM sqlite_master
          WHERE type = 'index' AND name = 'idx_context_hub_skills_expires'
        `;
        assert.lengthOf(indexes, 1);
        assert.include(String(indexes[0]?.sql), "WHERE expires_at IS NOT NULL");
        yield* F020_ContextHubSkillExpiry;
        yield* F020_ContextHubSkillExpiry;
        assert.lengthOf(
          yield* sql<{ readonly name: string }>`
            SELECT name FROM pragma_table_info('context_hub_skills_index')
          `,
          names.length,
        );
        assert.strictEqual((yield* sql`PRAGMA foreign_key_check`).length, 0);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("F020 backfills R1 session skill source links and clears dangling references", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`DROP TABLE IF EXISTS context_hub_skills_fts`;
      yield* sql`DROP TABLE IF EXISTS context_hub_skills_index`;
      yield* sql`DROP TABLE IF EXISTS context_hub_ssot`;
      yield* sql`DROP TABLE IF EXISTS context_hub_entries_fts`;
      yield* sql`DROP TABLE IF EXISTS context_hub_entries`;
      yield* sql`PRAGMA foreign_keys = ON`;
      yield* F019_ContextHub;
      const beforeColumns = yield* sql<{ readonly name: string }>`
          SELECT name FROM pragma_table_info('context_hub_skills_index')
        `;
      const names = beforeColumns.map((column) => column.name);
      assert.notInclude(names, "expires_at");
      assert.notInclude(names, "source_entry_id");
      const indexBefore = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'index' AND name = 'idx_context_hub_skills_expires'
        `;
      assert.lengthOf(indexBefore, 0);
      const now = "2026-03-01T00:00:00.000Z";
      yield* sql`
          INSERT INTO rooms (
            room_id, name, human_name, host_thread_id, reply_policy, handoff_limit,
            runtime_mode_ceiling, orchestration_json, epoch, route_generation,
            metadata_version, paused, archived_at, created_at, updated_at
          ) VALUES (
            'room-f020', 'Context Room', 'User', NULL, 'mentions', 8,
            'approval-required', '{"mode":"router","replyPolicy":"mentions","handoffLimit":8}',
            0, 0, 0, 0, NULL, ${now}, ${now}
          )
        `;
      const insertedEntry = yield* sql<{ readonly id: number }>`
          INSERT INTO context_hub_entries (
            room_id, owner, scope, key, title, summary, content, sections_json,
            char_count, author_instance_id, item_ref, expires_at, created_at, updated_at
          ) VALUES (
            'room-f020', 'rmi:f020', 'skill:session:rmi:f020', 'skill-f020',
            'Skill', 'skill summary', 'skill body', '[]', 10, 'rmi:f020', NULL,
            '2999-01-01T00:00:00.000Z', ${now}, ${now}
          )
          RETURNING id
        `;
      const entryId = Number(insertedEntry[0]!.id);
      yield* sql`
          INSERT INTO context_hub_skills_index (
            room_id, source_layer, owner_instance_id, skill_id, skill_name,
            description, content, sections_json, char_count, source_path, updated_at
          ) VALUES (
            'room-f020', 'session', 'rmi:f020', 'skill-f020', 'skill-f020',
            'desc', 'skill body', '[]', 10, NULL, ${now}
          )
        `;
      yield* sql`
          INSERT INTO context_hub_skills_index (
            room_id, source_layer, owner_instance_id, skill_id, skill_name,
            description, content, sections_json, char_count, source_path, updated_at
          ) VALUES (
            'room-f020', 'role', 'rmi:f020', 'skill-disk', 'disk-skill',
            'desc', 'disk body', '[]', 9, '/tmp/disk/SKILL.md', ${now}
          )
        `;
      yield* F020_ContextHubSkillExpiry;
      yield* F020_ContextHubSkillExpiry;
      const columns = yield* sql<{ readonly name: string }>`
          SELECT name FROM pragma_table_info('context_hub_skills_index')
        `;
      const columnNames = columns.map((column) => column.name);
      assert.include(columnNames, "expires_at");
      assert.include(columnNames, "source_entry_id");
      const indexes = yield* sql<{ readonly sql: string | null }>`
          SELECT sql FROM sqlite_master
          WHERE type = 'index' AND name = 'idx_context_hub_skills_expires'
        `;
      assert.lengthOf(indexes, 1);
      assert.include(String(indexes[0]?.sql), "WHERE expires_at IS NOT NULL");
      const sessionSkillRows = yield* sql<{
        readonly id: number;
        readonly source_entry_id: number | null;
        readonly expires_at: string | null;
      }>`
          SELECT id, source_entry_id, expires_at
          FROM context_hub_skills_index
          WHERE skill_name = 'skill-f020'
        `;
      assert.deepStrictEqual(
        sessionSkillRows.map((row) => ({
          source_entry_id: Number(row.source_entry_id),
          expires_at: row.expires_at === null ? null : String(row.expires_at),
        })),
        [{ source_entry_id: entryId, expires_at: "2999-01-01T00:00:00.000Z" }],
      );
      const diskSkillRows = yield* sql<{
        readonly source_entry_id: number | null;
        readonly expires_at: string | null;
      }>`
          SELECT source_entry_id, expires_at
          FROM context_hub_skills_index
          WHERE skill_name = 'disk-skill'
        `;
      assert.deepStrictEqual(diskSkillRows, [{ source_entry_id: null, expires_at: null }]);
      yield* sql`PRAGMA foreign_keys = OFF`;
      yield* sql`
          INSERT INTO context_hub_skills_index (
            room_id, source_layer, owner_instance_id, skill_id, skill_name,
            description, content, sections_json, char_count, source_path, expires_at,
            source_entry_id, updated_at
          ) VALUES (
            'room-f020', 'session', 'rmi:f020', 'skill-dangling', 'dangling',
            'desc', 'dangling', '[]', 9, NULL, '2999-01-01T00:00:00.000Z', 9999, ${now}
          )
        `;
      yield* F020_ContextHubSkillExpiry;
      yield* sql`PRAGMA foreign_keys = ON`;
      const danglingRows = yield* sql<{
        readonly source_entry_id: number | null;
        readonly expires_at: string | null;
      }>`
          SELECT source_entry_id, expires_at
          FROM context_hub_skills_index
          WHERE skill_name = 'dangling'
        `;
      assert.deepStrictEqual(danglingRows, [{ source_entry_id: null, expires_at: null }]);
      assert.strictEqual((yield* sql`PRAGMA foreign_key_check`).length, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "F020 backfill binds exact keys/frontmatter names, skips disk and mismatches, and is idempotent",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        yield* sql`DROP TABLE IF EXISTS context_hub_skills_fts`;
        yield* sql`DROP TABLE IF EXISTS context_hub_skills_index`;
        yield* sql`DROP TABLE IF EXISTS context_hub_ssot`;
        yield* sql`DROP TABLE IF EXISTS context_hub_entries_fts`;
        yield* sql`DROP TABLE IF EXISTS context_hub_entries`;
        yield* sql`PRAGMA foreign_keys = ON`;
        yield* F019_ContextHub;
        const now = "2026-03-01T00:00:00.000Z";
        const insertEntry = (key: string, content: string, expiresAt: string | null) =>
          sql<{ readonly id: number }>`
            INSERT INTO context_hub_entries (
              room_id, owner, scope, key, title, summary, content, sections_json,
              char_count, author_instance_id, item_ref, expires_at, created_at, updated_at
            ) VALUES (
              'room-f020-r4', 'rmi:r4', 'skill:session:rmi:r4', ${key}, 'T', 'S', ${content},
              '[]', ${content.length}, 'rmi:r4', NULL, ${expiresAt}, ${now}, ${now}
            )
            RETURNING id
          `;
        const insertSkill = (name: string, content: string, sourcePath: string | null) =>
          sql`
            INSERT INTO context_hub_skills_index (
              room_id, source_layer, owner_instance_id, skill_id, skill_name,
              description, content, sections_json, char_count, source_path, updated_at
            ) VALUES (
              'room-f020-r4', 'session', 'rmi:r4', ${`skill:${name}`}, ${name}, 'desc', ${content},
              '[]', ${content.length}, ${sourcePath}, ${now}
            )
          `;
        yield* sql`
          INSERT INTO rooms (
            room_id, name, human_name, host_thread_id, reply_policy, handoff_limit,
            runtime_mode_ceiling, orchestration_json, epoch, route_generation,
            metadata_version, paused, archived_at, created_at, updated_at
          ) VALUES (
            'room-f020-r4', 'Context Room', 'User', NULL, 'mentions', 8,
            'approval-required', '{"mode":"router","replyPolicy":"mentions","handoffLimit":8}',
            0, 0, 0, 0, NULL, ${now}, ${now}
          )
        `;
        const entrySameA = Number(
          (yield* insertEntry("same-a", "same body", "2999-01-01T00:00:00.000Z"))[0]!.id,
        );
        const entrySameB = Number(
          (yield* insertEntry("same-b", "same body", "2999-01-01T00:00:00.000Z"))[0]!.id,
        );
        yield* insertEntry("disk-scanned", "disk scanned body", "2999-01-01T00:00:00.000Z");
        yield* insertEntry("wrong-content", "entry source body", "2999-01-01T00:00:00.000Z");
        yield* insertEntry("target-name", "name body", "2999-01-01T00:00:00.000Z");
        const entryFm = Number(
          (yield* insertEntry(
            "any-key",
            "---\nname: fm-name\ndescription: d\n---\nfm body",
            "2999-01-01T00:00:00.000Z",
          ))[0]!.id,
        );
        yield* insertEntry("expired-entry", "expired body", "2000-01-01T00:00:00.000Z");
        yield* insertSkill("same-a", "same body", null);
        yield* insertSkill("same-b", "same body", null);
        yield* insertSkill("disk-scanned", "disk scanned body", "/tmp/disk-scanned/SKILL.md");
        yield* insertSkill("wrong-content", "different content body", null);
        yield* insertSkill("mismatched-name", "name body", null);
        yield* insertSkill("fm-name", "---\nname: fm-name\ndescription: d\n---\nfm body", null);
        yield* insertSkill("fm-key", "---\nname: fm-actual\ndescription: d\n---\nfm body", null);
        yield* insertSkill("expired-entry", "expired body", null);
        yield* F020_ContextHubSkillExpiry;
        const readRows = () =>
          sql<{
            readonly skill_name: string;
            readonly source_path: string | null;
            readonly source_entry_id: number | null;
            readonly expires_at: string | null;
          }>`
            SELECT skill_name, source_path, source_entry_id, expires_at
            FROM context_hub_skills_index
            WHERE room_id = 'room-f020-r4'
            ORDER BY skill_name
          `;
        const firstRows = yield* readRows();
        const byName = new Map(
          firstRows.map((row) => [
            String(row.skill_name),
            {
              source_path: row.source_path === null ? null : String(row.source_path),
              source_entry_id: row.source_entry_id === null ? null : Number(row.source_entry_id),
              expires_at: row.expires_at === null ? null : String(row.expires_at),
            },
          ]),
        );
        assert.strictEqual(byName.get("same-a")?.source_entry_id, entrySameA);
        assert.strictEqual(byName.get("same-b")?.source_entry_id, entrySameB);
        assert.strictEqual(byName.get("fm-name")?.source_entry_id, entryFm);
        assert.notStrictEqual(entrySameA, entrySameB);
        for (const name of [
          "disk-scanned",
          "wrong-content",
          "mismatched-name",
          "fm-key",
          "expired-entry",
        ]) {
          assert.strictEqual(byName.get(name)?.source_entry_id, null, name);
          assert.strictEqual(byName.get(name)?.expires_at, null, name);
        }
        const secondRows = yield* readRows();
        assert.deepStrictEqual(secondRows, firstRows);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "F020 binds legacy session rows whose R1/R2 parser fell back to the key for BOM, CR-only, and ... frontmatter",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        yield* sql`DROP TABLE IF EXISTS context_hub_skills_fts`;
        yield* sql`DROP TABLE IF EXISTS context_hub_skills_index`;
        yield* sql`DROP TABLE IF EXISTS context_hub_ssot`;
        yield* sql`DROP TABLE IF EXISTS context_hub_entries_fts`;
        yield* sql`DROP TABLE IF EXISTS context_hub_entries`;
        yield* sql`PRAGMA foreign_keys = ON`;
        yield* F019_ContextHub;
        const now = "2026-03-01T00:00:00.000Z";
        const future = "2999-01-01T00:00:00.000Z";
        yield* sql`
          INSERT INTO rooms (
            room_id, name, human_name, host_thread_id, reply_policy, handoff_limit,
            runtime_mode_ceiling, orchestration_json, epoch, route_generation,
            metadata_version, paused, archived_at, created_at, updated_at
          ) VALUES (
            'room-f020-legacy', 'Context Room', 'User', NULL, 'mentions', 8,
            'approval-required', '{"mode":"router","replyPolicy":"mentions","handoffLimit":8}',
            0, 0, 0, 0, NULL, ${now}, ${now}
          )
        `;
        const insertEntry = (key: string, content: string) =>
          sql<{ readonly id: number }>`
            INSERT INTO context_hub_entries (
              room_id, owner, scope, key, title, summary, content, sections_json,
              char_count, author_instance_id, item_ref, expires_at, created_at, updated_at
            ) VALUES (
              'room-f020-legacy', 'rmi:legacy', 'skill:session:rmi:legacy', ${key}, 'T', 'S',
              ${content}, '[]', ${content.length}, 'rmi:legacy', NULL, ${future}, ${now}, ${now}
            )
            RETURNING id
          `;
        const insertLegacySkill = (legacyName: string, content: string) =>
          sql`
            INSERT INTO context_hub_skills_index (
              room_id, source_layer, owner_instance_id, skill_id, skill_name,
              description, content, sections_json, char_count, source_path, updated_at
            ) VALUES (
              'room-f020-legacy', 'session', 'rmi:legacy', ${`skill:${legacyName}`}, ${legacyName},
              'desc', ${content}, '[]', ${content.length}, NULL, ${now}
            )
          `;
        const bomContent = "\uFEFF---\nname: bom-skill\ndescription: d\n---\nbom body";
        const crContent = "---\rname: cr-skill\rdescription: d\r---\rcr body";
        const dotsContent = "---\nname: dots-skill\ndescription: d\n...\ndots body";
        const bomEntryId = Number((yield* insertEntry("bom-key", bomContent))[0]!.id);
        const crEntryId = Number((yield* insertEntry("cr-key", crContent))[0]!.id);
        const dotsEntryId = Number((yield* insertEntry("dots-key", dotsContent))[0]!.id);
        yield* insertLegacySkill("bom-key", bomContent);
        yield* insertLegacySkill("cr-key", crContent);
        yield* insertLegacySkill("dots-key", dotsContent);
        yield* F020_ContextHubSkillExpiry;
        const readRows = () =>
          sql<{
            readonly skill_name: string;
            readonly source_entry_id: number | null;
            readonly expires_at: string | null;
          }>`
            SELECT skill_name, source_entry_id, expires_at
            FROM context_hub_skills_index
            WHERE room_id = 'room-f020-legacy'
            ORDER BY skill_name
          `;
        const expected = [
          { skill_name: "bom-key", source_entry_id: bomEntryId, expires_at: future },
          { skill_name: "cr-key", source_entry_id: crEntryId, expires_at: future },
          { skill_name: "dots-key", source_entry_id: dotsEntryId, expires_at: future },
        ];
        assert.deepStrictEqual(
          (yield* readRows()).map((row) => ({
            skill_name: String(row.skill_name),
            source_entry_id: row.source_entry_id === null ? null : Number(row.source_entry_id),
            expires_at: row.expires_at === null ? null : String(row.expires_at),
          })),
          expected,
        );
        yield* F020_ContextHubSkillExpiry;
        assert.deepStrictEqual(
          (yield* readRows()).map((row) => ({
            skill_name: String(row.skill_name),
            source_entry_id: row.source_entry_id === null ? null : Number(row.source_entry_id),
            expires_at: row.expires_at === null ? null : String(row.expires_at),
          })),
          expected,
        );
        const columns = yield* sql<{ readonly name: string }>`
          SELECT name FROM pragma_table_info('context_hub_skills_index')
        `;
        assert.include(
          columns.map((column) => String(column.name)),
          "source_origin",
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("F020 rebinds an expired binding to a live same-name same-content candidate", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`DROP TABLE IF EXISTS context_hub_skills_fts`;
      yield* sql`DROP TABLE IF EXISTS context_hub_skills_index`;
      yield* sql`DROP TABLE IF EXISTS context_hub_ssot`;
      yield* sql`DROP TABLE IF EXISTS context_hub_entries_fts`;
      yield* sql`DROP TABLE IF EXISTS context_hub_entries`;
      yield* sql`PRAGMA foreign_keys = ON`;
      yield* F019_ContextHub;
      yield* F020_ContextHubSkillExpiry;
      const now = "2026-03-01T00:00:00.000Z";
      const content = "---\nname: rebind-skill\ndescription: d\n---\nrebind body";
      yield* sql`
        INSERT INTO rooms (
          room_id, name, human_name, host_thread_id, reply_policy, handoff_limit,
          runtime_mode_ceiling, orchestration_json, epoch, route_generation,
          metadata_version, paused, archived_at, created_at, updated_at
        ) VALUES (
          'room-f020-rebind', 'Context Room', 'User', NULL, 'mentions', 8,
          'approval-required', '{"mode":"router","replyPolicy":"mentions","handoffLimit":8}',
          0, 0, 0, 0, NULL, ${now}, ${now}
        )
      `;
      const insertEntry = (key: string, expiresAt: string) =>
        sql<{ readonly id: number }>`
          INSERT INTO context_hub_entries (
            room_id, owner, scope, key, title, summary, content, sections_json,
            char_count, author_instance_id, item_ref, expires_at, created_at, updated_at
          ) VALUES (
            'room-f020-rebind', 'rmi:rebind', 'skill:session:rmi:rebind', ${key}, 'T', 'S',
            ${content}, '[]', ${content.length}, 'rmi:rebind', NULL, ${expiresAt}, ${now}, ${now}
          )
          RETURNING id
        `;
      const expiredEntryId = Number(
        (yield* insertEntry("old-key", "2000-01-01T00:00:00.000Z"))[0]!.id,
      );
      const liveEntryId = Number(
        (yield* insertEntry("new-key", "2999-01-01T00:00:00.000Z"))[0]!.id,
      );
      yield* sql`
        INSERT INTO context_hub_skills_index (
          room_id, source_layer, owner_instance_id, skill_id, skill_name,
          description, content, sections_json, char_count, source_path, expires_at,
          source_entry_id, updated_at
        ) VALUES (
          'room-f020-rebind', 'session', 'rmi:rebind', 'skill:rebind-skill', 'rebind-skill',
          'desc', ${content}, '[]', ${content.length}, NULL, '2000-01-01T00:00:00.000Z',
          ${expiredEntryId}, ${now}
        )
      `;
      yield* F020_ContextHubSkillExpiry;
      const readRebound = () =>
        sql<{
          readonly source_entry_id: number | null;
          readonly expires_at: string | null;
        }>`
          SELECT source_entry_id, expires_at
          FROM context_hub_skills_index
          WHERE room_id = 'room-f020-rebind' AND skill_name = 'rebind-skill'
        `;
      assert.deepStrictEqual(
        (yield* readRebound()).map((row) => ({
          source_entry_id: row.source_entry_id === null ? null : Number(row.source_entry_id),
          expires_at: row.expires_at === null ? null : String(row.expires_at),
        })),
        [{ source_entry_id: liveEntryId, expires_at: "2999-01-01T00:00:00.000Z" }],
      );
      assert.notStrictEqual(liveEntryId, expiredEntryId);
      yield* F020_ContextHubSkillExpiry;
      assert.deepStrictEqual(
        (yield* readRebound()).map((row) => ({
          source_entry_id: row.source_entry_id === null ? null : Number(row.source_entry_id),
          expires_at: row.expires_at === null ? null : String(row.expires_at),
        })),
        [{ source_entry_id: liveEntryId, expires_at: "2999-01-01T00:00:00.000Z" }],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("F020 normalizes legacy R5 path-style source_origin rows to NULL", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`DROP TABLE IF EXISTS context_hub_skills_fts`;
      yield* sql`DROP TABLE IF EXISTS context_hub_skills_index`;
      yield* sql`DROP TABLE IF EXISTS context_hub_ssot`;
      yield* sql`DROP TABLE IF EXISTS context_hub_entries_fts`;
      yield* sql`DROP TABLE IF EXISTS context_hub_entries`;
      yield* sql`PRAGMA foreign_keys = ON`;
      yield* F019_ContextHub;
      yield* sql`ALTER TABLE context_hub_skills_index ADD COLUMN source_origin TEXT`;
      const identity = `{"sourceKey":"role\\u0000room\\u0000rmi","directory":"/tmp/y","allowedRoot":"/tmp","rootDir":"/tmp"}`;
      yield* sql`
          INSERT INTO context_hub_skills_index (
            room_id, source_layer, owner_instance_id, skill_id, skill_name,
            description, content, sections_json, char_count, source_path, source_origin,
            updated_at
          ) VALUES
            ('room-f020-origin', 'global', '', 'id-a', 'legacy-path', 'd', 'body', '[]', 4, '/tmp/x/SKILL.md', '/tmp/x', '2026-01-01T00:00:00.000Z'),
            ('room-f020-origin', 'global', '', 'id-b', 'json-origin', 'd', 'body', '[]', 4, '/tmp/y/SKILL.md', ${identity}, '2026-01-01T00:00:00.000Z')
        `;
      yield* F020_ContextHubSkillExpiry;
      const rows = yield* sql<{
        readonly skill_name: string;
        readonly source_origin: string | null;
      }>`
          SELECT skill_name, source_origin
          FROM context_hub_skills_index
          WHERE room_id = 'room-f020-origin'
          ORDER BY skill_name
        `;
      assert.deepStrictEqual(
        rows.map((row) => ({
          skill_name: String(row.skill_name),
          source_origin: row.source_origin === null ? null : String(row.source_origin),
        })),
        [
          { skill_name: "json-origin", source_origin: identity },
          { skill_name: "legacy-path", source_origin: null },
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("F020 backfill matches skill:session scopes case-sensitively", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`DROP TABLE IF EXISTS context_hub_skills_fts`;
      yield* sql`DROP TABLE IF EXISTS context_hub_skills_index`;
      yield* sql`DROP TABLE IF EXISTS context_hub_ssot`;
      yield* sql`DROP TABLE IF EXISTS context_hub_entries_fts`;
      yield* sql`DROP TABLE IF EXISTS context_hub_entries`;
      yield* sql`PRAGMA foreign_keys = ON`;
      yield* F019_ContextHub;
      const now = "2026-03-01T00:00:00.000Z";
      const future = "2999-01-01T00:00:00.000Z";
      yield* sql`
          INSERT INTO rooms (
            room_id, name, human_name, host_thread_id, reply_policy, handoff_limit,
            runtime_mode_ceiling, orchestration_json, epoch, route_generation,
            metadata_version, paused, archived_at, created_at, updated_at
          ) VALUES (
            'room-f020-case', 'Context Room', 'User', NULL, 'mentions', 8,
            'approval-required', '{"mode":"router","replyPolicy":"mentions","handoffLimit":8}',
            0, 0, 0, 0, NULL, ${now}, ${now}
          )
        `;
      const upperContent = "---\nname: upper-skill\ndescription: d\n---\nupper body";
      const lowerContent = "---\nname: lower-skill\ndescription: d\n---\nlower body";
      const upperEntryId = Number(
        (yield* sql<{ readonly id: number }>`
              INSERT INTO context_hub_entries (
                room_id, owner, scope, key, title, summary, content, sections_json,
                char_count, author_instance_id, item_ref, expires_at, created_at, updated_at
              ) VALUES (
                'room-f020-case', 'rmi:case', 'SKILL:SESSION:rmi:case', 'upper-key', 'T', 'S',
                ${upperContent}, '[]', ${upperContent.length}, 'rmi:case', NULL, ${future}, ${now}, ${now}
              )
              RETURNING id
            `)[0]!.id,
      );
      const lowerEntryId = Number(
        (yield* sql<{ readonly id: number }>`
              INSERT INTO context_hub_entries (
                room_id, owner, scope, key, title, summary, content, sections_json,
                char_count, author_instance_id, item_ref, expires_at, created_at, updated_at
              ) VALUES (
                'room-f020-case', 'rmi:case', 'skill:session:rmi:case', 'lower-key', 'T', 'S',
                ${lowerContent}, '[]', ${lowerContent.length}, 'rmi:case', NULL, ${future}, ${now}, ${now}
              )
              RETURNING id
            `)[0]!.id,
      );
      yield* sql`
          INSERT INTO context_hub_skills_index (
            room_id, source_layer, owner_instance_id, skill_id, skill_name,
            description, content, sections_json, char_count, source_path,
            updated_at
          ) VALUES
            ('room-f020-case', 'session', 'rmi:case', 'id-upper', 'upper-skill',
             'd', ${upperContent}, '[]', ${upperContent.length}, NULL, ${now}),
            ('room-f020-case', 'session', 'rmi:case', 'id-lower', 'lower-skill',
             'd', ${lowerContent}, '[]', ${lowerContent.length}, NULL, ${now})
        `;
      yield* F020_ContextHubSkillExpiry;
      const rows = yield* sql<{
        readonly skill_name: string;
        readonly source_entry_id: number | null;
      }>`
          SELECT skill_name, source_entry_id
          FROM context_hub_skills_index
          WHERE room_id = 'room-f020-case'
          ORDER BY skill_name
        `;
      assert.isAbove(upperEntryId, 0);
      assert.deepStrictEqual(
        rows.map((row) => ({
          skill_name: String(row.skill_name),
          source_entry_id: row.source_entry_id === null ? null : Number(row.source_entry_id),
        })),
        [
          { skill_name: "lower-skill", source_entry_id: lowerEntryId },
          { skill_name: "upper-skill", source_entry_id: null },
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
  it.effect(
    "F021 upgrades an existing R7 ledger missing skill source tables and cascades room deletion",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        yield* sql`DELETE FROM fork_sql_migrations WHERE migration_id >= 21`;
        yield* sql`DROP TRIGGER IF EXISTS context_hub_skill_sources_room_delete`;
        yield* sql`DROP TRIGGER IF EXISTS context_hub_skill_source_paths_room_delete`;
        yield* sql`DROP TABLE IF EXISTS context_hub_skill_source_paths`;
        yield* sql`DROP TABLE IF EXISTS context_hub_skill_sources`;
        assert.isTrue(yield* hasPendingForkMigrations());
        yield* runMigrations();
        assert.isFalse(yield* hasPendingForkMigrations());

        const tables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'table' AND name LIKE 'context_hub_skill_source%'
          ORDER BY name
        `;
        assert.deepStrictEqual(
          tables.map((table) => String(table.name)),
          ["context_hub_skill_source_paths", "context_hub_skill_sources"],
        );
        const triggers = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'trigger' AND name IN (
            'context_hub_skill_sources_room_delete',
            'context_hub_skill_source_paths_room_delete'
          )
          ORDER BY name
        `;
        assert.deepStrictEqual(
          triggers.map((trigger) => String(trigger.name)),
          ["context_hub_skill_source_paths_room_delete", "context_hub_skill_sources_room_delete"],
        );

        const now = "2026-03-01T00:00:00.000Z";
        yield* sql`
          INSERT INTO rooms (
            room_id, name, human_name, host_thread_id, reply_policy, handoff_limit,
            runtime_mode_ceiling, orchestration_json, epoch, route_generation,
            metadata_version, paused, archived_at, created_at, updated_at
          ) VALUES (
            'room-f021', 'Context Room', 'User', NULL, 'mentions', 8,
            'approval-required', '{"mode":"router","replyPolicy":"mentions","handoffLimit":8}',
            0, 0, 0, 0, NULL, ${now}, ${now}
          )
        `;
        yield* sql`
          INSERT INTO context_hub_skill_sources (
            source_layer, room_id, owner_instance_id,
            configured_root_dir, configured_directory,
            physical_root_dir, physical_directory
          ) VALUES (
            'role', 'room-f021', 'rmi:f021', '/tmp/root', '/tmp/root/skills', '/tmp/root', '/tmp/root/skills'
          )
        `;
        yield* sql`
          INSERT INTO context_hub_skill_source_paths (
            source_layer, room_id, owner_instance_id,
            configured_root_dir, configured_directory, source_path
          ) VALUES (
            'role', 'room-f021', 'rmi:f021', '/tmp/root', '/tmp/root/skills', '/tmp/root/skills/SKILL.md'
          )
        `;
        yield* sql`
          INSERT INTO context_hub_skill_sources (
            source_layer, room_id, owner_instance_id,
            configured_root_dir, configured_directory,
            physical_root_dir, physical_directory
          ) VALUES (
            'global', '', '', '/tmp/global', '/tmp/global/skills', '/tmp/global', '/tmp/global/skills'
          )
        `;
        yield* sql`
          INSERT INTO context_hub_skill_source_paths (
            source_layer, room_id, owner_instance_id,
            configured_root_dir, configured_directory, source_path
          ) VALUES (
            'global', '', '', '/tmp/global', '/tmp/global/skills', '/tmp/global/skills/SKILL.md'
          )
        `;
        yield* F021_ContextHubSkillSources;
        yield* F021_ContextHubSkillSources;
        const remaining = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM context_hub_skill_sources
          WHERE source_layer = 'role' AND room_id = 'room-f021' AND owner_instance_id = 'rmi:f021'
          AND physical_root_dir = '/tmp/root' AND physical_directory = '/tmp/root/skills'
        `;
        assert.strictEqual(Number(remaining[0]?.count), 1);
        yield* sql`DELETE FROM rooms WHERE room_id = 'room-f021'`;
        const roomSources = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM context_hub_skill_sources
          WHERE source_layer = 'role' AND room_id = 'room-f021' AND owner_instance_id = 'rmi:f021'
          AND physical_root_dir = '/tmp/root' AND physical_directory = '/tmp/root/skills'
        `;
        const roomPaths = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM context_hub_skill_source_paths
          WHERE source_layer = 'role' AND room_id = 'room-f021' AND owner_instance_id = 'rmi:f021'
          AND source_path = '/tmp/root/skills/SKILL.md'
        `;
        const globalSources = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM context_hub_skill_sources
          WHERE source_layer = 'global' AND room_id = '' AND owner_instance_id = ''
          AND physical_root_dir = '/tmp/global' AND physical_directory = '/tmp/global/skills'
        `;
        assert.strictEqual(Number(roomSources[0]?.count), 0);
        assert.strictEqual(Number(roomPaths[0]?.count), 0);
        assert.strictEqual(Number(globalSources[0]?.count), 1);
        assert.strictEqual((yield* sql`PRAGMA foreign_key_check`).length, 0);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
  it.effect("F021 repairs source_origin missing on R3/R4 ledger databases", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`DELETE FROM fork_sql_migrations WHERE migration_id >= 21`;
      yield* sql`DROP TRIGGER IF EXISTS context_hub_skill_sources_room_delete`;
      yield* sql`DROP TRIGGER IF EXISTS context_hub_skill_source_paths_room_delete`;
      yield* sql`DROP TABLE IF EXISTS context_hub_skill_source_paths`;
      yield* sql`DROP TABLE IF EXISTS context_hub_skill_sources`;
      yield* sql`ALTER TABLE context_hub_skills_index DROP COLUMN source_origin`;
      assert.isTrue(yield* hasPendingForkMigrations());
      yield* runMigrations();
      assert.isFalse(yield* hasPendingForkMigrations());
      const columns = yield* sql<{ readonly name: string }>`
        SELECT name FROM pragma_table_info('context_hub_skills_index')
      `;
      const names = columns.map((column) => String(column.name));
      assert.include(names, "source_origin");
      assert.include(names, "expires_at");
      assert.include(names, "source_entry_id");
      yield* F021_ContextHubSkillSources;
      yield* sql`SELECT source_origin FROM context_hub_skills_index LIMIT 0`;
      assert.strictEqual((yield* sql`PRAGMA foreign_key_check`).length, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  const legacyTableNames = [
    "_legacy_room_member_threads",
    "_legacy_room_member_sessions",
    "_legacy_room_members",
    "_legacy_bot_notes",
    "_legacy_bots",
    "_legacy_rooms",
  ] as const;

  it.effect("F022 drops all six legacy tables after fresh migrations", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const legacyObjects = yield* sql<{ readonly type: string; readonly name: string }>`
        SELECT type, name FROM sqlite_master
        WHERE name IN ${sql.in([...legacyTableNames])}
           OR name GLOB 'sqlite_autoindex__legacy_*'
        ORDER BY name
      `;
      assert.deepStrictEqual(legacyObjects, []);
      const canonicalTables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table'
          AND name IN ('bot_templates', 'room_folders', 'room_member_instances', 'rooms')
        ORDER BY name
      `;
      assert.deepStrictEqual(
        canonicalTables.map((table) => table.name),
        ["bot_templates", "room_folders", "room_member_instances", "rooms"],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("F022 drops manually created legacy tables idempotently with foreign keys on", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`PRAGMA foreign_keys = ON`;
      for (const name of legacyTableNames) {
        yield* sql`CREATE TABLE ${sql(name)} (id TEXT)`;
        yield* sql`INSERT INTO ${sql(name)} (id) VALUES ('row-1')`;
      }
      yield* sql`CREATE INDEX idx_legacy_rooms_manual ON _legacy_rooms (id)`;

      yield* F022_DropLegacyTables;
      const remainingObjects = yield* sql<{ readonly type: string; readonly name: string }>`
        SELECT type, name FROM sqlite_master
        WHERE name IN ${sql.in([...legacyTableNames])}
           OR name = 'idx_legacy_rooms_manual'
           OR name GLOB 'sqlite_autoindex__legacy_*'
        ORDER BY name
      `;
      assert.deepStrictEqual(remainingObjects, []);

      yield* F022_DropLegacyTables;
      yield* F022_DropLegacyTables;
      assert.deepStrictEqual(yield* sql`PRAGMA foreign_key_check`, []);
      const canonicalTables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table'
          AND name IN ('bot_templates', 'room_member_instances', 'rooms')
        ORDER BY name
      `;
      assert.deepStrictEqual(
        canonicalTables.map((table) => table.name),
        ["bot_templates", "room_member_instances", "rooms"],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it("references legacy tables only from F017 and F022", () => {
    const root = NodePath.resolve(import.meta.dirname, "..");
    const legacyTableReference =
      /_legacy_(?:rooms|room_members|room_member_threads|room_member_sessions|bots|bot_notes)\b/;
    const collect = (directory: string): string[] =>
      NodeFS.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const fullPath = NodePath.join(directory, entry.name);
        if (entry.isDirectory()) return collect(fullPath);
        if (!entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) return [];
        const source = NodeFS.readFileSync(fullPath, "utf8");
        return legacyTableReference.test(source)
          ? [NodePath.relative(root, fullPath).split(NodePath.sep).join("/")]
          : [];
      });
    assert.deepStrictEqual(collect(root).toSorted(), [
      "persistence/ForkMigrations/F017_RoomMemberInstancesAndZeroFolder.ts",
      "persistence/ForkMigrations/F022_DropLegacyTables.ts",
    ]);
  });
});
