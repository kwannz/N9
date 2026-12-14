// 职责：验证关联线程共享查询骨架的行投影、过滤、排序、绑定参数与解码注入行为。
// 边界与依赖：使用内存 SQLite 投影表，不启动服务；issue/pull request key 规则复用 contracts 与源码控制辅助。
// 核心不变量：结果只含未删除、非 side-chat 的匹配线程，settled 映射为布尔值且顺序为 updatedAt 降序、id 升序。

import {
  IssueTrackerKind,
  threadIssueKeysEqual,
  type ThreadIssueKey,
  type ThreadPullRequestKey,
} from "@t4tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeysEqual,
} from "../sourceControl/threadPullRequests.ts";
import {
  queryLinkedThreads,
  type LinkedThreadProjectionRow,
  type LinkedThreadSummary,
} from "./linkedThreadQueries.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const encodePayload = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const at = (day: number) => `2026-11-0${day}T00:00:00.000Z`;

interface IssueRow extends LinkedThreadProjectionRow {
  readonly tracker: ThreadIssueKey["tracker"];
  readonly host: string;
  readonly scope: string;
  readonly key: string;
}

interface PullRequestRow extends LinkedThreadProjectionRow {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
}

const issueQuery = (key: ThreadIssueKey) => ({
  collection: "issues" as const,
  key,
  columns: (client: SqlClient.SqlClient) => client`
    json_extract(link.value, '$.tracker') AS tracker,
    json_extract(link.value, '$.host') AS host,
    json_extract(link.value, '$.scope') AS scope,
    json_extract(link.value, '$.key') AS key
  `,
  match: (client: SqlClient.SqlClient) =>
    client`WHEN json_extract(link.value, '$.key') = ${key.key.trim()}`,
  matches: (row: IssueRow, target: ThreadIssueKey) => threadIssueKeysEqual(row, target),
});

const pullRequestQuery = (key: ThreadPullRequestKey) => ({
  collection: "pullRequests" as const,
  key,
  columns: (client: SqlClient.SqlClient) => client`
    json_extract(link.value, '$.host') AS host,
    json_extract(link.value, '$.repository') AS repository,
    json_extract(link.value, '$.number') AS number,
    json_extract(link.value, '$.url') AS url
  `,
  where: (client: SqlClient.SqlClient) => client`
    AND (CASE WHEN json_valid(t.payload_json)
         THEN json_type(t.payload_json, '$.pullRequests[0]')
         END) IS NOT NULL
  `,
  match: (client: SqlClient.SqlClient) => client`
    WHEN json_extract(link.value, '$.number') = ${key.number}
      AND json_extract(link.value, '$.source') != 'stack-dismissed'
  `,
  matches: (row: PullRequestRow, target: ThreadPullRequestKey) =>
    threadPullRequestKeysEqual(row, target),
});

