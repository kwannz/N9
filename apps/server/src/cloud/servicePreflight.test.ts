import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { databaseMigrationHead } from "../persistence/databaseMigrationHead.ts";
import { forkMigrationManifest } from "../persistence/ForkMigrations.ts";
import {
  HARNESS_MIGRATIONS_TABLE,
  harnessMigrationManifest,
  legacyHarnessForkManifest,
} from "../persistence/HarnessMigrations.ts";
import { BUILD_MIGRATION_HEAD, migrationManifest } from "../persistence/Migrations.ts";

import { runServicePreflight } from "./servicePreflight.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";

// regression: #13239 a stale CLI shadowing the updated one kept "updating" to itself
it.each([1])("blocks legacy launcher protocol %i with exact recovery steps", (launcherProtocol) => {
  const result = runServicePreflight({
    databasePath: "/missing/state.sqlite",
    launcherProtocol,
    version: "9.8.7",
  });

  expect(result).toMatchObject({ status: "blocked", version: "9.8.7" });
  const reason = result.status === "blocked" ? result.reason : "";
  expect(reason).toMatch(new RegExp(`\\b${launcherProtocol}\\b`));
  expect(reason).toMatch(new RegExp(`\\b${SERVICE_LAUNCHER_PROTOCOL}\\b`));
  expect(reason).toContain(
    "curl -fsSL https://raw.githubusercontent.com/kwannz/N9/main/scripts/install.sh | N9_VERSION=9.8.7 sh",
  );
  expect(reason).toContain("~/.local/bin/n9 service install");
  expect(reason).toContain("n9 --version");
  expect(reason).toContain("which -a n9");
});

// regression: #34502 every installed launcher was protocol 3, so protocol 4 blocked every remote update
it.each([3, SERVICE_LAUNCHER_PROTOCOL])(
  "is ready under launcher protocol %i and reports it back",
  (launcherProtocol) => {
    // A released server accepts a ready result only when it names that server's own protocol.
    expect(
      runServicePreflight({
        databasePath: "/missing/state.sqlite",
        launcherProtocol,
        version: "9.8.7",
      }),
    ).toEqual({ status: "ready", version: "9.8.7", launcherProtocol });
  },
);

