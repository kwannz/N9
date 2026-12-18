// 职责：本地 Issue 追踪器驱动，把项目内的 issue、评论与依赖边存进 N9 自己的 SQLite。
// 边界：只实现 source-control-core 的 IssueTrackerApi，只读写 local_* 三张表；不访问网络，也不感知远端追踪器。
// 不变量：scope 就是项目 id，依赖边只在同一项目内；写边时拒绝自环与成环；「就绪」由状态纯函数派生，不落库。
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import {
  IssueTrackerKind,
  type IssueActor,
  type IssueAssigneeCandidate,
  type IssueBlocker,
  type IssueCapabilities,
  type IssueComment,
  type IssueCreateResult,
  type IssueLabel,
  type IssueLabelCandidate,
  type IssueState,
} from "@n9tools/contracts";
import {
  IssueTrackerError,
  type IssueTrackerApi,
  type TrackerIssueDetail,
  type TrackerIssuePage,
  type TrackerIssueSummary,
} from "@n9tools/source-control-core/server/IssueTracker";

export const LOCAL_ISSUE_TRACKER_KIND: IssueTrackerKind = IssueTrackerKind.make("local");
export const LOCAL_ISSUE_TRACKER_HOST = "local";

/** Local issues have no accounts; one stable actor keeps involvement filters deterministic. */
const VIEWER = "local";

export const LOCAL_ISSUE_STATES: ReadonlyArray<IssueState> = [
  { category: "open", name: "Todo" },
  { category: "open", name: "In Progress" },
  { category: "closed", name: "Done", closeReason: "completed" },
];

type LocalStateKey = "todo" | "in-progress" | "done";

const STATE_BY_KEY: Readonly<Record<LocalStateKey, IssueState>> = {
  todo: LOCAL_ISSUE_STATES[0]!,
  "in-progress": LOCAL_ISSUE_STATES[1]!,
  done: LOCAL_ISSUE_STATES[2]!,
};

const STATE_KEYS: ReadonlyArray<LocalStateKey> = ["todo", "in-progress", "done"];

function stateKeyForName(name: string): LocalStateKey | null {
  for (const key of STATE_KEYS) {
    if (STATE_BY_KEY[key].name === name) return key;
  }
  return null;
}

/**
 * Readiness is a pure function of this issue's state and its blockers' states: open, not yet
 * started (Todo), and every blocker closed. Nothing cascades when an upstream issue reopens.
 */
export function isLocalIssueReady(
  state: IssueState,
  blockedBy: ReadonlyArray<Pick<IssueBlocker, "state">>,
): boolean {
  return (
    state.category === "open" &&
    state.name === "Todo" &&
    blockedBy.every((blocker) => blocker.state.category === "closed")
  );
}

interface LocalIssueRow {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly state: string;
  readonly author: string;
  readonly labels_json: string;
  readonly assignees_json: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly closed_at: string | null;
}

interface LocalCommentRow {
  readonly id: number;
  readonly author: string | null;
  readonly body: string;
  readonly created_at: string;
}

interface LocalBlockerRow {
  readonly issue_number: number;
  readonly blocker_number: number;
}

function localIssueUrl(projectId: string, number: number): string {
  return `n9://local/${encodeURIComponent(projectId)}/${number}`;
}

/** Reads back a local issue URL, so an agent may link one by the URL `create` returned. */
export function parseLocalIssueUrl(value: string): {
  readonly projectId: string;
  readonly key: string;
} | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "n9:" || url.hostname !== "local") return null;
    const [projectId, key] = url.pathname.split("/").filter(Boolean);
    if (projectId === undefined || key === undefined || !/^[1-9]\d*$/.test(key)) return null;
    return { projectId: decodeURIComponent(projectId), key };
  } catch {
    return null;
  }
}

function actorOf(login: string): IssueActor {
  return { login, name: null, avatarUrl: null };
}

function parseJsonArray<A>(value: string): ReadonlyArray<A> {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as ReadonlyArray<A>) : [];
  } catch {
    return [];
  }
}

