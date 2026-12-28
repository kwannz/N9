/**
 * 职责：对方机器的关联被撤销后，停掉它在本机发起、仍在运行或排队的会话，并停用它建的定时任务、取消它启动的工作流。
 * 边界：只读会话凭据与线程外壳，停止走 `thread.stop`，任务与工作流由各自的服务停；单条命令由 `McpToolAccess.runsLinkedCommand` 停。
 * 不变量：只认撤销，不认过期；已归本机的会话（搬来且不受限、或撤销后本机有人续写）不动。
 */
import { AuthSessionId, CommandId, type OrchestrationV2ThreadShell } from "@n9tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as SessionStore from "../auth/SessionStore.ts";
import * as DynamicWorkflowService from "../dynamicWorkflows/DynamicWorkflowService.ts";
import { isLinkWork } from "../orchestration-v2/DispatchCaller.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { forkParked } from "../serverActivation.ts";
import * as Workflows from "../workflows/Workflows.ts";

const ENDED: ReadonlySet<OrchestrationV2ThreadShell["status"]> = new Set([
  "idle",
  "completed",
  "interrupted",
  "rolled_back",
]);

// A failed or cancelled turn can still go on by itself: after a usage limit resets or a restart.
const mayContinue = (thread: OrchestrationV2ThreadShell) =>
  !ENDED.has(thread.status) ||
  (thread.pendingBackgroundTasks?.length ?? 0) > 0 ||
  (thread.runningSubagentCount ?? 0) > 0;

const make = Effect.gen(function* () {
  const sessions = yield* SessionStore.SessionStore;
  const authSessions = yield* AuthSessions.AuthSessionRepository;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const workflows = yield* Workflows.Workflows;
  const dynamicWorkflows = yield* DynamicWorkflowService.DynamicWorkflowService;

  const revokedAt = (sessionId: AuthSessionId) =>
    authSessions
      .getById({ sessionId })
      .pipe(Effect.map(Option.flatMap((row) => Option.fromNullOr(row.revokedAt))));

  const stopWork = Effect.fn("RevokedLinkWork.stopWork")(function* (only?: AuthSessionId) {
    const { threads: shells } = yield* threads.getShellSnapshot({ location: "active" });
    const work = Map.groupBy(
      shells.filter(
        (thread) =>
          isLinkWork(thread) &&
          mayContinue(thread) &&
          (only === undefined || thread.linkOrigin?.sessionId === only),
      ),
      (thread) => AuthSessionId.make(thread.linkOrigin!.sessionId),
    );
    for (const [sessionId, started] of work) {
      // Caught per link, so one that cannot be read never keeps the others' work going.
      const revoked = yield* revokedAt(sessionId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not read whether a link was revoked", { sessionId, cause }).pipe(
            Effect.as(Option.none()),
          ),
        ),
      );
      if (Option.isNone(revoked)) continue;
      yield* Effect.forEach(
        started.filter(
          (thread) =>
            thread.latestUserAuthoredMessageAt == null ||
            DateTime.isLessThan(thread.latestUserAuthoredMessageAt, revoked.value),
        ),
        (thread) =>
          threads
            .dispatch({
              type: "thread.stop",
              commandId: CommandId.make(`command:link-revoked:${sessionId}:${thread.id}`),
              threadId: thread.id,
              reason: `The link from ${thread.linkOrigin!.label} was revoked.`,
            })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Could not stop a revoked link's thread", {
                  threadId: thread.id,
                  cause,
                }),
              ),
            ),
        { concurrency: 4, discard: true },
      );
    }
  });
  const logFailure = Effect.catchCause((cause) =>
    Effect.logWarning("Could not stop a revoked link's work", { cause }),
  );
  const stop = (only?: AuthSessionId) =>
    Effect.all(
      [
        scheduledTasks.pauseForRevokedLinks().pipe(logFailure),
        // They start threads of their own, so they end beside the threads, not after them.
        workflows.cancelForRevokedLinks.pipe(logFailure),
        dynamicWorkflows.stopForRevokedLinks.pipe(logFailure),
        stopWork(only).pipe(logFailure),
      ],
      { concurrency: "unbounded", discard: true },
    );

  yield* forkParked(
    Stream.runForEach(sessions.streamChanges, (change) =>
      change.type === "clientRemoved" ? stop(change.sessionId) : Effect.void,
    ),
  );
  // A session can be revoked while the server is down, and its turns resume after a restart.
  yield* forkParked(stop());
});

export const layer = Layer.effectDiscard(make);
