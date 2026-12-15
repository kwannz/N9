// 职责：验证调度模式上限与 runtimeMode ceiling，覆盖缺失模式失败关闭、MCP 收窄与活跃 steer。
// 边界：使用内存 SQLite 与回放测试层，不启动真实 provider 进程或 worker。
// 不变量：拒绝不落事件、不写 receipt、不产生 provider-turn.steer；降级或新回合后同一命令可重试。
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeMode,
  ThreadId,
  isRuntimeModeAbove,
  type OrchestrationV2DomainEvent,
} from "@n9tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as fc from "fast-check";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import {
  DispatchModeLimit,
  runtimeModeCeilingRefusal,
  runtimeModeCeilingRefusalForSteer,
} from "./DispatchModeLimit.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@n9tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5" } as const;
const seededAt = DateTime.makeUnsafe("2026-11-11T20:00:00.000Z");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: (input) =>
    Effect.succeed({
      instanceId,
      driver: ProviderDriverKind.make("codex"),
      providerSessionId: input.providerSessionId,
      providerSession: {
        id: input.providerSessionId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: instanceId,
        status: "ready",
        cwd: input.runtimePolicy.cwd,
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: seededAt,
        updatedAt: seededAt,
        lastError: null,
      },
      events: Stream.never,
    } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "dispatch-mode-limit" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const supervised = { runtimeMode: "approval-required", interactionMode: "default" } as const;

const createThread = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:dispatch-mode-limit"),
      title: "Before",
      modelSelection,
      ...supervised,
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  });

it.layer(layerTest)("DispatchModeLimit", (it) => {
  it.effect("refuses a limited command on a thread its user raised, and records nothing", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:limit-raised");
      yield* createThread(threadId);
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("raise"),
        threadId,
        runtimeMode: "full-access",
      });
      const rename = {
        type: "thread.metadata.update",
        commandId: CommandId.make("rename"),
        threadId,
        title: "After",
      } as const;
      const refused = yield* orchestrator
        .dispatch(rename)
        .pipe(Effect.provideService(DispatchModeLimit, supervised), Effect.flip);
      assert.equal(refused._tag, "OrchestratorThreadAboveModeLimitError");
      assert.equal((yield* projections.getThreadShell(threadId))?.title, "Before");

      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("lower"),
        threadId,
        runtimeMode: "approval-required",
      });
      yield* orchestrator
        .dispatch(rename)
        .pipe(Effect.provideService(DispatchModeLimit, supervised));
      assert.equal((yield* projections.getThreadShell(threadId))?.title, "After");
    }),
  );

  it.effect("refuses to fork a source thread its user raised", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sourceThreadId = ThreadId.make("thread:limit-fork-source");
      const targetThreadId = ThreadId.make("thread:limit-fork-target");
      yield* createThread(sourceThreadId);
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("raise-source"),
        threadId: sourceThreadId,
        runtimeMode: "full-access",
      });
      const fork = {
        type: "thread.fork",
        commandId: CommandId.make("fork"),
        sourceThreadId,
        targetThreadId,
        sourcePoint: { type: "latest_stable" },
        createdBy: "agent",
        creationSource: "mcp",
      } as const;
      const refused = yield* orchestrator
        .dispatch(fork)
        .pipe(Effect.provideService(DispatchModeLimit, supervised), Effect.flip);
      assert.ok(refused._tag === "OrchestratorThreadAboveModeLimitError");
      assert.equal(refused.threadId, sourceThreadId);
      assert.isNull(yield* projections.getThreadShell(targetThreadId));

      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("lower-source"),
        threadId: sourceThreadId,
        runtimeMode: "approval-required",
      });
      const retried = yield* orchestrator
        .dispatch(fork)
        .pipe(Effect.provideService(DispatchModeLimit, supervised), Effect.flip);
      assert.equal(retried._tag, "OrchestratorDispatchError");
    }),
  );
});