function toBlocker(row: LocalIssueRow): IssueBlocker {
  return {
    key: String(row.number),
    displayKey: `#${row.number}`,
    title: row.title,
    state: stateOf(row),
  };
}

function stateOf(row: LocalIssueRow): IssueState {
  return STATE_BY_KEY[row.state as LocalStateKey] ?? STATE_BY_KEY.todo;
}

function toSummary(
  row: LocalIssueRow,
  projectId: string,
  blockedBy: ReadonlyArray<IssueBlocker>,
  commentCount: number,
): TrackerIssueSummary {
  const state = stateOf(row);
  return {
    key: String(row.number),
    displayKey: `#${row.number}`,
    title: row.title,
    url: localIssueUrl(projectId, row.number),
    author: row.author.trim() === "" ? null : actorOf(row.author),
    state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at,
    assignees: parseJsonArray<IssueActor>(row.assignees_json),
    labels: parseJsonArray<IssueLabel>(row.labels_json),
    commentCount,
    blockedBy,
    ready: isLocalIssueReady(state, blockedBy),
  };
}

function toComment(row: LocalCommentRow): IssueComment {
  return {
    id: String(row.id),
    author: row.author === null || row.author.trim() === "" ? null : actorOf(row.author),
    body: row.body,
    createdAt: row.created_at,
    url: null,
  };
}

/**
 * A dependency graph is acyclic when no node can reach itself through its blockers. Iterative, so
 * a long chain (a → b → c → …) cannot exhaust the stack while a project's edges are validated.
 */
function hasCycle(graph: ReadonlyMap<number, ReadonlySet<number>>): boolean {
  const settled = new Set<number>();
  for (const root of graph.keys()) {
    if (settled.has(root)) continue;
    const stack: Array<{ readonly node: number; readonly next: Iterator<number> }> = [
      { node: root, next: (graph.get(root) ?? new Set<number>()).values() },
    ];
    const visiting = new Set<number>([root]);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      const step = frame.next.next();
      if (step.done === true) {
        visiting.delete(frame.node);
        settled.add(frame.node);
        stack.pop();
        continue;
      }
      const next = step.value;
      if (visiting.has(next)) return true;
      if (settled.has(next) || !graph.has(next)) continue;
      visiting.add(next);
      stack.push({ node: next, next: graph.get(next)!.values() });
    }
  }
  return false;
}

const failure = (
  operation: string,
  detail: string,
  reason: IssueTrackerError["reason"] = "failed",
): IssueTrackerError =>
  new IssueTrackerError({
    tracker: LOCAL_ISSUE_TRACKER_KIND,
    operation,
    reason,
    detail,
  });

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isIssueTrackerError = Schema.is(IssueTrackerError);

const mapFailure =
  (operation: string) =>
  (cause: unknown): IssueTrackerError =>
    isIssueTrackerError(cause)
      ? cause
      : new IssueTrackerError({
          tracker: LOCAL_ISSUE_TRACKER_KIND,
          operation,
          reason: "failed",
          detail: "The local issue store could not be read or written.",
          cause,
        });

function parseIssueNumber(
  key: string,
  operation: string,
): Effect.Effect<number, IssueTrackerError> {
  if (!/^[1-9]\d*$/.test(key)) {
    return Effect.fail(failure(operation, "That key is not a local issue number.", "not-found"));
  }
  const number = Number(key);
  return Number.isSafeInteger(number)
    ? Effect.succeed(number)
    : Effect.fail(failure(operation, "That key is not a local issue number.", "not-found"));
}

const CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  reactions: false,
  templates: false,
  linkedPullRequests: false,
  events: false,
  search: true,
  // There is no customer here, so an internal note (the agent tools' default) is just a comment.
  internalComments: true,
  dependencies: true,
};

