// 职责：锁定“旧构建遇到不兼容数据库”时的退出码契约，桌面端靠它停止重启循环。
// 边界：直接对内存 SQLite 跑真实迁移检查，不启动服务器；上游账本与分支账本都要覆盖。
// 不变量：分支账本以 defect 报错且只能靠文案识别，改动 ForkMigrations.ts 的文案必须让这里失败。
import { assert, it } from "@effect/vitest";
import { SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE } from "@n9tools/contracts";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Runtime from "effect/Runtime";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import { refuseIncompatibleDatabase } from "./serverCommand.ts";

const exitCode = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) ? Runtime.getErrorExitCode(Cause.squash(exit.cause)) : undefined;

it.effect.each([
  {
    history: "a newer main migration",
    change: "INSERT INTO effect_sql_migrations (migration_id, name) VALUES (9999, 'FromTheFuture')",
  },
  {
    history: "a renamed fork migration",
    change: "UPDATE fork_sql_migrations SET name = 'F005_Renamed' WHERE migration_id = 5",
  },
  {
    history: "a missing fork migration",
    change: "DELETE FROM fork_sql_migrations WHERE migration_id = 5",
  },
  {
    history: "a newer fork migration",
    change:
      "INSERT INTO fork_sql_migrations (migration_id, name) VALUES (999, 'F999_FromTheFuture')",
  },
  {
    history: "a renamed harness migration",
    change: "UPDATE harness_sql_migrations SET name = 'H020_Renamed' WHERE migration_id = 20",
  },
  {
    history: "a missing harness migration",
    change: "DELETE FROM harness_sql_migrations WHERE migration_id = 20",
  },
  {
    history: "a newer harness migration",
    change:
      "INSERT INTO harness_sql_migrations (migration_id, name) VALUES (999, 'H999_FromTheFuture')",
  },
])("refuses $history with the incompatible database exit code", ({ change }) =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe(change);
    const exit = yield* refuseIncompatibleDatabase(runMigrations()).pipe(Effect.exit);
    assert.equal(exitCode(exit), SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("keeps failures that a retry can fix", () =>
  Effect.gen(function* () {
    const locked = new Migrator.MigrationError({ kind: "Locked", message: "Locked" });
    for (const run of [Effect.fail(locked), Effect.die(new Error("Disk is full"))]) {
      const exit = yield* refuseIncompatibleDatabase(run).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(exit));
      assert.notEqual(exitCode(exit), SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE);
    }
  }),
);
