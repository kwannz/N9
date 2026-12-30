// 职责：维护 N9-Harness 私有迁移账本 harness_sql_migrations，并负责将旧版混写在 fork_sql_migrations 里的 F016..F032 一次性原子切分。
// 边界：只被 persistence/Migrations.ts、ForkMigrations.ts 与 cloud/servicePreflight.ts 调用；私有迁移文件放 HarnessMigrations/ 目录。
// 不变量：迁移文件只在真正需要执行时才 import；编号取自文件名 Hxxx 前缀且与 migration_id 一一对应；老库切分必须严格通过白名单且在单事务完成；重复编号、空洞或降级必须拒绝。
import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

export const HARNESS_MIGRATIONS_TABLE = "harness_sql_migrations";
const LEGACY_HARNESS_FORK_SPLIT_START_ID = 16;

const FORK_MIGRATIONS_TABLE_NAME = "fork_sql_migrations";

const UPSTREAM_FORK_PREFIX_MANIFEST: ReadonlyArray<readonly [id: number, name: string]> = [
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
];

export type HarnessMigration = readonly [
  name: string,
  load: () => Promise<{
    readonly default: Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>;
  }>,
];

export const harnessMigrations: ReadonlyArray<HarnessMigration> = [
  ["H016_BotTemplates", () => import("./HarnessMigrations/H016_BotTemplates.ts")],
  [
    "H017_RoomMemberInstancesAndZeroFolder",
    () => import("./HarnessMigrations/H017_RoomMemberInstancesAndZeroFolder.ts"),
  ],
  ["H018_RoomRoundsWave1", () => import("./HarnessMigrations/H018_RoomRoundsWave1.ts")],
  ["H019_ContextHub", () => import("./HarnessMigrations/H019_ContextHub.ts")],
  ["H020_ContextHubSkillExpiry", () => import("./HarnessMigrations/H020_ContextHubSkillExpiry.ts")],
  [
    "H021_ContextHubSkillSources",
    () => import("./HarnessMigrations/H021_ContextHubSkillSources.ts"),
  ],
  ["H022_DropLegacyTables", () => import("./HarnessMigrations/H022_DropLegacyTables.ts")],
  ["H023_RoomDispatch", () => import("./HarnessMigrations/H023_RoomDispatch.ts")],
  ["H024_RoomDispatchUpgrade", () => import("./HarnessMigrations/H024_RoomDispatchUpgrade.ts")],
  [
    "H025_RoomDispatchLiveNormalize",
    () => import("./HarnessMigrations/H025_RoomDispatchLiveNormalize.ts"),
  ],
  ["H026_BotLifecycle", () => import("./HarnessMigrations/H026_BotLifecycle.ts")],
  [
    "H027_ActiveShellIndexCovering",
    () => import("./HarnessMigrations/H027_ActiveShellIndexCovering.ts"),
  ],
  ["H028_RoomProjectBinding", () => import("./HarnessMigrations/H028_RoomProjectBinding.ts")],
  [
    "H029_RoomRuntimeModeCeilingBackfill",
    () => import("./HarnessMigrations/H029_RoomRuntimeModeCeilingBackfill.ts"),
  ],
  [
    "H030_MemberModelSyncAndWakeProgress",
    () => import("./HarnessMigrations/H030_MemberModelSyncAndWakeProgress.ts"),
  ],
  ["H031_RoomPendingModeRaise", () => import("./HarnessMigrations/H031_RoomPendingModeRaise.ts")],
  [
    "H032_BotBerserkClaudeInstances",
    () => import("./HarnessMigrations/H032_BotBerserkClaudeInstances.ts"),
  ],
  ["H033_RoomTaskLedger", () => import("./HarnessMigrations/H033_RoomTaskLedger.ts")],
];

const harnessMigrationId = (name: string): number => {
  const match = /^H(\d{3})_/.exec(name);
  if (match === null) {
    throw new Error(`Harness 迁移文件名必须以 H016_ 形式编号：${name}`);
  }
  return Number(match[1]);
};

const formatHarnessMigrationId = (id: number) => `H${String(id).padStart(3, "0")}`;
const formatForkMigrationId = (id: number) => `F${String(id).padStart(3, "0")}`;

export const harnessMigrationManifest = harnessMigrations.map(
  ([name]) => [harnessMigrationId(name), name] as const,
);

