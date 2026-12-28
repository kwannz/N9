// 职责：EffectWorker 执行器、取消、租约与有界重试的确定性回归测试。
// 边界：使用内存 SQLite/真实 outbox 或逐服务替身驱动真实 worker/executor，零 sleep。
// 核心不变量：slot 租约隔离；starting run 有界重试并终结僵尸 run；进程丢失计数 >= 熔断。
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  NodeId,
  OrchestrationV2ForceStopThreadError,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RoomId,
  RoomMemberInstanceId,
  RunAttemptId,
  RunId,
  ThreadId,
  VcsProcessExitError,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlError from "effect/sql/SqlError";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { captureThreadStopFence, executeThreadStop } from "../rooms/RoomStop.ts";
import { ThreadAccessPolicyPort } from "../rooms/access/ThreadAccessPolicyPort.ts";

const threadId = ThreadId.make("thread:effect-worker-restart");
const oldSessionId = ProviderSessionId.make("provider-session:effect-worker-restart:old");
const providerThreadId = ProviderThreadId.make("provider-thread:effect-worker-restart");
const providerTurnId = ProviderTurnId.make("provider-turn:effect-worker-restart");
const attemptId = RunAttemptId.make("run-attempt:effect-worker-restart");
const runId = RunId.make("run:effect-worker-restart");

function restartEffect(
  now: DateTime.Utc,
  sessionTransition: NonNullable<
    Extract<
      EffectOutbox.OrchestrationEffectV2["request"],
      { readonly type: "provider-turn.restart" }
    >["sessionTransition"]
  >,
): EffectOutbox.OrchestrationEffectV2 {
  const timestamp = DateTime.formatIso(now);
  return {
    id: `effect:restart:${sessionTransition.type}`,
    commandId: CommandId.make(`command:restart:${sessionTransition.type}`),
    threadId,
    request: {
      type: "provider-turn.restart",
      providerSessionId: oldSessionId,
      providerThreadId,
      providerTurnId,
      interruptedAttemptId: attemptId,
      runId,
      sessionTransition,
    },
    status: "running",
    attemptCount: 1,
    availableAt: timestamp,
    leaseOwner: "test-worker",
    createdAt: timestamp,
    updatedAt: timestamp,
    completedAt: null,
    lastError: null,
  };
}

function layerExecutorFor(input: {
  readonly events: Ref.Ref<ReadonlyArray<string>>;
  readonly failFirstStart?: Ref.Ref<boolean>;
  readonly threads?: Partial<ThreadManagementService.ThreadManagementService["Service"]>;
  readonly continueAfterRestart?: boolean;
  readonly interrupt?: ProviderTurnControlService.ProviderTurnControlServiceV2Shape["interrupt"];
  readonly rollback?: CheckpointRollbackService.CheckpointRollbackServiceV2Shape["execute"];
  readonly respond?: RuntimeRequestService.RuntimeRequestServiceV2["Service"]["respond"];
  readonly failEveryStart?: Ref.Ref<boolean>;
  readonly failStartingRun?: ProviderTurnStartService.ProviderTurnStartServiceV2Shape["failStartingRun"];
  readonly getRun?: ProjectionStore.ProjectionStoreV2Shape["getRun"];
}) {
  const record = (event: string) => Ref.update(input.events, (events) => [...events, event]);
  const layerDependencies = Layer.mergeAll(
    Layer.succeed(
      ProviderTurnControlService.ProviderTurnControlServiceV2,
      ProviderTurnControlService.ProviderTurnControlServiceV2.of({
        interrupt: input.interrupt ?? (() => Effect.void),
        steer: () => Effect.void,
        applyModelSelection: () => Effect.void,
        applyThreadTitle: () => Effect.void,
        interruptAndAwaitTerminal: (request) =>
          record(
            request.replacementProviderSessionId === undefined
              ? "interrupt"
              : `interrupt:${request.replacementProviderSessionId}`,
          ),
      }),
    ),
    Layer.succeed(
      ProviderSessionManager.ProviderSessionManagerV2,
      ProviderSessionManager.ProviderSessionManagerV2.of({
        shutdown: Effect.void,
        checkCompatible: () => Effect.void,
        open: () => Effect.die("unused open"),
        get: () => Effect.succeedNone,
        isLive: () => Effect.succeed(false),
        close: () => Effect.void,
        closeInstance: () => Effect.void,
        release: () => record("release"),
        detach: () => record("detach"),
        otherWorkingThreads: () => Effect.succeed([]),
        releaseUnlessBusy: () => Effect.succeed(true),
        forgetLoadedProviderThread: () => Effect.void,
        openedRuntimeMode: () => Effect.undefined,
        openedFolderAccess: () => Effect.undefined,
        holdForTurnStart: (_input, effect) => effect,
        clearMcpSession: () => Effect.void,
        subscribePromptSuggestion: () => Stream.empty,
      }),
    ),
    Layer.succeed(
      ProviderTurnStartService.ProviderTurnStartServiceV2,
      ProviderTurnStartService.ProviderTurnStartServiceV2.of({
        failStartingRun: input.failStartingRun ?? (() => Effect.void),
        start: () =>
          Effect.gen(function* () {
            yield* record("start");
            if (
              input.failFirstStart !== undefined &&
              (yield* Ref.getAndSet(input.failFirstStart, false))
            ) {
              return yield* new ProviderTurnStartService.ProviderTurnStartError({
                runId,
                cause: "simulated first start failure",
              });
            }
            if (input.failEveryStart !== undefined && (yield* Ref.get(input.failEveryStart))) {
              return yield* new ProviderTurnStartService.ProviderTurnStartError({
                runId,
                cause: "simulated repeated start failure",
              });
            }
          }),
      }),
    ),
    Layer.succeed(
      RunFinalizationService.RunFinalizationService,
      RunFinalizationService.RunFinalizationService.of({ finalize: () => Effect.void }),
    ),
    Layer.succeed(
      CheckpointRollbackService.CheckpointRollbackServiceV2,
      CheckpointRollbackService.CheckpointRollbackServiceV2.of({
        execute: input.rollback ?? (() => Effect.void),
      }),
    ),
    Layer.succeed(
      RuntimeRequestService.RuntimeRequestServiceV2,
      RuntimeRequestService.RuntimeRequestServiceV2.of({
        respond: input.respond ?? (() => Effect.void),
      }),
    ),
    Layer.succeed(
      ThreadTitleRegenerationService.ThreadTitleRegenerationService,
      ThreadTitleRegenerationService.ThreadTitleRegenerationService.of({
        execute: () => Effect.void,
      }),
    ),
  );
  return EffectWorker.layerExecutor.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerDependencies,
        Layer.mock(ThreadManagementService.ThreadManagementService)(input.threads ?? {}),
        Layer.mock(ProjectionStore.ProjectionStoreV2)(
          input.getRun === undefined ? {} : { getRun: input.getRun },
        ),
        Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({}),
        ServerSettings.layerTest(
          input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
        ),
      ),
    ),
  );
}

it.effect.each([
  {
    name: "settles a stopped run when its adapter has already lost the native turn",
    unresponsive: false,
    dispatched: ["thread.background-work.settle"],
  },
  {
    name: "leaves the run running and flags the Stop when the provider never confirms it",
    unresponsive: true,
    dispatched: ["thread.interrupt.unresponsive"],
  },
])("$name", ({ unresponsive, dispatched }) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = layerExecutorFor({
      events,
      interrupt: () =>
        new ProviderTurnControlService.ProviderTurnControlError({
          threadId,
          operation: "interrupt",
          providerTurnId,
          ...(unresponsive ? { unresponsive } : {}),
          cause: unresponsive ? "Timed out." : "Provider turn is not active.",
        }),
      threads: {
        dispatch: (command) =>
          Ref.update(events, (current) => [...current, command.type]).pipe(
            Effect.as({ sequence: 1, storedEvents: [] }),
          ),
      },
    });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      yield* executor.execute({
        ...restartEffect(now, { type: "detach" }),
        request: {
          type: "provider-turn.interrupt",
          providerSessionId: oldSessionId,
          providerThreadId,
          providerTurnId,
        },
      });
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(events), dispatched);
  }),
);

const lockedIndexMessage =
  "Git's index is locked. Wait for other Git operations to finish, then try again.";
const rollbackCheckpointId = CheckpointId.make("checkpoint:effect-worker-rollback");
const rollbackScopeId = CheckpointScopeId.make("checkpoint-scope:effect-worker-rollback");
const restoreFailure = (detail: string) =>
  new CheckpointRollbackService.CheckpointRollbackExecutionError({
    reason: "unexpected-failure",
    threadId,
    providerThreadId,
    checkpointId: rollbackCheckpointId,
    cause: new CheckpointService.CheckpointRestoreError({
      scopeId: rollbackScopeId,
      checkpointId: rollbackCheckpointId,
      cause: new VcsProcessExitError({
        operation: "GitVcsDriverCore.restoreCheckpoint",
        command: "git",
        cwd: "/private/repo",
        exitCode: 128,
        detail,
        failureKind: "command-failed",
      }),
    }),
  });

it.effect.each([
  {
    name: "a held Git index lock",
    failure: restoreFailure(lockedIndexMessage),
    message: lockedIndexMessage,
  },
])("reports a rollback blocked by $name only after the last attempt", ({ failure, message }) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const failures = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = layerExecutorFor({
      events: yield* Ref.make<ReadonlyArray<string>>([]),
      rollback: () => Effect.fail(failure),
      threads: {
        dispatch: (command) =>
          Ref.update(failures, (current) =>
            command.type === "checkpoint.rollback.fail" ? [...current, command.message] : current,
          ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
      },
    });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      const rollback: EffectOutbox.OrchestrationEffectV2 = {
        ...restartEffect(now, { type: "detach" }),
        request: {
          type: "provider-thread.rollback",
          providerThreadId,
          checkpointId: rollbackCheckpointId,
          scopeId: rollbackScopeId,
          restoreFiles: true,
        },
      };
      yield* Effect.flip(executor.execute(rollback, { willRetry: true }));
      assert.deepEqual(yield* Ref.get(failures), []);
      yield* Effect.flip(executor.execute(rollback, { willRetry: false }));
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(failures), [message]);
  }),
);

