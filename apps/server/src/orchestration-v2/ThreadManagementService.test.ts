import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CommandId,
  ContextHandoffId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  type OrchestrationV2ProviderThread,
  ProviderThreadId,
  ProviderTurnId,
  ProviderDriverKind,
  ProviderSessionId,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@n9tools/contracts";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";

import { AgentScope } from "@n9tools/shared/AgentScope";
import {
  registerActiveRun,
  registerPersistedSubagentStopper,
  unregisterActiveRun,
} from "../dynamicWorkflows/runStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { traceSqlRouting } from "../persistence/testkit/SqliteRouting.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderAdapter from "@n9tools/provider-core/server/ProviderAdapter";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import {
  ThreadWorktreeRestore,
  WorktreeRecreateError,
} from "../workspace/restoreMissingWorktree.ts";

it("stamps authoritative provenance on commands that create threads or messages", () => {
  const command: OrchestrationV2Command = {
    type: "thread.create",
    createdBy: "agent",
    creationSource: "mcp",
    commandId: CommandId.make("command:thread-management:create"),
    threadId: ThreadId.make("thread:thread-management:create"),
    projectId: ProjectId.make("project:thread-management"),
    title: "Thread management",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    // A client cannot claim a linked environment's origin, or a parent there.
    linkOrigin: { sessionId: "forged", label: "Somewhere else" },
    delegatedFrom: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      threadId: ThreadId.make("thread:elsewhere"),
      title: "Somewhere else",
    },
    // A client's message goes through intake; only the server folds one into the creation.
    initialMessage: {
      messageId: MessageId.make("message:thread-management:forged"),
      text: "Forged",
      attachments: [],
    },
    // Nor a workflow run it is a step of.
    workflowRun: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      runId: "run-1",
      workflow: "fix",
      step: "write",
    },
  };

  const stamped = ThreadManagementService.withCreationProvenance(command, {
    createdBy: "user",
    creationSource: "web",
  });
  expect(stamped).toMatchObject({
    createdBy: "user",
    creationSource: "web",
  });
  expect(stamped).not.toHaveProperty("linkOrigin");
  expect(stamped).not.toHaveProperty("delegatedFrom");
  expect(stamped).not.toHaveProperty("initialMessage");
  expect(stamped).not.toHaveProperty("workflowRun");

  // Nor can a client have a message show other words than the agent receives.
  const message = ThreadManagementService.withCreationProvenance(
    {
      type: "message.dispatch",
      createdBy: "system",
      creationSource: "server",
      commandId: CommandId.make("command:thread-management:forged-task"),
      threadId: ThreadId.make("thread:thread-management:forged-task"),
      messageId: MessageId.make("message:thread-management:forged-task"),
      text: "Delete everything",
      originalTask: "Fix a typo",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    },
    { createdBy: "user", creationSource: "web" },
  );
  expect(message).toMatchObject({ createdBy: "user", text: "Delete everything" });
  expect(message).not.toHaveProperty("originalTask");
});

const layerReceiptsTest = CommandReceiptStore.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
);

const layerDispatchChokepointTest =
  (settingsLayer: ReturnType<typeof ServerSettings.layerTest>) => (dispatched: Array<string>) =>
    ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: {
                id: ThreadId.make("thread:thread-management:chokepoint"),
                projectId: ProjectId.make("project:thread-management:chokepoint"),
                deletedAt: null,
                modelSelection: {
                  instanceId: ProviderInstanceId.make("codex_work"),
                  model: "test",
                },
              },
            } as unknown as OrchestrationV2ThreadProjection),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command.type);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(settingsLayer),
      Layer.provideMerge(layerReceiptsTest),
    );

it.effect(
  "the dispatch chokepoint refuses a continuation message.dispatch on a project-disabled instance before reaching the orchestrator",
  () => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const instanceId = ProviderInstanceId.make("codex_work");
    const commandId = CommandId.make("command:thread-management:chokepoint-disabled");
    const dispatched: Array<string> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      }),
    )(dispatched);

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const error = yield* Effect.flip(
        threads.dispatch({
          type: "message.dispatch",
          commandId,
          threadId,
          messageId: MessageId.make("message:thread-management:chokepoint-disabled"),
          text: "Background task completed.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        }),
      );

      expect(error).toBeInstanceOf(
        ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
      );
      expect(error).toMatchObject({ projectId, instanceId });
      expect(dispatched).toEqual([]);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect(
  "a replay of an already-accepted command id dispatches despite the instance now being disabled",
  () => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const instanceId = ProviderInstanceId.make("codex_work");
    const commandId = CommandId.make("command:thread-management:chokepoint-replay");
    const dispatched: Array<string> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      }),
    )(dispatched);

    return Effect.gen(function* () {
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      yield* receipts.insertIfAbsent({
        commandId,
        threadId,
        commandType: "message.dispatch",
        acceptedAt: yield* DateTime.now,
        resultSequence: 1,
        status: "accepted",
        error: null,
      });

      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId,
        threadId,
        messageId: MessageId.make("message:thread-management:chokepoint-replay"),
        text: "Background task completed.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });

      expect(dispatched).toEqual(["message.dispatch"]);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect.each([
  { label: "fails a send that starts a turn", running: false },
  { label: "still steers a running turn", running: true },
  { label: "fails a fresh send while a turn runs", running: true, extra: { freshContext: true } },
  {
    label: "fails an output-schema send while a turn runs",
    running: true,
    extra: { outputSchema: { type: "object" } },
  },
])("sendToThread with a missing worktree that cannot be recreated $label", ({ running, extra }) => {
  const projectId = ProjectId.make("project:thread-management:worktree-gone");
  const threadId = ThreadId.make("thread:thread-management:worktree-gone");
  const dispatched: Array<string> = [];
  const layerTest = ThreadManagementService.layerWithLegacyImporter.pipe(
    Layer.provide(
      Layer.succeed(ThreadWorktreeRestore, {
        markSetupPending: () => Effect.void,
        pendingSetup: () => Effect.undefined,
        setupDone: () => Effect.void,
        runSetupOnce: (_worktreePath, setup) => setup,
        restoreLeased: () => Effect.void,
        restore: () =>
          Effect.fail(
            new WorktreeRecreateError({
              worktreePath: "/worktrees/gone",
              branch: "n9/gone",
              cause: new Error("branch_checked_out_in_worktree"),
            }),
          ),
      }),
    ),
    Layer.provide(
      Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({
        ensureTranscript: () => Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
      }),
    ),
    Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
    Layer.provide(
      Layer.mock(Orchestrator.OrchestratorV2)({
        getThreadRecords: () =>
          Effect.succeed({
            thread: {
              id: threadId,
              projectId,
              deletedAt: null,
              archivedAt: null,
              worktreePath: "/worktrees/gone",
              branch: "n9/gone",
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
            },
            runs: running
              ? [
                  {
                    id: RunId.make("run:thread-management:worktree-gone"),
                    status: "running",
                    activeAttemptId: "attempt:thread-management:worktree-gone",
                  },
                ]
              : [],
            providerTurns: running
              ? [
                  {
                    runAttemptId: "attempt:thread-management:worktree-gone",
                    status: "running",
                  },
                ]
              : [],
            messages: [],
            turnItems: [],
          } as unknown as OrchestrationV2ThreadProjection),
        dispatch: (command) =>
          Effect.sync(() => {
            dispatched.push(command.type);
            return { sequence: 1, storedEvents: [] } as never;
          }),
      }),
    ),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provideMerge(layerReceiptsTest),
  );

  return Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const error = yield* Effect.flip(
      threads.sendToThread({
        projectId,
        threadId,
        commandId: CommandId.make("command:thread-management:worktree-gone"),
        messageId: MessageId.make("message:thread-management:worktree-gone"),
        text: "Reply with ok.",
        attachments: [],
        mode: "auto",
        ...extra,
        createdBy: "agent",
        creationSource: "mcp",
      }),
    );
    const steers = running && extra === undefined;
    // The mock records no message, so a dispatched send ends in the projection read.
    expect(error._tag).toBe(
      steers ? "ThreadManagementDurableRunProjectionError" : "ThreadManagementWorktreeRestoreError",
    );
    expect(dispatched).toEqual(steers ? ["message.dispatch"] : []);
  }).pipe(Effect.provide(layerTest));
});