// 仅覆盖历史混写在 fork_sql_migrations 里的 16..32；未来新增 H033+ 绝不会出现在旧表里。
export const legacyHarnessForkManifest: ReadonlyArray<readonly [id: number, name: string]> =
  harnessMigrationManifest
    .filter(([id]) => id >= LEGACY_HARNESS_FORK_SPLIT_START_ID && id <= 32)
    .map(([id, name]) => [id, `F${name.slice(1)}`] as const);

const legacyHarnessForkById = new Map<number, string>(legacyHarnessForkManifest);

export interface LedgerMigrationRow {
  readonly id: number;
  readonly name: string;
}

export interface LegacyHarnessMigrationEntry {
  readonly id: number;
  readonly legacyName: string;
  readonly harnessName: string;
}

export type LegacyHarnessForkClassification =
  | { readonly kind: "none" }
  | {
      readonly kind: "legacy_ready";
      readonly forkRowsBeforeSplit: ReadonlyArray<LedgerMigrationRow>;
      readonly legacyHarnessRows: ReadonlyArray<LegacyHarnessMigrationEntry>;
    }
  | { readonly kind: "invalid"; readonly reason: string };

export const classifyLegacyHarnessForkRows = (
  forkRows: ReadonlyArray<LedgerMigrationRow>,
  harnessTableExists: boolean,
): LegacyHarnessForkClassification => {
  if (harnessTableExists) return { kind: "none" };
  const row16 = forkRows.find((row) => row.id === LEGACY_HARNESS_FORK_SPLIT_START_ID);
  if (row16 === undefined || row16.name !== "F016_BotTemplates") {
    return { kind: "none" };
  }

  const beforeSplit = forkRows
    .filter((row) => row.id < LEGACY_HARNESS_FORK_SPLIT_START_ID)
    .toSorted((left, right) => left.id - right.id);
  const beforeById = new Map(beforeSplit.map((row) => [row.id, row.name]));
  for (const [id, expectedName] of UPSTREAM_FORK_PREFIX_MANIFEST) {
    const actual = beforeById.get(id);
    if (actual !== expectedName) {
      return {
        kind: "invalid",
        reason: `分支迁移账本待切分前缀不一致：${formatForkMigrationId(id)} 在账本里是 ${actual ?? "缺失"}，预期是 ${expectedName}。请检查或恢复数据库后再启动。`,
      };
    }
  }

  const legacyRows = forkRows
    .filter((row) => row.id >= LEGACY_HARNESS_FORK_SPLIT_START_ID)
    .toSorted((left, right) => left.id - right.id);
  const legacyHarnessRows: Array<LegacyHarnessMigrationEntry> = [];
  for (const [index, row] of legacyRows.entries()) {
    const expectedId = LEGACY_HARNESS_FORK_SPLIT_START_ID + index;
    if (row.id !== expectedId) {
      const missingName =
        legacyHarnessForkById.get(expectedId) ?? formatForkMigrationId(expectedId);
      return {
        kind: "invalid",
        reason: `分支迁移账本待切分历史缺少 ${missingName}，但已记录更大的编号 ${formatForkMigrationId(row.id)}（${row.name}）。请检查或恢复数据库后再启动。`,
      };
    }
    const expectedName = legacyHarnessForkById.get(expectedId);
    if (expectedName === undefined) {
      return {
        kind: "invalid",
        reason: `分支迁移账本版本高于当前构建：旧账本包含未知 Harness 迁移 ${formatForkMigrationId(row.id)}（${row.name}）。请升级到兼容版本，或使用独立 N9CODE_HOME 启动。`,
      };
    }
    if (row.name !== expectedName) {
      return {
        kind: "invalid",
        reason: `分支迁移账本与历史 Harness 清单不一致：${formatForkMigrationId(row.id)} 在账本里是 ${row.name}，预期是 ${expectedName}。请检查或恢复数据库后再启动。`,
      };
    }
    legacyHarnessRows.push({
      id: row.id,
      legacyName: row.name,
      harnessName: `H${row.name.slice(1)}`,
    });
  }

  return {
    kind: "legacy_ready",
    forkRowsBeforeSplit: beforeSplit,
    legacyHarnessRows,
  };
};

