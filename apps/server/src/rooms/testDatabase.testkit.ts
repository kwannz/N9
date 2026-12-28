// 职责：给测试提供落盘的 SQLite 库，关掉 fsync，让测试速度不受磁盘忙闲影响。
// 边界：只供测试使用，不跑迁移；要测断电或崩溃后数据是否还在，不能用它。
// 不变量：文件关闭后仍可重新打开并读到全部已提交的数据，“重启”类测试照常成立。
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

export const testDatabase = (filename: string) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = MEMORY`;
      yield* sql`PRAGMA synchronous = OFF`;
    }),
  ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename })));
