// 职责：本地 Issue 追踪器的单元与属性测试，覆盖文件、评论、状态、依赖成环与就绪派生。
// 边界：用内存 SQLite 走真实迁移与驱动；不涉网络、不启动服务。
// 不变量（I18）：被接受的依赖图恒无环；就绪恒等于（自身状态，阻塞项状态）的纯函数结果。
import { assert, describe, it } from "@effect/vitest";
import * as fc from "fast-check";
import { expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t4tools/shared/nodeSqliteClient";
import type { IssueState } from "@t4tools/contracts";
import type { IssueTrackerApi } from "@t4tools/source-control-core/server/IssueTracker";

import { runMigrations } from "../persistence/Migrations.ts";
import {
  isLocalIssueReady,
  LOCAL_ISSUE_STATES,
  LOCAL_ISSUE_TRACKER_HOST,
  LOCAL_ISSUE_TRACKER_KIND,
  make,
  parseLocalIssueUrl,
} from "./LocalIssueTracker.ts";

const CWD = "/workspace/app";

const withStore = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

const createIssue = (tracker: IssueTrackerApi, scope: string, title: string) =>
  tracker.create!({
    cwd: CWD,
    host: LOCAL_ISSUE_TRACKER_HOST,
    scope,
    title,
    body: "",
    labels: [],
    assignees: [],
  });

const setBlockers = (
  tracker: IssueTrackerApi,
  scope: string,
  key: string,
  blockedBy: ReadonlyArray<string>,
) => tracker.update!({ cwd: CWD, host: LOCAL_ISSUE_TRACKER_HOST, scope, key, blockedBy });

const setState = (tracker: IssueTrackerApi, scope: string, key: string, state: string) =>
  tracker.setState!({ cwd: CWD, host: LOCAL_ISSUE_TRACKER_HOST, scope, key, state });

const readIssue = (tracker: IssueTrackerApi, scope: string, key: string) =>
  tracker.getIssue({ cwd: CWD, host: LOCAL_ISSUE_TRACKER_HOST, scope, key });

const listIssues = (tracker: IssueTrackerApi, scope: string, ready?: boolean) =>
  tracker.listIssues({
    cwd: CWD,
    host: LOCAL_ISSUE_TRACKER_HOST,
    scope,
    state: "all",
    involvement: "all",
    limit: 50,
    sort: "updated",
    ...(ready === undefined ? {} : { ready }),
  });

/** The six directed pairs among three issues; a key's blockers are its outgoing edges. */
const PAIRS = [
  [1, 2],
  [1, 3],
  [2, 1],
  [2, 3],
  [3, 1],
  [3, 2],
] as const;

function graphHasCycle(edges: ReadonlySet<string>): boolean {
  const graph = new Map<number, ReadonlyArray<number>>();
  for (const edge of edges) {
    const [from, to] = edge.split(":").map(Number) as [number, number];
    graph.set(from, [...(graph.get(from) ?? []), to]);
  }
  const visiting = new Set<number>();
  const settled = new Set<number>();
  const visit = (node: number): boolean => {
    if (visiting.has(node)) return true;
    if (settled.has(node)) return false;
    visiting.add(node);
    for (const next of graph.get(node) ?? []) if (visit(next)) return true;
    visiting.delete(node);
    settled.add(node);
    return false;
  };
  return [...graph.keys()].some(visit);
}

describe("LocalIssueTracker", () => {
  it.effect(
    "I18: only acyclic dependency graphs are accepted, for every directed graph on 3 issues",
    () =>
      withStore(
        Effect.gen(function* () {
          yield* runMigrations();
          const tracker = yield* make;

          for (let mask = 0; mask < 1 << PAIRS.length; mask += 1) {
            const scope = `i18-${mask}`;
            for (const title of ["A", "B", "C"]) yield* createIssue(tracker, scope, title);
            // Applying an edge replaces the issue's whole blocker set with the grown one.
            const outgoing = new Map<number, Array<number>>([
              [1, []],
              [2, []],
              [3, []],
            ]);
            const edges = new Set<string>();
            for (const [index, [from, to]] of PAIRS.entries()) {
              if ((mask & (1 << index)) === 0) continue;
              const candidate = new Set([...edges, `${from}:${to}`]);
              const accepted = !graphHasCycle(candidate);
              const result = yield* setBlockers(
                tracker,
                scope,
                String(from),
                [...outgoing.get(from)!, to].map(String),
              ).pipe(Effect.result);
              if (accepted) {
                assert.strictEqual(result._tag, "Success");
                outgoing.get(from)!.push(to);
                edges.add(`${from}:${to}`);
                assert.isFalse(graphHasCycle(edges));
              } else {
                assert.strictEqual(result._tag, "Failure");
                // A rejected edge leaves the stored set exactly as it was.
                const detail = yield* readIssue(tracker, scope, String(from));
                assert.deepStrictEqual(
                  detail.blockedBy?.map((blocker) => Number(blocker.key)).sort((a, b) => a - b),
                  [...outgoing.get(from)!].sort((a, b) => a - b),
                );
              }
            }
            for (const number of [1, 2, 3]) {
              const detail = yield* readIssue(tracker, scope, String(number));
              assert.deepStrictEqual(
                detail.blockedBy?.map((blocker) => Number(blocker.key)).sort((a, b) => a - b),
                [...outgoing.get(number)!].sort((a, b) => a - b),
              );
            }
          }
        }),
      ),
  );

  it.effect("I18: readiness is a pure function of the issue and every blocker's state", () =>
    withStore(
      Effect.gen(function* () {
        yield* runMigrations();
        const tracker = yield* make;
        const states = LOCAL_ISSUE_STATES;

        // Exhaustive over own state and 0..3 blockers, each in any of the three states.
        for (const own of states) {
          for (let count = 0; count <= 3; count += 1) {
            const total = states.length ** count;
            for (let encoded = 0; encoded < total; encoded += 1) {
              let rest = encoded;
              const blockers: IssueState[] = [];
              for (let index = 0; index < count; index += 1) {
                blockers.push(states[rest % states.length]!);
                rest = Math.floor(rest / states.length);
              }
              const expected =
                own.name === "Todo" && blockers.every((state) => state.category === "closed");
              assert.strictEqual(
                isLocalIssueReady(
                  own,
                  blockers.map((state) => ({ state })),
                ),
                expected,
              );
            }
          }
        }

        // The stored result follows the function, including the instant an upstream reopens.
        const scope = "readiness";
        yield* createIssue(tracker, scope, "downstream");
        yield* createIssue(tracker, scope, "upstream");
        yield* setBlockers(tracker, scope, "1", ["2"]);
        for (const own of states) {
          for (const upstream of states) {
            yield* setState(tracker, scope, "1", own.name);
            yield* setState(tracker, scope, "2", upstream.name);
            const detail = yield* readIssue(tracker, scope, "1");
            assert.strictEqual(
              detail.ready,
              isLocalIssueReady(own, [{ state: upstream }]),
              `${own.name} blocked by ${upstream.name}`,
            );
          }
        }
        yield* setState(tracker, scope, "1", "Todo");
        yield* setState(tracker, scope, "2", "Done");
        assert.isTrue((yield* readIssue(tracker, scope, "1")).ready);
        yield* setState(tracker, scope, "2", "In Progress");
        assert.isFalse((yield* readIssue(tracker, scope, "1")).ready);
        yield* setState(tracker, scope, "2", "Todo");
        assert.isFalse((yield* readIssue(tracker, scope, "1")).ready);

        // The list filter is the same function, not a stored flag.
        assert.deepStrictEqual(
          (yield* listIssues(tracker, scope, true)).items.map((item) => item.key),
          ["2"],
        );
        yield* setState(tracker, scope, "2", "Done");
        assert.deepStrictEqual(
          (yield* listIssues(tracker, scope, true)).items.map((item) => item.key),
          ["1"],
        );
        yield* setState(tracker, scope, "2", "In Progress");
        assert.deepStrictEqual((yield* listIssues(tracker, scope, true)).items, []);
      }),
    ),
  );

  it.effect("keeps dependency edges inside one project", () =>
    withStore(
      Effect.gen(function* () {
        yield* runMigrations();
        const tracker = yield* make;
        yield* createIssue(tracker, "project-a", "A1");
        yield* createIssue(tracker, "project-b", "B1");
        yield* createIssue(tracker, "project-b", "B2");

        // Key 2 exists in project-b only; project-a cannot point at it.
        const cross = yield* setBlockers(tracker, "project-a", "1", ["2"]).pipe(Effect.result);
        assert.strictEqual(cross._tag, "Failure");
        assert.strictEqual((yield* readIssue(tracker, "project-a", "1")).blockedBy?.length, 0);
        assert.strictEqual((yield* readIssue(tracker, "project-b", "2")).blockedBy?.length, 0);

        const local = yield* setBlockers(tracker, "project-a", "1", ["1"]).pipe(Effect.result);
        assert.strictEqual(local._tag, "Failure");
      }),
    ),
  );

  it.effect("files, comments on and moves local issues", () =>
    withStore(
      Effect.gen(function* () {
        yield* runMigrations();
        const tracker = yield* make;
        const created = yield* tracker.create!({
          cwd: CWD,
          host: LOCAL_ISSUE_TRACKER_HOST,
          scope: "notes",
          title: "Write it down",
          body: "Body",
          labels: ["docs"],
          assignees: ["leon"],
        });
        assert.strictEqual(created.key, "1");
        assert.strictEqual(created.displayKey, "#1");
        assert.strictEqual(tracker.kind, LOCAL_ISSUE_TRACKER_KIND);

        yield* tracker.comment!({
          cwd: CWD,
          host: LOCAL_ISSUE_TRACKER_HOST,
          scope: "notes",
          key: "1",
          body: "A remark",
        });
        const detail = yield* readIssue(tracker, "notes", "1");
        assert.strictEqual(detail.commentCount, 1);
        assert.strictEqual(detail.comments[0]?.body, "A remark");
        assert.deepStrictEqual(
          detail.labels.map((label) => label.name),
          ["docs"],
        );
        assert.deepStrictEqual(
          detail.assignees.map((assignee) => assignee.login),
          ["leon"],
        );

        yield* setState(tracker, "notes", "1", "Done");
        const done = yield* readIssue(tracker, "notes", "1");
        assert.strictEqual(done.state.category, "closed");
        assert.isNotNull(done.closedAt);
        yield* setState(tracker, "notes", "1", "Todo");
        const reopened = yield* readIssue(tracker, "notes", "1");
        assert.strictEqual(reopened.state.category, "open");
        assert.isNull(reopened.closedAt);

        const unknown = yield* setState(tracker, "notes", "1", "Nope").pipe(Effect.result);
        assert.strictEqual(unknown._tag, "Failure");
      }),
    ),
  );
});

it.effect("accepts blockers on create without a second update", () =>
  withStore(
    Effect.gen(function* () {
      yield* runMigrations();
      const tracker = yield* make;
      const scope = "create-blockers";
      yield* createIssue(tracker, scope, "upstream");
      const downstream = yield* tracker.create!({
        cwd: CWD,
        host: LOCAL_ISSUE_TRACKER_HOST,
        scope,
        title: "downstream",
        body: "",
        labels: [],
        assignees: [],
        blockedBy: ["1"],
      });

      const detail = yield* readIssue(tracker, scope, downstream.key);
      assert.deepStrictEqual(
        detail.blockedBy?.map((blocker) => blocker.key),
        ["1"],
      );
      assert.isFalse(detail.ready);
    }),
  ),
);

it.effect("matches issue bodies only when a query is present", () =>
  withStore(
    Effect.gen(function* () {
      yield* runMigrations();
      const tracker = yield* make;
      const scope = "search";
      yield* tracker.create!({
        cwd: CWD,
        host: LOCAL_ISSUE_TRACKER_HOST,
        scope,
        title: "Alpha",
        body: "needle in the body",
        labels: [],
        assignees: [],
      });
      yield* tracker.create!({
        cwd: CWD,
        host: LOCAL_ISSUE_TRACKER_HOST,
        scope,
        title: "Beta",
        body: "other text",
        labels: [],
        assignees: [],
      });

      const hits = yield* tracker.listIssues({
        cwd: CWD,
        host: LOCAL_ISSUE_TRACKER_HOST,
        scope,
        state: "all",
        involvement: "all",
        limit: 50,
        sort: "updated",
        query: "NEEDLE",
      });
      assert.deepStrictEqual(
        hits.items.map((item) => item.title),
        ["Alpha"],
      );
    }),
  ),
);

describe("local issue URL parsing", () => {
  const projectId = fc
    .array(fc.constantFrom("app", "dir with space", "雪", "a/b", "../etc", "%20"), {
      minLength: 1,
      maxLength: 3,
    })
    .map((parts) => parts.join("/"));
  const issueNumber = fc.integer({ min: 1, max: 1_000_000 });

  it("∀ project and number: the URL a created issue returns parses back to its key", () => {
    fc.assert(
      fc.property(projectId, issueNumber, (project, number) => {
        const url = `t4://local/${encodeURIComponent(project)}/${number}`;
        expect(parseLocalIssueUrl(url)).toEqual({ projectId: project, key: String(number) });
      }),
      { numRuns: 200 },
    );
  });

  it("∀ text: parsing never throws, and only local issue URLs parse", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 60 }), (text) => {
        const parsed = parseLocalIssueUrl(text);
        if (parsed === null) return;
        expect(parsed.key).toMatch(/^[1-9]\d*$/u);
        expect(text.toLowerCase().startsWith("t4://local/")).toBe(true);
      }),
      { numRuns: 300 },
    );
    for (const invalid of [
      "",
      "t4://local/project",
      "t4://local/project/0",
      "t4://local/project/01",
      "t4://local/project/-1",
      "https://local/project/1",
      "t4://elsewhere/project/1",
    ]) {
      expect(parseLocalIssueUrl(invalid)).toBeNull();
    }
  });
});

describe("local issue readiness", () => {
  const state = fc.constantFrom(...LOCAL_ISSUE_STATES);
  const blockerState = fc.constantFrom(...LOCAL_ISSUE_STATES);

  it("∀ states: ready iff this issue is open Todo and every blocker is closed", () => {
    fc.assert(
      fc.property(state, fc.array(blockerState, { maxLength: 4 }), (own, blockers) => {
        const blockedBy = blockers.map((entry) => ({ state: entry }));
        expect(isLocalIssueReady(own, blockedBy)).toBe(
          own.category === "open" &&
            own.name === "Todo" &&
            blockers.every((entry) => entry.category === "closed"),
        );
      }),
      { numRuns: 200 },
    );
  });

  it("∀ states: reopening a blocker never cascades into this issue's own state", () => {
    fc.assert(
      fc.property(state, (own) => {
        // 上游重新打开只让它自己不再就绪：下游的就绪是纯派生，不会被写回或连带改变。
        const reopened = [{ state: LOCAL_ISSUE_STATES[0]! }];
        expect(isLocalIssueReady(own, reopened)).toBe(false);
      }),
      { numRuns: 100 },
    );
  });
});
