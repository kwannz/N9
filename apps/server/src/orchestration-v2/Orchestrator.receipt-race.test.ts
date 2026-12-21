import { vi } from "vite-plus/test";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type OrchestrationV2ServerCommand,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@n9tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
// Holds model-selection planning until both racing commands have read no receipt.
let capabilityGate: Effect.Effect<void> | undefined;
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () =>
    (capabilityGate ?? Effect.void).pipe(Effect.as(CodexProviderCapabilitiesV2)),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for metadata controls"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "receipt-race" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

it.effect("a command id reused concurrently for two threads succeeds for only one", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadIds = [ThreadId.make("thread:race-a"), ThreadId.make("thread:race-b")];
    for (const threadId of threadIds) {
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${threadId}`),
        threadId,
        projectId: ProjectId.make("project:receipt-race"),
        title: threadId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
    }

    const arrived = yield* Ref.make(0);
    const bothArrived = yield* Deferred.make<void>();
    capabilityGate = Effect.gen(function* () {
      if ((yield* Ref.updateAndGet(arrived, (count) => count + 1)) === 2) {
        yield* Deferred.succeed(bothArrived, undefined);
      }
      yield* Deferred.await(bothArrived);
    });
    const setModel = (threadId: ThreadId) =>
      orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("command:shared"),
        threadId,
        modelSelection: { ...modelSelection, model: "gpt-6" },
      });
    const exits = yield* Effect.forEach(threadIds, (threadId) => Effect.exit(setModel(threadId)), {
      concurrency: "unbounded",
    }).pipe(Effect.ensuring(Effect.sync(() => (capabilityGate = undefined))));

    const winner = exits.findIndex(Exit.isSuccess);
    const loser = exits.findIndex(Exit.isFailure);
    assert.isAtLeast(winner, 0);
    assert.isAtLeast(loser, 0);
    const winnerExit = exits[winner]!;
    const loserExit = exits[loser]!;
    assert.isTrue(Exit.isSuccess(winnerExit) && Exit.isFailure(loserExit));
    if (Exit.isFailure(loserExit)) {
      const error = Cause.findErrorOption(loserExit.cause);
      assert.isTrue(error._tag === "Some");
      if (error._tag === "Some") {
        assert.equal(error.value._tag, "OrchestratorCommandIdConflictError");
        if (error.value._tag === "OrchestratorCommandIdConflictError") {
          assert.equal(error.value.receiptThreadId, threadIds[winner]);
          assert.equal(error.value.commandThreadId, threadIds[loser]);
        }
      }
    }

    const models = yield* Effect.forEach(threadIds, (threadId) =>
      projections.getThreadShell(threadId).pipe(Effect.map((shell) => shell?.modelSelection.model)),
    );
    assert.equal(models[winner], "gpt-6");
    assert.equal(models[loser], "gpt-5.1-codex");

    const noOpArrived = yield* Ref.make(0);
    const bothNoOpsArrived = yield* Deferred.make<void>();
    const getThreadRecords = projections.getThreadRecords;
    using _records = vi.spyOn(projections, "getThreadRecords").mockImplementation((...args) =>
      Effect.gen(function* () {
        if ((yield* Ref.updateAndGet(noOpArrived, (count) => count + 1)) === 2) {
          yield* Deferred.succeed(bothNoOpsArrived, undefined);
        }
        yield* Deferred.await(bothNoOpsArrived);
        return yield* getThreadRecords(...args);
      }),
    );
    const closeShare = (threadId: ThreadId) =>
      orchestrator.dispatch({
        type: "thread.guest-share.close",
        commandId: CommandId.make("command:shared-noop"),
        threadId,
      });
    const noOpExits = yield* Effect.forEach(
      threadIds,
      (threadId) => Effect.exit(closeShare(threadId)),
      {
        concurrency: "unbounded",
      },
    );
    const noOpWinner = noOpExits.findIndex(Exit.isSuccess);
    const noOpLoser = noOpExits.findIndex(Exit.isFailure);
    assert.isAtLeast(noOpWinner, 0);
    assert.isAtLeast(noOpLoser, 0);
    const noOpFailure = noOpExits[noOpLoser]!;
    if (Exit.isFailure(noOpFailure)) {
      const error = Cause.findErrorOption(noOpFailure.cause);
      assert.isTrue(error._tag === "Some");
      if (error._tag === "Some") {
        assert.equal(error.value._tag, "OrchestratorCommandIdConflictError");
      }
    }
    const noOpReplay = yield* closeShare(threadIds[noOpWinner]!);
    const noOpSuccess = noOpExits[noOpWinner]!;
    if (Exit.isSuccess(noOpSuccess)) {
      assert.equal(noOpReplay.sequence, noOpSuccess.value.sequence);
      assert.deepEqual(noOpReplay.storedEvents, []);
    }

    // The winner's own thread still replays its receipt.
    const replay = yield* setModel(threadIds[winner]!);
    if (Exit.isSuccess(winnerExit)) {
      assert.equal(replay.sequence, winnerExit.value.sequence);
      assert.isAbove(replay.storedEvents.length, 0);
      assert.deepEqual(
        replay.storedEvents.map((stored) => stored.sequence),
        winnerExit.value.storedEvents.map((stored) => stored.sequence),
      );
    }
  }).pipe(Effect.provide(layerTest)),
);

const sqlReasons = {
  lock: SqlError.LockTimeoutError,
  connection: SqlError.ConnectionError,
  deadlock: SqlError.DeadlockError,
  constraint: SqlError.ConstraintError,
  unknown: SqlError.UnknownError,
};
const sqlErrorOf = (kind: keyof typeof sqlReasons) =>
  new SqlError.SqlError({ reason: new sqlReasons[kind]({ cause: new Error("injected") }) });

const createCommand = (threadId: ThreadId, commandId: string) =>
  ({
    type: "thread.create",
    commandId: CommandId.make(commandId),
    threadId,
    projectId: ProjectId.make("project:transient"),
    title: threadId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  }) as const;

const retriedCommands = {
  "thread.create": (threadId, commandId) => createCommand(threadId, commandId),
  "thread.model-selection.set": (threadId, commandId) => ({
    type: "thread.model-selection.set",
    commandId: CommandId.make(commandId),
    threadId,
    modelSelection: { ...modelSelection, model: "gpt-6" },
  }),
  "thread.metadata.update": (threadId, commandId) => ({
    type: "thread.metadata.update",
    commandId: CommandId.make(commandId),
    threadId,
    title: "Renamed",
  }),
  "thread.runtime-mode.set": (threadId, commandId) => ({
    type: "thread.runtime-mode.set",
    commandId: CommandId.make(commandId),
    threadId,
    runtimeMode: "approval-required",
  }),
  "thread.interaction-mode.set": (threadId, commandId) => ({
    type: "thread.interaction-mode.set",
    commandId: CommandId.make(commandId),
    threadId,
    interactionMode: "plan",
  }),
} satisfies Record<string, (threadId: ThreadId, commandId: string) => OrchestrationV2ServerCommand>;

type ReadError = ProjectionStore.ProjectionStoreV2Error;

/** Fails one kind of store read while `next` returns an error. */
const injectReadFault = (
  projections: ProjectionStore.ProjectionStoreV2Shape,
  method: "findThread" | "getThread" | "getThreadShell" | "getThreadRecords" | "canStartQueuedRun",
  next: () => ReadError | undefined,
) => {
  const read = projections[method] as (...args: Array<unknown>) => Effect.Effect<never, ReadError>;
  return vi.spyOn(projections, method).mockImplementation((...args: Array<unknown>) =>
    Effect.suspend(() => {
      const error = next();
      return error === undefined ? read(...args) : Effect.fail(error);
    }),
  );
};

it.effect(
  "a command id survives storage failures while deciding, and only a refusal is final",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      let caseNumber = 0;
      const seen = new Set<string>();

      const checkCase = Effect.fnUntraced(function* (input: {
        readonly command: keyof typeof retriedCommands;
        readonly error: keyof typeof sqlReasons | "not-sql";
        readonly wrappers: number;
        readonly failures: number;
      }) {
        const key = `transient-${caseNumber++}`;
        const threadId = ThreadId.make(`thread:${key}`);
        if (input.command !== "thread.create") {
          yield* orchestrator.dispatch(createCommand(threadId, `${key}:create`));
        }
        const command = retriedCommands[input.command](threadId, `${key}:command`);
        const root = input.error === "not-sql" ? new Error("bad row") : sqlErrorOf(input.error);
        const injectedError = Array.from({
          length: input.wrappers,
        }).reduce<ProjectionStore.ProjectionStoreReadError>(
          (cause) => new ProjectionStore.ProjectionStoreReadError({ threadId, cause }),
          new ProjectionStore.ProjectionStoreReadError({ threadId, cause: root }),
        );
        let armed = false;
        let injected = 0;
        const nextFault = () => {
          if (!armed) return undefined;
          armed = false;
          injected += 1;
          return injectedError;
        };
        using _find = injectReadFault(projections, "findThread", nextFault);
        using _thread = injectReadFault(projections, "getThread", nextFault);
        using _shell = injectReadFault(projections, "getThreadShell", nextFault);
        using _records = injectReadFault(projections, "getThreadRecords", nextFault);
        const causes = (error: unknown): ReadonlyArray<unknown> =>
          error instanceof Error ? [error, ...causes(error.cause)] : [];

        const attempts = input.error === "not-sql" ? 1 : input.failures;
        for (let attempt = 1; attempt <= attempts; attempt += 1) {
          armed = true;
          const failure = yield* orchestrator.dispatch(command).pipe(Effect.flip);
          assert.equal(injected, attempt, "the fault must reach the command");
          assert.include(causes(failure), root, `attempt ${attempt} returns the original error`);
        }
        if (input.error === "not-sql") {
          const retried = yield* orchestrator.dispatch(command).pipe(Effect.flip);
          assert.equal(retried._tag, "OrchestratorCommandPreviouslyRejectedError");
        } else {
          const accepted = yield* orchestrator.dispatch(command);
          assert.isAbove(accepted.storedEvents.length, 0);
          assert.isUndefined(accepted.replayed);
          const replayed = yield* orchestrator.dispatch(command);
          assert.equal(replayed.sequence, accepted.sequence);
          assert.isTrue(replayed.replayed);

          // The same faults before a refusal must not stop the refusal from being recorded.
          const duplicate = createCommand(threadId, `${key}:duplicate`);
          armed = true;
          yield* orchestrator.dispatch(duplicate).pipe(Effect.flip);
          assert.equal(injected, attempts + 1);
          const refused = yield* orchestrator.dispatch(duplicate).pipe(Effect.flip);
          assert.equal(refused._tag, "OrchestratorThreadAlreadyExistsError");
          const again = yield* orchestrator.dispatch(duplicate).pipe(Effect.flip);
          assert.equal(again._tag, "OrchestratorCommandPreviouslyRejectedError");
        }
        seen.add(input.command).add(input.error);
      });

      const commandNames = Object.keys(retriedCommands) as Array<keyof typeof retriedCommands>;
      const errorKinds = [
        ...(Object.keys(sqlReasons) as Array<keyof typeof sqlReasons>),
        "not-sql" as const,
      ];
      const samples = fc.sample(
        fc.record({
          command: fc.constantFrom(...commandNames),
          error: fc.constantFrom(...errorKinds),
          wrappers: fc.integer({ min: 0, max: 3 }),
          failures: fc.integer({ min: 1, max: 4 }),
        }),
        { numRuns: 40, seed: 42 },
      );
      yield* Effect.forEach(samples, checkCase);
      // Every command and error kind was sampled, so none passes by being skipped.
      assert.deepEqual([...seen].sort(), [...commandNames, ...errorKinds].sort());
    }).pipe(Effect.provide(layerTest)),
);

const layerQueueTest = Layer.mergeAll(
  layerTest,
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
);

/** A thread whose first run ended while its follow-up still waits in the queue. */
const queuedThread = Effect.fnUntraced(function* (name: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const threadId = ThreadId.make(`thread:queue-${name}`);
  yield* orchestrator.dispatch(createCommand(threadId, `${name}:create`));
  const send = (text: string, mode: "defer_start" | "queue_after_active" | "start_immediately") =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`${name}:${text}`),
      threadId,
      messageId: MessageId.make(`${name}:message:${text}`),
      text,
      attachments: [],
      dispatchMode: { type: mode },
      createdBy: "user",
      creationSource: "web",
    });
  const runs = projections.getThreadProjection(threadId).pipe(Effect.map(({ runs }) => runs));
  const runFor = (text: string) =>
    runs.pipe(
      Effect.map((all) => all.find((run) => run.userMessageId === `${name}:message:${text}`)),
    );
  yield* send("first", "defer_start");
  yield* send("queued", "queue_after_active");
  const first = (yield* runFor("first"))!;
  const now = yield* DateTime.now;
  // Applied without publishing, so no run-end reaction starts the queue before the test does.
  yield* projections.apply({
    id: EventId.make(`${name}:first-ended`),
    type: "run.updated",
    threadId,
    runId: first.id,
    occurredAt: now,
    payload: { ...first, status: "cancelled", completedAt: now },
  });
  const queued = (yield* runFor("queued"))!;
  assert.equal(queued.status, "queued");
  const startEffects = outbox
    .listByCommandId(CommandId.make(`command:system:start-queued:${queued.id}`))
    .pipe(
      Effect.map((effects) =>
        effects.filter((effect) => effect.request.type === "provider-turn.start"),
      ),
    );
  const awaitStarting = Effect.gen(function* () {
    const afterSequence = yield* eventSink.latestSequence();
    return yield* eventSink.stream({ afterSequence, eventType: "run.updated" }).pipe(
      Stream.filter(
        ({ event }) =>
          event.type === "run.updated" &&
          event.payload.id === queued.id &&
          event.payload.status === "starting",
      ),
      Stream.runHead,
      Effect.forkChild({ startImmediately: true }),
    );
  });
  return {
    orchestrator,
    projections,
    eventSink,
    threadId,
    send,
    runFor,
    startEffects,
    awaitStarting,
  };
});

// Two retries hold the lock, so three failures are the first that leave the run to the background.
it.effect.each([
  { point: "read", failures: 1 },
  { point: "read", failures: 2 },
  { point: "read", failures: 3 },
  { point: "read", failures: 8 },
  { point: "write", failures: 2 },
  { point: "write", failures: 8 },
] as const)(
  "a queued run survives $failures brief lock(s) on a $point and starts once",
  ({ point, failures }) =>
    Effect.gen(function* () {
      const fixture = yield* queuedThread(`${point}-${failures}`);
      const { orchestrator, projections, eventSink, threadId, runFor } = fixture;
      let injected = 0;
      using _canStart = injectReadFault(projections, "canStartQueuedRun", () => {
        if (point !== "read" || injected >= failures) return undefined;
        injected += 1;
        return new ProjectionStore.ProjectionStoreReadError({
          threadId,
          cause: sqlErrorOf("lock"),
        });
      });
      const writeWithEffects = eventSink.writeWithEffects;
      using _write = vi.spyOn(eventSink, "writeWithEffects").mockImplementation((input) =>
        Effect.suspend(() => {
          const starts = input.effects.some(
            (effect) => effect.request.type === "provider-turn.start",
          );
          if (point !== "write" || !starts || injected >= failures) return writeWithEffects(input);
          injected += 1;
          return Effect.fail(
            new EventSink.EventSinkWriteError({
              eventCount: input.events.length,
              cause: sqlErrorOf("lock"),
            }),
          );
        }),
      );

      const starting = yield* fixture.awaitStarting;
      const resume = {
        type: "queue.resume",
        commandId: CommandId.make(`${threadId}:resume`),
        threadId,
      } as const;
      // The resume itself committed, so a start that has to wait is not its failure.
      yield* orchestrator.dispatch(resume);
      assert.isAbove(injected, 0, "the lock must have been hit");
      if (failures > 2) {
        assert.equal(injected, 3);
        assert.equal((yield* runFor("queued"))?.status, "queued");
        assert.lengthOf(yield* fixture.startEffects, 0);
        yield* TestClock.adjust("2 minutes");
        assert.isTrue(Option.isSome(yield* Fiber.join(starting)));
      }
      assert.equal(injected, failures);
      assert.equal((yield* runFor("queued"))?.status, "starting");

      yield* TestClock.adjust("1 hour");
      yield* orchestrator.dispatch(resume);
      assert.lengthOf(yield* fixture.startEffects, 1);
    }).pipe(Effect.provide(layerQueueTest)),
);

it.effect("a new message cannot overtake a queued run that a lock keeps from starting", () =>
  Effect.gen(function* () {
    const fixture = yield* queuedThread("overtake");
    const { projections, threadId, send, runFor } = fixture;
    let locked = true;
    let injected = 0;
    using _canStart = injectReadFault(projections, "canStartQueuedRun", () => {
      if (!locked) return undefined;
      injected += 1;
      return new ProjectionStore.ProjectionStoreReadError({ threadId, cause: sqlErrorOf("lock") });
    });
    yield* send("newer", "start_immediately").pipe(Effect.flip);
    assert.equal(injected, 3);
    assert.equal((yield* runFor("queued"))?.status, "queued");
    assert.isUndefined(yield* runFor("newer"));

    locked = false;
    yield* send("newer", "queue_after_active");
    assert.equal((yield* runFor("queued"))?.status, "starting");
    assert.equal((yield* runFor("newer"))?.status, "queued");
    // The send started the run, so the background retry has nothing left to start.
    yield* TestClock.adjust("1 hour");
    assert.lengthOf(yield* fixture.startEffects, 1);
    assert.equal((yield* runFor("newer"))?.status, "queued");
  }).pipe(Effect.provide(layerQueueTest)),
);

it.effect("Stop holds a queued run that waits for its background retry", () =>
  Effect.gen(function* () {
    const fixture = yield* queuedThread("stop");
    const { orchestrator, projections, threadId, runFor } = fixture;
    let locked = true;
    let injected = 0;
    using _canStart = injectReadFault(projections, "canStartQueuedRun", () => {
      if (!locked) return undefined;
      injected += 1;
      return new ProjectionStore.ProjectionStoreReadError({ threadId, cause: sqlErrorOf("lock") });
    });
    const runId = (yield* runFor("queued"))!.id;
    yield* orchestrator.dispatch({
      type: "queued-run.start",
      commandId: CommandId.make("stop:start"),
      threadId,
      runId,
    });
    assert.equal(injected, 3);
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop:stop"),
      threadId,
    });
    locked = false;
    yield* TestClock.adjust("1 hour");
    const stopped = yield* runFor("queued");
    assert.equal(stopped?.status, "queued");
    assert.isTrue(stopped?.queueHeld);
    assert.lengthOf(yield* fixture.startEffects, 0);
  }).pipe(Effect.provide(layerQueueTest)),
);

it.effect.each(["constraint", "not-sql"] as const)(
  "an error that will not pass (%s) still fails the queued run",
  (kind) =>
    Effect.gen(function* () {
      const fixture = yield* queuedThread(`permanent-${kind}`);
      const { orchestrator, projections, threadId, runFor } = fixture;
      let injected = 0;
      using _canStart = injectReadFault(projections, "canStartQueuedRun", () => {
        if (injected > 0) return undefined;
        injected += 1;
        return new ProjectionStore.ProjectionStoreReadError({
          threadId,
          cause: kind === "not-sql" ? new Error("bad row") : sqlErrorOf(kind),
        });
      });
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make(`${threadId}:resume`),
        threadId,
      });
      assert.equal(injected, 1);
      assert.equal((yield* runFor("queued"))?.status, "failed");
      assert.lengthOf(yield* fixture.startEffects, 0);
    }).pipe(Effect.provide(layerQueueTest)),
);
