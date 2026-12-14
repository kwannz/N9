// 职责：查询与指定 issue 关联的线程列表，并解码为契约结果。
// 边界与依赖：只组合 issue 专属列/匹配片段与 contracts schema；SQL 投影、side-chat 过滤与错误映射由调用层负责。
// 核心不变量：返回行顺序、绑定参数、settled 布尔映射与既有 issue 查询逐项等价。

import {
  IssueLinkedThreadsResult,
  IssueOperationError,
  threadIssueKeysEqual,
  type ThreadIssueKey,
} from "@t4tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  queryLinkedThreads,
  type LinkedThreadProjectionRow,
} from "../persistence/linkedThreadQueries.ts";

const decodeLinkedThreads = Schema.decodeUnknownEffect(IssueLinkedThreadsResult);

interface LinkedIssueThreadRow extends LinkedThreadProjectionRow {
  readonly tracker: ThreadIssueKey["tracker"];
  readonly host: string;
  readonly scope: string;
  readonly key: string;
}

/** The threads an issue is linked to; the shared rows and filters live in linkedThreadQueries. */
export const listLinkedIssueThreads = Effect.fn("listLinkedIssueThreads")(
  function* (key: ThreadIssueKey) {
    return yield* queryLinkedThreads({
      collection: "issues",
      key,
      columns: (sql) => sql`
        json_extract(link.value, '$.tracker') AS tracker,
        json_extract(link.value, '$.host') AS host,
        json_extract(link.value, '$.scope') AS scope,
        json_extract(link.value, '$.key') AS key
      `,
      where: (sql) => sql`
        AND (CASE WHEN json_valid(t.payload_json)
             THEN json_type(t.payload_json, '$.issues[0]')
             END) IS NOT NULL
      `,
      match: (sql) => sql`WHEN json_extract(link.value, '$.key') = ${key.key.trim()}`,
      matches: (row: LinkedIssueThreadRow, target) => threadIssueKeysEqual(row, target),
      decode: decodeLinkedThreads,
    });
  },
  Effect.mapError(
    (cause) =>
      new IssueOperationError({
        operation: "linkedThreads",
        detail: "Could not load linked threads.",
        cause,
      }),
  ),
);
