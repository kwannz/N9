// 职责：成员线程正忙、无法立即调高权限时落库这次调高，等该线程的运行结束后或服务启动时按当前策略补上。
// 边界：只处理被拒绝的调高；何时调高、降低与夹紧由 RoomService / RoomMemberService / BotService 决定。
// 不变量：补上时按数据库当前策略重算目标；等待期间线程模式被改过则放弃；房间归档或未绑定项目时继续等待，补上或不再适用时才删除。
// oxlint-disable effecttsgo/node-builtin-import -- Command ids need a per-dispatch unique suffix.
import * as NodeCrypto from "node:crypto";
import {
  CommandId,
  RoomId,
  ThreadId,
  isRuntimeModeAbove,
  type RuntimeMode,
} from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type * as ServerSettings from "../serverSettings.ts";
import * as RoomAccessPolicy from "./access/RoomAccessPolicy.ts";
import { evaluateRoomThreadAccessPolicy } from "./access/ThreadAccessPolicyPort.ts";

type Threads = Pick<
  ThreadManagementService.ThreadManagementService["Service"],
  "getThreadRecords" | "dispatch"
>;

const causeHasTag = (cause: Cause.Cause<unknown>, tag: string): boolean => {
  const failure = Cause.findErrorOption(cause);
  if (Option.isNone(failure)) return false;
  const stack: Array<unknown> = [failure.value];
  const seen = new Set<unknown>();
  while (stack.length > 0) {
    const value = stack.pop();
    if (typeof value !== "object" || value === null || seen.has(value)) continue;
    seen.add(value);
    if ((value as { readonly _tag?: unknown })._tag === tag) return true;
    const nested = (value as { readonly cause?: unknown }).cause;
    if (nested !== undefined && nested !== value) stack.push(nested);
  }
  return false;
};