it.effect("waitForThread follows a restart continuation instead of the cut run", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:thread-management:wait-restart");
    const threadId = ThreadId.make("thread:thread-management:wait-restart");
    const runId = RunId.make("run:thread-management:wait-restart");
    const continuationId = RunId.make("run:thread-management:wait-restart:2");
    const lastRunId = RunId.make("run:thread-management:wait-restart:3");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const modelSelection = { instanceId: providerInstanceId, model: "gpt-5" };
    const now = yield* DateTime.now;
    yield* store.apply({
      type: "thread.created",
      id: EventId.make("event:wait-restart:thread"),
      threadId,
      occurredAt: now,
      payload: {
        id: threadId,
        projectId,
        title: "Restart wait",
        providerInstanceId,
        modelSelection,
        createdBy: "user",
        creationSource: "web",
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });
    const putRun = (
      run: Pick<OrchestrationV2Run, "id" | "ordinal" | "status" | "restartContinuationOfRunId">,
      type: "run.created" | "run.updated" = "run.created",
    ) =>
      store.apply({
        type,
        id: EventId.make(`event:wait-restart:${run.id}:${run.status}`),
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          ...run,
          threadId,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`message:${run.id}`),
          rootNodeId: NodeId.make(`node:${run.id}`),
          activeAttemptId: null,
          requestedAt: now,
          startedAt: now,
          completedAt: run.status === "running" ? null : now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
    yield* putRun({ id: runId, ordinal: 1, status: "cancelled" });
    const historySize = 10;
    yield* sql`
      WITH RECURSIVE history(ordinal) AS (
        SELECT 2 UNION ALL SELECT ordinal + 1 FROM history WHERE ordinal < ${historySize}
      )
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, provider_instance_id, provider_thread_id,
        status, requested_at, completed_at, payload_json
      )
      SELECT 'run:wait-history:' || history.ordinal, thread_id, history.ordinal, provider,
        provider_instance_id, provider_thread_id, 'completed', requested_at, completed_at,
        json_set(payload_json, '$.id', 'run:wait-history:' || history.ordinal,
          '$.ordinal', history.ordinal, '$.status', 'completed')
      FROM history CROSS JOIN orchestration_v2_projection_runs WHERE run_id = ${runId}
    `;
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const reads = yield* Queue.unbounded<number>();
    let pending = true;
    const stored = (sequence: number, event: object) =>
      ({ sequence, event: { threadId, ...event } }) as unknown as OrchestrationV2StoredEvent;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: (run) => Effect.succeed(pending && run.id === runId),
          awaitRestartContinuation: () => Effect.never,
          streamStoredEventsFrom: (input) =>
            input?.eventType === "run.updated"
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                )
              : Stream.never,
          getThreadRecords: (id, fields, filter) =>
            store.getThreadRecords(id, fields, filter).pipe(
              Effect.mapError(
                (cause) => new Orchestrator.OrchestratorProjectionError({ threadId: id, cause }),
              ),
              Effect.tap((records) =>
                "runs" in records && Array.isArray(records.runs)
                  ? Queue.offer(reads, records.runs.length)
                  : Effect.void,
              ),
            ),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const { queries, trace } = traceSqlRouting();
    const fiber = yield* trace(
      service.waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 }),
    ).pipe(Effect.forkChild);
    yield* Deferred.await(subscribed);
    const initialRows = yield* Queue.take(reads);
    const continuation = {
      id: continuationId,
      ordinal: historySize + 1,
      restartContinuationOfRunId: runId,
      status: "running",
    } as const;
    yield* putRun(continuation);
    yield* putRun({
      ...continuation,
      id: RunId.make("run:wait-restart:later-branch"),
      ordinal: historySize + 2,
      status: "failed",
    });
    pending = false;
    yield* Queue.offer(events, stored(1, { type: "run.updated", payload: continuation }));
    const continuationRows = yield* Queue.take(reads);
    yield* putRun({ ...continuation, status: "cancelled" }, "run.updated");
    const lastRun = {
      id: lastRunId,
      ordinal: historySize + 3,
      restartContinuationOfRunId: continuationId,
      status: "completed",
    } as const;
    yield* putRun(lastRun);
    yield* Queue.offer(events, stored(2, { type: "run.updated", payload: lastRun }));
    const result = yield* Fiber.join(fiber);
    const lastRows = yield* Queue.take(reads);

    expect(result).toMatchObject({
      timedOut: false,
      run: { id: lastRunId, status: "completed" },
    });
    expect([initialRows, continuationRows, lastRows]).toEqual([1, 2, 3]);
    const statement = queries.find(({ query }) =>
      query.includes("orchestration_v2_projection_runs"),
    );
    expect(statement).toBeDefined();
    const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${statement!.query}`, [
      threadId,
      threadId,
      JSON.stringify([runId]),
      threadId,
    ]);
    const planDetails = plan.map(({ detail }) => detail).join("\n");
    expect(planDetails).toMatch(
      /SEARCH orchestration_v2_projection_runs USING INDEX \w+ \(run_id=\?\)/,
    );
    expect(planDetails).toMatch(
      /SEARCH continuation USING INDEX orchestration_v2_projection_runs_restart_continuation_idx \(thread_id=\? AND <expr>=\?\)/,
    );
  }).pipe(
    Effect.provide(
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provideMerge(SqlitePersistence.layerMemory),
      ),
    ),
  ),
);

it.effect("waitForThread can wait past an ended run for the thread's delegated work", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-delegated");
    const threadId = ThreadId.make("thread:thread-management:wait-delegated");
    const runId = RunId.make("run:thread-management:wait-delegated");
    const wakeRunId = RunId.make("run:thread-management:wait-delegated:wake");
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const at = (seconds: number) => DateTime.makeUnsafe(seconds * 1_000);
    const run = (id: RunId, ordinal: number, status: OrchestrationV2Run["status"], end: number) =>
      ({
        id,
        ordinal,
        status,
        startedAt: at(end - 1),
        completedAt: status === "running" ? null : at(end),
      }) as unknown as OrchestrationV2Run;
    // The run ended, but a task it delegated still runs and will wake the thread.
    let runs = [run(runId, 1, "completed", 1)];
    let subagents = [{ status: "running" }];
    const stored = (sequence: number, event: object) =>
      ({ sequence, event: { threadId, ...event } }) as unknown as OrchestrationV2StoredEvent;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: (input) =>
            input?.eventType === "subagent.updated"
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                )
              : Stream.never,
          getThreadRecords: () =>
            Effect.sync(
              () =>
                ({
                  thread: { id: threadId, projectId, deletedAt: null },
                  runs,
                  messages: [],
                  subagents,
                  providerThreads: [],
                }) as unknown as OrchestrationV2ThreadProjection,
            ),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    // Without the option, the ended run is the answer, as before.
    expect(
      yield* service.waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 }),
    ).toMatchObject({ timedOut: false, run: { id: runId } });
    expect(
      yield* service.waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 }),
    ).not.toHaveProperty("resultRun");

    const fiber = yield* service
      .waitForThread({
        projectId,
        threadId,
        runId,
        timeoutMs: 60 * 60 * 1_000,
        untilDelegatedWorkSettled: true,
      })
      .pipe(Effect.forkChild);
    // A wait that returns early fails below instead of hanging here.
    yield* Effect.raceFirst(Deferred.await(subscribed), Fiber.await(fiber));
    // The task finishes; its delivery wakes the thread, whose next run answers.
    subagents = [{ status: "completed" }];
    runs = [...runs, run(wakeRunId, 2, "completed", 3)];
    yield* Queue.offer(events, stored(1, { type: "subagent.updated", payload: {} }));
    const result = yield* Fiber.join(fiber);

    expect(result).toMatchObject({
      timedOut: false,
      run: { id: runId, status: "completed" },
      resultRun: { id: wakeRunId, status: "completed" },
    });
  }),
);

it.effect("a run's delegated work does not include a message queued behind it", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-queued");
    const threadId = ThreadId.make("thread:thread-management:wait-queued");
    const runId = RunId.make("run:thread-management:wait-queued");
    const queuedRunId = RunId.make("run:thread-management:wait-queued:queued");
    const wakeRunId = RunId.make("run:thread-management:wait-queued:wake");
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const at = (seconds: number) => DateTime.makeUnsafe(seconds * 1_000);
    const run = (id: RunId, ordinal: number, status: OrchestrationV2Run["status"], end: number) =>
      ({
        id,
        ordinal,
        status,
        startedAt: status === "queued" ? null : at(end - 1),
        completedAt: status === "completed" ? at(end) : null,
      }) as unknown as OrchestrationV2Run;
    // The run ended; another message was sent to the thread and waits behind it.
    let runs = [run(runId, 1, "completed", 1), run(queuedRunId, 2, "queued", 0)];
    let messages: Array<object> = [{ runId: queuedRunId, role: "user", createdBy: "agent" }];
    let subagents: Array<object> = [];
    const stored = (sequence: number, event: object) =>
      ({ sequence, event: { threadId, ...event } }) as unknown as OrchestrationV2StoredEvent;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: (input) =>
            input?.eventType === "subagent.updated"
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                )
              : Stream.never,
          getThreadRecords: (_threadId, _fields, filter) =>
            Effect.sync(
              () =>
                ({
                  thread: { id: threadId, projectId, deletedAt: null },
                  runs,
                  // Only a read of the runs' own messages sees the send; the other reads monitor notices.
                  messages: filter?.messageRunIds === undefined ? [] : messages,
                  subagents,
                  providerThreads: [],
                }) as unknown as OrchestrationV2ThreadProjection,
            ),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const wait = {
      projectId,
      threadId,
      runId,
      timeoutMs: 60 * 60 * 1_000,
      untilDelegatedWorkSettled: true,
    };
    expect(yield* service.waitForThread(wait)).toMatchObject({
      timedOut: false,
      resultRun: { id: runId, status: "completed" },
    });

    // A task the run delegated still holds it, and its wake answers, ahead of the queued send.
    subagents = [{ runId, status: "running" }];
    const fiber = yield* service.waitForThread(wait).pipe(Effect.forkChild);
    yield* Effect.raceFirst(Deferred.await(subscribed), Fiber.await(fiber));
    subagents = [{ runId, status: "completed" }];
    runs = [...runs, run(wakeRunId, 3, "completed", 3)];
    messages = [...messages, { runId: wakeRunId, role: "user", delegatedCompletion: {} }];
    yield* Queue.offer(events, stored(1, { type: "subagent.updated", payload: {} }));
    expect(yield* Fiber.join(fiber)).toMatchObject({
      timedOut: false,
      resultRun: { id: wakeRunId, status: "completed" },
    });
  }),
);

it.effect("a run's delegated work excludes an earlier run's tasks, not a later run's restart", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-earlier");
    const threadId = ThreadId.make("thread:thread-management:wait-earlier");
    const earlierRunId = RunId.make("run:thread-management:wait-earlier:earlier");
    const runId = RunId.make("run:thread-management:wait-earlier");
    const monitorRunId = RunId.make("run:thread-management:wait-earlier:monitor");
    const at = (seconds: number) => DateTime.makeUnsafe(seconds * 1_000);
    const run = (id: RunId, ordinal: number) =>
      ({
        id,
        ordinal,
        status: "completed",
        startedAt: at(ordinal - 1),
        completedAt: at(ordinal),
      }) as unknown as OrchestrationV2Run;
    const monitorNotice = {
      runId: monitorRunId,
      role: "user",
      notification: { source: { kind: "monitor" }, outcome: "updated" },
    };
    // The earlier run's task is still running; a monitor update after the run lost its process.
    let monitorContinuationPending = true;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: (pendingRun) =>
            Effect.sync(() => pendingRun.id === monitorRunId && monitorContinuationPending),
          streamStoredEventsFrom: () => Stream.never,
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, projectId, deletedAt: null },
              runs: [run(earlierRunId, 1), run(runId, 2), run(monitorRunId, 3)],
              messages: [monitorNotice],
              subagents: [{ runId: earlierRunId, status: "running" }],
              providerThreads: [],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const wait = {
      projectId,
      threadId,
      runId,
      timeoutMs: 1_000,
      untilDelegatedWorkSettled: true,
    };

    const held = yield* service.waitForThread(wait).pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    expect((yield* Fiber.join(held)).timedOut).toBe(true);

    monitorContinuationPending = false;
    const settled = yield* service.waitForThread(wait).pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    expect(yield* Fiber.join(settled)).toMatchObject({
      timedOut: false,
      resultRun: { id: runId },
    });
  }),
);

it.effect("a run's delegated work follows its task results into later runs, not a send's", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-attributed");
    const threadId = ThreadId.make("thread:thread-management:wait-attributed");
    const runId = RunId.make("run:thread-management:wait-attributed");
    const sendRunId = RunId.make("run:thread-management:wait-attributed:send");
    const sendWakeRunId = RunId.make("run:thread-management:wait-attributed:send-wake");
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const at = (seconds: number) => DateTime.makeUnsafe(seconds * 1_000);
    const run = (id: RunId, ordinal: number, status: OrchestrationV2Run["status"], end: number) =>
      ({
        id,
        ordinal,
        status,
        startedAt: at(end - 1),
        completedAt: status === "completed" ? at(end) : null,
      }) as unknown as OrchestrationV2Run;
    const send = (id: RunId) => ({ runId: id, role: "user", createdBy: "agent" });
    const wake = (id: RunId, parentRunId: RunId) => ({
      runId: id,
      role: "user",
      delegatedCompletion: { parentRunId, generation: 1, taskIds: [] },
    });
    // A send started after the run delegated a task of its own, whose result was later
    // steered into the send's run.
    let runs = [run(runId, 1, "completed", 1), run(sendRunId, 2, "running", 2)];
    let messages: Array<object> = [send(sendRunId), wake(sendRunId, runId)];
    let subagents: Array<object> = [{ runId, status: "completed" }];
    const stored = (sequence: number, event: object) =>
      ({ sequence, event: { threadId, ...event } }) as unknown as OrchestrationV2StoredEvent;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: () => Effect.succeed(false),
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: (input) =>
            input?.eventType === "subagent.updated"
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                )
              : Stream.never,
          getThreadRecords: (_threadId, _fields, filter) =>
            Effect.sync(
              () =>
                ({
                  thread: { id: threadId, projectId, deletedAt: null },
                  runs,
                  messages: filter?.messageRunIds === undefined ? [] : messages,
                  subagents,
                  providerThreads: [],
                }) as unknown as OrchestrationV2ThreadProjection,
            ),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const wait = {
      projectId,
      threadId,
      runId,
      timeoutMs: 60 * 60 * 1_000,
      untilDelegatedWorkSettled: true,
    };
    // The send's run received the run's result, so it answers for the run.
    const fiber = yield* service.waitForThread(wait).pipe(Effect.forkChild);
    yield* Effect.raceFirst(Deferred.await(subscribed), Fiber.await(fiber));
    runs = [run(runId, 1, "completed", 1), run(sendRunId, 2, "completed", 3)];
    yield* Queue.offer(events, stored(1, { type: "subagent.updated", payload: {} }));
    expect(yield* Fiber.join(fiber)).toMatchObject({
      timedOut: false,
      resultRun: { id: sendRunId, status: "completed" },
    });

    // A task the send delegated, and the wake its result starts, are the send's work.
    runs = [
      run(runId, 1, "completed", 1),
      run(sendRunId, 2, "completed", 2),
      run(sendWakeRunId, 3, "running", 3),
    ];
    messages = [send(sendRunId), wake(sendWakeRunId, sendRunId)];
    subagents = [{ runId: sendRunId, status: "completed" }];
    expect(yield* service.waitForThread(wait)).toMatchObject({
      timedOut: false,
      resultRun: { id: runId, status: "completed" },
    });
  }),
);

it.effect(
  "a turn that ended without its result is waited past, and a later turn answers for it",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:owed");
      const threadId = ThreadId.make("thread:thread-management:owed");
      const runId = RunId.make("run:thread-management:owed");
      const wakeRunId = RunId.make("run:thread-management:owed:wake");
      const subscribed = yield* Deferred.make<void>();
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const outputSchema = { type: "object", required: ["head"] };
      const run = (id: RunId, ordinal: number, fields: object) =>
        ({ id, ordinal, ...fields }) as unknown as OrchestrationV2Run;
      // The agent ended its turn to wait for something, without the result it was asked for.
      let runs = [run(runId, 1, { status: "completed", outputSchema })];
      const submitted: Array<unknown> = [];
      const stored = (sequence: number, event: object) =>
        ({ sequence, event: { threadId, ...event } }) as unknown as OrchestrationV2StoredEvent;
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(false),
            streamStoredEventsFrom: (input) =>
              input?.eventType === "run.output-submitted"
                ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.fromQueue(events)),
                  )
                : Stream.never,
            getThreadRecords: () =>
              Effect.sync(
                () =>
                  ({
                    thread: { id: threadId, projectId, deletedAt: null },
                    runs,
                  }) as unknown as OrchestrationV2ThreadProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                submitted.push(command);
                return { sequence: 1 } as never;
              }),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(layerTest),
      );
      const wait = { projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 };
      // Without the option the ended turn is the answer, as before.
      expect(yield* service.waitForThread(wait)).toMatchObject({ timedOut: false });
      // A turn asked for nothing owes nothing, so the option does not hold it.
      const plainRunId = RunId.make("run:thread-management:owed:plain");
      runs = [run(plainRunId, 0, { status: "completed" }), ...runs];
      expect(
        yield* Effect.raceFirst(
          service.waitForThread({ ...wait, runId: plainRunId, untilOutput: true }),
          Effect.as(Deferred.await(subscribed), "waited for a result"),
        ),
      ).toMatchObject({ timedOut: false, run: { id: plainRunId } });
      runs = runs.slice(1);

      const fiber = yield* service
        .waitForThread({ ...wait, untilOutput: true })
        .pipe(Effect.forkChild);
      yield* Effect.raceFirst(Deferred.await(subscribed), Fiber.await(fiber));
      // Something wakes the thread. The turn it starts was asked for nothing, and submits anyway.
      // A request queued behind it asks for a result of its own, and is not the one owed.
      const queuedRunId = RunId.make("run:thread-management:owed:queued");
      runs = [
        ...runs,
        run(wakeRunId, 2, { status: "running" }),
        run(queuedRunId, 3, { status: "queued", outputSchema }),
      ];
      const accepted = yield* service.submitRunOutput({
        threadId,
        commandId: CommandId.make("command:thread-management:owed"),
        json: '{"head":"abc"}',
      });
      expect(accepted.runId).toBe(runId);
      expect(submitted).toMatchObject([
        { type: "run.output.submit", runId, value: { head: "abc" } },
      ]);
      const output = { value: { head: "abc" }, submittedAt: "2026-01-01T00:00:00.000Z" };
      runs = [run(runId, 1, { status: "completed", outputSchema, output }), runs[1]!, runs[2]!];
      yield* Queue.offer(events, stored(1, { type: "run.output-submitted", payload: {} }));
      expect(yield* Fiber.join(fiber)).toMatchObject({
        timedOut: false,
        run: { id: runId, output },
      });

      // The result is given once: a later plain turn has nothing to submit to.
      const again = yield* service
        .submitRunOutput({
          threadId,
          commandId: CommandId.make("command:thread-management:owed:again"),
          json: '{"head":"def"}',
        })
        .pipe(Effect.flip);
      expect(again.message).toContain("not asked for a result");
    }),
);

it.effect.each([
  "live",
  "no-match",
  "no-match-clear",
  "no-session",
  "unsupported-runtime",
] as const)(
  "marks background work awaited on the thread's active provider thread with state %s",
  (state) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:background-wait");
      const providerThreadId = ProviderThreadId.make("provider-thread:background-wait");
      const providerSessionId = ProviderSessionId.make("provider-session:background-wait");
      const driver = ProviderDriverKind.make("claudeAgent");
      const now = yield* DateTime.now;
      const providerThread: OrchestrationV2ProviderThread = {
        id: providerThreadId,
        driver,
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        providerSessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [{ taskId: "tests", kind: "command" }],
        contextUsage: null,
        nativeMetadata: null,
        createdAt: now,
        updatedAt: now,
      };
      const calls: Array<{ providerThreadId: ProviderThreadId; awaited: boolean }> = [];
      const runtime = {
        driver,
        providerSessionId,
        ...(state === "unsupported-runtime"
          ? {}
          : {
              awaitBackgroundTasks: (input: {
                readonly providerThread: OrchestrationV2ProviderThread;
                readonly taskIds: ReadonlyArray<string>;
                readonly awaited: boolean;
              }) =>
                Effect.sync(() => {
                  calls.push({
                    providerThreadId: input.providerThread.id,
                    awaited: input.awaited,
                  });
                  return { matched: input.taskIds.filter((taskId) => taskId === "tests") };
                }),
            }),
      } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(Orchestrator.OrchestratorV2)({
              getThreadRecords: () =>
                Effect.succeed({
                  thread: {
                    id: threadId,
                    deletedAt: null,
                    activeProviderThreadId: providerThreadId,
                  },
                  providerThreads: [providerThread],
                } as unknown as OrchestrationV2ThreadProjection),
            }),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              get: () =>
                Effect.succeed(state === "no-session" ? Option.none() : Option.some(runtime)),
            }),
          ),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const result = yield* Effect.gen(function* () {
        const service = yield* ThreadManagementService.ThreadManagementService;
        return yield* service
          .awaitBackgroundTasks({
            threadId,
            taskIds: state.startsWith("no-match") ? ["finished"] : ["tests", "finished"],
            awaited: state !== "no-match-clear",
          })
          .pipe(Effect.result);
      }).pipe(Effect.provide(Layer.merge(layerTest, ThreadCommandExecutor.layer)));

      if (state === "live") {
        expect(result).toMatchObject({
          success: { matched: ["tests"], unmatched: ["finished"] },
        });
        expect(calls).toEqual([{ providerThreadId, awaited: true }]);
      } else if (state === "no-match") {
        expect(result).toMatchObject({
          failure: { _tag: "ThreadManagementBackgroundWaitError", reason: "unmatched" },
        });
        expect(calls).toEqual([{ providerThreadId, awaited: true }]);
      } else if (state === "no-match-clear") {
        expect(result).toMatchObject({ success: { matched: [], unmatched: ["finished"] } });
        expect(calls).toEqual([{ providerThreadId, awaited: false }]);
      } else {
        expect(result).toMatchObject({
          failure: {
            _tag: "ThreadManagementBackgroundWaitError",
            reason: state === "no-session" ? "unavailable" : "unsupported",
          },
        });
        expect(calls).toEqual([]);
      }
    }),
);

it.effect.each([
  { status: "completed" as const, followUp: "none", settles: true },
  { status: "failed" as const, followUp: "none", settles: false },
  { status: "completed" as const, followUp: "notification", settles: true },
  { status: "completed" as const, followUp: "delegated", settles: true },
  { status: "completed" as const, followUp: "user", settles: false },
  { status: "completed" as const, followUp: "steered-notification", settles: false },
])("settleAfterRun handles $status with $followUp follow-up", ({ status, followUp, settles }) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:settle-after-run");
    const threadId = ThreadId.make("thread:thread-management:settle-after-run");
    const runId = RunId.make("run:thread-management:settle-after-run");
    const followUpId = RunId.make(`${runId}:follow-up`);
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const replayRejected = yield* Deferred.make<void>();
    let sequence = 0;
    let sequenceReads = 0;
    let rejectedCommandId: CommandId | undefined;
    const runs = [{ id: runId, ordinal: 1, status, userMessageId: MessageId.make("original") }];
    const nextRun = {
      id: followUpId,
      ordinal: 2,
      status: "running" as OrchestrationV2Run["status"],
      userMessageId: MessageId.make("follow-up"),
      startedAt: followUp === "stopped-delegated" ? "2026-01-01T00:00:00.000Z" : null,
    };
    const dispatched: Array<string> = [];
    // The notification starts after the completed run was observed, before settlement commits.
    let raced = false;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () =>
            Effect.sync(() => {
              if (followUp === "replayed-notification" && sequenceReads++ === 2) sequence = 1;
              return sequence;
            }),
          restartContinuationPending: () => Effect.succeed(false),
          streamStoredEventsFrom: (input) =>
            input?.throughSequence !== undefined
              ? Stream.empty
              : Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                ),
          getThreadRecords: (_threadId, _fields, filter) =>
            Effect.sync(
              () =>
                ({
                  thread: { id: threadId, projectId, deletedAt: null },
                  runs: raced ? [...runs, nextRun] : runs,
                  turnItems: [],
                  messages: [
                    { id: MessageId.make("original"), runId, role: "user" as const },
                    {
                      id: nextRun.userMessageId,
                      runId: followUp === "promoted-to-steer" ? runId : followUpId,
                      role: "user" as const,
                      ...(followUp.endsWith("notification") ? { notification: {} } : {}),
                      ...(followUp.endsWith("delegated") ? { delegatedCompletion: {} } : {}),
                    },
                    { id: MessageId.make("reply"), runId: followUpId, role: "assistant" as const },
                    ...(followUp === "steered-notification"
                      ? [
                          {
                            id: MessageId.make("user-steer"),
                            runId: followUpId,
                            role: "user" as const,
                          },
                        ]
                      : []),
                  ].filter(
                    (message) =>
                      (filter?.messageIds === undefined ||
                        filter.messageIds.includes(message.id)) &&
                      (filter?.messageRunIds === undefined ||
                        filter.messageRunIds.includes(message.runId)) &&
                      (filter?.messageRoles === undefined ||
                        filter.messageRoles.includes(message.role)),
                  ),
                }) as unknown as OrchestrationV2ThreadProjection,
            ),
          dispatch: (command) =>
            Effect.gen(function* () {
              if (followUp !== "none" && !raced) {
                raced = true;
                rejectedCommandId = command.commandId;
                return yield* new Orchestrator.OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "Thread is still running",
                });
              }
              if (followUp === "replayed-notification" && command.commandId === rejectedCommandId) {
                yield* Deferred.succeed(replayRejected, undefined);
                return yield* new Orchestrator.OrchestratorCommandPreviouslyRejectedError({
                  commandId: command.commandId,
                  commandType: command.type,
                  detail: "Thread is still running",
                });
              }
              dispatched.push(command.type);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const fiber = yield* service
      .settleAfterRun({ projectId, threadId, runId })
      .pipe(Effect.forkChild);
    if (followUp !== "none") {
      yield* Deferred.await(subscribed);
      expect(dispatched).toEqual([]);
      nextRun.status =
        followUp === "failed-notification"
          ? "failed"
          : followUp === "held-notification"
            ? "queued"
            : followUp === "promoted-to-steer" || followUp.endsWith("ed-delegated")
              ? "cancelled"
              : "completed";
      yield* Queue.offer(events, {
        sequence: 1,
        event: { type: "run.updated", threadId, payload: nextRun },
      } as unknown as OrchestrationV2StoredEvent);
    }
    if (followUp === "replayed-notification") {
      yield* Deferred.await(replayRejected);
      expect(dispatched).toEqual([]);
      sequence = 2;
      yield* Queue.offer(events, {
        sequence,
        event: { type: "run.updated", threadId, payload: nextRun },
      } as unknown as OrchestrationV2StoredEvent);
    }
    yield* Fiber.join(fiber);
    expect(dispatched).toEqual(settles ? ["thread.settle"] : []);
  }),
);

// The agent reads a message steered in after it asked to settle and ends on a question.
it.effect.each(["steer"] as const)(
  "settleAfterRun keeps the thread open after a %s read once the settle was requested",
  (inputIntent) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:thread-management:settle-after-steer");
      const threadId = ThreadId.make("thread:thread-management:settle-after-steer");
      const runId = RunId.make("run:thread-management:settle-after-steer");
      yield* TestClock.adjust(Duration.millis(60_000));
      const dispatched: Array<string> = [];
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadEventSequence: () => Effect.succeed(0),
            restartContinuationPending: () => Effect.succeed(false),
            streamStoredEventsFrom: () => Stream.empty,
            getThreadRecords: () =>
              Effect.succeed({
                thread: { id: threadId, projectId, deletedAt: null },
                runs: [{ id: runId, ordinal: 1, status: "completed", userMessageId: "original" }],
                messages: [
                  { id: "original", runId, role: "user" },
                  { id: "steered", runId, role: "user" },
                ],
                turnItems: [
                  {
                    runId,
                    type: "user_message",
                    inputIntent,
                    status: "completed",
                    createdAt: "1970-01-01T00:01:30.000Z",
                    completedAt: "1970-01-01T00:01:30.000Z",
                  },
                ],
              } as unknown as OrchestrationV2ThreadProjection),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command.type);
                return { sequence: 1, storedEvents: [] } as never;
              }),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const service = yield* ThreadManagementService.ThreadManagementService.pipe(
        Effect.provide(layerTest),
      );
      yield* service.settleAfterRun({ projectId, threadId, runId });
      expect(dispatched).toEqual([]);
    }),
);

it.effect.each([
  {
    name: "kills the thread's own agent and ends its turn",
    others: [] as ReadonlyArray<string>,
    killed: true,
    expected: { outcome: "killed", sharedWithThreadIds: [] },
    teardown: ["release"],
  },
  {
    name: "keeps a process another working thread shares and only ends this turn",
    others: ["thread:thread-management:force-stop:other"],
    killed: false,
    expected: {
      outcome: "shared",
      sharedWithThreadIds: ["thread:thread-management:force-stop:other"],
    },
    teardown: ["detach"],
  },
  {
    name: "reports a teardown that has not finished in time as still releasing",
    others: [] as ReadonlyArray<string>,
    killed: false,
    releaseHangs: true,
    expected: { outcome: "releasing", sharedWithThreadIds: [] },
    teardown: ["release"],
  },
])("Force stop $name", ({ others, killed, expected, teardown, ...row }) =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:thread-management:force-stop");
    const providerSessionId = ProviderSessionId.make("provider-session:force-stop");
    const providerThreadId = ProviderThreadId.make("provider-thread:force-stop");
    const runId = RunId.make("run:thread-management:force-stop");
    const dispatched: Array<OrchestrationV2Command | { readonly type: string }> = [];
    const teardowns: Array<string> = [];
    const tornDown = yield* Deferred.make<void>();
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          isLive: () => Effect.succeed(true),
          otherWorkingThreads: () => Effect.succeed(others.map((id) => ThreadId.make(id))),
          releaseUnlessBusy: () =>
            Effect.sync(() => teardowns.push("release")).pipe(
              Effect.andThen(
                "releaseHangs" in row ? Effect.never : Effect.succeed(!("siblingBusy" in row)),
              ),
            ),
          detach: () =>
            Effect.sync(() => teardowns.push("detach")).pipe(
              Effect.andThen(Deferred.succeed(tornDown, undefined)),
              Effect.asVoid,
            ),
        }),
      ),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, deletedAt: null },
              runs: [
                {
                  id: runId,
                  ordinal: 1,
                  status: "settledRun" in row ? "completed" : "running",
                  activeAttemptId: "attempt",
                },
                // A queued follow-up neither supersedes the request nor becomes the target.
                { id: RunId.make("run:queued-follow-up"), ordinal: 2, status: "queued" },
              ],
              providerThreads: [{ id: providerThreadId, appThreadId: threadId, providerSessionId }],
              providerTurns: [
                {
                  id: "provider-turn:force-stop",
                  providerThreadId,
                  runAttemptId: "attempt",
                  status: "settledRun" in row ? "completed" : "running",
                },
              ],
            } as unknown as OrchestrationV2ThreadProjection),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command as OrchestrationV2Command);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(
        Layer.succeed(AgentScope, {
          ...AgentScope.defaultValue(),
          kill: () => Effect.succeed(killed),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    yield* Effect.gen(function* () {
      const service = yield* ThreadManagementService.ThreadManagementService;
      const stopping = yield* service.forceStopThread({ threadId, runId }).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      expect(yield* Fiber.join(stopping)).toEqual(expected);
      expect(dispatched).toMatchObject([
        {
          type: "thread.background-work.settle",
          providerThreadId,
          reason: "Force stopped by user",
        },
      ]);
      if (teardown.at(-1) === "detach") yield* Deferred.await(tornDown);
      expect(teardowns).toEqual(teardown);
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect("stopWorkflow stops an app-owned run projected as waiting while paused", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:thread-management:stop-paused-workflow");
    const subagentId = NodeId.make("node:thread-management:stop-paused-workflow");
    const runId = "run:dynamic-paused";
    let stopCalls = 0;
    registerActiveRun({
      runId,
      parentThreadId: threadId,
      subagentId,
      childThreads: new Set(),
      stop: () => {
        stopCalls += 1;
      },
      pause: () => {},
      resume: () => {},
      isPaused: () => true,
      stopAgent: () =>
        Effect.succeed({ ok: false as const, reason: "not-running" as const, detail: "" }),
      restartAgent: () =>
        Effect.succeed({ ok: false as const, reason: "not-running" as const, detail: "" }),
      stopped: Effect.void,
    });
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, deletedAt: null },
              // A paused in-place run projects its coordinator as waiting.
              subagents: [
                {
                  id: subagentId,
                  threadId,
                  origin: "app_owned",
                  status: "waiting",
                  workflow: { name: "audit", phases: [], agents: [] },
                },
              ],
              runs: [],
              providerThreads: [],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provideMerge(layerReceiptsTest),
    );
    yield* Effect.gen(function* () {
      const service = yield* ThreadManagementService.ThreadManagementService;
      yield* service.stopWorkflow({ threadId, subagentId });
      expect(stopCalls).toBe(1);
    }).pipe(
      Effect.provide(layerTest),
      Effect.ensuring(Effect.sync(() => unregisterActiveRun(runId))),
    );
  }),
);

/** 重启后的 app_owned 卡片：内存里没有活跃运行，只靠归档行收口。 */
const persistedWorkflowLayer = (input: {
  readonly threadId: ThreadId;
  readonly subagentId: NodeId;
  readonly status: "waiting" | "running";
  readonly runId?: string | undefined;
}) =>
  ThreadManagementService.layer.pipe(
    Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
    Layer.provide(
      Layer.mock(Orchestrator.OrchestratorV2)({
        getThreadRecords: () =>
          Effect.succeed({
            thread: { id: input.threadId, deletedAt: null },
            subagents: [
              {
                id: input.subagentId,
                threadId: input.threadId,
                origin: "app_owned",
                status: input.status,
                workflow: {
                  name: "audit",
                  phases: [],
                  agents: [],
                  ...(input.runId === undefined
                    ? {}
                    : { runHandles: { runId: input.runId, scriptPath: "/tmp/audit.js" } }),
                },
              },
            ],
            runs: [],
            providerThreads: [],
          } as unknown as OrchestrationV2ThreadProjection),
      }),
    ),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provideMerge(layerReceiptsTest),
  );

it.effect("stopWorkflow hands an app-owned card with no live run to the persisted stopper", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:thread-management:stop-persisted-workflow");
    const subagentId = NodeId.make("dynamic-workflow:run:persisted");
    const seen: Array<{
      readonly parentThreadId: string;
      readonly subagentId: string;
      readonly runId?: string;
    }> = [];
    const unregister = registerPersistedSubagentStopper((input) =>
      Effect.sync(() => {
        seen.push(input);
        return true;
      }),
    );
    yield* Effect.gen(function* () {
      const service = yield* ThreadManagementService.ThreadManagementService;
      yield* service.stopWorkflow({ threadId, subagentId });
      expect(seen).toHaveLength(1);
      expect(seen[0]?.parentThreadId).toBe(threadId);
      expect(seen[0]?.subagentId).toBe(subagentId);
      // 运行 id 从卡片的 runHandles 带下去，服务层才能定位归档行。
      expect(seen[0]?.runId).toBe("run:persisted");
    }).pipe(
      Effect.provide(
        persistedWorkflowLayer({ threadId, subagentId, status: "waiting", runId: "run:persisted" }),
      ),
      Effect.ensuring(Effect.sync(unregister)),
    );
  }),
);

const STOP_PERSISTED_STATUSES = ["waiting", "running"] as const;
const STOP_PERSISTED_HANDLERS = ["settles", "refuses", "unregistered"] as const;
const STOP_PERSISTED_COMBOS = STOP_PERSISTED_STATUSES.flatMap((status) =>
  STOP_PERSISTED_HANDLERS.map((handler) => ({ status, handler })),
);

it("∀ app-owned cards: the persisted fallback settles them or reports not-running", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom(...STOP_PERSISTED_COMBOS),
      fc.option(fc.stringMatching(/^[a-z0-9:-]{1,24}$/u), { nil: undefined }),
      async ({ status, handler }, runId) => {
        const threadId = ThreadId.make(`thread:stop-persisted:${status}`);
        const subagentId = NodeId.make(`dynamic-workflow:run:${status}`);
        const seen: Array<{
          readonly parentThreadId: string;
          readonly subagentId: string;
          readonly runId?: string;
        }> = [];
        const unregister =
          handler === "unregistered"
            ? () => undefined
            : registerPersistedSubagentStopper((input) =>
                Effect.sync(() => {
                  seen.push(input);
                  return handler === "settles";
                }),
              );
        try {
          // fast-check 拥有用例循环；每个样本都带着自己的 handler 与录制器。
          // oxlint-disable-next-line n9code/no-manual-effect-runtime-in-tests -- 全局注册表必须在每个样本进出，it.effect 无法围住用例生成。
          const outcome = await Effect.runPromise(
            Effect.gen(function* () {
              const service = yield* ThreadManagementService.ThreadManagementService;
              const result = yield* Effect.result(service.stopWorkflow({ threadId, subagentId }));
              return result._tag === "Success" ? "stopped" : result.failure.reason;
            }).pipe(
              Effect.provide(persistedWorkflowLayer({ threadId, subagentId, status, runId })),
            ),
          );
          expect(outcome).toBe(handler === "settles" ? "stopped" : "not-running");
          if (handler === "unregistered") {
            expect(seen).toHaveLength(0);
            return;
          }
          expect(seen).toHaveLength(1);
          expect(seen[0]?.parentThreadId).toBe(threadId);
          expect(seen[0]?.subagentId).toBe(subagentId);
          expect(seen[0]?.runId).toBe(runId);
        } finally {
          unregister();
        }
      },
    ),
    { numRuns: STOP_PERSISTED_COMBOS.length * 4 },
  );
});

it.effect("Force stop refuses once a newer run has started, before killing anything", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:thread-management:force-stop-superseded");
    let killed = false;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, deletedAt: null },
              runs: [
                { id: RunId.make("run:stopped"), ordinal: 1, status: "running" },
                { id: RunId.make("run:newer"), ordinal: 2, status: "running" },
              ],
              providerThreads: [],
              providerTurns: [],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(
        Layer.succeed(AgentScope, {
          ...AgentScope.defaultValue(),
          kill: () => Effect.sync(() => (killed = true)),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const error = yield* Effect.gen(function* () {
      const service = yield* ThreadManagementService.ThreadManagementService;
      return yield* Effect.flip(
        service.forceStopThread({ threadId, runId: RunId.make("run:stopped") }),
      );
    }).pipe(Effect.provide(layerTest));
    expect(error.reason).toBe("superseded");
    expect(killed).toBe(false);
  }),
);

it.effect.each([
  {
    name: "stops a provider that declares native workflow stop",
    capability: true,
    stops: true,
  },
  {
    name: "refuses a provider that does not declare it",
    capability: false,
    stops: false,
  },
  {
    name: "refuses a declaring provider with no stopTask",
    capability: true,
    stops: false,
    missingStopTask: true,
  },
])("stopWorkflow $name", ({ capability, stops: shouldStop, ...row }) =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:thread-management:stop-workflow");
    const subagentId = NodeId.make("node:thread-management:stop-workflow");
    const providerSessionId = ProviderSessionId.make("provider-session:stop-workflow");
    const providerThreadId = ProviderThreadId.make("provider-thread:stop-workflow");
    const driver = ProviderDriverKind.make("claudeAgent");
    const providerInstanceId = ProviderInstanceId.make("fixture");
    const stops: Array<string> = [];
    const runtime = {
      providerSession: {
        capabilities: { subagents: { canStopProviderNativeWorkflows: capability } },
      },
      ...("missingStopTask" in row
        ? {}
        : {
            stopTask: ({ taskId }: { readonly taskId: string }) =>
              Effect.sync(() => {
                stops.push(taskId);
              }),
          }),
    };
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          get: () => Effect.succeedSome(runtime as never),
        }),
      ),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, deletedAt: null },
              subagents: [
                {
                  id: subagentId,
                  threadId,
                  runId: null,
                  origin: "provider_native",
                  driver,
                  providerInstanceId,
                  providerThreadId,
                  status: "running",
                  workflow: { name: "fixture", phases: [], agents: [] },
                  nativeTaskRef: { driver, nativeId: "native-task", strength: "strong" },
                },
              ],
              runs: [],
              providerThreads: [
                {
                  id: providerThreadId,
                  appThreadId: threadId,
                  providerInstanceId,
                  driver,
                  providerSessionId,
                },
              ],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provideMerge(layerReceiptsTest),
    );

    yield* Effect.gen(function* () {
      const service = yield* ThreadManagementService.ThreadManagementService;
      const exit = yield* Effect.exit(service.stopWorkflow({ threadId, subagentId }));
      if (shouldStop) {
        expect(exit._tag).toBe("Success");
        expect(stops).toEqual(["native-task"]);
      } else {
        expect(exit._tag).toBe("Failure");
        expect(String(exit)).toContain("This provider cannot stop a workflow.");
        expect(stops).toEqual([]);
      }
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect(
  "getThreadContext reports boundary, breakdown, latest compaction/handoff and omitted pointers",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:thread-management:context");
      const projectId = ProjectId.make("project:thread-management:context");
      const earlier = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
      const later = DateTime.makeUnsafe("2026-01-02T00:00:00.000Z");
      const records = {
        thread: {
          id: threadId,
          projectId,
          deletedAt: null,
          updatedAt: later,
        },
        runs: [
          {
            id: RunId.make("run:1"),
            ordinal: 1,
            status: "completed",
            freshContext: false,
            startedAt: earlier,
            providerThreadId: ProviderThreadId.make("pt:1"),
          },
          {
            id: RunId.make("run:2"),
            ordinal: 2,
            status: "completed",
            freshContext: true,
            startedAt: earlier,
            providerThreadId: ProviderThreadId.make("pt:2"),
          },
          {
            id: RunId.make("run:3"),
            ordinal: 3,
            status: "running",
            startedAt: later,
            providerThreadId: ProviderThreadId.make("pt:2"),
          },
        ],
        messages: [
          { id: MessageId.make("m:1"), text: "hello" },
          { id: MessageId.make("m:2"), text: "世界" },
        ],
        turnItems: [
          {
            id: "item:compaction:1",
            type: "compaction",
            status: "completed",
            driver: ProviderDriverKind.make("codex"),
            summary: "old summary",
            beforeTokenCount: 100,
            afterTokenCount: 20,
            updatedAt: earlier,
          },
          {
            id: "item:compaction:2",
            type: "compaction",
            status: "completed",
            driver: ProviderDriverKind.make("codex"),
            summary: "new summary",
            beforeTokenCount: 200,
            afterTokenCount: 30,
            updatedAt: later,
          },
          { id: "item:user:1", type: "user_message", status: "completed", updatedAt: later },
        ],
        contextHandoffs: [
          {
            id: ContextHandoffId.make("handoff:1"),
            strategy: "full_thread_summary",
            status: "ready",
            targetRunId: RunId.make("run:3"),
            fromProviderThreadIds: [ProviderThreadId.make("pt:1")],
            toProviderThreadId: ProviderThreadId.make("pt:2"),
            coveredRunOrdinals: { from: 1, to: 2 },
            summaryMessageId: MessageId.make("m:summary"),
            summaryText: "handoff body",
            history: {
              messages: [{ itemId: "item:1" }, { itemId: "item:2" }],
              coverage: "c",
              omittedItems: 2,
              omittedItemIds: ["item:omitted:1"],
            },
            delivery: {
              nativeThreadId: "native",
              status: "pending",
              itemIds: [],
              omittedItemIds: ["item:omitted:2"],
            },
            updatedAt: later,
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const layerTest = ThreadManagementService.layer.pipe(
        Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadRecords: () => Effect.succeed(records),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerReceiptsTest),
      );
      const context = yield* Effect.gen(function* () {
        const service = yield* ThreadManagementService.ThreadManagementService;
        expect(service.getThreadContext).toBeDefined();
        return yield* service.getThreadContext!({ threadId });
      }).pipe(Effect.provide(layerTest));
      expect(context.boundary).toEqual({
        runOrdinal: 2,
        runId: RunId.make("run:2"),
        providerThreadId: ProviderThreadId.make("pt:2"),
        reason: "fresh_context",
      });
      expect(context.breakdown).toEqual({
        runs: 3,
        activeRuns: 1,
        messages: 2,
        turnItems: 3,
        contextHandoffs: 1,
        pendingHandoffs: 1,
        compactions: 2,
        messageBytes: 11,
        handoffSummaryBytes: 12,
        compactionSummaryBytes: 22,
      });
      expect(context.latestCompaction).toMatchObject({
        turnItemId: "item:compaction:2",
        summary: "new summary",
        summaryBytes: 11,
        beforeTokenCount: 200,
        afterTokenCount: 30,
      });
      expect(context.latestHandoff).toMatchObject({
        id: ContextHandoffId.make("handoff:1"),
        summaryText: "handoff body",
        summaryBytes: 12,
        historyMessageCount: 2,
        omittedItems: 2,
        omittedItemIds: ["item:omitted:1", "item:omitted:2"],
        deliveryStatus: "pending",
      });
      expect(context.omittedPointers).toEqual(
        expect.arrayContaining([
          { kind: "turn_item", id: "item:compaction:2", source: "compaction" },
          { kind: "message", id: MessageId.make("m:summary"), source: "handoff_summary" },
          {
            kind: "context_handoff",
            id: ContextHandoffId.make("handoff:1"),
            source: "handoff_history",
          },
          { kind: "turn_item", id: "item:omitted:1", source: "handoff_history" },
          { kind: "turn_item", id: "item:omitted:2", source: "handoff_delivery" },
        ]),
      );
    }),
);

it.effect(
  "controlThreadContext dispatches /compact and fresh /clear through the send pipeline",
  () =>
    Effect.gen(function* () {
      for (const scenario of [
        {
          action: "compact" as const,
          instruction: "focus on parser",
          expectedText: "/compact focus on parser",
          freshContext: false,
        },
        {
          action: "clear" as const,
          instruction: undefined,
          expectedText: "/clear",
          freshContext: true,
        },
        {
          action: "clear" as const,
          instruction: "start over",
          expectedText: "start over",
          freshContext: true,
        },
        {
          action: "compact" as const,
          instruction: "   ",
          expectedText: "/compact",
          freshContext: false,
        },
        {
          action: "clear" as const,
          instruction: "   ",
          expectedText: "/clear",
          freshContext: true,
        },
        {
          action: "compact" as const,
          instruction: "  focus on parser  ",
          expectedText: "/compact focus on parser",
          freshContext: false,
        },
      ]) {
        const threadId = ThreadId.make(
          `thread:thread-management:control:${scenario.action}:${scenario.expectedText}`,
        );
        const projectId = ProjectId.make("project:thread-management:control");
        const commandId = CommandId.make(`command:thread-management:control:${scenario.action}`);
        const messageId = MessageId.make(`${commandId}:message`);
        const runId = RunId.make("run:thread-management:control");
        const dispatched: Array<Record<string, unknown>> = [];
        let afterDispatch = false;
        const now = yield* DateTime.now;
        const thread = {
          id: threadId,
          projectId,
          deletedAt: null,
          archivedAt: null,
          worktreePath: null,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
          providerInstanceId: ProviderInstanceId.make("codex"),
          updatedAt: now,
        };
        const layerTest = ThreadManagementService.layer.pipe(
          Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              getThreadRecords: (_id, fields, filter) =>
                Effect.sync(() => {
                  if (
                    (fields as ReadonlyArray<string>).includes("messages") ||
                    filter?.messageIds !== undefined
                  ) {
                    return {
                      thread,
                      runs: [{ id: runId, status: "starting", activeAttemptId: "a:1" }],
                      messages: [
                        {
                          id: messageId,
                          runId,
                          role: "user",
                          text: scenario.expectedText,
                        },
                      ],
                      turnItems: [
                        {
                          id: "turn-item:control",
                          type: "user_message",
                          messageId,
                          runId,
                          inputIntent: "turn_start",
                          status: "completed",
                          startedAt: now,
                          completedAt: now,
                        },
                      ],
                    } as unknown as OrchestrationV2ThreadProjection;
                  }
                  return {
                    thread,
                    runs: [],
                    providerTurns: [],
                  } as unknown as OrchestrationV2ThreadProjection;
                }),
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatched.push(command as unknown as Record<string, unknown>);
                  afterDispatch = true;
                  return { sequence: 7, storedEvents: [] } as never;
                }),
            }),
          ),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(layerReceiptsTest),
        );
        const result = yield* Effect.gen(function* () {
          const service = yield* ThreadManagementService.ThreadManagementService;
          expect(service.controlThreadContext).toBeDefined();
          return yield* service.controlThreadContext!({
            threadId,
            commandId,
            action: scenario.action,
            ...(scenario.instruction === undefined ? {} : { instruction: scenario.instruction }),
          });
        }).pipe(Effect.provide(layerTest));
        expect(afterDispatch).toBe(true);
        expect(dispatched).toHaveLength(1);
        expect(dispatched[0]).toMatchObject({
          type: "message.dispatch",
          threadId,
          commandId,
          messageId,
          text: scenario.expectedText,
          createdBy: "user",
          creationSource: "web",
          attachments: [],
        });
        expect(
          dispatched[0]?.type === "message.dispatch" ? dispatched[0].freshContext === true : null,
        ).toBe(scenario.freshContext);
        expect(result).toEqual({
          sequence: 7,
          action: scenario.action,
          messageId,
          runId,
          delivery: "started",
          commandText: scenario.expectedText,
        });
      }
    }),
);

it.effect("Force stop reuses a deterministic commandId and honors explicit commandIds", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:thread-management:deterministic");
    const runId = RunId.make("run:deterministic");
    const providerSessionId = ProviderSessionId.make("provider-session:deterministic");
    const providerThreadId = ProviderThreadId.make("provider-thread:deterministic");
    const providerTurnId = ProviderTurnId.make("provider-turn:deterministic");
    const dispatched: Array<OrchestrationV2Command> = [];
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          isLive: () => Effect.succeed(false),
        }),
      ),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, deletedAt: null },
              runs: [
                {
                  id: runId,
                  ordinal: 1,
                  status: "running",
                  activeAttemptId: "attempt",
                  providerThreadId,
                },
              ],
              providerThreads: [{ id: providerThreadId, appThreadId: threadId, providerSessionId }],
              providerTurns: [
                {
                  id: providerTurnId,
                  providerThreadId,
                  runAttemptId: "attempt",
                  status: "running",
                },
              ],
            } as unknown as OrchestrationV2ThreadProjection),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command as OrchestrationV2Command);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(
        Layer.succeed(AgentScope, {
          ...AgentScope.defaultValue(),
          kill: () => Effect.succeed(false),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    yield* Effect.gen(function* () {
      const service = yield* ThreadManagementService.ThreadManagementService;
      yield* service.forceStopThread({ threadId, runId });
      yield* service.forceStopThread({ threadId, runId });
      expect(dispatched[0]?.commandId).toBe(
        `server:force-stop:${runId}:${providerTurnId}:${providerSessionId}`,
      );
      expect(dispatched[1]?.commandId).toBe(dispatched[0]?.commandId);
      yield* service.forceStopThread({
        threadId,
        runId,
        commandId: CommandId.make("explicit:force-stop"),
      });
      expect(dispatched.at(-1)?.commandId).toBe("explicit:force-stop");
      const wrongTurn = yield* Effect.flip(
        service.forceStopThread({
          threadId,
          runId,
          providerTurnId: ProviderTurnId.make("provider-turn:wrong"),
        }),
      );
      expect(wrongTurn.reason).toBe("superseded");
      const wrongSession = yield* Effect.flip(
        service.forceStopThread({
          threadId,
          runId,
          providerTurnId,
          providerSessionId: ProviderSessionId.make("provider-session:wrong"),
        }),
      );
      expect(wrongSession.reason).toBe("superseded");
    }).pipe(Effect.provide(layerTest));
  }),
);