it.layer(NodeServices.layer)("service preflight database", (it) => {
  it.effect("blocks a database that a newer build migrated", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const databasePath = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "n9-preflight-" }),
        "state.sqlite",
      );
      const db = new NodeSqlite.DatabaseSync(databasePath);
      db.exec("CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)");
      const insert = db.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
      for (const [id, name] of migrationManifest) insert.run(id, name);
      const preflight = (target = databasePath) =>
        runServicePreflight({ databasePath: target, launcherProtocol: SERVICE_LAUNCHER_PROTOCOL });

      expect(preflight().status).toBe("ready");
      expect(databaseMigrationHead(databasePath)).toBe(BUILD_MIGRATION_HEAD);

      db.prepare("UPDATE effect_sql_migrations SET name = ? WHERE migration_id = ?").run(
        "ForkMigration",
        BUILD_MIGRATION_HEAD,
      );
      const conflict = preflight();
      expect(conflict.status).toBe("blocked");
      expect(conflict.status === "blocked" ? conflict.reason : "").toContain("ForkMigration");
      db.prepare("UPDATE effect_sql_migrations SET name = ? WHERE migration_id = ?").run(
        migrationManifest.at(-1)![1],
        BUILD_MIGRATION_HEAD,
      );

      // Startup reconciles this V2 preview history, so it must not block an update.
      const preview = path.join(path.dirname(databasePath), "preview.sqlite");
      const previewDb = new NodeSqlite.DatabaseSync(preview);
      previewDb.exec(
        "CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)",
      );
      const insertPreview = previewDb.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
      for (const [id, name] of migrationManifest.filter(([id]) => id < 53)) {
        insertPreview.run(id, name);
      }
      insertPreview.run(53, "PullRequestFilesViewed");
      insertPreview.run(54, "OrchestrationV2");
      insertPreview.run(55, "RemoveRedundantProjectionIndexes");
      previewDb.close();
      expect(preflight(preview).status).toBe("ready");

      const makeForkDatabase = (name: string, rows: ReadonlyArray<readonly [number, string]>) => {
        const pathname = path.join(path.dirname(databasePath), `${name}.sqlite`);
        const forkDb = new NodeSqlite.DatabaseSync(pathname);
        forkDb.exec(
          "CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)",
        );
        const insertMain = forkDb.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
        for (const [id, migrationName] of migrationManifest) insertMain.run(id, migrationName);
        forkDb.exec(
          "CREATE TABLE fork_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)",
        );
        const insertFork = forkDb.prepare("INSERT INTO fork_sql_migrations VALUES (?, ?)");
        for (const [id, migrationName] of rows) insertFork.run(id, migrationName);
        forkDb.close();
        return pathname;
      };
      const futureForkId = forkMigrationManifest.at(-1)![0] + 1;
      const forkFuture = preflight(
        makeForkDatabase("fork-future", [
          [1, "F001_ForkLedgerBaseline"],
          [futureForkId, "F021_FromNightly"],
        ]),
      );
      expect(forkFuture.status).toBe("blocked");
      expect(forkFuture.status === "blocked" ? forkFuture.reason : "").toContain(
        `${futureForkId}_F021_FromNightly`,
      );
      const forkHole = preflight(
        makeForkDatabase("fork-hole", [
          [1, "F001_ForkLedgerBaseline"],
          [2, "F002_LocalIssues"],
          [3, "F003_Rooms"],
          [4, "F004_RoomContext"],
          [6, "F006_RoomSummaryPins"],
          [10, "F010_RoomTimelineSourceMessageId"],
        ]),
      );
      expect(forkHole.status).toBe("blocked");
      expect(forkHole.status === "blocked" ? forkHole.reason : "").toContain(
        "5_F005_DynamicWorkflows",
      );
      const [lastForkId, lastForkName] = forkMigrationManifest.at(-1)!;
      const forkMaxRenamed = preflight(
        makeForkDatabase(
          "fork-max-renamed",
          forkMigrationManifest.map(([id, name]) =>
            id === lastForkId ? ([id, "F000_OldRenamed"] as const) : ([id, name] as const),
          ),
        ),
      );
      expect(forkMaxRenamed.status).toBe("blocked");
      expect(forkMaxRenamed.status === "blocked" ? forkMaxRenamed.reason : "").toContain(
        `${lastForkId}_${lastForkName}`,
      );
      expect(
        preflight(
          makeForkDatabase("fork-pending", [
            [1, "F001_ForkLedgerBaseline"],
            [2, "F002_LocalIssues"],
          ]),
        ).status,
      ).toBe("ready");

      // Legacy N9-Harness databases (F001..F015 + F016_BotTemplates..F028/F032) are allowed to upgrade via atomic split.
      const legacyF028 = makeForkDatabase("legacy-harness-f028", [
        ...forkMigrationManifest.slice(0, 15),
        ...legacyHarnessForkManifest.filter(([id]) => id <= 28),
      ]);
      expect(preflight(legacyF028).status).toBe("ready");
      const legacyF032 = makeForkDatabase("legacy-harness-f032", [
        ...forkMigrationManifest.slice(0, 15),
        ...legacyHarnessForkManifest,
      ]);
      expect(preflight(legacyF032).status).toBe("ready");

      // Corrupted or ahead-of-build legacy N9-Harness ledgers must be blocked before migration.
      const legacyCorrupt = makeForkDatabase("legacy-harness-corrupt", [
        ...forkMigrationManifest.slice(0, 15),
        [16, "F016_BotTemplates"],
        [18, "F018_RoomRoundsWave1"],
      ]);
      expect(preflight(legacyCorrupt).status).toBe("blocked");
      const legacyFuture = makeForkDatabase("legacy-harness-future", [
        ...forkMigrationManifest.slice(0, 15),
        ...legacyHarnessForkManifest,
        [33, "F033_FutureLegacy"],
      ]);
      expect(preflight(legacyFuture).status).toBe("blocked");

      // Dual-ledger harness_sql_migrations downgrade/hole protection.
      const makeDualLedgerDatabase = (
        name: string,
        harnessRows: ReadonlyArray<readonly [number, string]>,
      ) => {
        const pathname = makeForkDatabase(name, forkMigrationManifest);
        const dualDb = new NodeSqlite.DatabaseSync(pathname);
        dualDb.exec(
          `CREATE TABLE ${HARNESS_MIGRATIONS_TABLE} (migration_id INTEGER PRIMARY KEY, name TEXT)`,
        );
        const insertHarness = dualDb.prepare(
          `INSERT INTO ${HARNESS_MIGRATIONS_TABLE} VALUES (?, ?)`,
        );
        for (const [id, migrationName] of harnessRows) insertHarness.run(id, migrationName);
        dualDb.close();
        return pathname;
      };
      expect(preflight(makeDualLedgerDatabase("dual-ready", harnessMigrationManifest)).status).toBe(
        "ready",
      );
      const futureHarnessId = harnessMigrationManifest.at(-1)![0] + 1;
      const harnessFuture = preflight(
        makeDualLedgerDatabase("harness-future", [
          ...harnessMigrationManifest,
          [futureHarnessId, "H033_FromNightly"],
        ]),
      );
      expect(harnessFuture.status).toBe("blocked");
      expect(harnessFuture.status === "blocked" ? harnessFuture.reason : "").toContain(
        `${futureHarnessId}_H033_FromNightly`,
      );
      const harnessHole = preflight(
        makeDualLedgerDatabase(
          "harness-hole",
          harnessMigrationManifest.filter(([id]) => id !== 20),
        ),
      );
      expect(harnessHole.status).toBe("blocked");
      expect(harnessHole.status === "blocked" ? harnessHole.reason : "").toContain(
        "20_H020_ContextHubSkillExpiry",
      );

      const newerId = BUILD_MIGRATION_HEAD + 1;
      insert.run(newerId, "FromNightly");
      db.close();
      const result = preflight();
      expect(result.status).toBe("blocked");
      expect(result.status === "blocked" ? result.reason : "").toContain(`${newerId}_FromNightly`);
      // The first V2 start would import the incompatible state.sqlite above.
      expect(preflight(path.join(path.dirname(databasePath), "statev2.sqlite"))).toEqual(result);
      // Servers report this head, so clients see a database a newer build migrated.
      expect(databaseMigrationHead(databasePath)).toBe(newerId);

      // A database that exists but cannot be read has an unknown history, so it blocks.
      const unreadable = path.join(path.dirname(databasePath), "unreadable.sqlite");
      yield* fs.writeFileString(unreadable, "not a database");
      expect(databaseMigrationHead(unreadable)).toBeUndefined();
      expect(preflight(unreadable).status).toBe("blocked");
      // A missing database is a fresh install.
      expect(databaseMigrationHead(path.join(path.dirname(databasePath), "missing.sqlite"))).toBe(
        BUILD_MIGRATION_HEAD,
      );
    }),
  );
});