it.effect("keeps requeueing a failed claim while the database is locked", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:worker-requeue-lock-timeout";
    const workerId = "worker-requeue-lock-timeout";
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      id: effectId,
      commandId: CommandId.make("command:worker-requeue-lock-timeout"),
      threadId,
      request: { type: "provider-runtime.continue", sourceRunId: runId },
      status: "running",
      attemptCount: 1,
      availableAt: now,
      leaseOwner: workerId,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    };
    const lockedWrites = yield* Ref.make(3);
    const requeued = yield* Ref.make(false);
    const firstLockTimeout = yield* Deferred.make<void>();
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeedSome(claimedEffect),
      get: () => Effect.succeedSome(claimedEffect),
      awaitCancellation: () => Effect.never,
      clearCancellation: () => Effect.void,
      retry: () =>
        Effect.gen(function* () {
          if ((yield* Ref.getAndUpdate(lockedWrites, (count) => count - 1)) > 0) {
            yield* Deferred.succeed(firstLockTimeout, undefined);
            return yield* new EffectOutbox.EffectOutboxError({
              operation: "retry",
              effectId,
              cause: new SqlError.SqlError({
                reason: new SqlError.LockTimeoutError({ cause: null }),
              }),
            });
          }
          yield* Ref.set(requeued, true);
          return true;
        }),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.fail(
            new EffectWorker.OrchestrationEffectExecutionError({
              effectId,
              effectType: "provider-runtime.continue",
              cause: "simulated database is locked",
            }),
          ),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const workerFiber = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.forkChild,
    );
    yield* Deferred.await(firstLockTimeout);
    yield* TestClock.adjust(Duration.millis(99));
    assert.isFalse(yield* Ref.get(requeued));
    yield* TestClock.adjust(Duration.seconds(1));
    yield* Effect.exit(Fiber.join(workerFiber));

    assert.isTrue(yield* Ref.get(requeued));
  }),
);

it.effect("arms cancellation before the durable pre-execution check", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:worker-cancellation-registration-race";
    const workerId = "worker-cancellation-registration-race";
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      id: effectId,
      commandId: CommandId.make("command:worker-cancellation-registration-race"),
      threadId: ThreadId.make("thread:worker-cancellation-registration-race"),
      request: { type: "terminal.cleanup" },
      status: "running",
      attemptCount: 1,
      availableAt: now,
      leaseOwner: workerId,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    };
    const signal = yield* Deferred.make<void>();
    let cancellationArmed = false;
    const executionCount = yield* Ref.make(0);
    const settlementCount = yield* Ref.make(0);
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeedSome(claimedEffect),
      awaitCancellation: () => {
        cancellationArmed = true;
        return Deferred.await(signal);
      },
      get: () =>
        Effect.gen(function* () {
          if (cancellationArmed) {
            yield* Deferred.succeed(signal, undefined);
          }
          return Option.some(claimedEffect);
        }),
      clearCancellation: () => Effect.void,
      succeed: () => Ref.update(settlementCount, (count) => count + 1).pipe(Effect.as(true)),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.yieldNow.pipe(Effect.andThen(Ref.update(executionCount, (count) => count + 1))),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    if (Exit.isFailure(exit)) {
      assert.fail(Cause.pretty(exit.cause));
    }
    assert.equal(yield* Ref.get(executionCount), 0);
    assert.equal(yield* Ref.get(settlementCount), 0);
  }),
);

it.effect("terminalizes a process-bound claim when success settlement fails", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:worker-process-bound-settlement-failure";
    const workerId = "worker-process-bound-settlement-failure";
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      id: effectId,
      commandId: CommandId.make("command:worker-process-bound-settlement-failure"),
      threadId: ThreadId.make("thread:worker-process-bound-settlement-failure"),
      request: {
        type: "provider-turn.start",
        runId: RunId.make("run:worker-process-bound-settlement-failure"),
      },
      status: "running",
      attemptCount: 1,
      availableAt: now,
      leaseOwner: workerId,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    };
    const retries = yield* Ref.make(0);
    const terminalErrors = yield* Ref.make<ReadonlyArray<string>>([]);
    const executionCount = yield* Ref.make(0);
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeedSome(claimedEffect),
      get: () => Effect.succeedSome(claimedEffect),
      awaitCancellation: () => Effect.never,
      clearCancellation: () => Effect.void,
      succeed: () =>
        Effect.fail(
          new EffectOutbox.EffectOutboxError({
            operation: "succeed",
            effectId,
            cause: "simulated success settlement failure",
          }),
        ),
      retry: () => Ref.update(retries, (count) => count + 1).pipe(Effect.as(true)),
      fail: ({ error }) =>
        Ref.update(terminalErrors, (existing) => [...existing, error]).pipe(Effect.as(true)),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () => Ref.update(executionCount, (count) => count + 1),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    assert.isTrue(Exit.isFailure(exit));
    assert.equal(yield* Ref.get(executionCount), 1);
    assert.equal(yield* Ref.get(retries), 0);
    const terminalError = (yield* Ref.get(terminalErrors))[0];
    assert.isDefined(terminalError);
    assert.include(terminalError, "after execution started");
    assert.include(terminalError, "simulated success settlement failure");
  }),
);

it.effect("settles a delegated child once its restart continuation fails for good", () =>
  Effect.gen(function* () {
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const recovered = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
    const layer = layerExecutorFor({
      events,
      continueAfterRestart: true,
      threads: {
        getThreadRecords: () => Effect.fail(new Error("provider instance removed") as never),
        recoverDelegatedTask: (childThreadId) =>
          Ref.update(recovered, (ids) => [...ids, childThreadId]),
      },
    });
    const effect: EffectOutbox.OrchestrationEffectV2 = {
      id: `effect:restart-continuation:${runId}`,
      commandId: CommandId.make("command:restart-continuation-failure"),
      threadId,
      request: { type: "provider-runtime.continue", sourceRunId: runId },
      status: "running",
      attemptCount: 1,
      availableAt: timestamp,
      leaseOwner: "test-worker",
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
      lastError: null,
    };
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: true }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), []);
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: false }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), [threadId]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(["confirmed", "unconfirmed", "failed"] as const)(
  "a native subagent stop only repairs %s provider evidence",
  (outcome) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const layer = layerExecutorFor({
        events,
        interrupt: (input) => {
          assert.equal(input.subagent?.nativeTaskId, "native-task");
          return Ref.update(events, (current) => [...current, "stop-child"]).pipe(
            Effect.andThen(
              outcome === "failed"
                ? new ProviderTurnControlService.ProviderTurnControlError({
                    threadId,
                    providerTurnId,
                    operation: "interrupt",
                    cause: "SDK stop failed",
                  })
                : Effect.succeed(
                    outcome === "confirmed"
                      ? {
                          status: "cancelled" as const,
                          completedAt: now,
                          result: "Stopped by Claude",
                        }
                      : undefined,
                  ),
            ),
          );
        },
        threads: {
          dispatch: (command) => {
            assert.equal(command.type, "thread.background-work.settle");
            if (command.type === "thread.background-work.settle") {
              assert.equal(command.subagent?.id, "subagent");
              assert.deepEqual(command.subagent?.outcome, {
                status: "cancelled",
                completedAt: now,
                result: "Stopped by Claude",
              });
            }
            return Ref.update(events, (current) => [...current, "settle-child"]).pipe(
              Effect.as({ sequence: 1, storedEvents: [] }),
            );
          },
        },
      });
      const execution = yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute({
          ...restartEffect(now, { type: "detach" }),
          request: {
            type: "provider-turn.interrupt",
            providerSessionId: oldSessionId,
            providerThreadId,
            providerTurnId,
            subagent: { id: NodeId.make("subagent"), nativeTaskId: "native-task" },
          },
        });
      }).pipe(Effect.provide(layer), Effect.exit);
      assert.equal(Exit.isFailure(execution), outcome === "failed");
      assert.deepEqual(
        yield* Ref.get(events),
        outcome === "confirmed" ? ["stop-child", "settle-child"] : ["stop-child"],
      );
    }),
);

it.effect.each([3, 4])(
  "enforces process-loss count %s after 22 minutes through the executor",
  (processLossCount) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const instanceId = ProviderInstanceId.make("codex");
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const layer = layerExecutorFor({
        events,
        continueAfterRestart: true,
        threads: {
          getThreadRecords: () =>
            Effect.succeed({
              thread: {
                id: threadId,
                projectId: ProjectId.make("project:executor-recovery"),
                providerInstanceId: instanceId,
                archivedAt: null,
                deletedAt: null,
                lineage: { parentThreadId: null, relationshipToParent: null },
              },
              runs: [
                {
                  id: runId,
                  providerInstanceId: instanceId,
                  status: "cancelled",
                  requestedAt: DateTime.subtract(now, { minutes: 22 }),
                  completedAt: now,
                  ordinal: 1,
                },
              ],
              messages: [],
              providerTurns: [],
              runtimeRequests: [],
              turnItems: [],
              attempts: [],
            } as unknown as OrchestrationV2ThreadProjection),
          dispatch: () =>
            Ref.update(events, (entries) => [...entries, "dispatch"]).pipe(Effect.as({} as never)),
          recoverDelegatedTask: () =>
            Ref.update(events, (entries) => [...entries, "recover-child"]),
        },
      });
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute({
          ...restartEffect(now, { type: "detach" }),
          request: { type: "provider-runtime.continue", sourceRunId: runId, processLossCount },
        });
      }).pipe(Effect.provide(layer));
      assert.deepEqual(yield* Ref.get(events), ["recover-child"]);
    }),
);

const layerOutboxMemory = () => EffectOutbox.layer.pipe(Layer.provide(Sqlite.layerMemory));

it.effect("assigns each daemon slot a unique lease owner and fences stale settlements", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const ids = [0, 1, 2, 3].map((index) => `effect:slot-unique:${index}`);
    const claims = yield* Ref.make<
      ReadonlyArray<{
        readonly id: string;
        readonly leaseOwner: string | null;
        readonly stale: boolean;
      }>
    >([]);
    const allClaimed = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    yield* outbox.enqueue(
      ids.map((id, index) => ({
        id,
        commandId: CommandId.make(`command:slot-unique:${index}`),
        threadId: ThreadId.make(`thread:slot-unique:${index}`),
        request: {
          type: "provider-turn.start" as const,
          runId: RunId.make(`run:slot-unique:${index}`),
        },
      })),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: (effect) =>
          Effect.gen(function* () {
            const leaseOwner = effect.leaseOwner;
            const stale =
              effect.id === ids[0] && leaseOwner !== null
                ? yield* outbox
                    .succeed({
                      effectId: effect.id,
                      workerId: `${leaseOwner}:stale`,
                    })
                    .pipe(Effect.orDie)
                : false;
            const next = yield* Ref.updateAndGet(claims, (current) => [
              ...current,
              { id: effect.id, leaseOwner, stale },
            ]);
            if (next.length === ids.length) yield* Deferred.succeed(allClaimed, undefined);
            yield* Deferred.await(release);
          }),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions().pipe(
      Layer.provide(Layer.merge(Layer.succeed(EffectOutbox.EffectOutboxV2, outbox), layerExecutor)),
    );
    yield* Effect.gen(function* () {
      yield* EffectWorker.runDaemonWithOptions({ concurrency: ids.length }).pipe(Effect.forkScoped);
      yield* outbox.notifyAvailable(ids.length);
      yield* Deferred.await(allClaimed);
      const rows = yield* Ref.get(claims);
      const owners = rows.map((row) => row.leaseOwner);
      assert.lengthOf(new Set(owners), ids.length);
      for (const owner of owners) {
        assert.isNotNull(owner);
        assert.isTrue(owner?.startsWith(`orchestration-v2:${process.pid}:`) === true);
      }
      assert.isFalse(rows.find((row) => row.id === ids[0])?.stale ?? true);
      yield* Deferred.succeed(release, undefined);
      yield* Effect.forEach(ids, (id) => outbox.awaitSettled(id), { discard: true });
      for (const id of ids) {
        assert.equal(Option.getOrThrow(yield* outbox.get(id)).status, "succeeded");
      }
    }).pipe(Effect.provide(layerWorker), Effect.scoped);
  }).pipe(Effect.provide(layerOutboxMemory())),
);

