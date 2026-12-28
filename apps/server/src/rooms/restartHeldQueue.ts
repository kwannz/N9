// 职责：找出被服务重启扣住排队消息的成员线程，供 RoomService 放行；否则房间会一直当该成员在忙。
// 边界：只读编排的投影、事件与待办表；不派发命令，放行由 RoomService 用 queue.resume 完成。
// 不变量：只认由重启恢复开始的扣留；用户按停止、额度用尽等其他原因扣住的一律不算；
//         线程还有回合在跑、有待答请求或重启续跑未完成时不算；同一条消息最多放行 MAX_RELEASES 次。
import type { ThreadId } from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** What ProviderRuntimeRecoveryService names its writes, both on the way down and up. */
const RECOVERY_COMMAND = "command:runtime-reconcile:";
export const QUEUE_RELEASE_COMMAND = "room-queue-release:";
/** A message that keeps taking the server down must not be sent on every start. */
const MAX_RELEASES = 3;

interface QueuedRunEvent {
  readonly commandId: string | null;
  readonly held: boolean;
}

/** Whether a restart, and nothing else, holds the queued run these events (oldest first) tell of. */
function isHeldByRestart(events: ReadonlyArray<QueuedRunEvent>): boolean {
  // Recovery repeats an earlier hold under its own name, so who began the hold decides.
  const began = events.slice(events.findLastIndex((event) => !event.held) + 1)[0];
  if (began?.commandId?.startsWith(RECOVERY_COMMAND) !== true) return false;
  const releases = events.filter((event) => event.commandId?.startsWith(QUEUE_RELEASE_COMMAND));
  return releases.length < MAX_RELEASES;
}

export const readRestartHeldThreads = Effect.fn("restartHeldQueue.readThreads")(function* (
  threadIds: ReadonlyArray<ThreadId>,
) {
  if (threadIds.length === 0) return [];
  const sql = yield* SqlClient.SqlClient;
  const queued = yield* sql<{ readonly thread_id: ThreadId; readonly run_id: string }>`
    SELECT r.thread_id, r.run_id FROM orchestration_v2_projection_runs r
    WHERE r.thread_id IN ${sql.in([...threadIds])} AND r.status = 'queued'
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs busy
        WHERE busy.thread_id = r.thread_id
          AND busy.status IN ('preparing', 'starting', 'running', 'waiting')
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runtime_requests request
        WHERE request.thread_id = r.thread_id AND request.status = 'pending'
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_effect_outbox effect
        WHERE effect.thread_id = r.thread_id AND effect.status IN ('pending', 'running')
          AND effect.effect_type = 'provider-runtime.continue'
      )
      -- Stop does not mark a queue that is already held, only the run it ended.
      AND 'interrupted' IS NOT (
        SELECT latest.status FROM orchestration_v2_projection_runs latest
        WHERE latest.thread_id = r.thread_id AND latest.status <> 'queued'
        ORDER BY latest.ordinal DESC LIMIT 1
      )
  `;
  const threads = new Map<ThreadId, boolean>();
  for (const run of queued) {
    if (threads.get(run.thread_id) === false) continue;
    const events = yield* sql<{ readonly command_id: string | null; readonly held: number }>`
      SELECT command_id, json_extract(payload_json, '$.queueHeld') IS 1 AS held
      FROM orchestration_events
      WHERE application_event_version = 2 AND aggregate_kind = 'thread'
        AND event_type = 'run.updated' AND stream_id = ${run.thread_id}
        AND json_extract(payload_json, '$.id') = ${run.run_id}
      ORDER BY sequence
    `;
    threads.set(
      run.thread_id,
      isHeldByRestart(
        events.map((event) => ({ commandId: event.command_id, held: event.held === 1 })),
      ),
    );
  }
  return [...threads].flatMap(([threadId, held]) => (held ? [threadId] : []));
});