const makeHarnessMigrationLoader = (entries: ReadonlyArray<HarnessMigration>) =>
  Effect.succeed(
    entries
      .map(([name, load]) => [harnessMigrationId(name), name, Effect.promise(load)] as const)
      .sort(([left], [right]) => left - right),
  );

const preloadHarnessMigration = (name: string, load: () => Promise<unknown>) =>
  Effect.tryPromise({
    try: load,
    catch: (cause) =>
      new Migrator.MigrationError({
        kind: "ImportError",
        message: `Could not import migration "${name}"\n\n${cause}`,
      }),
  });

export const preloadHarnessMigrations = Effect.forEach(
  harnessMigrations,
  ([name, load]) => preloadHarnessMigration(name, load),
  { concurrency: "unbounded", discard: true },
);

const assertRecordedRowsCompatible = Effect.fnUntraced(function* (
  rows: ReadonlyArray<LedgerMigrationRow>,
  entries: ReadonlyArray<HarnessMigration>,
) {
  if (rows.length === 0) return;
  const recorded = new Map(rows.map((row) => [row.id, row.name]));
  let maxRecorded = -1;
  let maxRecordedName = "";
  for (const row of rows) {
    if (row.id > maxRecorded) {
      maxRecorded = row.id;
      maxRecordedName = row.name;
    }
  }
  let maxEntryId = -1;
  let maxEntryName = "";
  for (const [name] of entries) {
    const id = harnessMigrationId(name);
    if (id > maxEntryId) {
      maxEntryId = id;
      maxEntryName = name;
    }
  }
  const sharesRecordedIds = entries.some(([name]) => recorded.has(harnessMigrationId(name)));
  for (const [name] of entries) {
    const id = harnessMigrationId(name);
    const ledgerName = recorded.get(id);
    if (ledgerName !== undefined && ledgerName !== name) {
      return yield* Effect.die(
        new Error(
          `Harness 迁移账本与清单不一致：${formatHarnessMigrationId(id)} 在账本里是 ${ledgerName}，清单里是 ${name}。请重建 Harness 账本或恢复旧编号。`,
        ),
      );
    }
    if (ledgerName === undefined && id < maxRecorded && sharesRecordedIds) {
      return yield* Effect.die(
        new Error(
          `Harness 迁移账本缺少 ${name}，但已记录更大的编号；该迁移会被静默跳过。请重建 Harness 账本。`,
        ),
      );
    }
  }
  if (sharesRecordedIds && maxRecorded > maxEntryId) {
    return yield* Effect.die(
      new Error(
        `Harness 迁移账本版本高于当前构建：数据库已迁移至 ${formatHarnessMigrationId(maxRecorded)}（${maxRecordedName}），当前构建最高仅支持 ${formatHarnessMigrationId(maxEntryId)}（${maxEntryName}）。请升级到包含该迁移的兼容版本，或使用独立 N9CODE_HOME 启动。`,
      ),
    );
  }
});