it.layer(layerTest)("runtime mode ceiling policy", (it) => {
  it.effect(
    "property: runtimeModeCeilingRefusal matches planned modes and fails closed on unknown threads",
    () =>
      Effect.sync(() => {
        const threadIds = ["thread:t1", "thread:t2"] as const;
        const eventArb = fc
          .tuple(
            fc.constantFrom(
              "thread.created",
              "thread.runtime-mode-updated",
              "run.created",
              "run-attempt.created" as const,
            ),
            fc.constantFrom(...threadIds),
            fc.constantFrom(...allRuntimeModes),
          )
          .map(([type, threadId, runtimeMode]) =>
            ceilingEvent(type, ThreadId.make(threadId), runtimeMode),
          );
        const committedArb = fc.array(
          fc.tuple(fc.constantFrom(...threadIds), fc.constantFrom(...allRuntimeModes)),
          { maxLength: 4 },
        );
        fc.assert(
          fc.property(
            fc.constantFrom(...allRuntimeModes),
            fc.array(eventArb, { maxLength: 25 }),
            committedArb,
            (maxRuntimeMode, events, committed) => {
              const runtimeModes = new Map<ThreadId, RuntimeMode>();
              for (const [threadId, runtimeMode] of committed) {
                runtimeModes.set(ThreadId.make(threadId), runtimeMode);
              }
              const refusal = runtimeModeCeilingRefusal(maxRuntimeMode, events, runtimeModes);
              const planned = new Map(runtimeModes);
              let expected: ReturnType<typeof runtimeModeCeilingRefusal>;
              for (const event of events) {
                if (
                  event.type === "thread.created" ||
                  event.type === "thread.runtime-mode-updated"
                ) {
                  const runtimeMode = (event.payload as { readonly runtimeMode: RuntimeMode })
                    .runtimeMode;
                  planned.set(event.threadId, runtimeMode);
                  if (isRuntimeModeAbove(runtimeMode, maxRuntimeMode)) {
                    expected = { threadId: event.threadId, runtimeMode, refused: "mode" };
                    break;
                  }
                } else if (event.type === "run.created" || event.type === "run-attempt.created") {
                  const runtimeMode = planned.get(event.threadId) ?? "full-access";
                  if (isRuntimeModeAbove(runtimeMode, maxRuntimeMode)) {
                    expected = { threadId: event.threadId, runtimeMode, refused: "turn" };
                    break;
                  }
                }
              }
              assert.deepEqual(refusal, expected);
            },
          ),
          { numRuns: 300 },
        );
      }),
  );

  it.effect(
    "property: a run on an unknown thread mode is refused unless the ceiling permits full access",
    () =>
      Effect.sync(() => {
        const stricter = allRuntimeModes.filter((mode) => mode !== "full-access");
        fc.assert(
          fc.property(
            fc.constantFrom(...stricter),
            fc.constantFrom("run.created", "run-attempt.created" as const),
            (maxRuntimeMode, type) => {
              const threadId = ThreadId.make("thread:unknown");
              assert.deepEqual(
                runtimeModeCeilingRefusal(
                  maxRuntimeMode,
                  [ceilingEvent(type, threadId, "approval-required")],
                  new Map(),
                ),
                { threadId, runtimeMode: "full-access", refused: "turn" },
              );
            },
          ),
        );
        assert.isUndefined(
          runtimeModeCeilingRefusal(
            "full-access",
            [ceilingEvent("run.created", ThreadId.make("thread:unknown"), "approval-required")],
            new Map(),
          ),
        );
      }),
  );

  it.effect(
    "property: active steering requires both thread and started turn modes under the ceiling",
    () =>
      Effect.sync(() => {
        const threadId = ThreadId.make("thread:steer-property");
        fc.assert(
          fc.property(
            fc.constantFrom(...allRuntimeModes),
            fc.option(fc.constantFrom(...allRuntimeModes), { nil: undefined }),
            fc.option(fc.constantFrom(...allRuntimeModes), { nil: undefined }),
            (ceiling, threadMode, turnMode) => {
              const expectedMode = [threadMode ?? "full-access", turnMode ?? "full-access"].find(
                (mode) => isRuntimeModeAbove(mode, ceiling),
              );
              assert.deepEqual(
                runtimeModeCeilingRefusalForSteer(ceiling, threadId, threadMode, turnMode),
                expectedMode === undefined
                  ? undefined
                  : { threadId, runtimeMode: expectedMode, refused: "turn" },
              );
            },
          ),
        );
      }),
  );
});

const layerPolicyDatabase = SqlitePersistence.layerMemory;
const layerWithCeiling = Layer.mergeAll(
  layerPolicyDatabase,
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(layerPolicyDatabase),
  ),
  EffectOutbox.layer.pipe(Layer.provide(layerPolicyDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "runtime-mode-ceiling" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerPolicyDatabase,
      runEffectWorker: false,
      managedPolicy: {
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { maxRuntimeMode: "auto-accept-edits" },
      },
    },
  ),
);

