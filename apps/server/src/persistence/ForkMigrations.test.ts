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
        [16, "F016_ScheduledTaskLinkOrigin"],
        [17, "F017_WorkflowRunLinkOrigin"],
        [18, "F018_ScheduledTaskAutoPause"],
        [19, "F019_TriggerAddressChanges"],
        [20, "F020_FolderTrust"],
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

  it.effect("fails fast when the fork ledger is ahead of the running manifest (F020 vs F010)", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const before = yield* forkHistory;
      assert.strictEqual(before.at(-1)?.[0], 20);
      assert.strictEqual(before.at(-1)?.[1], "F020_FolderTrust");

      const manifestUpToF010 = forkMigrations.slice(0, 10);
      assert.strictEqual(manifestUpToF010.at(-1)?.[0], "F010_RoomTimelineSourceMessageId");

      for (const check of [
        hasPendingForkMigrations(manifestUpToF010),
        runForkMigrations(manifestUpToF010),
        checkForkMigrations(manifestUpToF010),
      ]) {
        const exit = yield* Effect.exit(check);
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) {
          const error = Cause.squash(exit.cause);
          assert.instanceOf(error, Error);
          if (error instanceof Error) {
            assert.isTrue(error.message.startsWith("分支迁移账本"), error.message);
            assert.include(error.message, "F020");
            assert.include(error.message, "F020_FolderTrust");
            assert.include(error.message, "F010");
            assert.include(error.message, "F010_RoomTimelineSourceMessageId");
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

        // Seed F001..F010, then verify real upgrade to F015 (maxRecorded < maxEntryId).
        const manifestF010 = forkMigrations.slice(0, 10);
        const manifestF015 = forkMigrations.slice(0, 15);
        yield* runForkMigrations(manifestF010);
        assert.isFalse(yield* hasPendingForkMigrations(manifestF010));
        yield* checkForkMigrations(manifestF015);
        assert.isTrue(yield* hasPendingForkMigrations(manifestF015));
        const upgraded = yield* runForkMigrations(manifestF015);
        assert.deepStrictEqual(
          upgraded.map(([, name]) => name),
          manifestF015.slice(10).map(([name]) => name),
        );

        // Equal watermark (maxRecorded === maxEntryId).
        yield* checkForkMigrations(manifestF015);
        assert.isFalse(yield* hasPendingForkMigrations(manifestF015));
        assert.deepStrictEqual(yield* runForkMigrations(manifestF015), []);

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
        [16, "F016_ScheduledTaskLinkOrigin"],
        [17, "F017_WorkflowRunLinkOrigin"],
        [18, "F018_ScheduledTaskAutoPause"],
        [19, "F019_TriggerAddressChanges"],
        [20, "F020_FolderTrust"],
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
        [16, "F016_ScheduledTaskLinkOrigin"],
        [17, "F017_WorkflowRunLinkOrigin"],
        [18, "F018_ScheduledTaskAutoPause"],
        [19, "F019_TriggerAddressChanges"],
        [20, "F020_FolderTrust"],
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

  it("keeps fork migration names numbered from F001", () => {
    for (const [id, name] of forkMigrationManifest) {
      assert.match(name, /^F\d{3}_/);
      assert.strictEqual(Number(name.slice(1, 4)), id);
    }
  });
});