const insertThread = (
  sql: SqlClient.SqlClient,
  fixture: {
    readonly id: string;
    readonly day: number;
    readonly payload: Record<string, unknown>;
    readonly archived?: boolean;
    readonly deleted?: boolean;
  },
) =>
  Effect.gen(function* () {
    const payload = yield* encodePayload(fixture.payload);
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, archived_at, deleted_at, payload_json
      ) VALUES (
        ${fixture.id}, 'project-1', ${fixture.id}, 'codex', 'full-access', 'default',
        ${at(1)}, ${at(fixture.day)}, ${fixture.archived ? at(fixture.day) : null},
        ${fixture.deleted ? at(fixture.day) : null}, ${payload}
      )
    `;
  });

it.effect("shared issue query keeps filters, ordering, settle mapping, and bound key", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const issue = { tracker: "linear", host: "linear.app", scope: "eng", key: "ENG-7" };
    const fixtures = [
      { id: "older", day: 1, issues: [issue] },
      { id: "newer", day: 2, issues: [{ ...issue, key: "ENG-8" }, issue] },
      { id: "settled", day: 3, issues: [issue], payload: { settledOverride: "settled" } },
      { id: "auto-settled", day: 4, issues: [issue], payload: { settledAt: at(4) } },
      { id: "archived", day: 5, issues: [issue], archived: true },
      { id: "deleted", day: 6, issues: [issue], deleted: true },
      {
        id: "side-chat",
        day: 7,
        issues: [issue],
        payload: { lineage: { sideChat: true } },
      },
      { id: "other-key", day: 8, issues: [{ ...issue, key: "ENG-70" }] },
      { id: "other-scope", day: 8, issues: [{ ...issue, scope: "design" }] },
      { id: "other-tracker", day: 8, issues: [{ ...issue, tracker: "github" }] },
      { id: "unlinked", day: 8, issues: [] },
    ];
    for (const fixture of fixtures) {
      yield* insertThread(sql, {
        id: fixture.id,
        day: fixture.day,
        payload: { ...fixture.payload, issues: fixture.issues },
        ...(fixture.archived ? { archived: true } : {}),
        ...(fixture.deleted ? { deleted: true } : {}),
      });
    }

    const key: ThreadIssueKey = {
      tracker: IssueTrackerKind.make("linear"),
      host: "Linear.app",
      scope: "ENG",
      key: " ENG-7 ",
    };
    const threads = yield* queryLinkedThreads<
      IssueRow,
      ThreadIssueKey,
      ReadonlyArray<LinkedThreadSummary>,
      never
    >({
      ...issueQuery(key),
      decode: (result) => Effect.succeed(result.threads),
    }).pipe(Effect.provideService(SqlClient.SqlClient, sql));

    expect(threads.map((thread) => thread.id)).toEqual([
      "archived",
      "auto-settled",
      "settled",
      "newer",
      "older",
    ]);
    expect(threads).toEqual([
      {
        id: "archived",
        projectId: "project-1",
        title: "archived",
        archivedAt: at(5),
        settled: false,
      },
      {
        id: "auto-settled",
        projectId: "project-1",
        title: "auto-settled",
        archivedAt: null,
        settled: true,
      },
      {
        id: "settled",
        projectId: "project-1",
        title: "settled",
        archivedAt: null,
        settled: true,
      },
      { id: "newer", projectId: "project-1", title: "newer", archivedAt: null, settled: false },
      { id: "older", projectId: "project-1", title: "older", archivedAt: null, settled: false },
    ]);

    const injected = yield* queryLinkedThreads<IssueRow, ThreadIssueKey, number, never>({
      ...issueQuery({ ...key, key: "ENG-7' OR 1=1 --" }),
      decode: (result) => Effect.succeed(result.threads.length),
    }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
    expect(injected).toBe(0);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "shared pull request query keeps json guard, dismissal filter, row mapping, and ordering",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const link = (id: string, extra: Record<string, unknown> = {}) => ({
        id,
        host: "github.com",
        repository: "acme/web",
        number: 7,
        source: "manual",
        url: "https://github.com/acme/web/pull/7",
        ...extra,
      });
      const fixtures = [
        { id: "older", day: 1, links: [link("older")] },
        { id: "newer", day: 2, links: [link("newer", { number: 8 }), link("newer")] },
        {
          id: "settled",
          day: 3,
          links: [link("settled")],
          payload: { settledOverride: "settled" },
        },
        {
          id: "auto-settled",
          day: 4,
          links: [link("auto-settled")],
          payload: { settledAt: at(4) },
        },
        {
          id: "archived",
          day: 5,
          links: [link("archived", { source: "created" })],
          archived: true,
        },
        { id: "deleted", day: 6, links: [link("deleted")], deleted: true },
        {
          id: "side-chat",
          day: 7,
          links: [link("side-chat")],
          payload: { lineage: { sideChat: true } },
        },
        { id: "dismissed", day: 8, links: [link("dismissed", { source: "stack-dismissed" })] },
        { id: "other-host", day: 8, links: [link("other-host", { host: "github.example.com" })] },
        { id: "other-repo", day: 8, links: [link("other-repo", { repository: "acme/api" })] },
        { id: "other-number", day: 8, links: [link("other-number", { number: 8 })] },
        { id: "empty-links", day: 8, links: [] },
      ];
      for (const fixture of fixtures) {
        yield* insertThread(sql, {
          id: fixture.id,
          day: fixture.day,
          payload: {
            settledOverride: null,
            ...fixture.payload,
            pullRequests: fixture.links.map((entry) => ({
              ...entry,
              linkedAt: at(1),
              snapshot: null,
              stack: null,
            })),
          },
          ...(fixture.archived ? { archived: true } : {}),
          ...(fixture.deleted ? { deleted: true } : {}),
        });
      }
      // Non-array links and the legacy singular field must pass the json_type guard without throwing.
      yield* insertThread(sql, {
        id: "object-links",
        day: 9,
        payload: {
          pullRequests: {
            host: "github.com",
            repository: "acme/web",
            number: 7,
            source: "manual",
            url: "https://github.com/acme/web/pull/7",
          },
        },
      });
      yield* insertThread(sql, {
        id: "scalar-links",
        day: 10,
        payload: { pullRequests: "not-an-array" },
      });
      yield* insertThread(sql, {
        id: "missing-links",
        day: 11,
        payload: {
          linkedPullRequest: {
            projectId: "project-1",
            repository: "acme/web",
            number: 7,
            url: "https://github.com/acme/web/pull/7",
          },
        },
      });

      const key = normalizeThreadPullRequestKey({
        host: "GitHub.Com",
        repository: "ACME/WEB",
        number: 7,
      });
      const count = yield* queryLinkedThreads<PullRequestRow, ThreadPullRequestKey, number, never>({
        ...pullRequestQuery(key),
        decode: (result) => Effect.succeed(result.threads.length),
      }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
      expect(count).toBe(5);

      const result = yield* queryLinkedThreads<
        PullRequestRow,
        ThreadPullRequestKey,
        string[],
        never
      >({
        ...pullRequestQuery(key),
        decode: (decoded) =>
          Effect.succeed(
            decoded.threads.map(
              (thread) => `${thread.id}:${thread.settled}:${thread.archivedAt ?? "none"}`,
            ),
          ),
      }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
      expect(result).toEqual([
        "archived:false:2026-11-05T00:00:00.000Z",
        "auto-settled:true:none",
        "settled:true:none",
        "newer:false:none",
        "older:false:none",
      ]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