it.effect("retries a starting run a bounded number of times before succeeding", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const failFirstStart = yield* Ref.make(true);
    const layerExecutor = layerExecutorFor({ events, failFirstStart });
    const layerWorker = EffectWorker.layerWithOptions({
      workerId: "bounded-start-retry-worker",
      maxAttempts: 1,
    }).pipe(
      Layer.provide(Layer.merge(Layer.succeed(EffectOutbox.EffectOutboxV2, outbox), layerExecutor)),
    );
    const effectId = "effect:bounded-start-retry";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:bounded-start-retry"),
        threadId,
        request: { type: "provider-turn.start", runId },
      },
    ]);
    yield* Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      assert.isTrue(yield* worker.runOnce());
      const afterFirst = Option.getOrThrow(yield* outbox.get(effectId));
      assert.equal(afterFirst.status, "pending");
      assert.equal(afterFirst.attemptCount, 1);
      yield* TestClock.adjust(Duration.millis(100));
      assert.isTrue(yield* worker.runOnce());
    }).pipe(Effect.provide(layerWorker));
    const settled = Option.getOrThrow(yield* outbox.get(effectId));
    assert.equal(settled.status, "succeeded");
    assert.equal(settled.attemptCount, 2);
    assert.deepEqual(yield* Ref.get(events), ["start", "start"]);
  }).pipe(Effect.provide(layerOutboxMemory())),
);

it.effect("terminalizes a zombie starting run when bounded retries are exhausted", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const failEveryStart = yield* Ref.make(true);
    const terminalized = yield* Ref.make<
      ReadonlyArray<{
        readonly threadId: ThreadId;
        readonly runId: RunId;
        readonly attemptId: RunAttemptId;
        readonly rootNodeId: NodeId;
        readonly message?: string;
      }>
    >([]);
    const rootNodeId = NodeId.make("node:bounded-start-exhausted");
    const startingRun = {
      id: runId,
      threadId,
      ordinal: 1,
      status: "starting",
      activeAttemptId: attemptId,
      rootNodeId,
    } as unknown as OrchestrationV2Run;
    const layerExecutor = layerExecutorFor({
      events,
      failEveryStart,
      getRun: () => Effect.succeed(startingRun),
      failStartingRun: (input) => Ref.update(terminalized, (current) => [...current, input]),
    });
    const layerWorker = EffectWorker.layerWithOptions({
      workerId: "bounded-start-exhaust-worker",
      maxAttempts: 1,
    }).pipe(
      Layer.provide(Layer.merge(Layer.succeed(EffectOutbox.EffectOutboxV2, outbox), layerExecutor)),
    );
    const effectId = "effect:bounded-start-exhaust";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:bounded-start-exhaust"),
        threadId,
        request: { type: "provider-turn.start", runId },
      },
    ]);
    yield* Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      assert.isTrue(yield* worker.runOnce());
      const afterFirst = Option.getOrThrow(yield* outbox.get(effectId));
      assert.equal(afterFirst.status, "pending");
      assert.equal(afterFirst.attemptCount, 1);
      assert.lengthOf(yield* Ref.get(terminalized), 0);
      yield* TestClock.adjust(Duration.millis(100));
      assert.isTrue(yield* worker.runOnce());
    }).pipe(Effect.provide(layerWorker));
    const settled = Option.getOrThrow(yield* outbox.get(effectId));
    assert.equal(settled.status, "failed");
    assert.equal(settled.attemptCount, 2);
    const calls = yield* Ref.get(terminalized);
    assert.lengthOf(calls, 1);
    assert.equal(calls[0]?.runId, runId);
    assert.equal(calls[0]?.attemptId, attemptId);
    assert.equal(calls[0]?.rootNodeId, rootNodeId);
    assert.include(calls[0]?.message ?? "", "repeated retries");
  }).pipe(Effect.provide(layerOutboxMemory())),
);

function makeStopRecords(active: boolean) {
  return {
    thread: { id: threadId, deletedAt: null },
    runs: [
      {
        id: runId,
        ordinal: 1,
        status: active ? "running" : "cancelled",
        providerThreadId,
      },
    ],
    providerThreads: [
      { id: providerThreadId, appThreadId: threadId, providerSessionId: oldSessionId },
    ],
    providerTurns: [
      {
        id: providerTurnId,
        providerThreadId,
        status: active ? "running" : "cancelled",
        ordinal: 1,
      },
    ],
  };
}

function makeThreadStopEffect(input: {
  readonly id: string;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly request: Extract<
    EffectOutbox.OrchestrationEffectRequestV2,
    { readonly type: "thread.stop" }
  >;
}): EffectOutbox.OrchestrationEffectV2 {
  const timestamp = "2026-01-01T00:00:00.000Z";
  return {
    id: input.id,
    commandId: input.commandId,
    threadId: input.threadId,
    request: input.request,
    status: "running",
    attemptCount: 1,
    availableAt: timestamp,
    leaseOwner: "test-worker",
    createdAt: timestamp,
    updatedAt: timestamp,
    completedAt: null,
    lastError: null,
  };
}

it.effect("thread.stop effect stops a matching active run gracefully", () =>
  Effect.gen(function* () {
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    let active = true;
    const layer = layerExecutorFor({
      events,
      threads: {
        getThreadRecords: () => Effect.sync(() => makeStopRecords(active) as never),
        dispatch: (command: { readonly type: string }) =>
          Effect.gen(function* () {
            yield* Ref.update(events, (current) => [...current, command.type]);
            if (command.type === "thread.stop") active = false;
            return { sequence: 1, storedEvents: [] } as never;
          }),
        forceStopThread: () => Effect.die("unexpected force stop"),
      },
    });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      yield* executor.execute(
        makeThreadStopEffect({
          id: "effect:thread-stop:graceful",
          commandId: CommandId.make("command:thread-stop:graceful"),
          threadId,
          request: {
            type: "thread.stop",
            runId,
            providerTurnId,
            providerSessionId: oldSessionId,
            roomId: RoomId.make("room:thread-stop:graceful"),
            epoch: 1,
            routeGeneration: 1,
          },
        }),
      );
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(events), ["thread.stop"]);
  }),
);

it.effect("thread.stop effect escalates to deterministic forceStopThread on timeout", () =>
  Effect.gen(function* () {
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const forceCalls = yield* Ref.make<ReadonlyArray<unknown>>([]);
    let active = true;
    const layer = layerExecutorFor({
      events,
      threads: {
        getThreadRecords: () => Effect.sync(() => makeStopRecords(active) as never),
        dispatch: (command: { readonly type: string }) =>
          Effect.gen(function* () {
            yield* Ref.update(events, (current) => [...current, command.type]);
            return { sequence: 1, storedEvents: [] } as never;
          }),
        forceStopThread: (input: unknown) =>
          Ref.update(forceCalls, (current) => [...current, input]).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                active = false;
              }),
            ),
            Effect.as({ outcome: "killed" as const, sharedWithThreadIds: [] }),
          ),
      },
    });
    const effect = makeThreadStopEffect({
      id: "effect:thread-stop:force",
      commandId: CommandId.make("command:thread-stop:force"),
      threadId,
      request: {
        type: "thread.stop",
        runId,
        providerTurnId,
        providerSessionId: oldSessionId,
        roomId: RoomId.make("room:thread-stop:force"),
        epoch: 1,
        routeGeneration: 1,
        forceAfterMs: 0,
      },
    });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      yield* executor.execute(effect);
      yield* executor.execute(effect);
    }).pipe(Effect.provide(layer));
    const calls = yield* Ref.get(forceCalls);
    assert.lengthOf(calls, 1);
    assert.deepInclude(calls[0], {
      runId,
      providerTurnId,
      providerSessionId: oldSessionId,
      commandId: "effect:thread-stop:force:force-stop",
      threadId,
    });
    assert.lengthOf(yield* Ref.get(events), 1);
  }),
);

it.effect("thread.stop effect ignores a stale fence and never kills newer work", () =>
  Effect.gen(function* () {
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const forceCalls = yield* Ref.make<ReadonlyArray<unknown>>([]);
    const layer = layerExecutorFor({
      events,
      threads: {
        getThreadRecords: () => Effect.succeed(makeStopRecords(true) as never),
        dispatch: (command: { readonly type: string }) =>
          Effect.gen(function* () {
            yield* Ref.update(events, (current) => [...current, command.type]);
            return { sequence: 1, storedEvents: [] } as never;
          }),
        forceStopThread: (input: unknown) =>
          Ref.update(forceCalls, (current) => [...current, input]).pipe(
            Effect.as({ outcome: "killed" as const, sharedWithThreadIds: [] } as never),
          ),
      },
    });
    const effect = makeThreadStopEffect({
      id: "effect:thread-stop:stale",
      commandId: CommandId.make("command:thread-stop:stale"),
      threadId,
      request: {
        type: "thread.stop",
        runId: RunId.make("run:stale"),
        providerTurnId,
        providerSessionId: oldSessionId,
        roomId: RoomId.make("room:thread-stop:stale"),
        epoch: 1,
        routeGeneration: 1,
        forceAfterMs: 0,
      },
    });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      yield* executor.execute(effect);
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(events), []);
    assert.lengthOf(yield* Ref.get(forceCalls), 0);
  }),
);