export const makeRoomThreadModeRaise = Effect.fn("RoomThreadModeRaise.make")(function* (
  serverSettings: ServerSettings.ServerSettingsService["Service"],
) {
  const sql = yield* SqlClient.SqlClient;
  const policy = yield* RoomAccessPolicy.makeRoomAccessPolicy();

  /** Unreadable events count as a change: the person's choice wins over a waiting raise. */
  const modeChangedSince = (threadId: ThreadId, sequence: number) =>
    sql<{ readonly found: number }>`
      SELECT 1 AS found FROM orchestration_events
      WHERE aggregate_kind = 'thread'
        AND application_event_version = 2
        AND stream_id = ${threadId}
        AND event_type = 'thread.runtime-mode-updated'
        AND sequence > ${sequence}
      LIMIT 1
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orElseSucceed(() => true),
    );

  const findWaiting = (threadId: ThreadId) =>
    sql<{ readonly runtime_mode: string; readonly event_sequence: number }>`
      SELECT runtime_mode, event_sequence FROM room_member_pending_mode_raise
      WHERE thread_id = ${threadId}
    `.pipe(
      Effect.map((rows) => rows[0]),
      Effect.orElseSucceed(() => undefined),
    );

  const forget = (threadId: ThreadId) =>
    sql`DELETE FROM room_member_pending_mode_raise WHERE thread_id = ${threadId}`.pipe(
      Effect.ignore,
    );

  /** An archived or unbound room refuses changes for now; its members can come back. */
  const stillMember = (threadId: ThreadId) =>
    sql<{ readonly found: number }>`
      SELECT 1 AS found
      FROM room_instance_threads rit
      JOIN room_member_instances rmi ON rmi.instance_id = rit.instance_id
      WHERE rit.thread_id = ${threadId}
        AND rit.binding_status = 'active'
        AND rmi.status <> 'removed'
      LIMIT 1
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orElseSucceed(() => true),
    );

  /** Applies a waiting raise. Returns false when it cannot land yet, so the raise keeps waiting. */
  const settle = Effect.fnUntraced(function* (
    threads: Threads,
    threadId: ThreadId,
    waiting: { readonly runtime_mode: string; readonly event_sequence: number },
  ) {
    if (yield* modeChangedSince(threadId, waiting.event_sequence)) return true;
    const threadRead = yield* threads.getThreadRecords(threadId, []).pipe(
      Effect.map((records) => ({ kind: "ok" as const, records })),
      Effect.catchCause(
        (cause): Effect.Effect<{ readonly kind: "gone" } | { readonly kind: "error" }, never> =>
          causeHasTag(cause, "ProjectionStoreThreadNotFoundError")
            ? Effect.succeed({ kind: "gone" as const })
            : Effect.logWarning("Could not read thread for a waiting permission raise.", {
                threadId,
                cause: String(cause),
              }).pipe(Effect.as({ kind: "error" as const })),
      ),
    );
    if (threadRead.kind === "gone") return true;
    if (threadRead.kind === "error") return false;
    const { thread } = threadRead.records;
    if (thread.deletedAt !== null || thread.runtimeMode !== waiting.runtime_mode) return true;
    const access = yield* policy.resolveThreadAccess(threadId).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not resolve room thread access for a waiting permission raise.", {
          threadId,
          cause: String(cause),
        }).pipe(Effect.as(null)),
      ),
    );
    if (access === null) return false;
    if (access.kind !== "active_room_member") return !(yield* stillMember(threadId));
    const evaluated = evaluateRoomThreadAccessPolicy({
      access,
      threadId,
      projectId: thread.projectId,
      managedMaxRuntimeMode: serverSettings.managedPolicy?.limits?.maxRuntimeMode,
      managedOrganization: undefined,
    });
    if (evaluated.kind !== "allowed") return true;
    const target = evaluated.maxRuntimeMode;
    if (!isRuntimeModeAbove(target, thread.runtimeMode)) return true;
    return yield* threads
      .dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make(`room-raise:${threadId}:${target}:${NodeCrypto.randomUUID()}`),
        threadId,
        runtimeMode: target,
      })
      .pipe(
        Effect.as(true),
        Effect.catchCause(() => Effect.succeed(false)),
      );
  });

  /** Applies a raise that waited for the thread's run to end. Runs under the room's lock. */
  const retry = Effect.fn("RoomThreadModeRaise.retry")(function* (
    threads: Threads,
    threadId: ThreadId,
  ) {
    const waiting = yield* findWaiting(threadId);
    if (waiting !== undefined && (yield* settle(threads, threadId, waiting))) {
      yield* forget(threadId);
    }
  });

  return {
    /** Remembers a refused mode change when it was a raise; a refused lowering has its own handling. */
    refused: Effect.fn("RoomThreadModeRaise.refused")(function* (input: {
      readonly threadId: ThreadId;
      readonly mode: RuntimeMode;
      readonly target: RuntimeMode;
    }) {
      if (!isRuntimeModeAbove(input.target, input.mode)) return;
      const access = yield* policy.resolveThreadAccess(input.threadId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            "Could not resolve room thread access to save a waiting permission raise.",
            {
              threadId: input.threadId,
              cause: String(cause),
            },
          ).pipe(Effect.as(null)),
        ),
      );
      if (access === null || access.kind !== "active_room_member") return;
      yield* sql`
        INSERT INTO room_member_pending_mode_raise (
          thread_id, room_id, instance_id, runtime_mode, event_sequence
        )
        SELECT
          ${input.threadId}, ${access.roomId}, ${access.instanceId}, ${input.mode},
          COALESCE(MAX(sequence), 0)
        FROM orchestration_events WHERE true
        ON CONFLICT (thread_id) DO UPDATE SET
          room_id = excluded.room_id,
          instance_id = excluded.instance_id,
          runtime_mode = excluded.runtime_mode,
          event_sequence = excluded.event_sequence
      `.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not save a waiting permission raise.", {
            threadId: input.threadId,
            cause,
          }),
        ),
      );
    }),
    retry,
    /** After a room resumes, returns from the archive, or gets a project. Runs under the room's lock. */
    retryRoom: Effect.fn("RoomThreadModeRaise.retryRoom")(function* (
      threads: Threads,
      roomId: RoomId,
    ) {
      const rows = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM room_member_pending_mode_raise
        WHERE room_id = ${roomId} ORDER BY thread_id
      `.pipe(Effect.orElseSucceed(() => []));
      for (const row of rows) yield* retry(threads, ThreadId.make(row.thread_id));
    }),
    /** Startup pass for raises whose run ended while the server was down. */
    retryAll: Effect.fn("RoomThreadModeRaise.retryAll")(function* (
      threads: Threads,
      lockRoom: (roomId: RoomId, work: Effect.Effect<void>) => Effect.Effect<void>,
    ) {
      const rows = yield* sql<{ readonly thread_id: string; readonly room_id: string }>`
        SELECT thread_id, room_id FROM room_member_pending_mode_raise ORDER BY thread_id
      `.pipe(Effect.orElseSucceed(() => []));
      for (const row of rows) {
        yield* lockRoom(
          RoomId.make(row.room_id),
          retry(threads, ThreadId.make(row.thread_id)),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not retry a waiting permission raise during startup.", {
              roomId: row.room_id,
              threadId: row.thread_id,
              cause: String(cause),
            }),
          ),
        );
      }
    }),
  };
});