const sendMessage = (threadId: ThreadId, id: string) => ({
  type: "message.dispatch" as const,
  commandId: CommandId.make(`send:${id}`),
  threadId,
  messageId: MessageId.make(`message:${id}`),
  text: id,
  attachments: [],
  dispatchMode: { type: "start_immediately" as const },
  createdBy: "user" as const,
  creationSource: "web" as const,
});

const steerMessage = (threadId: ThreadId, runId: RunId, id: string) => ({
  type: "message.dispatch" as const,
  commandId: CommandId.make(id),
  threadId,
  messageId: MessageId.make(id),
  text: id,
  attachments: [],
  dispatchMode: { type: "steer_active" as const, targetRunId: runId },
  createdBy: "user" as const,
  creationSource: "web" as const,
});

const allRuntimeModes = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
] as const satisfies ReadonlyArray<RuntimeMode>;

const ceilingEvent = (
  type: "thread.created" | "thread.runtime-mode-updated" | "run.created" | "run-attempt.created",
  threadId: ThreadId,
  runtimeMode: RuntimeMode,
): OrchestrationV2DomainEvent =>
  ({
    id: EventId.make(`property:${type}:${threadId}`),
    type,
    threadId,
    occurredAt: seededAt,
    payload: type === "run.created" || type === "run-attempt.created" ? {} : { runtimeMode },
  }) as unknown as OrchestrationV2DomainEvent;

const seedRunningTurn = Effect.fn("seedRunningTurn")(function* (
  scope: string,
  options?: {
    readonly threadRuntimeMode?: RuntimeMode;
    readonly startedModes?: {
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: "default";
    };
  },
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const sink = yield* EventSink.EventSinkV2;
  const threadId = ThreadId.make(`thread:${scope}`);
  const sessionId = ProviderSessionId.make(`session:${scope}`);
  const providerThreadId = ProviderThreadId.make(`provider-thread:${scope}`);
  const runId = RunId.make(`run:${scope}`);
  const attemptId = RunAttemptId.make(`attempt:${scope}:1`);
  const rootId = NodeId.make(`node:${scope}`);
  const turnId = ProviderTurnId.make(`provider-turn:${scope}`);
  yield* createThread(threadId);
  const now = yield* DateTime.now;
  if (options?.threadRuntimeMode !== undefined) {
    const { thread } = yield* orchestrator.getThreadRecords(threadId, []);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`event:thread-mode:${scope}`),
          type: "thread.runtime-mode-updated",
          threadId,
          occurredAt: now,
          payload: { ...thread, runtimeMode: options.threadRuntimeMode },
        },
      ],
    });
  }
  yield* providerSessions.open({
    threadId,
    providerSessionId: sessionId,
    modelSelection,
    runtimePolicy: {
      cwd: process.cwd(),
      runtimeMode: "full-access",
      interactionMode: "default",
    },
  });
  yield* projections.apply({
    id: EventId.make(`${scope}:session`),
    type: "provider-session.attached",
    threadId,
    occurredAt: now,
    payload: {
      id: sessionId,
      driver: adapter.driver,
      providerInstanceId: instanceId,
      status: "ready",
      cwd: "/repo",
      model: modelSelection.model,
      capabilities: CodexProviderCapabilitiesV2,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`${scope}:provider-thread`),
    type: "provider-thread.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: providerThreadId,
      driver: adapter.driver,
      providerInstanceId: instanceId,
      providerSessionId: sessionId,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: { driver: adapter.driver, nativeId: `native:${scope}`, strength: "strong" },
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    },
  });
  yield* projections.apply({
    id: EventId.make(`${scope}:run`),
    type: "run.created",
    threadId,
    occurredAt: now,
    payload: {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId: instanceId,
      modelSelection,
      providerThreadId,
      userMessageId: MessageId.make(`message:${scope}`),
      rootNodeId: rootId,
      activeAttemptId: attemptId,
      status: "running",
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`${scope}:node`),
    type: "node.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: rootId,
      threadId,
      runId,
      parentNodeId: null,
      rootNodeId: rootId,
      kind: "root_turn",
      status: "running",
      countsForRun: true,
      providerThreadId,
      providerTurnId: turnId,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`${scope}:attempt-1`),
    type: "run-attempt.created",
    threadId,
    occurredAt: now,
    payload: {
      id: attemptId,
      runId,
      attemptOrdinal: 1,
      rootNodeId: rootId,
      providerInstanceId: instanceId,
      providerThreadId,
      providerTurnId: turnId,
      reason: "initial",
      status: "running",
      startedAt: now,
      completedAt: null,
      ...(options?.startedModes === undefined ? {} : { startedModes: options.startedModes }),
    },
  });
  yield* projections.apply({
    id: EventId.make(`${scope}:turn`),
    type: "provider-turn.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: turnId,
      providerThreadId,
      nodeId: rootId,
      runAttemptId: attemptId,
      nativeTurnRef: { driver: adapter.driver, nativeId: `turn:${scope}`, strength: "strong" },
      ordinal: 1,
      status: "running",
      startedAt: now,
      completedAt: null,
    },
  });
  return { threadId, runId };
});