it.effect(
  "thread.stop ignores room epoch and route generation bumps while the same run continues",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
      CREATE TABLE rooms (
        room_id TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL,
        route_generation INTEGER NOT NULL
      )
    `;
      const roomId = RoomId.make("room:fence:sql");
      yield* sql`
      INSERT INTO rooms (room_id, epoch, route_generation)
      VALUES (${roomId}, 2, 5)
    `;
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      let active = true;
      const outcome = yield* executeThreadStop({
        fence: {
          threadId,
          runId,
          providerTurnId,
          providerSessionId: oldSessionId,
          roomId,
          epoch: 1,
          routeGeneration: 4,
        },
        effectId: "effect:thread-stop:room-bumped",
        threads: {
          getThreadRecords: () => Effect.sync(() => makeStopRecords(active) as never),
          dispatch: (command: { readonly type: string }) =>
            Ref.update(events, (current) => [...current, command.type]).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (command.type === "thread.stop") active = false;
                }),
              ),
              Effect.as({ sequence: 1, storedEvents: [] } as never),
            ),
          forceStopThread: () => Effect.die("unexpected force stop after a graceful room bump"),
        } as never,
        waitTimeoutMs: 0,
      });
      assert.equal(outcome.status, "stopped");
      assert.deepEqual(yield* Ref.get(events), ["thread.stop"]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("thread.stop fence still rejects a superseded run or provider session", () =>
  Effect.gen(function* () {
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const forceCalls = yield* Ref.make<ReadonlyArray<unknown>>([]);
    const threads = {
      getThreadRecords: () => Effect.succeed(makeStopRecords(true) as never),
      dispatch: (command: { readonly type: string }) =>
        Ref.update(events, (current) => [...current, command.type]).pipe(
          Effect.as({ sequence: 1, storedEvents: [] } as never),
        ),
      forceStopThread: (input: unknown) =>
        Ref.update(forceCalls, (current) => [...current, input]).pipe(
          Effect.as({ outcome: "killed" as const, sharedWithThreadIds: [] } as never),
        ),
    };
    const oldRun = yield* executeThreadStop({
      fence: {
        threadId,
        runId: RunId.make("run:superseded"),
        providerTurnId,
        providerSessionId: oldSessionId,
        roomId: RoomId.make("room:fence:old-run"),
      },
      effectId: "effect:thread-stop:old-run",
      threads: threads as never,
      waitTimeoutMs: 0,
    });
    const oldSession = yield* executeThreadStop({
      fence: {
        threadId,
        runId,
        providerTurnId,
        providerSessionId: ProviderSessionId.make("provider-session:superseded"),
        roomId: RoomId.make("room:fence:old-session"),
      },
      effectId: "effect:thread-stop:old-session",
      threads: threads as never,
      waitTimeoutMs: 0,
    });
    assert.equal(oldRun.status, "stale");
    assert.equal(oldSession.status, "stale");
    assert.deepEqual(yield* Ref.get(events), []);
    assert.lengthOf(yield* Ref.get(forceCalls), 0);
  }),
);

it.effect("thread.stop forces a tombstoned thread whose active run changed", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE room_deleted_tombstoned_threads (
        thread_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        deleted_at TEXT NOT NULL
      )
    `;
    const roomId = RoomId.make("room:fence:tombstoned");
    yield* sql`
      CREATE TABLE rooms (
        room_id TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL,
        route_generation INTEGER NOT NULL
      )
    `;
    yield* sql`
      INSERT INTO rooms (room_id, epoch, route_generation)
      VALUES (${roomId}, 1, 1)
    `;
    yield* sql`
      INSERT INTO room_deleted_tombstoned_threads (thread_id, room_id, instance_id, deleted_at)
      VALUES (${threadId}, ${roomId}, 'rmi:tombstoned', '2026-01-01T00:00:00.000Z')
    `;
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const forceCalls = yield* Ref.make<ReadonlyArray<unknown>>([]);
    const revoked: Array<string> = [];
    let active = true;
    const outcome = yield* executeThreadStop({
      fence: {
        threadId,
        runId: RunId.make("run:superseded"),
        providerTurnId: ProviderTurnId.make("turn:superseded"),
        providerSessionId: ProviderSessionId.make("session:superseded"),
        roomId,
        epoch: 1,
        routeGeneration: 1,
      },
      effectId: "effect:thread-stop:tombstoned-stale",
      threads: {
        getThreadRecords: () => Effect.sync(() => makeStopRecords(active) as never),
        dispatch: () =>
          Ref.update(events, (current) => [...current, "thread.stop"]).pipe(
            Effect.as({ sequence: 1, storedEvents: [] } as never),
          ),
        forceStopThread: (input: unknown) =>
          Ref.update(forceCalls, (current) => [...current, input]).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                active = false;
              }),
            ),
            Effect.as({ outcome: "killed" as const, sharedWithThreadIds: [] } as never),
          ),
      } as never,
      waitTimeoutMs: 0,
      mcpRegistry: {
        revokeThread: (id: ThreadId) =>
          Effect.sync(() => {
            revoked.push(String(id));
          }),
      } as never,
    });
    assert.equal(outcome.status, "forced");
    assert.deepEqual(yield* Ref.get(events), ["thread.stop"]);
    const calls = yield* Ref.get(forceCalls);
    assert.lengthOf(calls, 1);
    assert.isFalse(Object.prototype.hasOwnProperty.call(calls[0] as never, "runId"));
    assert.deepEqual(revoked, [String(threadId)]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
it.effect("thread.stop stale fence does not revoke a newer run's MCP access", () =>
  Effect.gen(function* () {
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const revoked: Array<string> = [];
    const outcome = yield* executeThreadStop({
      fence: {
        threadId,
        runId: RunId.make("run:superseded"),
        providerTurnId,
        providerSessionId: oldSessionId,
      },
      effectId: "effect:thread-stop:stale-revoke",
      threads: {
        getThreadRecords: () => Effect.succeed(makeStopRecords(true) as never),
        dispatch: (command: { readonly type: string }) =>
          Ref.update(events, (current) => [...current, command.type]).pipe(
            Effect.as({ sequence: 1, storedEvents: [] } as never),
          ),
      } as never,
      mcpRegistry: {
        revokeThread: (id: ThreadId) =>
          Effect.sync(() => {
            revoked.push(String(id));
          }),
      } as never,
    });
    assert.equal(outcome.status, "stale");
    assert.lengthOf(revoked, 0);
  }),
);

it.effect("thread.stop returns unconfirmed when thread records cannot be read", () =>
  Effect.gen(function* () {
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const outcome = yield* executeThreadStop({
      fence: { threadId, runId, providerTurnId, providerSessionId: oldSessionId },
      effectId: "effect:thread-stop:unreadable",
      threads: {
        getThreadRecords: () => Effect.fail("unreadable records"),
        dispatch: (command: { readonly type: string }) =>
          Ref.update(events, (current) => [...current, command.type]).pipe(
            Effect.as({ sequence: 1, storedEvents: [] } as never),
          ),
      } as never,
    });
    assert.equal(outcome.status, "unconfirmed");
    assert.deepEqual(yield* Ref.get(events), []);
  }),
);

it.effect("thread.stop stops a queued run after it starts with the same run id", () =>
  Effect.gen(function* () {
    const queuedRun = RunId.make("run:fence:queued");
    const fence = captureThreadStopFence({
      threadId,
      records: {
        thread: { id: threadId, deletedAt: null },
        runs: [{ id: queuedRun, ordinal: 1, status: "queued" }],
        providerThreads: [],
        providerTurns: [],
      },
    });
    assert.equal(fence.runId, queuedRun);
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    let active = true;
    const outcome = yield* executeThreadStop({
      fence,
      effectId: "effect:thread-stop:queued-run",
      waitTimeoutMs: 0,
      threads: {
        getThreadRecords: () =>
          Effect.sync(
            () =>
              ({
                thread: { id: threadId, deletedAt: null },
                runs: [{ id: queuedRun, ordinal: 1, status: active ? "running" : "cancelled" }],
                providerThreads: [
                  { id: "pt:1", appThreadId: threadId, providerSessionId: oldSessionId },
                ],
                providerTurns: [],
              }) as never,
          ),
        dispatch: (command: { readonly type: string }) =>
          Ref.update(events, (current) => [...current, command.type]).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                active = false;
              }),
            ),
            Effect.as({ sequence: 1, storedEvents: [] } as never),
          ),
      } as never,
    });
    assert.equal(outcome.status, "stopped");
    assert.deepEqual(yield* Ref.get(events), ["thread.stop"]);
  }),
);

it.effect("thread.stop treats idle subagents as terminal", () =>
  Effect.gen(function* () {
    const outcome = yield* executeThreadStop({
      fence: {
        threadId,
        runId,
        providerTurnId,
        providerSessionId: oldSessionId,
      },
      effectId: "effect:thread-stop:idle-subagent",
      threads: {
        getThreadRecords: () =>
          Effect.succeed({
            thread: { id: threadId, deletedAt: null },
            runs: [{ id: runId, ordinal: 1, status: "cancelled" }],
            providerThreads: [
              { id: "pt:1", appThreadId: threadId, providerSessionId: oldSessionId },
            ],
            providerTurns: [],
            subagents: [{ id: "subagent:idle", status: "idle" }],
          } as never),
        dispatch: () => Effect.void,
      } as never,
    });
    assert.equal(outcome.status, "terminal");
  }),
);

it.effect("thread.stop treats pending background tasks and active turn items as non-terminal", () =>
  Effect.gen(function* () {
    const base = makeStopRecords(false);
    const pendingBackground = yield* executeThreadStop({
      fence: { threadId, runId, providerTurnId, providerSessionId: oldSessionId },
      effectId: "effect:thread-stop:pending-background",
      waitTimeoutMs: 0,
      threads: {
        getThreadRecords: () =>
          Effect.succeed({
            ...base,
            providerThreads: [
              {
                id: "pt:1",
                appThreadId: threadId,
                providerSessionId: oldSessionId,
                pendingBackgroundTasks: [{ taskId: "task:1", kind: "command" }],
              },
            ],
          } as never),
        dispatch: () => Effect.void,
      } as never,
    });
    assert.equal(pendingBackground.status, "unconfirmed");
    const pendingTurnItem = yield* executeThreadStop({
      fence: { threadId, runId, providerTurnId, providerSessionId: oldSessionId },
      effectId: "effect:thread-stop:pending-turn-item",
      waitTimeoutMs: 0,
      threads: {
        getThreadRecords: () =>
          Effect.succeed({
            ...base,
            turnItems: [{ id: "turn-item:1", type: "command_execution", status: "pending" }],
          } as never),
        dispatch: () => Effect.void,
      } as never,
    });
    assert.equal(pendingTurnItem.status, "unconfirmed");
  }),
);

