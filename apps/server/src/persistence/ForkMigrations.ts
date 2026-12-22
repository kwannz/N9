// 职责：维护只属于本分支的迁移账本 fork_sql_migrations，让分支新增的表与上游账本互不干扰。
// 边界：只被 persistence/Migrations.ts 在主账本完成后调用；分支迁移文件放 ForkMigrations/ 目录。
// 不变量：编号取自文件名 Fxxx 前缀且与 migration_id 一一对应；主账本失败时本账本不执行；重复编号被拒绝。
import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import F002_LocalIssues from "./ForkMigrations/F002_LocalIssues.ts";
import F003_Rooms from "./ForkMigrations/F003_Rooms.ts";
import F004_RoomContext from "./ForkMigrations/F004_RoomContext.ts";
import F006_RoomSummaryPins from "./ForkMigrations/F006_RoomSummaryPins.ts";
import F007_SummaryOpenAsks from "./ForkMigrations/F007_SummaryOpenAsks.ts";
import F008_RoomTimelineIndex from "./ForkMigrations/F008_RoomTimelineIndex.ts";
import F009_OrchHotPathIndexes from "./ForkMigrations/F009_OrchHotPathIndexes.ts";
import F010_RoomTimelineSourceMessageId from "./ForkMigrations/F010_RoomTimelineSourceMessageId.ts";
import F011_RoomFoldersAdminBots from "./ForkMigrations/F011_RoomFoldersAdminBots.ts";
import F012_RoomArchive from "./ForkMigrations/F012_RoomArchive.ts";
import F013_ScheduledTaskRoomTarget from "./ForkMigrations/F013_ScheduledTaskRoomTarget.ts";
import F014_RoomMemberHeartbeat from "./ForkMigrations/F014_RoomMemberHeartbeat.ts";
import F015_RoomPosts from "./ForkMigrations/F015_RoomPosts.ts";
import F016_BotTemplates from "./ForkMigrations/F016_BotTemplates.ts";
import F017_RoomMemberInstancesAndZeroFolder from "./ForkMigrations/F017_RoomMemberInstancesAndZeroFolder.ts";
import F018_RoomRoundsWave1 from "./ForkMigrations/F018_RoomRoundsWave1.ts";
import F019_ContextHub from "./ForkMigrations/F019_ContextHub.ts";
import F020_ContextHubSkillExpiry from "./ForkMigrations/F020_ContextHubSkillExpiry.ts";
import F021_ContextHubSkillSources from "./ForkMigrations/F021_ContextHubSkillSources.ts";
import F022_DropLegacyTables from "./ForkMigrations/F022_DropLegacyTables.ts";
import F023_RoomDispatch from "./ForkMigrations/F023_RoomDispatch.ts";
import F024_RoomDispatchUpgrade from "./ForkMigrations/F024_RoomDispatchUpgrade.ts";
import F025_RoomDispatchLiveNormalize from "./ForkMigrations/F025_RoomDispatchLiveNormalize.ts";
import F026_BotLifecycle from "./ForkMigrations/F026_BotLifecycle.ts";

import F005_DynamicWorkflows from "./ForkMigrations/F005_DynamicWorkflows.ts";

export const FORK_MIGRATIONS_TABLE = "fork_sql_migrations";

export type ForkMigration = readonly [
  name: string,
  migration: Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>,
];

// F001 是账本基线，保证空账本也能被创建并留下可审计的第一行。
export const forkMigrations: ReadonlyArray<ForkMigration> = [
  ["F001_ForkLedgerBaseline", Effect.void],
  ["F002_LocalIssues", F002_LocalIssues],
  ["F003_Rooms", F003_Rooms],
  ["F004_RoomContext", F004_RoomContext],

  ["F005_DynamicWorkflows", F005_DynamicWorkflows],

  ["F006_RoomSummaryPins", F006_RoomSummaryPins],
  ["F007_SummaryOpenAsks", F007_SummaryOpenAsks],
  ["F008_RoomTimelineIndex", F008_RoomTimelineIndex],
  ["F009_OrchHotPathIndexes", F009_OrchHotPathIndexes],
  ["F010_RoomTimelineSourceMessageId", F010_RoomTimelineSourceMessageId],
  ["F011_RoomFoldersAdminBots", F011_RoomFoldersAdminBots],
  ["F012_RoomArchive", F012_RoomArchive],
  ["F013_ScheduledTaskRoomTarget", F013_ScheduledTaskRoomTarget],
  ["F014_RoomMemberHeartbeat", F014_RoomMemberHeartbeat],
  ["F015_RoomPosts", F015_RoomPosts],
  ["F016_BotTemplates", F016_BotTemplates],
  ["F017_RoomMemberInstancesAndZeroFolder", F017_RoomMemberInstancesAndZeroFolder],
  ["F018_RoomRoundsWave1", F018_RoomRoundsWave1],
  ["F019_ContextHub", F019_ContextHub],
  ["F020_ContextHubSkillExpiry", F020_ContextHubSkillExpiry],
  ["F021_ContextHubSkillSources", F021_ContextHubSkillSources],
  ["F022_DropLegacyTables", F022_DropLegacyTables],
  ["F023_RoomDispatch", F023_RoomDispatch],
  ["F024_RoomDispatchUpgrade", F024_RoomDispatchUpgrade],
  ["F025_RoomDispatchLiveNormalize", F025_RoomDispatchLiveNormalize],
  ["F026_BotLifecycle", F026_BotLifecycle],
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
      .map(([name, migration]) => [forkMigrationId(name), name, Effect.succeed(migration)] as const)
      .sort(([left], [right]) => left - right),
  );

const assertForkLedgerCompatible = Effect.fnUntraced(function* (
  entries: ReadonlyArray<ForkMigration>,
) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FORK_MIGRATIONS_TABLE}
  `;
  if (tables.length === 0) return;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM ${sql(FORK_MIGRATIONS_TABLE)} ORDER BY migration_id
  `;
  const recorded = new Map(rows.map((row) => [Number(row.migration_id), row.name]));
  const maxRecorded = Math.max(0, ...recorded.keys());
  // 与本清单有交集的账本属于同一序列；完全不重叠的自定义清单（测试/插件）另成一条序列。
  const sharesRecordedIds = entries.some(([name]) => recorded.has(forkMigrationId(name)));
  for (const [name] of entries) {
    const id = forkMigrationId(name);
    const ledgerName = recorded.get(id);
    if (ledgerName !== undefined && ledgerName !== name) {
      // 同一编号在不同构建里指向不同迁移（rebase 后重新编号）：静默跳过会让新表永远不建。
      return yield* Effect.die(
        new Error(
          `分支迁移账本与清单不一致：F${String(id).padStart(3, "0")} 在账本里是 ${ledgerName}，清单里是 ${name}。请重建分支账本或恢复旧编号。`,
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