const assertHarnessLedgerCompatible = Effect.fnUntraced(function* (
  entries: ReadonlyArray<HarnessMigration>,
) {
  if (entries.length === 0) return;
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${HARNESS_MIGRATIONS_TABLE}
  `;
  if (tables.length === 0) {
    const forkTables = yield* sql`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FORK_MIGRATIONS_TABLE_NAME}
    `;
    if (forkTables.length === 0) return;
    const forkRows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
      SELECT migration_id, name FROM ${sql(FORK_MIGRATIONS_TABLE_NAME)} ORDER BY migration_id
    `;
    const classification = classifyLegacyHarnessForkRows(
      forkRows.map((row) => ({ id: Number(row.migration_id), name: row.name })),
      false,
    );
    if (classification.kind === "invalid") {
      return yield* Effect.die(new Error(classification.reason));
    }
    if (classification.kind === "legacy_ready") {
      yield* assertRecordedRowsCompatible(
        classification.legacyHarnessRows.map((row) => ({
          id: row.id,
          name: row.harnessName,
        })),
        entries,
      );
    }
    return;
  }
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM ${sql(HARNESS_MIGRATIONS_TABLE)} ORDER BY migration_id
  `;
  yield* assertRecordedRowsCompatible(
    rows.map((row) => ({ id: Number(row.migration_id), name: row.name })),
    entries,
  );
});

export const migrateLegacyHarnessLedger = Effect.fn("migrateLegacyHarnessLedger")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const forkTables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FORK_MIGRATIONS_TABLE_NAME}
  `;
  if (forkTables.length === 0) return false;
  const harnessTables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${HARNESS_MIGRATIONS_TABLE}
  `;
  if (harnessTables.length > 0) return false;

  const forkRows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM ${sql(FORK_MIGRATIONS_TABLE_NAME)} ORDER BY migration_id
  `;
  const classification = classifyLegacyHarnessForkRows(
    forkRows.map((row) => ({ id: Number(row.migration_id), name: row.name })),
    false,
  );
  if (classification.kind === "none") return false;
  if (classification.kind === "invalid") {
    return yield* Effect.die(new Error(classification.reason));
  }

  const createdAtColumns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('fork_sql_migrations') WHERE name = 'created_at'
  `;
  const hasCreatedAt = createdAtColumns.length > 0;

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        CREATE TABLE IF NOT EXISTS ${sql(HARNESS_MIGRATIONS_TABLE)} (
          migration_id integer PRIMARY KEY NOT NULL,
          created_at datetime NOT NULL DEFAULT current_timestamp,
          name text NOT NULL
        )
      `;
      if (hasCreatedAt) {
        for (const row of classification.legacyHarnessRows) {
          yield* sql`
            INSERT INTO ${sql(HARNESS_MIGRATIONS_TABLE)} (migration_id, created_at, name)
            SELECT migration_id, COALESCE(created_at, current_timestamp), ${row.harnessName}
            FROM ${sql(FORK_MIGRATIONS_TABLE_NAME)}
            WHERE migration_id = ${row.id}
          `;
        }
      } else {
        for (const row of classification.legacyHarnessRows) {
          yield* sql`
            INSERT INTO ${sql(HARNESS_MIGRATIONS_TABLE)} (migration_id, name)
            VALUES (${row.id}, ${row.harnessName})
          `;
        }
      }
      yield* sql`
        DELETE FROM ${sql(FORK_MIGRATIONS_TABLE_NAME)}
        WHERE migration_id >= ${LEGACY_HARNESS_FORK_SPLIT_START_ID}
      `;
    }),
  );
  return true;
});

export const checkHarnessMigrations = Effect.fn("checkHarnessMigrations")(function* (
  entries: ReadonlyArray<HarnessMigration> = harnessMigrations,
) {
  yield* assertHarnessLedgerCompatible(entries);
});

export const runHarnessMigrations = Effect.fn("runHarnessMigrations")(function* (
  entries: ReadonlyArray<HarnessMigration> = harnessMigrations,
) {
  yield* assertHarnessLedgerCompatible(entries);
  if (entries.some(([name]) => name === "H016_BotTemplates")) {
    yield* migrateLegacyHarnessLedger();
  }
  const run = Migrator.make({})({
    loader: makeHarnessMigrationLoader(entries),
    table: HARNESS_MIGRATIONS_TABLE,
  });
  return yield* run;
});

export const hasPendingHarnessMigrations = Effect.fn("hasPendingHarnessMigrations")(function* (
  entries: ReadonlyArray<HarnessMigration> = harnessMigrations,
) {
  if (entries.length === 0) return false;
  yield* assertHarnessLedgerCompatible(entries);
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${HARNESS_MIGRATIONS_TABLE}
  `;
  if (tables.length === 0) {
    // Disjoint custom fork ledgers (e.g. plugin/test IDs 101+) never ran F001..F015 and do not use Harness migrations.
    const forkTables = yield* sql`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FORK_MIGRATIONS_TABLE_NAME}
    `;
    if (forkTables.length > 0) {
      const forkRows = yield* sql<{ readonly migration_id: number }>`
        SELECT migration_id FROM ${sql(FORK_MIGRATIONS_TABLE_NAME)}
      `;
      if (
        forkRows.length > 0 &&
        !forkRows.some((row) => Number(row.migration_id) >= 1 && Number(row.migration_id) <= 20)
      ) {
        return false;
      }
    }
    return true;
  }
  const rows = yield* sql<{ readonly migration_id: number }>`
    SELECT migration_id FROM ${sql(HARNESS_MIGRATIONS_TABLE)}
  `;
  const maxRecorded =
    rows.length === 0 ? -1 : Math.max(...rows.map((row) => Number(row.migration_id)));
  return entries.some(([name]) => harnessMigrationId(name) > maxRecorded);
});