it.effect("thread.stop rejects a superseded turn on the same run", () =>
  Effect.gen(function* () {
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const outcome = yield* executeThreadStop({
      fence: {
        threadId,
        runId,
        providerTurnId: ProviderTurnId.make("turn:superseded"),
        providerSessionId: oldSessionId,
      },
      effectId: "effect:thread-stop:superseded-turn",
      threads: {
        getThreadRecords: () =>
          Effect.succeed({
            thread: { id: threadId, deletedAt: null },
            runs: [{ id: runId, ordinal: 1, status: "running" }],
            providerThreads: [
              { id: "pt:1", appThreadId: threadId, providerSessionId: oldSessionId },
            ],
            providerTurns: [{ id: providerTurnId, status: "running", ordinal: 1 }],
          } as never),
        dispatch: (command: { readonly type: string }) =>
          Ref.update(events, (current) => [...current, command.type]).pipe(
            Effect.as({ sequence: 1, storedEvents: [] } as never),
          ),
      } as never,
    });
    assert.equal(outcome.status, "stale");
    assert.deepEqual(yield* Ref.get(events), []);
  }),
);
it.effect("thread.stop with active subagents stays unconfirmed even after force stop", () =>
  Effect.gen(function* () {
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const forceCalls = yield* Ref.make<ReadonlyArray<unknown>>([]);
    const threads = {
      getThreadRecords: () =>
        Effect.succeed({
          ...makeStopRecords(true),
          subagents: [{ id: "subagent:1", status: "running" }],
        } as never),
      dispatch: (command: { readonly type: string }) =>
        Ref.update(events, (current) => [...current, command.type]).pipe(
          Effect.as({ sequence: 1, storedEvents: [] } as never),
        ),
      forceStopThread: (input: unknown) =>
        Ref.update(forceCalls, (current) => [...current, input]).pipe(
          Effect.as({ outcome: "killed" as const, sharedWithThreadIds: [] } as never),
        ),
    };
    const outcome = yield* executeThreadStop({
      fence: {
        threadId,
        runId,
        providerTurnId,
        providerSessionId: oldSessionId,
      },
      effectId: "effect:thread-stop:subagent-active",
      threads: threads as never,
      waitTimeoutMs: 0,
    });
    assert.equal(outcome.status, "unconfirmed");
    assert.isFalse(outcome.forced);
    assert.deepEqual(yield* Ref.get(events), ["thread.stop"]);
    assert.lengthOf(yield* Ref.get(forceCalls), 1);
  }),
);

