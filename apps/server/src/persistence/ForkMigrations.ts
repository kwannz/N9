// 职责：维护只属于本分支的迁移账本 fork_sql_migrations，让分支新增的表与上游账本互不干扰。
// 边界：只被 persistence/Migrations.ts 在主账本完成后调用；分支迁移文件放 ForkMigrations/ 目录。
// 不变量：迁移文件只在真正需要执行时才 import，清单与待执行检查不得加载它们；编号取自文件名 Fxxx 前缀且与 migration_id 一一对应；主账本失败时本账本不执行；重复编号被拒绝。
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
export const forkMigrations: ReadonlyArray<ForkMigration> = [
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
  ["F016_BotTemplates", () => import("./ForkMigrations/F016_BotTemplates.ts")],
  [
    "F017_RoomMemberInstancesAndZeroFolder",
    () => import("./ForkMigrations/F017_RoomMemberInstancesAndZeroFolder.ts"),
  ],
  ["F018_RoomRoundsWave1", () => import("./ForkMigrations/F018_RoomRoundsWave1.ts")],
  ["F019_ContextHub", () => import("./ForkMigrations/F019_ContextHub.ts")],
  ["F020_ContextHubSkillExpiry", () => import("./ForkMigrations/F020_ContextHubSkillExpiry.ts")],
  ["F021_ContextHubSkillSources", () => import("./ForkMigrations/F021_ContextHubSkillSources.ts")],
  ["F022_DropLegacyTables", () => import("./ForkMigrations/F022_DropLegacyTables.ts")],
  ["F023_RoomDispatch", () => import("./ForkMigrations/F023_RoomDispatch.ts")],
  ["F024_RoomDispatchUpgrade", () => import("./ForkMigrations/F024_RoomDispatchUpgrade.ts")],
  [
    "F025_RoomDispatchLiveNormalize",
    () => import("./ForkMigrations/F025_RoomDispatchLiveNormalize.ts"),
  ],
  ["F026_BotLifecycle", () => import("./ForkMigrations/F026_BotLifecycle.ts")],
  [
    "F027_ActiveShellIndexCovering",
    () => import("./ForkMigrations/F027_ActiveShellIndexCovering.ts"),
  ],
  ["F028_RoomProjectBinding", () => import("./ForkMigrations/F028_RoomProjectBinding.ts")],
  [
    "F029_RoomRuntimeModeCeilingBackfill",
    () => import("./ForkMigrations/F029_RoomRuntimeModeCeilingBackfill.ts"),
  ],
  [
    "F030_MemberModelSyncAndWakeProgress",
    () => import("./ForkMigrations/F030_MemberModelSyncAndWakeProgress.ts"),
  ],
  ["F031_RoomPendingModeRaise", () => import("./ForkMigrations/F031_RoomPendingModeRaise.ts")],
  [
    "F032_BotBerserkClaudeInstances",
    () => import("./ForkMigrations/F032_BotBerserkClaudeInstances.ts"),
  ],
];

const forkMigrationId = (name: string): number => {
  const match = /^F(\d{3})_/.exec(name);
  if (match === null) {
    throw new Error(`分支迁移文件名必须以 F001_ 形式编号：${name}`);
  }
  return Number(match[1]);
};

export const forkMigrationManifest = forkMigrations.map(
  ([name]) => [forkMigrationId(name), name] as const,
);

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

const formatForkMigrationId = (id: number) => `F${String(id).padStart(3, "0")}`;

const assertForkLedgerCompatible = Effect.fnUntraced(function* (
  entries: ReadonlyArray<ForkMigration>,
) {
  if (entries.length === 0) return;
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FORK_MIGRATIONS_TABLE}
  `;
  if (tables.length === 0) return;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM ${sql(FORK_MIGRATIONS_TABLE)} ORDER BY migration_id
  `;
  if (rows.length === 0) return;
  const recorded = new Map(rows.map((row) => [Number(row.migration_id), row.name]));
  let maxRecorded = -1;
  let maxRecordedName = "";
  for (const row of rows) {
    const id = Number(row.migration_id);
    if (id > maxRecorded) {
      maxRecorded = id;
      maxRecordedName = row.name;
    }
  }
  let maxEntryId = -1;
  let maxEntryName = "";
  for (const [name] of entries) {
    const id = forkMigrationId(name);
    if (id > maxEntryId) {
      maxEntryId = id;
      maxEntryName = name;
    }
  }
  // 与本清单有交集的账本属于同一序列；完全不重叠的自定义清单（测试/插件）另成一条序列。
  const sharesRecordedIds = entries.some(([name]) => recorded.has(forkMigrationId(name)));
  for (const [name] of entries) {
    const id = forkMigrationId(name);
    const ledgerName = recorded.get(id);
    if (ledgerName !== undefined && ledgerName !== name) {
      // 同一编号在不同构建里指向不同迁移（rebase 后重新编号）：静默跳过会让新表永远不建。
      return yield* Effect.die(
        new Error(
          `分支迁移账本与清单不一致：${formatForkMigrationId(id)} 在账本里是 ${ledgerName}，清单里是 ${name}。请重建分支账本或恢复旧编号。`,
        ),
      );
    }
    if (ledgerName === undefined && id < maxRecorded && sharesRecordedIds) {
      return yield* Effect.die(
        new Error(
          `分支迁移账本缺少 ${name}，但已记录更大的编号；该迁移会被静默跳过。请重建分支账本。`,
        ),
      );
    }
  }
  if (sharesRecordedIds && maxRecorded > maxEntryId) {
    return yield* Effect.die(
      new Error(
        `分支迁移账本版本高于当前构建：数据库已迁移至 ${formatForkMigrationId(maxRecorded)}（${maxRecordedName}），当前构建最高仅支持 ${formatForkMigrationId(maxEntryId)}（${maxEntryName}）。请升级到包含该迁移的兼容版本，或使用独立 N9CODE_HOME 启动。`,
      ),
    );
  }
});

export const checkForkMigrations = Effect.fn("checkForkMigrations")(function* (
  entries: ReadonlyArray<ForkMigration> = forkMigrations,
) {
  yield* assertForkLedgerCompatible(entries);
});

export const runForkMigrations = Effect.fn("runForkMigrations")(function* (
  entries: ReadonlyArray<ForkMigration> = forkMigrations,
) {
  yield* assertForkLedgerCompatible(entries);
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
  yield* assertForkLedgerCompatible(entries);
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