export const make: Effect.Effect<IssueTrackerApi, never, SqlClient.SqlClient> = Effect.gen(
  function* () {
    const sql = yield* SqlClient.SqlClient;

    const now = Effect.map(Clock.currentTimeMillis, (millis) =>
      DateTime.formatIso(DateTime.makeUnsafe(millis)),
    );

    const issueRows = (projectId: string) =>
      sql<LocalIssueRow>`
      SELECT *
      FROM local_issues
      WHERE project_id = ${projectId}
    `;

    const blockerRows = (projectId: string) =>
      sql<LocalBlockerRow>`
      SELECT issue_number, blocker_number
      FROM local_issue_blockers
      WHERE project_id = ${projectId}
    `;

    const commentRows = (projectId: string, number: number) =>
      sql<LocalCommentRow>`
      SELECT id, author, body, created_at
      FROM local_issue_comments
      WHERE project_id = ${projectId} AND issue_number = ${number}
      ORDER BY id
    `;

    const commentCounts = (projectId: string) =>
      sql<{ readonly issue_number: number; readonly count: number }>`
      SELECT issue_number, COUNT(*) AS count
      FROM local_issue_comments
      WHERE project_id = ${projectId}
      GROUP BY issue_number
    `;

    const blockersByIssue = (
      rows: ReadonlyArray<LocalIssueRow>,
      edges: ReadonlyArray<LocalBlockerRow>,
    ) => {
      const byNumber = new Map(rows.map((row) => [row.number, row]));
      const blockedBy = new Map<number, Array<IssueBlocker>>();
      for (const edge of edges) {
        const blocker = byNumber.get(Number(edge.blocker_number));
        if (blocker === undefined) continue;
        const list = blockedBy.get(Number(edge.issue_number)) ?? [];
        list.push(toBlocker(blocker));
        blockedBy.set(Number(edge.issue_number), list);
      }
      return blockedBy;
    };

    const loadIssue = (projectId: string, number: number) =>
      sql<LocalIssueRow>`
      SELECT *
      FROM local_issues
      WHERE project_id = ${projectId} AND number = ${number}
    `.pipe(Effect.map((rows) => rows[0]));

    /** Validates a replacement blocker set and returns it without duplicates. */
    const resolveBlockers = Effect.fn("LocalIssueTracker.resolveBlockers")(
      (projectId: string, issueNumber: number, keys: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const numbers = new Set<number>();
          for (const key of keys) {
            numbers.add(yield* parseIssueNumber(key, "update"));
          }
          const existingRows = yield* sql<{ readonly number: number }>`
        SELECT number FROM local_issues WHERE project_id = ${projectId}
      `;
          const existing = new Set(existingRows.map((row) => Number(row.number)));
          for (const number of numbers) {
            if (!existing.has(number)) {
              return yield* failure(
                "update",
                `Local issue ${number} does not exist in this project.`,
                "not-found",
              );
            }
          }
          const edges = yield* blockerRows(projectId);
          const graph = new Map<number, Set<number>>();
          for (const edge of edges) {
            const blocked = Number(edge.issue_number);
            const set = graph.get(blocked) ?? new Set<number>();
            set.add(Number(edge.blocker_number));
            graph.set(blocked, set);
          }
          graph.set(issueNumber, numbers);
          if (hasCycle(graph)) {
            return yield* failure(
              "update",
              "That dependency would create a cycle. Pick an issue that does not already depend on this one.",
            );
          }
          return [...numbers];
        }),
    );

    const writeBlockers = Effect.fn("LocalIssueTracker.writeBlockers")(function* (
      projectId: string,
      issueNumber: number,
      keys: ReadonlyArray<string>,
      at: string,
    ) {
      const blockers = yield* resolveBlockers(projectId, issueNumber, keys);
      yield* sql`
          DELETE FROM local_issue_blockers
          WHERE project_id = ${projectId} AND issue_number = ${issueNumber}
        `;
      for (const blocker of blockers) {
        yield* sql`
            INSERT INTO local_issue_blockers (project_id, issue_number, blocker_number, created_at)
            VALUES (${projectId}, ${issueNumber}, ${blocker}, ${at})
          `;
      }
    });

    const listIssues: IssueTrackerApi["listIssues"] = Effect.fn("LocalIssueTracker.listIssues")(
      (input) =>
        Effect.gen(function* () {
          const [rows, edges, counts] = yield* Effect.all([
            issueRows(input.scope),
            blockerRows(input.scope),
            commentCounts(input.scope),
          ]);
          const blockedBy = blockersByIssue(rows, edges);
          const countByNumber = new Map(
            counts.map((row) => [Number(row.issue_number), Number(row.count)]),
          );
          const query = input.query?.trim().toLowerCase();
          // 只有需要正文搜索时才小写化全部正文；普通列表/筛选不付这份 O(总字节) 成本。
          const bodyByNumber =
            query === undefined || query === ""
              ? undefined
              : new Map(rows.map((row) => [row.number, row.body.toLowerCase()]));
          let items = rows.map((row) =>
            toSummary(
              row,
              input.scope,
              blockedBy.get(row.number) ?? [],
              countByNumber.get(row.number) ?? 0,
            ),
          );
          const state = input.state;
          if (state !== "all") {
            items = items.filter((item) => item.state.category === state);
          }
          if (input.involvement !== "all") {
            const involvement = input.involvement;
            const viewer = input.viewer.toLowerCase();
            items = items.filter((item) => {
              switch (involvement) {
                case "assigned":
                  return item.assignees.some((actor) => actor.login.toLowerCase() === viewer);
                case "authored":
                  return item.author?.login.toLowerCase() === viewer;
                default:
                  return false;
              }
            });
          }
          if (query !== undefined && query !== "") {
            items = items.filter(
              (item) =>
                item.title.toLowerCase().includes(query) ||
                (bodyByNumber?.get(Number(item.key)) ?? "").includes(query),
            );
          }
          if (input.labels !== undefined && input.labels.length > 0) {
            const wanted = input.labels.map((label) => label.toLowerCase());
            items = items.filter((item) => {
              const names = new Set(item.labels.map((label) => label.name.toLowerCase()));
              return wanted.every((name) => names.has(name));
            });
          }
          if (input.assignee !== undefined) {
            const assignee = input.assignee.toLowerCase();
            items = items.filter((item) =>
              item.assignees.some((actor) => actor.login.toLowerCase() === assignee),
            );
          }
          const ready = input.ready;
          if (ready !== undefined) {
            items = items.filter((item) => item.ready === ready);
          }
          const sortField = input.sort === "created" ? "createdAt" : "updatedAt";
          items.sort((left, right) => {
            const leftTime = Date.parse(left[sortField]);
            const rightTime = Date.parse(right[sortField]);
            if (leftTime !== rightTime) return rightTime > leftTime ? 1 : -1;
            return Number(right.key) - Number(left.key);
          });
          const offset = input.cursor === undefined ? 0 : Number(input.cursor);
          if (!Number.isSafeInteger(offset) || offset < 0) {
            return yield* failure(
              "listIssues",
              "The local issue page cursor is not valid.",
              "not-found",
            );
          }
          const page = items.slice(offset, offset + input.limit);
          const nextCursor =
            offset + input.limit < items.length ? String(offset + input.limit) : null;
          return { items: page, nextCursor } satisfies TrackerIssuePage;
        }).pipe(Effect.mapError(mapFailure("listIssues"))),
    );

    const getIssue: IssueTrackerApi["getIssue"] = Effect.fn("LocalIssueTracker.getIssue")((input) =>
      Effect.gen(function* () {
        const number = yield* parseIssueNumber(input.key, "getIssue");
        const [rows, edges, comments] = yield* Effect.all([
          issueRows(input.scope),
          blockerRows(input.scope),
          commentRows(input.scope, number),
        ]);
        const row = rows.find((candidate) => candidate.number === number);
        if (row === undefined) {
          return yield* failure("getIssue", "The local issue does not exist.", "not-found");
        }
        const blockedBy = blockersByIssue(rows, edges).get(number) ?? [];
        return {
          ...toSummary(row, input.scope, blockedBy, comments.length),
          body: row.body,
          viewer: VIEWER,
          viewerPermissions: {
            setState: true,
            comment: true,
            edit: true,
            labels: true,
            assignees: true,
          },
          states: LOCAL_ISSUE_STATES,
          comments: comments.map(toComment),
          commentsCursor: null,
          events: [],
          linkedPullRequests: [],
        } satisfies TrackerIssueDetail;
      }).pipe(Effect.mapError(mapFailure("getIssue"))),
    );

    const getIssueLink: NonNullable<IssueTrackerApi["getIssueLink"]> = Effect.fn(
      "LocalIssueTracker.getIssueLink",
    )((input) =>
      Effect.gen(function* () {
        const number = yield* parseIssueNumber(input.key, "getIssueLink");
        const row = yield* loadIssue(input.scope, number);
        if (row === undefined) {
          return yield* failure("getIssueLink", "The local issue does not exist.", "not-found");
        }
        return {
          title: row.title,
          url: localIssueUrl(input.scope, number),
          displayKey: `#${number}`,
        };
      }).pipe(Effect.mapError(mapFailure("getIssueLink"))),
    );

    const getComments: IssueTrackerApi["getComments"] = Effect.fn("LocalIssueTracker.getComments")(
      (input) =>
        Effect.gen(function* () {
          // The detail already carries the whole (short) conversation; there is no older page.
          yield* parseIssueNumber(input.key, "getComments");
          return { comments: [], nextCursor: null };
        }).pipe(Effect.mapError(mapFailure("getComments"))),
    );

    const create: NonNullable<IssueTrackerApi["create"]> = Effect.fn("LocalIssueTracker.create")(
      (input) =>
        Effect.gen(function* () {
          const createdAt = yield* now;
          const labels = input.labels.map((name) => ({ name, color: null }));
          const assignees = input.assignees.map(actorOf);
          const number = yield* sql.withTransaction(
            Effect.gen(function* () {
              const [nextRow] = yield* sql<{ readonly next: number }>`
            SELECT COALESCE(MAX(number), 0) + 1 AS next
            FROM local_issues
            WHERE project_id = ${input.scope}
          `;
              const allocated = Number(nextRow?.next ?? 1);
              yield* sql`
            INSERT INTO local_issues (
              project_id, number, title, body, state, author, labels_json, assignees_json,
              created_at, updated_at, closed_at
            ) VALUES (
              ${input.scope}, ${allocated}, ${input.title}, ${input.body}, 'todo', ${VIEWER},
              ${encodeJson(labels)}, ${encodeJson(assignees)}, ${createdAt}, ${createdAt}, NULL
            )
          `;
              if (input.blockedBy !== undefined) {
                yield* writeBlockers(input.scope, allocated, input.blockedBy, createdAt);
              }
              return allocated;
            }),
          );
          return {
            key: String(number),
            displayKey: `#${number}`,
            url: localIssueUrl(input.scope, number),
          } satisfies IssueCreateResult;
        }).pipe(Effect.mapError(mapFailure("create"))),
    );

    const comment: NonNullable<IssueTrackerApi["comment"]> = Effect.fn("LocalIssueTracker.comment")(
      (input) =>
        Effect.gen(function* () {
          const number = yield* parseIssueNumber(input.key, "comment");
          const createdAt = yield* now;
          yield* sql.withTransaction(
            Effect.gen(function* () {
              const existing = yield* loadIssue(input.scope, number);
              if (existing === undefined) {
                return yield* failure("comment", "The local issue does not exist.", "not-found");
              }
              yield* sql`
            INSERT INTO local_issue_comments (project_id, issue_number, author, body, created_at)
            VALUES (${input.scope}, ${number}, ${VIEWER}, ${input.body}, ${createdAt})
          `;
              yield* sql`
            UPDATE local_issues
            SET updated_at = ${createdAt}
            WHERE project_id = ${input.scope} AND number = ${number}
          `;
            }),
          );
        }).pipe(Effect.mapError(mapFailure("comment"))),
    );

    const update: NonNullable<IssueTrackerApi["update"]> = Effect.fn("LocalIssueTracker.update")(
      (input) =>
        Effect.gen(function* () {
          const number = yield* parseIssueNumber(input.key, "update");
          const updatedAt = yield* now;
          yield* sql.withTransaction(
            Effect.gen(function* () {
              const row = yield* loadIssue(input.scope, number);
              if (row === undefined) {
                return yield* failure("update", "The local issue does not exist.", "not-found");
              }
              const labels =
                input.labels === undefined
                  ? parseJsonArray<IssueLabel>(row.labels_json)
                  : input.labels.map((name) => ({ name, color: null }));
              const assignees =
                input.assignees === undefined
                  ? parseJsonArray<IssueActor>(row.assignees_json)
                  : input.assignees.map(actorOf);
              yield* sql`
            UPDATE local_issues
            SET title = ${input.title ?? row.title}, body = ${input.body ?? row.body},
              labels_json = ${encodeJson(labels)}, assignees_json = ${encodeJson(assignees)},
              updated_at = ${updatedAt}
            WHERE project_id = ${input.scope} AND number = ${number}
          `;
              if (input.blockedBy !== undefined) {
                yield* writeBlockers(input.scope, number, input.blockedBy, updatedAt);
              }
            }),
          );
        }).pipe(Effect.mapError(mapFailure("update"))),
    );

    const setState: NonNullable<IssueTrackerApi["setState"]> = Effect.fn(
      "LocalIssueTracker.setState",
    )((input) =>
      Effect.gen(function* () {
        const number = yield* parseIssueNumber(input.key, "setState");
        const stateKey = stateKeyForName(input.state);
        if (stateKey === null) {
          return yield* failure(
            "setState",
            `This issue has no state named "${input.state}".`,
            "not-found",
          );
        }
        const updatedAt = yield* now;
        const closedAt = STATE_BY_KEY[stateKey].category === "closed" ? updatedAt : null;
        const row = yield* loadIssue(input.scope, number);
        if (row === undefined) {
          return yield* failure("setState", "The local issue does not exist.", "not-found");
        }
        yield* sql`
        UPDATE local_issues
        SET state = ${stateKey}, closed_at = ${closedAt}, updated_at = ${updatedAt}
        WHERE project_id = ${input.scope} AND number = ${number}
      `;
      }).pipe(Effect.mapError(mapFailure("setState"))),
    );

    const listCandidates: NonNullable<IssueTrackerApi["listCandidates"]> = Effect.fn(
      "LocalIssueTracker.listCandidates",
    )((input) =>
      Effect.gen(function* () {
        const rows = yield* sql<{ readonly labels_json: string; readonly assignees_json: string }>`
        SELECT labels_json, assignees_json
        FROM local_issues
        WHERE project_id = ${input.scope}
      `;
        const labels = new Map<string, IssueLabelCandidate>();
        const assignees = new Map<string, IssueAssigneeCandidate>();
        for (const row of rows) {
          for (const label of parseJsonArray<IssueLabel>(row.labels_json)) {
            const key = label.name.toLowerCase();
            if (!labels.has(key)) labels.set(key, { ...label, description: null });
          }
          for (const actor of parseJsonArray<IssueActor>(row.assignees_json)) {
            const key = actor.login.toLowerCase();
            if (!assignees.has(key)) assignees.set(key, { ...actor, id: actor.login });
          }
        }
        return {
          labels: [...labels.values()],
          assignees: [...assignees.values()],
          assigneeSearch: false,
          truncated: false,
        };
      }).pipe(Effect.mapError(mapFailure("listCandidates"))),
    );

    return {
      kind: LOCAL_ISSUE_TRACKER_KIND,
      capabilities: CAPABILITIES,
      getViewer: () => Effect.succeed(VIEWER),
      listIssues,
      getIssue,
      getIssueLink,
      getComments,
      create,
      comment,
      update,
      setState,
      listCandidates,
    } satisfies IssueTrackerApi;
  },
);
