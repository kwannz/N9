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

export const runForkMigrations = Effect.fn("runForkMigrations")(function* (
  entries: ReadonlyArray<ForkMigration> = forkMigrations,
) {
  const run = Migrator.make({})({
    loader: makeForkMigrationLoader(entries),
    table: FORK_MIGRATIONS_TABLE,
  });
  return yield* run;
});

export const hasPendingForkMigrations = Effect.fn("hasPendingForkMigrations")(function* (
  entries: ReadonlyArray<ForkMigration> = forkMigrations,
) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FORK_MIGRATIONS_TABLE}
  `;
  if (tables.length === 0) return true;
  if (entries.length === 0) return false;
  const [latest] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM ${sql(FORK_MIGRATIONS_TABLE)}
  `;
  return (latest?.id ?? 0) < Math.max(...entries.map(([name]) => forkMigrationId(name)));
});
