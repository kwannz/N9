// 职责：查询与指定 pull request 关联的线程列表、维护变更检测器，并聚合 linkedThreads 刷新信号。
// 边界与依赖：SQL 投影骨架复用 persistence/linkedThreadQueries；仅注入 pull request 列、json 守卫与 key 规则。
// 核心不变量：查询结果与共享过滤条件等价；变更检测器只在关联答案可能变化或活动重排时发信号。

import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeyOf,
  threadPullRequestKeysEqual,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import {
  PullRequestLinkedThreadsResult,
  PullRequestOperationError,
  threadIssueKeyOf,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type ThreadId,
  type ThreadPullRequestKey,
} from "@n9tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  queryLinkedThreads,
  type LinkedThreadProjectionRow,
} from "../persistence/linkedThreadQueries.ts";

const decodeLinkedThreads = Schema.decodeUnknownEffect(PullRequestLinkedThreadsResult);

interface LinkedPullRequestThreadRow extends LinkedThreadProjectionRow {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
}

export const listLinkedPullRequestThreads = Effect.fn("listLinkedPullRequestThreads")(
  function* (input: ThreadPullRequestKey) {
    const key = normalizeThreadPullRequestKey(input);
    return yield* queryLinkedThreads({
      collection: "pullRequests",
      key,
      columns: (sql) => sql`
        json_extract(link.value, '$.host') AS host,
        json_extract(link.value, '$.repository') AS repository,
        json_extract(link.value, '$.number') AS number,
        json_extract(link.value, '$.url') AS url
      `,
      where: (sql) => sql`
        AND (CASE WHEN json_valid(t.payload_json)
             THEN json_type(t.payload_json, '$.pullRequests[0]')
             END) IS NOT NULL
      `,
      match: (sql) => sql`
        WHEN json_extract(link.value, '$.number') = ${key.number}
          AND json_extract(link.value, '$.source') != 'stack-dismissed'
      `,
      matches: (row: LinkedPullRequestThreadRow, target) => threadPullRequestKeysEqual(row, target),
      decode: decodeLinkedThreads,
    });
  },
  Effect.mapError(
    (cause) =>
      new PullRequestOperationError({
        operation: "linkedThreads",
        detail: "Could not load linked threads.",
        cause,
      }),
  ),
);

// Mirrors the rows and filters of `listLinkedPullRequestThreads` and `listLinkedIssueThreads`.
function linkedKeys(thread: OrchestrationV2AppThread): ReadonlyArray<string> {
  if (thread.deletedAt !== null || thread.lineage.sideChat === true) return [];
  return [
    ...visibleThreadPullRequests(thread.pullRequests ?? []).map(threadPullRequestKeyOf),
    ...(thread.issues ?? []).map(threadIssueKeyOf),
  ].toSorted();
}

function linkedThreadsView(
  thread: OrchestrationV2AppThread,
  keys: ReadonlyArray<string>,
): string | null {
  if (keys.length === 0) return null;
  const settled = thread.settledAt !== null || thread.settledOverride === "settled";
  return JSON.stringify([
    keys,
    thread.title,
    thread.projectId,
    thread.archivedAt !== null,
    settled,
  ]);
}

/**
 * Tells how a domain event changed `pullRequests.linkedThreads` and `issues.linkedThreads`
 * answers, so readers can refresh on change instead of polling. `reordered` means activity on a linked thread, or on one whose links
 * are unknown since a restart, which can reorder answers. A thread's first full event after a
 * restart counts as a change, since its earlier links are unknown.
 */
export function makeLinkedThreadsChangeDetector() {
  const views = new Map<ThreadId, string | null>();
  // Last activity of each thread with visible links.
  const activeAt = new Map<ThreadId, number>();
  const active = (threadId: ThreadId, at: DateTime.Utc): boolean => {
    const previous = activeAt.get(threadId);
    if (previous === undefined) return false;
    const millis = DateTime.toEpochMillis(at);
    if (millis <= previous) return false;
    activeAt.set(threadId, millis);
    return true;
  };
  return (event: OrchestrationV2DomainEvent): "changed" | "reordered" | null => {
    // The projection stamps every non-thread event as the thread's activity. A thread not seen
    // since startup may be linked already, since history is not replayed.
    if (!event.type.startsWith("thread.")) {
      if (!views.has(event.threadId)) return "reordered";
      return active(event.threadId, event.occurredAt) ? "reordered" : null;
    }
    if (!("lineage" in event.payload)) return null;
    const thread = event.payload;
    const view = linkedThreadsView(thread, linkedKeys(thread));
    const known = views.has(event.threadId) || event.type === "thread.created";
    const previous = views.get(event.threadId) ?? null;
    if (event.type === "thread.deleted") views.delete(event.threadId);
    else views.set(event.threadId, view);
    if (view === null) activeAt.delete(event.threadId);
    if (!known || view !== previous) {
      if (view !== null) activeAt.set(event.threadId, DateTime.toEpochMillis(thread.updatedAt));
      return "changed";
    }
    return active(event.threadId, thread.updatedAt) ? "reordered" : null;
  };
}
