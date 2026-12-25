// 职责：维护只属于本分支的迁移账本 fork_sql_migrations，让分支新增的表与上游账本互不干扰。
// 边界：只被 persistence/Migrations.ts 在主账本完成后调用；分支迁移文件放 ForkMigrations/ 目录。
// 不变量：迁移文件只在真正需要执行时才 import，清单与待执行检查不得加载它们；编号取自文件名 Fxxx 前缀且与 migration_id 一一对应；主账本失败时本账本不执行；重复编号被拒绝；账本领先、改名或缺号时与主账本一样以 MigrationError BadState 拒绝启动。
import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

export const FORK_MIGRATIONS_TABLE = "fork_sql_migrations";

export type ForkMigration = readonly [
  name: string,
  load: () => Promise<{
    readonly default: Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>;
  }>,
];

// F001 是账本基线，保证空账本也能被创建并留下可审计的第一行。
const forkMigrations: ReadonlyArray<ForkMigration> = [
  ["F001_ForkLedgerBaseline", () => Promise.resolve({ default: Effect.void })],
  ["F002_LocalIssues", () => import("./ForkMigrations/F002_LocalIssues.ts")],
  ["F003_Rooms", () => import("./ForkMigrations/F003_Rooms.ts")],
  ["F004_RoomContext", () => import("./ForkMigrations/F004_RoomContext.ts")],

  ["F005_DynamicWorkflows", () => import("./ForkMigrations/F005_DynamicWorkflows.ts")],

  ["F006_RoomSummaryPins", () => import("./ForkMigrations/F006_RoomSummaryPins.ts")],
  ["F007_SummaryOpenAsks", () => import("./ForkMigrations/F007_SummaryOpenAsks.ts")],
  ["F008_RoomTimelineIndex", () => import("./ForkMigrations/F008_RoomTimelineIndex.ts")],
  ["F009_OrchHotPathIndexes", () => import("./ForkMigrations/F009_OrchHotPathIndexes.ts")],
  [
    "F010_RoomTimelineSourceMessageId",
    () => import("./ForkMigrations/F010_RoomTimelineSourceMessageId.ts"),
  ],
  ["F011_RoomFoldersAdminBots", () => import("./ForkMigrations/F011_RoomFoldersAdminBots.ts")],
  ["F012_RoomArchive", () => import("./ForkMigrations/F012_RoomArchive.ts")],
  [
    "F013_ScheduledTaskRoomTarget",
    () => import("./ForkMigrations/F013_ScheduledTaskRoomTarget.ts"),
  ],
  ["F014_RoomMemberHeartbeat", () => import("./ForkMigrations/F014_RoomMemberHeartbeat.ts")],
  ["F015_RoomPosts", () => import("./ForkMigrations/F015_RoomPosts.ts")],
];

const forkMigrationId = (name: string): number => {
  const match = /^F(\d{3})_/.exec(name);
  if (match === null) {
    throw new Error(`分支迁移文件名必须以 F001_ 形式编号：${name}`);
  }
  return Number(match[1]);
};

const manifestOf = (entries: ReadonlyArray<ForkMigration>) =>
  entries.map(([name]) => [forkMigrationId(name), name] as const);

export const forkMigrationManifest = manifestOf(forkMigrations);

const makeForkMigrationLoader = (entries: ReadonlyArray<ForkMigration>) =>
  Effect.succeed(
    entries
      .map(([name, load]) => [forkMigrationId(name), name, Effect.promise(load)] as const)
      .sort(([left], [right]) => left - right),
  );

export const preloadMigration = (name: string, load: () => Promise<unknown>) =>
  Effect.tryPromise({
    try: load,
    catch: (cause) =>
      new Migrator.MigrationError({
        kind: "ImportError",
        message: `Could not import migration "${name}"\n\n${cause}`,
      }),
  });

export const preloadForkMigrations = Effect.forEach(
  forkMigrations,
  ([name, load]) => preloadMigration(name, load),
  { concurrency: "unbounded", discard: true },
);

type ForkLedgerRow = { readonly id: number; readonly name: string };

/** Why this build cannot use the recorded fork ledger, or undefined when it can. */
export function forkLedgerRefusal(
  rows: ReadonlyArray<ForkLedgerRow>,
  manifest: ReadonlyArray<readonly [id: number, name: string]> = forkMigrationManifest,
): string | undefined {
  const recorded = new Map(rows.map((row) => [row.id, row.name]));
  // 与本清单有交集的账本属于同一序列；完全不重叠的自定义清单（测试/插件）另成一条序列。
  if (!manifest.some(([id]) => recorded.has(id))) return undefined;
  const latestKnown = Math.max(...manifest.map(([id]) => id));
  const newer = rows.findLast(({ id }) => id > latestKnown);
  if (newer !== undefined) {
    return `This N9 build does not support database fork migration ${newer.id}_${newer.name}. Its latest fork migration is ${latestKnown}. Start the build that wrote the database or update to a release that includes this migration.`;
  }
  const latestRecorded = Math.max(...recorded.keys());
  for (const [id, name] of manifest) {
    const actual = recorded.get(id);
    // Migrator 只执行大于最高记录的编号：改名或空洞会让新表永远不建。
    if (id <= latestRecorded && actual !== name) {
      return `This database's fork migration history would skip ${id}_${name} (recorded: ${actual ?? "nothing"}). Start the build that wrote it, or report this fork migration history so an upgrade path can be added.`;
    }
  }
  return undefined;
}

export const checkForkMigrations = Effect.fn("checkForkMigrations")(function* (
  entries: ReadonlyArray<ForkMigration> = forkMigrations,
) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FORK_MIGRATIONS_TABLE}
  `;
  if (tables.length === 0) return;
  const rows = yield* sql<ForkLedgerRow>`
    SELECT migration_id AS id, name FROM ${sql(FORK_MIGRATIONS_TABLE)} ORDER BY migration_id
  `;
  const reason = forkLedgerRefusal(rows, manifestOf(entries));
  if (reason !== undefined) {
    return yield* new Migrator.MigrationError({ kind: "BadState", message: reason });
  }
});

export const runForkMigrations = Effect.fn("runForkMigrations")(function* (
  entries: ReadonlyArray<ForkMigration> = forkMigrations,
) {
  yield* checkForkMigrations(entries);
  const run = Migrator.make({})({
    loader: makeForkMigrationLoader(entries),
    table: FORK_MIGRATIONS_TABLE,
  });
  return yield* run;
});

export const hasPendingForkMigrations = Effect.fn("hasPendingForkMigrations")(function* (
  entries: ReadonlyArray<ForkMigration> = forkMigrations,
) {
  if (entries.length === 0) return false;
  yield* checkForkMigrations(entries);
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FORK_MIGRATIONS_TABLE}
  `;
  if (tables.length === 0) return true;
  const rows = yield* sql<{ readonly migration_id: number }>`
    SELECT migration_id FROM ${sql(FORK_MIGRATIONS_TABLE)}
  `;
  const maxRecorded =
    rows.length === 0 ? -1 : Math.max(...rows.map((row) => Number(row.migration_id)));
  return entries.some(([name]) => forkMigrationId(name) > maxRecorded);
});
