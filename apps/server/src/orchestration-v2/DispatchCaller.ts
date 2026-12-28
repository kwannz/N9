/**
 * 职责：记下一条命令替谁提交，并在提交事务里判定它背后的机器关联是否仍然有效。
 * 边界：只读 auth_sessions 与会话、消息投影，不写库；拒绝由 EventSink 与 ScheduledTaskService 执行。
 * 不变量：必须在写入的同一事务里调用，更早判定会留下竞态；撤销后本机有人续写的会话归本机。
 */
import {
  isMovedThreadId,
  linkOriginIsFenced,
  OrchestrationV2LinkOrigin,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@n9tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

/** An outside client by its session, or an agent here by the thread it runs in. */
export type DispatchCallerValue = { readonly sessionId: string } | { readonly threadId: ThreadId };

/** Who a command is dispatched for; undefined for this environment's user and the server itself. */
export const DispatchCaller = Context.Reference<DispatchCallerValue | undefined>(
  "n9/orchestration-v2/DispatchCaller",
  { defaultValue: () => undefined },
);

/**
 * Whether a thread is its link's work, which ends with the link. One that was moved here and is
 * not fenced is this environment's own.
 */
export const isLinkWork = (thread: Pick<OrchestrationV2ThreadShell, "id" | "linkOrigin">) =>
  thread.linkOrigin !== undefined &&
  !(isMovedThreadId(thread.id) && !linkOriginIsFenced(thread.linkOrigin));

const decodeLinkOrigin = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2LinkOrigin),
);

const revokedAt = Effect.fnUntraced(function* (sessionId: string) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly revoked_at: string | null }>`
    SELECT revoked_at FROM auth_sessions WHERE session_id = ${sessionId}
  `;
  return row?.revoked_at ?? null;
});

export const isSessionRevoked = (sessionId: string) =>
  Effect.map(revokedAt(sessionId), (at) => at !== null);

/**
 * `takenOver` is a thread a revoked link started that a person here has written to since. Its
 * agent works for that person now.
 */
export const callerStanding = Effect.fnUntraced(function* (
  caller: DispatchCallerValue | undefined,
): Effect.fn.Return<"admitted" | "revoked" | "takenOver", SqlError.SqlError, SqlClient.SqlClient> {
  if (caller === undefined) return "admitted";
  if ("sessionId" in caller)
    return (yield* isSessionRevoked(caller.sessionId)) ? "revoked" : "admitted";
  const sql = yield* SqlClient.SqlClient;
  const { threadId } = caller;
  const [row] = yield* sql<{ readonly link_origin: string | null }>`
    SELECT json_extract(payload_json, '$.linkOrigin') AS link_origin
    FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
  `;
  const linkOrigin = Option.getOrUndefined(decodeLinkOrigin(row?.link_origin));
  if (linkOrigin === undefined || !isLinkWork({ id: threadId, linkOrigin })) return "admitted";
  const revoked = yield* revokedAt(linkOrigin.sessionId);
  if (revoked === null) return "admitted";
  const written = yield* sql`
    SELECT 1 FROM orchestration_v2_projection_messages
    WHERE thread_id = ${threadId} AND role = 'user' AND json_valid(payload_json)
      AND COALESCE(json_extract(payload_json, '$.createdBy'), 'user') = 'user'
      AND json_extract(payload_json, '$.scheduledTaskId') IS NULL
      AND updated_at > ${revoked}
    LIMIT 1
  `;
  return written.length > 0 ? "takenOver" : "revoked";
});