/** A thread that ran in full access before the policy arrived, as an import or an older build leaves it. */
const raiseBehindPolicy = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    yield* createThread(threadId);
    const { thread } = yield* orchestrator.getThreadRecords(threadId, []);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`event:raise-behind-policy:${threadId}`),
          type: "thread.runtime-mode-updated",
          threadId,
          occurredAt: yield* DateTime.now,
          payload: { ...thread, runtimeMode: "full-access" },
        },
      ],
    });
  });

it.layer(layerWithCeiling)("runtime mode ceiling", (it) => {
  it.effect("refuses the user's own thread and mode changes above the ceiling", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:ceiling-user");
      const create = {
        type: "thread.create",
        commandId: CommandId.make("create:ceiling-user:full"),
        threadId,
        projectId: ProjectId.make("project:dispatch-mode-limit"),
        title: "Full",
        modelSelection: { instanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      } as const;
      const refusedCreate = yield* orchestrator.dispatch(create).pipe(Effect.flip);
      assert.ok(refusedCreate._tag === "OrchestratorRuntimeModeAboveCeilingError");
      assert.equal(refusedCreate.refused, "mode");
      assert.equal(refusedCreate.message, "Example Corp limits threads to Auto-accept edits.");
      assert.isNull(yield* projections.getThreadShell(threadId));

      yield* createThread(threadId);
      const raise = yield* orchestrator
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("raise:ceiling-user"),
          threadId,
          runtimeMode: "auto",
        })
        .pipe(Effect.flip);
      assert.equal(raise._tag, "OrchestratorRuntimeModeAboveCeilingError");
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("raise-to-ceiling:ceiling-user"),
        threadId,
        runtimeMode: "auto-accept-edits",
      });
      assert.equal((yield* projections.getThreadShell(threadId))?.runtimeMode, "auto-accept-edits");
    }),
  );

  it.effect("narrows an MCP caller's limit to the ceiling inside the lock", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:ceiling-mcp");
      yield* createThread(threadId);
      const fullAccessCaller = { runtimeMode: "full-access", interactionMode: "default" } as const;
      const raise = yield* orchestrator
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("raise:ceiling-mcp"),
          threadId,
          runtimeMode: "full-access",
        })
        .pipe(Effect.provideService(DispatchModeLimit, fullAccessCaller), Effect.flip);
      assert.equal(raise._tag, "OrchestratorRuntimeModeAboveCeilingError");

      const raisedThreadId = ThreadId.make("thread:ceiling-mcp-raised");
      yield* raiseBehindPolicy(raisedThreadId);
      const rename = yield* orchestrator
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("rename:ceiling-mcp"),
          threadId: raisedThreadId,
          title: "After",
        })
        .pipe(Effect.provideService(DispatchModeLimit, fullAccessCaller), Effect.flip);
      assert.equal(rename._tag, "OrchestratorThreadAboveModeLimitError");
      assert.equal((yield* projections.getThreadShell(raisedThreadId))?.title, "Before");
    }),
  );

  it.effect("refuses turns on a thread above the ceiling until its mode is lowered", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:ceiling-raised");
      yield* raiseBehindPolicy(threadId);

      const refused = yield* orchestrator
        .dispatch(sendMessage(threadId, "first"))
        .pipe(Effect.flip);
      assert.ok(refused._tag === "OrchestratorRuntimeModeAboveCeilingError");
      assert.equal(refused.refused, "turn");
      assert.equal(
        refused.message,
        "Example Corp limits threads to Auto-accept edits. Switch this thread's mode to continue.",
      );
      assert.lengthOf((yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs, 0);

      // The user's own housekeeping and the way back down stay open.
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("rename:ceiling-raised"),
        threadId,
        title: "After",
      });
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("lower:ceiling-raised"),
        threadId,
        runtimeMode: "approval-required",
      });
      // Refusals record no receipt, so the same command goes through once the mode is lowered.
      yield* orchestrator.dispatch(sendMessage(threadId, "first"));
      assert.lengthOf((yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs, 1);
      assert.equal((yield* projections.getThreadShell(threadId))?.title, "After");
    }),
  );

  it.effect(
    "refuses active steer above the ceiling for thread mode and turn started modes, then allows a bounded new turn",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;

        const raised = yield* seedRunningTurn("ceiling-steer-thread", {
          threadRuntimeMode: "full-access",
          startedModes: { runtimeMode: "approval-required", interactionMode: "default" },
        });
        const refusedThreadId = CommandId.make("steer:refused-thread");
        const beforeSequence = yield* orchestrator.getThreadEventSequence(raised.threadId);
        const beforeMessages = (yield* orchestrator.getThreadRecords(raised.threadId, ["messages"]))
          .messages.length;
        const refused = yield* orchestrator
          .dispatch(steerMessage(raised.threadId, raised.runId, refusedThreadId))
          .pipe(Effect.flip);
        assert.ok(refused._tag === "OrchestratorRuntimeModeAboveCeilingError");
        assert.equal(refused.refused, "turn");
        assert.equal(refused.threadId, raised.threadId);
        assert.equal(refused.runtimeMode, "full-access");
        assert.deepEqual(yield* outbox.listByCommandId(refusedThreadId), []);
        assert.equal(yield* orchestrator.getThreadEventSequence(raised.threadId), beforeSequence);
        assert.equal(
          (yield* orchestrator.getThreadRecords(raised.threadId, ["messages"])).messages.length,
          beforeMessages,
        );

        yield* orchestrator.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("lower:ceiling-steer-thread"),
          threadId: raised.threadId,
          runtimeMode: "approval-required",
        });
        const loweredId = CommandId.make("steer:allowed-after-lower");
        yield* orchestrator.dispatch(steerMessage(raised.threadId, raised.runId, loweredId));
        const loweredEffects = yield* outbox.listByCommandId(loweredId);
        assert.lengthOf(loweredEffects, 1);
        assert.equal(loweredEffects[0]?.request.type, "provider-turn.steer");

        const highTurn = yield* seedRunningTurn("ceiling-steer-high-turn", {
          threadRuntimeMode: "approval-required",
          startedModes: { runtimeMode: "full-access", interactionMode: "default" },
        });
        const highId = CommandId.make("steer:refused-turn");
        const highRefused = yield* orchestrator
          .dispatch(steerMessage(highTurn.threadId, highTurn.runId, highId))
          .pipe(Effect.flip);
        assert.ok(highRefused._tag === "OrchestratorRuntimeModeAboveCeilingError");
        assert.equal(highRefused.refused, "turn");
        assert.equal(highRefused.runtimeMode, "full-access");
        assert.deepEqual(yield* outbox.listByCommandId(highId), []);

        const missingTurn = yield* seedRunningTurn("ceiling-steer-missing-turn", {
          threadRuntimeMode: "approval-required",
        });
        const missingId = CommandId.make("steer:refused-missing-turn");
        const missingRefused = yield* orchestrator
          .dispatch(steerMessage(missingTurn.threadId, missingTurn.runId, missingId))
          .pipe(Effect.flip);
        assert.ok(missingRefused._tag === "OrchestratorRuntimeModeAboveCeilingError");
        assert.equal(missingRefused.refused, "turn");
        assert.equal(missingRefused.runtimeMode, "full-access");
        assert.deepEqual(yield* outbox.listByCommandId(missingId), []);

        const bounded = yield* seedRunningTurn("ceiling-steer-bounded-turn", {
          threadRuntimeMode: "approval-required",
          startedModes: { runtimeMode: "auto-accept-edits", interactionMode: "default" },
        });
        const boundedId = CommandId.make("steer:allowed-bounded-turn");
        yield* orchestrator.dispatch(steerMessage(bounded.threadId, bounded.runId, boundedId));
        const boundedEffects = yield* outbox.listByCommandId(boundedId);
        assert.lengthOf(boundedEffects, 1);
        assert.equal(boundedEffects[0]?.request.type, "provider-turn.steer");
      }),
  );
});
