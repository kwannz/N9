// 职责：合并 issue 与 pull request 关联线程查询的共同投影、过滤、解码骨架。
// 边界与依赖：只读 SQLite 投影表；具体 key 匹配、额外列/条件与 schema 解码由调用方注入。
// 核心不变量：只返回未删除且非 side-chat 的线程，按 updatedAt DESC, id ASC 排序；过滤值全部使用绑定参数。

import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";

export interface LinkedThreadProjectionRow {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly archivedAt: string | null;
  readonly settled: number;
}

export interface LinkedThreadSummary {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly archivedAt: string | null;
  readonly settled: boolean;
}

export type LinkedThreadCollection = "issues" | "pullRequests";

export const queryLinkedThreads = Effect.fn("persistence.queryLinkedThreads")(function* <
  Row extends LinkedThreadProjectionRow,
  Key,
  Result,
  E,
>(input: {
  readonly collection: LinkedThreadCollection;
  readonly key: Key;
  readonly columns: (sql: SqlClient.SqlClient) => Statement.Fragment;
  readonly where?: ((sql: SqlClient.SqlClient) => Statement.Fragment) | undefined;
  readonly match: (sql: SqlClient.SqlClient) => Statement.Fragment;
  readonly matches: (row: Row, key: Key) => boolean;
  readonly decode: (result: {
    readonly threads: ReadonlyArray<LinkedThreadSummary>;
  }) => Effect.Effect<Result, E>;
}): Effect.fn.Return<Result, E | SqlError.SqlError, SqlClient.SqlClient> {
  const sql = yield* SqlClient.SqlClient;
  const columns = input.columns(sql);
  const where = input.where?.(sql) ?? sql``;
  const match = input.match(sql);
  // The CASE stops SQLite hoisting the side-chat check out of the link loop,
  // where it would re-parse every thread's payload, not just matching ones.
  const rows = yield* sql<Row>`
    SELECT t.thread_id AS id, t.project_id AS "projectId", t.title,
      t.archived_at AS "archivedAt",
      (json_extract(t.payload_json, '$.settledAt') IS NOT NULL
        OR json_extract(t.payload_json, '$.settledOverride') IS 'settled') AS settled,
      ${columns},
      t.updated_at AS "updatedAt"
    FROM orchestration_v2_projection_threads AS t
    JOIN json_each(t.payload_json, ${
      input.collection === "issues" ? sql`'$.issues'` : sql`'$.pullRequests'`
    }) AS link
    WHERE t.deleted_at IS NULL
      ${where}
      AND CASE
        ${match}
        THEN json_extract(t.payload_json, '$.lineage.sideChat') IS NOT 1
        ELSE 0
      END
    ORDER BY "updatedAt" DESC, id ASC
  `.pipe(NodeSqliteClient.readOnly);
  const threads = rows
    .filter((row) => input.matches(row, input.key))
    .map(({ id, projectId, title, archivedAt, settled }) => ({
      id,
      projectId,
      title,
      archivedAt,
      settled: settled === 1,
    }));
  return yield* input.decode({ threads });
});