it.effect("thread.stop ignores delayed work captured without a run when newer work is active", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE rooms (
        room_id TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL,
        route_generation INTEGER NOT NULL
      )
    `;
    yield* sql`
      INSERT INTO rooms (room_id, epoch, route_generation)
      VALUES (${RoomId.make("room:thread-stop:delayed")}, 1, 1)
    `;
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const forceCalls = yield* Ref.make<ReadonlyArray<unknown>>([]);
    const threads = {
      getThreadRecords: () =>
        Effect.succeed({
          runs: [{ id: RunId.make("run:newer"), ordinal: 1, status: "running" }],
          providerThreads: [],
          providerTurns: [],
        } as never),
      dispatch: (command: { readonly type: string }) =>
        Ref.update(events, (current) => [...current, command.type]).pipe(
          Effect.as({ sequence: 1, storedEvents: [] } as never),
        ),
      forceStopThread: (input: unknown) =>
        Ref.update(forceCalls, (current) => [...current, input]).pipe(
          Effect.as({ outcome: "killed" as const, sharedWithThreadIds: [] } as never),
        ),
    };
    const outcome = yield* executeThreadStop({
      fence: { threadId, roomId: RoomId.make("room:thread-stop:delayed") },
      effectId: "effect:thread-stop:delayed",
      threads: threads as never,
      waitTimeoutMs: 0,
    });
    assert.equal(outcome.status, "stale");
    assert.deepEqual(yield* Ref.get(events), []);
    assert.lengthOf(yield* Ref.get(forceCalls), 0);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("thread.stop waits boundedly for terminal state before forcing", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE rooms (
        room_id TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL,
        route_generation INTEGER NOT NULL
      )
    `;
    yield* sql`
      INSERT INTO rooms (room_id, epoch, route_generation)
      VALUES (${RoomId.make("room:thread-stop:wait")}, 1, 1)
    `;
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const forceCalls = yield* Ref.make<ReadonlyArray<unknown>>([]);
    let active = true;
    const threads = {
      getThreadRecords: () => Effect.sync(() => makeStopRecords(active) as never),
      dispatch: (command: { readonly type: string }) =>
        Ref.update(events, (current) => [...current, command.type]).pipe(
          Effect.as({ sequence: 1, storedEvents: [] } as never),
        ),
      forceStopThread: (input: unknown) =>
        Ref.update(forceCalls, (current) => [...current, input]).pipe(
          Effect.as({ outcome: "killed" as const, sharedWithThreadIds: [] } as never),
        ),
    };
    // oxlint-disable-next-line effecttsgo/global-timers-in-effect -- real wall-clock timer verifies bounded wall-time stop wait outside TestClock.
    const timer = setTimeout(() => {
      active = false;
    }, 15);
    const outcome = yield* executeThreadStop({
      fence: {
        threadId,
        runId,
        providerTurnId,
        providerSessionId: oldSessionId,
        roomId: RoomId.make("room:thread-stop:wait"),
        epoch: 1,
        routeGeneration: 1,
      },
      effectId: "effect:thread-stop:wait",
      threads: threads as never,
      waitTimeoutMs: 100,
    });
    clearTimeout(timer);
    assert.equal(outcome.status, "stopped");
    assert.deepEqual(yield* Ref.get(events), ["thread.stop"]);
    assert.lengthOf(yield* Ref.get(forceCalls), 0);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
it.effect("thread.stop fence completes when its room row is already deleted", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE rooms (
        room_id TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL,
        route_generation INTEGER NOT NULL
      )
    `;
    const roomId = RoomId.make("room:deleted");
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const forceCalls = yield* Ref.make<ReadonlyArray<unknown>>([]);
    let active = true;
    const threads = {
      getThreadRecords: () => Effect.sync(() => makeStopRecords(active) as never),
      dispatch: (command: { readonly type: string }) =>
        Ref.update(events, (current) => [...current, command.type]).pipe(
          Effect.as({ sequence: 1, storedEvents: [] } as never),
        ),
      forceStopThread: (input: unknown) =>
        Ref.update(forceCalls, (current) => [...current, input]).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              active = false;
            }),
          ),
          Effect.as({ outcome: "killed" as const, sharedWithThreadIds: [] }),
        ),
    };
    const outcome = yield* executeThreadStop({
      fence: {
        threadId,
        runId,
        providerTurnId,
        providerSessionId: oldSessionId,
        roomId,
        epoch: 1,
        routeGeneration: 2,
      },
      effectId: "effect:thread-stop:deleted-room",
      threads: threads as never,
      sql,
      waitTimeoutMs: 0,
    });
    assert.equal(outcome.status, "forced");
    assert.deepEqual(yield* Ref.get(events), ["thread.stop"]);
    assert.lengthOf(yield* Ref.get(forceCalls), 1);
    assert.deepInclude((yield* Ref.get(forceCalls))[0], {
      commandId: "effect:thread-stop:deleted-room:force-stop",
      providerTurnId,
      providerSessionId: oldSessionId,
    });
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "thread.stop binds active and queued runs separately and escalates with the matched active run",
  () =>
    Effect.gen(function* () {
      const run1 = RunId.make("run:fence-chain:1");
      const run2 = RunId.make("run:fence-chain:2");
      const turn1 = ProviderTurnId.make("turn:fence-chain:1");
      const turn2 = ProviderTurnId.make("turn:fence-chain:2");
      const session1 = ProviderSessionId.make("session:fence-chain:1");
      const session2 = ProviderSessionId.make("session:fence-chain:2");
      const providerThread1 = ProviderThreadId.make("provider-thread:fence-chain:1");
      const providerThread2 = ProviderThreadId.make("provider-thread:fence-chain:2");
      const recordsFor = (phase: "r1" | "r2" | "terminal") => ({
        thread: { id: threadId, deletedAt: null },
        runs: [
          {
            id: run1,
            ordinal: 1,
            status: phase === "r1" ? "running" : "cancelled",
            providerThreadId: providerThread1,
          },
          {
            id: run2,
            ordinal: 2,
            status: phase === "r1" ? "queued" : phase === "r2" ? "running" : "cancelled",
            providerThreadId: providerThread2,
          },
        ],
        providerThreads: [
          { id: providerThread1, appThreadId: threadId, providerSessionId: session1 },
          { id: providerThread2, appThreadId: threadId, providerSessionId: session2 },
        ],
        providerTurns:
          phase === "r1"
            ? [{ id: turn1, providerThreadId: providerThread1, status: "running", ordinal: 1 }]
            : [
                { id: turn1, providerThreadId: providerThread1, status: "cancelled", ordinal: 1 },
                {
                  id: turn2,
                  providerThreadId: providerThread2,
                  status: phase === "r2" ? "running" : "cancelled",
                  ordinal: 2,
                },
              ],
      });
      const fence = captureThreadStopFence({ threadId, records: recordsFor("r1") });
      assert.deepEqual(fence, {
        threadId,
        runId: run1,
        executedRunId: run1,
        providerTurnId: turn1,
        providerSessionId: session1,
        queuedRunIds: [run2],
      });
      const escalate = (initial: "r1" | "r2") =>
        Effect.gen(function* () {
          let phase: "r1" | "r2" | "terminal" = initial;
          const forceCalls = yield* Ref.make<ReadonlyArray<unknown>>([]);
          const outcome = yield* executeThreadStop({
            fence,
            effectId: `effect:fence-chain:${initial}`,
            waitTimeoutMs: 0,
            threads: {
              getThreadRecords: () => Effect.sync(() => recordsFor(phase) as never),
              dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] } as never),
              forceStopThread: (input: unknown) =>
                Ref.update(forceCalls, (current) => [...current, input]).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      phase = "terminal";
                    }),
                  ),
                  Effect.as({ outcome: "killed" as const, sharedWithThreadIds: [] }),
                ),
            } as never,
          });
          return { outcome, forceCalls: yield* Ref.get(forceCalls) };
        });
      const activeR1 = yield* escalate("r1");
      assert.equal(activeR1.outcome.status, "forced");
      assert.deepInclude(activeR1.forceCalls[0], {
        runId: run1,
        providerTurnId: turn1,
        providerSessionId: session1,
      });
      const promotedR2 = yield* escalate("r2");
      assert.equal(promotedR2.outcome.status, "forced");
      assert.deepInclude(promotedR2.forceCalls[0], {
        runId: run2,
        providerTurnId: turn2,
        providerSessionId: session2,
      });
    }),
);

it.effect("thread.stop treats a captureUnknown fence as matching active work", () =>
  Effect.gen(function* () {
    const fence = captureThreadStopFence({
      threadId,
      records: null,
      roomId: RoomId.make("room:capture-unknown"),
    });
    assert.isTrue(fence.captureUnknown === true);
    assert.isUndefined(fence.runId);
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    let active = true;
    const outcome = yield* executeThreadStop({
      fence,
      effectId: "effect:capture-unknown",
      waitTimeoutMs: 0,
      threads: {
        getThreadRecords: () => Effect.sync(() => makeStopRecords(active) as never),
        dispatch: (command: { readonly type: string }) =>
          Ref.update(events, (current) => [...current, command.type]).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (command.type === "thread.stop") active = false;
              }),
            ),
            Effect.as({ sequence: 1, storedEvents: [] } as never),
          ),
      } as never,
    });
    assert.equal(outcome.status, "stopped");
    assert.deepEqual(yield* Ref.get(events), ["thread.stop"]);
  }),
);

it.effect(
  "thread.stop revokes MCP access before unconfirmed for a tombstoned unreadable thread",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
      CREATE TABLE room_deleted_tombstoned_threads (
        thread_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        deleted_at TEXT NOT NULL
      )
    `;
      yield* sql`
      INSERT INTO room_deleted_tombstoned_threads (thread_id, room_id, instance_id, deleted_at)
      VALUES (${threadId}, ${RoomId.make("room:capture-unknown")}, 'rmi:capture-unknown', '2026-01-01T00:00:00.000Z')
    `;
      const revoked: Array<string> = [];
      const outcome = yield* executeThreadStop({
        fence: { threadId, captureUnknown: true },
        effectId: "effect:capture-unknown",
        threads: {
          getThreadRecords: () => Effect.fail("unreadable"),
          dispatch: () => Effect.void,
        } as never,
        mcpRegistry: {
          revokeThread: (id: ThreadId) =>
            Effect.sync(() => {
              revoked.push(String(id));
            }),
        } as never,
      });
      assert.equal(outcome.status, "unconfirmed");
      assert.deepEqual(revoked, [String(threadId)]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("thread.stop does not force-bypass the fence for an active allowMcp=false member", () =>
  Effect.gen(function* () {
    const roomPolicy = {
      resolveThreadAccess: () =>
        Effect.succeed({
          kind: "active_room_member" as const,
          roomId: RoomId.make("room:allow-mcp-false"),
          instanceId: RoomMemberInstanceId.make("rmi:allow-mcp-false"),
          effectiveRuntimeModeCeiling: "approval-required" as const,
          hostThreadRuntimeMode: "approval-required" as const,
          allowedFolders: new Map([[ProjectId.make("project:scratch"), "read-only" as const]]),
          isScratchZeroFolder: false,
          boundProjectId: ProjectId.make("project:scratch"),
          allowMcp: false,
        }),
    };
    const staleEvents = yield* Ref.make<ReadonlyArray<string>>([]);
    const staleForce = yield* Ref.make<ReadonlyArray<unknown>>([]);
    const revoked: Array<string> = [];
    const mcpRegistry = {
      revokeThread: (id: ThreadId) =>
        Effect.sync(() => {
          revoked.push(String(id));
        }),
    };
    const stale = yield* executeThreadStop({
      fence: {
        threadId,
        runId: RunId.make("run:superseded"),
        providerTurnId,
        providerSessionId: oldSessionId,
      },
      effectId: "effect:allow-mcp-false:stale",
      threads: {
        getThreadRecords: () => Effect.succeed(makeStopRecords(true) as never),
        dispatch: (command: { readonly type: string }) =>
          Ref.update(staleEvents, (current) => [...current, command.type]).pipe(
            Effect.as({ sequence: 1, storedEvents: [] } as never),
          ),
        forceStopThread: (input: unknown) =>
          Ref.update(staleForce, (current) => [...current, input]).pipe(
            Effect.as({ outcome: "killed" as const, sharedWithThreadIds: [] }),
          ),
      } as never,
      mcpRegistry: mcpRegistry as never,
    }).pipe(Effect.provideService(ThreadAccessPolicyPort, roomPolicy));
    assert.equal(stale.status, "stale");
    assert.deepEqual(yield* Ref.get(staleEvents), []);
    assert.lengthOf(yield* Ref.get(staleForce), 0);
    assert.deepEqual(revoked, [String(threadId)]);

    revoked.length = 0;
    let active = true;
    const matchingForce = yield* Ref.make<ReadonlyArray<unknown>>([]);
    const matching = yield* executeThreadStop({
      fence: { threadId, runId, providerTurnId, providerSessionId: oldSessionId },
      effectId: "effect:allow-mcp-false:matching",
      waitTimeoutMs: 0,
      threads: {
        getThreadRecords: () => Effect.sync(() => makeStopRecords(active) as never),
        dispatch: (command: { readonly type: string }) =>
          Ref.update(staleEvents, (current) => [...current, command.type]).pipe(
            Effect.as({ sequence: 1, storedEvents: [] } as never),
          ),
        forceStopThread: (input: unknown) =>
          Ref.update(matchingForce, (current) => [...current, input]).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                active = false;
              }),
            ),
            Effect.as({ outcome: "killed" as const, sharedWithThreadIds: [] }),
          ),
      } as never,
      mcpRegistry: mcpRegistry as never,
    }).pipe(Effect.provideService(ThreadAccessPolicyPort, roomPolicy));
    assert.equal(matching.status, "forced");
    assert.deepInclude((yield* Ref.get(matchingForce))[0], {
      runId,
      providerTurnId,
      providerSessionId: oldSessionId,
    });
    assert.deepEqual(yield* Ref.get(staleEvents), ["thread.stop"]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "thread.stop force keeps the captured runId for a finished latest run and rejects superseded newer work",
  () =>
    Effect.gen(function* () {
      const run1 = RunId.make("run:fence-finished:1");
      const run2 = RunId.make("run:fence-finished:2");
      const pt = ProviderThreadId.make("provider-thread:fence-finished");
      const fence = captureThreadStopFence({
        threadId,
        records: {
          thread: { id: threadId, deletedAt: null },
          runs: [{ id: run1, ordinal: 1, status: "completed" }],
          providerThreads: [{ id: pt, appThreadId: threadId, providerSessionId: oldSessionId }],
          providerTurns: [],
        },
      });
      assert.equal(fence.runId, run1);
      const runWith = (input: { readonly newerActive: boolean; readonly cleared: boolean }) => ({
        thread: { id: threadId, deletedAt: null },
        runs: [
          { id: run1, ordinal: 1, status: "completed" },
          ...(input.newerActive ? [{ id: run2, ordinal: 2, status: "running" }] : []),
        ],
        providerThreads: [
          {
            id: pt,
            appThreadId: threadId,
            providerSessionId: oldSessionId,
            ...(input.cleared
              ? {}
              : { pendingBackgroundTasks: [{ taskId: "task:bg", kind: "command" }] }),
          },
        ],
        providerTurns: [],
      });
      const runStop = (mode: "cleared" | "superseded") =>
        Effect.gen(function* () {
          let newerActive = false;
          let cleared = false;
          let killed = false;
          const forceCalls = yield* Ref.make<ReadonlyArray<unknown>>([]);
          const outcome = yield* executeThreadStop({
            fence,
            effectId: `effect:fence-finished:${mode}`,
            waitTimeoutMs: 0,
            threads: {
              getThreadRecords: () =>
                Effect.sync(
                  () =>
                    runWith({
                      newerActive: mode === "superseded" && newerActive,
                      cleared,
                    }) as never,
                ),
              dispatch: () => Effect.void,
              forceStopThread: (input: { readonly runId?: string }) =>
                Effect.gen(function* () {
                  yield* Ref.update(forceCalls, (current) => [...current, input]);
                  if (mode === "superseded") {
                    newerActive = true;
                    return yield* new OrchestrationV2ForceStopThreadError({
                      threadId,
                      reason: "superseded",
                    });
                  }
                  if (input.runId !== run1) {
                    return yield* new OrchestrationV2ForceStopThreadError({ threadId });
                  }
                  cleared = true;
                  killed = true;
                  return { outcome: "killed" as const, sharedWithThreadIds: [] };
                }),
            } as never,
          });
          return { outcome, forceCalls: yield* Ref.get(forceCalls), killed };
        });
      const ok = yield* runStop("cleared");
      assert.equal(ok.outcome.status, "forced");
      assert.isTrue(ok.killed);
      assert.lengthOf(ok.forceCalls, 1);
      assert.equal((ok.forceCalls[0] as { readonly runId?: string }).runId, run1);
      const superseded = yield* runStop("superseded");
      assert.equal(superseded.outcome.status, "stale");
      assert.isFalse(superseded.killed);
      assert.lengthOf(superseded.forceCalls, 1);
      assert.equal((superseded.forceCalls[0] as { readonly runId?: string }).runId, run1);
    }),
);

it.effect("thread.stop with captured queued runs is not stale after the active run completes", () =>
  Effect.gen(function* () {
    const run1 = RunId.make("run:fence-q:1");
    const queued = RunId.make("run:fence-q:2");
    const records = {
      thread: { id: threadId, deletedAt: null },
      runs: [
        { id: run1, ordinal: 1, status: "running" },
        { id: queued, ordinal: 2, status: "queued" },
      ],
      providerThreads: [],
      providerTurns: [],
    };
    const fence = captureThreadStopFence({ threadId, records });
    assert.deepEqual(fence.queuedRunIds, [queued]);
    let held = false;
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const outcome = yield* executeThreadStop({
      fence,
      effectId: "effect:fence-q:completed",
      waitTimeoutMs: 0,
      threads: {
        getThreadRecords: () =>
          Effect.sync(
            () =>
              ({
                thread: { id: threadId, deletedAt: null },
                runs: [
                  { id: run1, ordinal: 1, status: "cancelled" },
                  {
                    id: queued,
                    ordinal: 2,
                    status: "queued",
                    ...(held ? { queueHeld: true } : {}),
                  },
                ],
                providerThreads: [],
                providerTurns: [],
              }) as never,
          ),
        dispatch: (command: { readonly type: string }) =>
          Effect.gen(function* () {
            yield* Ref.update(events, (current) => [...current, command.type]);
            if (command.type === "thread.stop") held = true;
            return { sequence: 1, storedEvents: [] } as never;
          }),
      } as never,
    });
    assert.equal(outcome.status, "stopped");
    assert.deepEqual(yield* Ref.get(events), ["thread.stop"]);
  }),
);

it.effect("thread.stop treats queueHeld queued runs with no active work as terminal", () =>
  Effect.gen(function* () {
    const heldRunId = RunId.make("run:held");
    const terminalRecords = {
      thread: { id: threadId, deletedAt: null },
      runs: [
        { id: runId, ordinal: 1, status: "cancelled" },
        { id: heldRunId, ordinal: 2, status: "queued", queueHeld: true },
      ],
      providerThreads: [],
      providerTurns: [],
      subagents: [{ id: "subagent:idle", status: "idle" }],
    };
    const fence = captureThreadStopFence({ threadId, records: terminalRecords });
    assert.equal(fence.runId, runId);
    assert.equal(fence.executedRunId, runId);
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const outcome = yield* executeThreadStop({
      fence,
      effectId: "effect:queue-held-terminal",
      waitTimeoutMs: 0,
      threads: {
        getThreadRecords: () =>
          Effect.succeed({
            thread: { id: threadId, deletedAt: null },
            runs: [
              { id: runId, ordinal: 1, status: "cancelled" },
              { id: heldRunId, ordinal: 2, status: "queued", queueHeld: true },
            ],
            providerThreads: [],
            providerTurns: [],
            subagents: [{ id: "subagent:idle", status: "idle" }],
          } as never),
        dispatch: (command: { readonly type: string }) =>
          Ref.update(events, (current) => [...current, command.type]).pipe(
            Effect.as({ sequence: 1, storedEvents: [] } as never),
          ),
      } as never,
    });
    assert.equal(outcome.status, "terminal");
    assert.deepEqual(yield* Ref.get(events), []);
  }),
);

it.effect(
  "thread.stop settles a pending captureUnknown outbox row and treats a new room epoch as stale",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE rooms (
        room_id TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL,
        route_generation INTEGER NOT NULL
      )`;
      yield* sql`CREATE TABLE orchestration_v2_effect_outbox (
        effect_id TEXT PRIMARY KEY,
        command_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        effect_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        available_at TEXT NOT NULL,
        lease_owner TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        last_error TEXT
      )`;
      const roomId = RoomId.make("room:capture-unknown:settle");
      yield* sql`INSERT INTO rooms (room_id, epoch, route_generation)
        VALUES (${roomId}, 2, 5)`;
      const effectId = "effect:capture-unknown:settle";
      const now = "2026-01-01T00:00:00.000Z";
      yield* sql`INSERT INTO orchestration_v2_effect_outbox (
        effect_id, command_id, thread_id, effect_type, payload_json, status,
        attempt_count, available_at, lease_owner, created_at, updated_at
      ) VALUES (
        ${effectId}, ${effectId}, ${threadId}, 'thread.stop',
        '{"type":"thread.stop","captureUnknown":true}', 'pending', 0,
        ${now}, NULL, ${now}, ${now}
      )`;
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const fence = captureThreadStopFence({ threadId, records: null, roomId, epoch: 2 });
      assert.isTrue(fence.captureUnknown === true);
      const outcome = yield* executeThreadStop({
        fence,
        effectId,
        waitTimeoutMs: 0,
        threads: {
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, deletedAt: null },
              runs: [],
              providerThreads: [],
              providerTurns: [],
            } as never),
          dispatch: (command: { readonly type: string }) =>
            Ref.update(events, (current) => [...current, command.type]).pipe(
              Effect.as({ sequence: 1, storedEvents: [] } as never),
            ),
        } as never,
      });
      assert.equal(outcome.status, "terminal");
      assert.deepEqual(yield* Ref.get(events), []);
      const settled = yield* sql<{
        readonly status: string;
        readonly lease_owner: string | null;
        readonly completed_at: string | null;
      }>`SELECT status, lease_owner, completed_at
        FROM orchestration_v2_effect_outbox WHERE effect_id = ${effectId}`;
      assert.equal(settled[0]?.status, "succeeded");
      assert.isNull(settled[0]?.lease_owner);
      assert.isNotNull(settled[0]?.completed_at);

      yield* sql`UPDATE rooms SET epoch = 3 WHERE room_id = ${roomId}`;
      yield* sql`INSERT INTO orchestration_v2_effect_outbox (
        effect_id, command_id, thread_id, effect_type, payload_json, status,
        attempt_count, available_at, lease_owner, created_at, updated_at
      ) VALUES (
        'effect:capture-unknown:stale', 'effect:capture-unknown:stale', ${threadId},
        'thread.stop', '{"type":"thread.stop","captureUnknown":true}', 'pending',
        0, ${now}, NULL, ${now}, ${now}
      )`;
      const staleEvents = yield* Ref.make<ReadonlyArray<string>>([]);
      const staleForce = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const stale = yield* executeThreadStop({
        fence,
        effectId: "effect:capture-unknown:stale",
        waitTimeoutMs: 0,
        threads: {
          getThreadRecords: () => Effect.succeed(makeStopRecords(true) as never),
          dispatch: (command: { readonly type: string }) =>
            Ref.update(staleEvents, (current) => [...current, command.type]).pipe(
              Effect.as({ sequence: 1, storedEvents: [] } as never),
            ),
          forceStopThread: (input: unknown) =>
            Ref.update(staleForce, (current) => [...current, input]).pipe(
              Effect.as({ outcome: "killed" as const, sharedWithThreadIds: [] } as never),
            ),
        } as never,
      });
      assert.equal(stale.status, "stale");
      assert.deepEqual(yield* Ref.get(staleEvents), []);
      assert.lengthOf(yield* Ref.get(staleForce), 0);
      const staleSettled = yield* sql<{ readonly status: string }>`
        SELECT status FROM orchestration_v2_effect_outbox
        WHERE effect_id = 'effect:capture-unknown:stale'
      `;
      assert.equal(staleSettled[0]?.status, "succeeded");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "thread.stop escalates to the latest executed run when a queued follow-up is waiting",
  () =>
    Effect.gen(function* () {
      const run0 = RunId.make("run:executed-bg:0");
      const queued = RunId.make("run:queued-bg:1");
      const pt = ProviderThreadId.make("provider-thread:executed-bg");
      const recordsFor = (phase: "initial" | "held" | "terminal") => ({
        thread: { id: threadId, deletedAt: null },
        runs: [
          { id: run0, ordinal: 1, status: "completed", providerThreadId: pt },
          ...(phase === "terminal"
            ? []
            : [
                {
                  id: queued,
                  ordinal: 2,
                  status: "queued",
                  ...(phase === "held" ? { queueHeld: true } : {}),
                },
              ]),
        ],
        providerThreads: [
          {
            id: pt,
            appThreadId: threadId,
            providerSessionId: oldSessionId,
            ...(phase === "terminal"
              ? {}
              : { pendingBackgroundTasks: [{ taskId: "task:bg", kind: "command" }] }),
          },
        ],
        providerTurns: [],
      });
      const fence = captureThreadStopFence({ threadId, records: recordsFor("initial") });
      assert.equal(fence.executedRunId, run0);
      assert.equal(fence.runId, queued);
      assert.deepEqual(fence.queuedRunIds, [queued]);
      let phase: "initial" | "held" | "terminal" = "initial";
      const events: Array<string> = [];
      const forceCalls = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const outcome = yield* executeThreadStop({
        fence,
        effectId: "effect:fence-executed",
        waitTimeoutMs: 0,
        threads: {
          getThreadRecords: () => Effect.sync(() => recordsFor(phase) as never),
          dispatch: (command: { readonly type: string }) =>
            Effect.sync(() => {
              events.push(command.type);
              if (command.type === "thread.stop") phase = "held";
              return { sequence: 1, storedEvents: [] } as never;
            }),
          forceStopThread: (input: unknown) =>
            Ref.update(forceCalls, (current) => [...current, input]).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  phase = "terminal";
                }),
              ),
              Effect.as({ outcome: "killed" as const, sharedWithThreadIds: [] }),
            ),
        } as never,
      });
      assert.equal(outcome.status, "forced");
      assert.deepEqual(events, ["thread.stop"]);
      const calls = yield* Ref.get(forceCalls);
      assert.lengthOf(calls, 1);
      assert.equal((calls[0] as { readonly runId?: RunId } | undefined)?.runId, run0);
    }),
);

it.effect(
  "thread.stop returns unconfirmed for a queued-only fence when the graceful stop leaves the queue unheld",
  () =>
    Effect.gen(function* () {
      const queued = RunId.make("run:fence-unheld:1");
      const records = {
        thread: { id: threadId, deletedAt: null },
        runs: [{ id: queued, ordinal: 1, status: "queued" }],
        providerThreads: [],
        providerTurns: [],
      };
      const fence = captureThreadStopFence({ threadId, records });
      assert.equal(fence.runId, queued);
      assert.isUndefined(fence.executedRunId);
      const events: Array<string> = [];
      const forceCalls = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const outcome = yield* executeThreadStop({
        fence,
        effectId: "effect:fence-unheld",
        waitTimeoutMs: 0,
        threads: {
          getThreadRecords: () => Effect.succeed(records as never),
          dispatch: (command: { readonly type: string }) =>
            Effect.sync(() => {
              events.push(command.type);
              return { sequence: 1, storedEvents: [] } as never;
            }).pipe(Effect.andThen(Effect.fail("simulated dispatch failure"))),
          forceStopThread: (input: unknown) =>
            Ref.update(forceCalls, (current) => [...current, input]).pipe(
              Effect.as({ outcome: "killed" as const, sharedWithThreadIds: [] }),
            ),
        } as never,
      });
      assert.equal(outcome.status, "unconfirmed");
      assert.isFalse(outcome.forced);
      assert.lengthOf(yield* Ref.get(forceCalls), 0);
      assert.deepEqual(events, ["thread.stop"]);
    }),
);

it.effect(
  "thread.stop rejects a stale fence when an unrelated new active run appears beside old queued work",
  () =>
    Effect.gen(function* () {
      const oldRun = RunId.make("run:old-active");
      const oldQueued = RunId.make("run:old-queued");
      const newActive = RunId.make("run:new-active");
      const fence = captureThreadStopFence({
        threadId,
        records: {
          thread: { id: threadId, deletedAt: null },
          runs: [
            { id: oldRun, ordinal: 1, status: "running" },
            { id: oldQueued, ordinal: 2, status: "queued" },
          ],
          providerThreads: [],
          providerTurns: [],
        },
      });
      assert.equal(fence.runId, oldRun);
      assert.equal(fence.executedRunId, oldRun);
      assert.deepEqual(fence.queuedRunIds, [oldQueued]);
      const events: Array<string> = [];
      const forceCalls = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const outcome = yield* executeThreadStop({
        fence,
        effectId: "effect:fence-stale-r2",
        waitTimeoutMs: 0,
        threads: {
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, deletedAt: null },
              runs: [
                { id: oldRun, ordinal: 1, status: "cancelled" },
                { id: oldQueued, ordinal: 2, status: "queued" },
                { id: newActive, ordinal: 3, status: "running" },
              ],
              providerThreads: [],
              providerTurns: [],
            } as never),
          dispatch: (command: { readonly type: string }) =>
            Effect.sync(() => {
              events.push(command.type);
              return { sequence: 1, storedEvents: [] } as never;
            }),
          forceStopThread: (input: unknown) =>
            Ref.update(forceCalls, (current) => [...current, input]).pipe(
              Effect.as({ outcome: "killed" as const, sharedWithThreadIds: [] }),
            ),
        } as never,
      });
      assert.equal(outcome.status, "stale");
      assert.deepEqual(events, []);
      assert.lengthOf(yield* Ref.get(forceCalls), 0);
    }),
);

it.effect(
  "thread.stop treats a readRoom SQL failure as unknown, revokes tombstoned MCP access, and returns unconfirmed",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE rooms (room_id TEXT PRIMARY KEY, epoch INTEGER NOT NULL)`;
      yield* sql`CREATE TABLE room_deleted_tombstoned_threads (
        thread_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        deleted_at TEXT NOT NULL
      )`;
      const roomId = RoomId.make("room:read-room-error");
      yield* sql`INSERT INTO rooms (room_id, epoch) VALUES (${roomId}, 1)`;
      yield* sql`
        INSERT INTO room_deleted_tombstoned_threads (thread_id, room_id, instance_id, deleted_at)
        VALUES (${threadId}, ${roomId}, 'rmi:read-room-error', '2026-01-01T00:00:00.000Z')
      `;
      const revoked: Array<string> = [];
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const outcome = yield* executeThreadStop({
        fence: { threadId, runId, roomId, epoch: 1 },
        effectId: "effect:read-room-error",
        threads: {
          getThreadRecords: () => Effect.sync(() => makeStopRecords(true) as never),
          dispatch: (command: { readonly type: string }) =>
            Ref.update(events, (current) => [...current, command.type]).pipe(
              Effect.as({ sequence: 1, storedEvents: [] } as never),
            ),
          forceStopThread: () => Effect.die("unexpected force stop after read failure"),
        } as never,
        mcpRegistry: {
          revokeThread: (id: ThreadId) =>
            Effect.sync(() => {
              revoked.push(String(id));
            }),
        } as never,
      });
      assert.equal(outcome.status, "unconfirmed");
      assert.deepEqual(yield* Ref.get(events), []);
      assert.deepEqual(revoked, [String(threadId)]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "thread.stop keeps the last executed run when a queued run is cancelled before starting",
  () =>
    Effect.gen(function* () {
      const run0 = RunId.make("run:fence-cancel:0");
      const run1 = RunId.make("run:fence-cancel:1");
      const providerThread0 = ProviderThreadId.make("provider-thread:fence-cancel:0");
      const recordsBefore = {
        thread: { id: threadId, deletedAt: null },
        runs: [
          { id: run0, ordinal: 1, status: "running", providerThreadId: providerThread0 },
          { id: run1, ordinal: 2, status: "queued" },
        ],
        providerThreads: [
          { id: providerThread0, appThreadId: threadId, providerSessionId: oldSessionId },
        ],
        providerTurns: [],
      };
      const fence = captureThreadStopFence({ threadId, records: recordsBefore });
      assert.equal(fence.runId, run0);
      assert.equal(fence.executedRunId, run0);
      assert.deepEqual(fence.queuedRunIds, [run1]);
      const cancelledRecords = {
        thread: { id: threadId, deletedAt: null },
        runs: [
          { id: run0, ordinal: 1, status: "completed", providerThreadId: providerThread0 },
          { id: run1, ordinal: 2, status: "cancelled", startedAt: null },
        ],
        providerThreads: [
          {
            id: providerThread0,
            appThreadId: threadId,
            providerSessionId: oldSessionId,
            pendingBackgroundTasks: [{ taskId: "task:bg", kind: "command" }],
          },
        ],
        providerTurns: [],
      };
      const cancelledFence = captureThreadStopFence({ threadId, records: cancelledRecords });
      assert.equal(cancelledFence.runId, run0);
      assert.equal(cancelledFence.executedRunId, run0);
      assert.isUndefined(cancelledFence.queuedRunIds);
      let cleared = false;
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const forceCalls = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const revoked: Array<string> = [];
      const outcome = yield* executeThreadStop({
        fence,
        effectId: "effect:fence-cancel:0",
        waitTimeoutMs: 0,
        threads: {
          getThreadRecords: () =>
            Effect.sync(
              () =>
                (cleared
                  ? {
                      ...cancelledRecords,
                      providerThreads: [
                        {
                          id: providerThread0,
                          appThreadId: threadId,
                          providerSessionId: oldSessionId,
                        },
                      ],
                    }
                  : cancelledRecords) as never,
            ),
          dispatch: (command: { readonly type: string }) =>
            Ref.update(events, (current) => [...current, command.type]).pipe(
              Effect.as({ sequence: 1, storedEvents: [] } as never),
            ),
          forceStopThread: (input: unknown) =>
            Effect.gen(function* () {
              yield* Ref.update(forceCalls, (current) => [...current, input]);
              cleared = true;
              return { outcome: "killed" as const, sharedWithThreadIds: [] };
            }),
        } as never,
        mcpRegistry: {
          revokeThread: (id: ThreadId) =>
            Effect.sync(() => {
              revoked.push(String(id));
            }),
        } as never,
      });
      assert.equal(outcome.status, "forced");
      const calls = yield* Ref.get(forceCalls);
      assert.lengthOf(calls, 1);
      assert.equal((calls[0] as { readonly runId?: RunId }).runId, run0);
      assert.deepEqual(revoked, [String(threadId)]);
      assert.deepEqual(yield* Ref.get(events), ["thread.stop"]);
    }),
);

it.effect(
  "thread.stop matches a promoted queued run after it completes and cleans up its background work",
  () =>
    Effect.gen(function* () {
      const run0 = RunId.make("run:fence-promote:0");
      const run1 = RunId.make("run:fence-promote:1");
      const providerThread0 = ProviderThreadId.make("provider-thread:fence-promote:0");
      const providerThread1 = ProviderThreadId.make("provider-thread:fence-promote:1");
      const turn0 = ProviderTurnId.make("provider-turn:fence-promote:0");
      const newSessionId = ProviderSessionId.make("provider-session:fence-promote:new");
      const fence = captureThreadStopFence({
        threadId,
        records: {
          thread: { id: threadId, deletedAt: null },
          runs: [
            { id: run0, ordinal: 1, status: "running", providerThreadId: providerThread0 },
            { id: run1, ordinal: 2, status: "queued" },
          ],
          providerThreads: [
            {
              id: providerThread0,
              appThreadId: threadId,
              providerSessionId: oldSessionId,
            },
          ],
          providerTurns: [
            { id: turn0, providerThreadId: providerThread0, status: "running", ordinal: 1 },
          ],
        },
      });
      assert.equal(fence.providerSessionId, oldSessionId);
      const completedRecords = {
        thread: { id: threadId, deletedAt: null },
        runs: [
          { id: run0, ordinal: 1, status: "cancelled", providerThreadId: providerThread0 },
          { id: run1, ordinal: 2, status: "completed", providerThreadId: providerThread1 },
        ],
        providerThreads: [
          { id: providerThread0, appThreadId: threadId, providerSessionId: oldSessionId },
          {
            id: providerThread1,
            appThreadId: threadId,
            providerSessionId: newSessionId,
            pendingBackgroundTasks: [{ taskId: "task:bg", kind: "command" }],
          },
        ],
        providerTurns: [
          { id: turn0, providerThreadId: providerThread0, status: "cancelled", ordinal: 1 },
        ],
      };
      const completedFence = captureThreadStopFence({ threadId, records: completedRecords });
      assert.equal(completedFence.runId, run1);
      assert.equal(completedFence.executedRunId, run1);
      let cleared = false;
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const forceCalls = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const revoked: Array<string> = [];
      const outcome = yield* executeThreadStop({
        fence,
        effectId: "effect:fence-promote:0",
        waitTimeoutMs: 0,
        threads: {
          getThreadRecords: () =>
            Effect.sync(
              () =>
                (cleared
                  ? {
                      ...completedRecords,
                      providerThreads: [
                        {
                          id: providerThread0,
                          appThreadId: threadId,
                          providerSessionId: oldSessionId,
                          pendingBackgroundTasks: [],
                        },
                      ],
                    }
                  : completedRecords) as never,
            ),
          dispatch: (command: { readonly type: string }) =>
            Ref.update(events, (current) => [...current, command.type]).pipe(
              Effect.as({ sequence: 1, storedEvents: [] } as never),
            ),
          forceStopThread: (input: unknown) =>
            Effect.gen(function* () {
              yield* Ref.update(forceCalls, (current) => [...current, input]);
              cleared = true;
              return { outcome: "killed" as const, sharedWithThreadIds: [] };
            }),
        } as never,
        mcpRegistry: {
          revokeThread: (id: ThreadId) =>
            Effect.sync(() => {
              revoked.push(String(id));
            }),
        } as never,
      });
      assert.equal(outcome.status, "forced");
      const calls = yield* Ref.get(forceCalls);
      assert.lengthOf(calls, 1);
      assert.equal((calls[0] as { readonly runId?: RunId }).runId, run1);
      assert.deepEqual(revoked, [String(threadId)]);
      assert.deepEqual(yield* Ref.get(events), ["thread.stop"]);
    }),
);

it.effect("thread.stop treats a stale fence as stale when uncaptured queued work exists", () =>
  Effect.gen(function* () {
    const run0 = RunId.make("run:fence-stale-q2:0");
    const newQueuedRun = RunId.make("run:fence-stale-q2:queued");
    const fence = captureThreadStopFence({
      threadId,
      records: {
        thread: { id: threadId, deletedAt: null },
        runs: [{ id: run0, ordinal: 1, status: "completed" }],
        providerThreads: [],
        providerTurns: [],
      },
    });
    assert.equal(fence.runId, run0);
    assert.equal(fence.executedRunId, run0);
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const outcome = yield* executeThreadStop({
      fence,
      effectId: "effect:fence-stale-q2",
      waitTimeoutMs: 0,
      threads: {
        getThreadRecords: () =>
          Effect.succeed({
            thread: { id: threadId, deletedAt: null },
            runs: [
              { id: run0, ordinal: 1, status: "completed" },
              { id: newQueuedRun, ordinal: 2, status: "queued" },
            ],
            providerThreads: [],
            providerTurns: [],
          } as never),
        dispatch: (command: { readonly type: string }) =>
          Ref.update(events, (current) => [...current, command.type]).pipe(
            Effect.as({ sequence: 1, storedEvents: [] } as never),
          ),
      } as never,
    });
    assert.equal(outcome.status, "stale");
    assert.deepEqual(yield* Ref.get(events), []);
  }),
);
