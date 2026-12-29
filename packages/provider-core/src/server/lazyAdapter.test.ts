/**
 * 职责：验证惰性加载器的加载、重试与 scope 清理，并用模型化属性测试覆盖任意并发、失败与中断。
 * 边界：只驱动 lazyAdapter 的公开接口，用可控 Promise 代替真实的 import。
 * 不变量：同一时刻最多一次加载且最多成功构造一次；失败是类型化错误且可重试；
 * 被放弃的构造必须释放其 scope；属性测试必须命中并发、重试与中断三种见证场景。
 */
import { assert, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  TextGenerationError,
  ThreadId,
  type OrchestrationV2ProviderCapabilities,
} from "@n9tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import fc from "fast-check";

import {
  loadProviderModule,
  makeLazyProviderAdapter,
  makeLazyProviderTextGeneration,
} from "./lazyAdapter.ts";
import {
  ProviderAdapterV2,
  type ProviderAdapterV2OpenSessionInput,
  type ProviderAdapterV2SessionRuntime,
} from "./ProviderAdapter.ts";
import { turnScopedSelectionTransition } from "./selectionTransition.ts";
import type { ProviderTextGeneration } from "./textGeneration.ts";

class TestDependency extends Context.Service<TestDependency, { readonly label: string }>()(
  "@n9tools/provider-core/server/lazyAdapter.test/TestDependency",
) {}

const DRIVER = ProviderDriverKind.make("codex");
const INSTANCE_ID = ProviderInstanceId.make("codex-default");
const CAPABILITIES: OrchestrationV2ProviderCapabilities = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: false,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: false,
    canRollbackThread: false,
    canForkThread: false,
    canForkFromTurn: false,
    canForkWhileSourceRunning: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: false,
  },
  turns: {
    exposesNativeTurnId: false,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsNativeResume: false,
    supportsActiveSteering: false,
    activeSteeringDuringCompaction: false,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: false,
    terminalStatusQuality: "weak",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: false,
    streamsToolOutput: false,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: false,
    emitsToolStarted: false,
    emitsToolCompleted: false,
    emitsToolOutput: false,
    supportsMcpTools: false,
    supportsDynamicToolCallbacks: false,
    supportsBackgroundWait: false,
  },
  approvals: {
    supportsCommandApproval: false,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: false,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: false,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: false,
    supportsStructuredQuestions: false,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: false,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: false,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: false,
    supportsDeltaHandoff: false,
    supportsFullThreadHandoff: false,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: false,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: false,
  },
  identity: {
    nativeThreadIds: "none",
    nativeTurnIds: "none",
    nativeItemIds: "none",
    nativeRequestIds: "none",
  },
  runtimePolicy: {
    enforcement: "native",
  },
};

const OPEN_INPUT: ProviderAdapterV2OpenSessionInput = {
  threadId: ThreadId.make("thread-1"),
  providerSessionId: ProviderSessionId.make("session-1"),
  modelSelection: {
    instanceId: INSTANCE_ID,
    model: "test-model",
  },
  runtimePolicy: {
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: "/tmp",
  },
};

it.effect("shares a pending preload with a send, retries failed loads, and cleans up scopes", () =>
  Effect.gen(function* () {
    const ownerScope = yield* Scope.make();
    let loadAttempts = 0;
    let imports = 0;
    const coldImport = Promise.withResolvers<void>();
    let shouldFail = true;
    const finalized: Array<string> = [];
    const openedLabels: Array<string> = [];

    const adapter = yield* makeLazyProviderAdapter({
      instanceId: INSTANCE_ID,
      driver: DRIVER,
      hasNeedsOwnTurn: true,
      getCapabilities: () => Effect.succeed(CAPABILITIES),
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      loadModule: () => (++imports === 1 ? coldImport.promise : Promise.resolve()),
      create: () =>
        Effect.gen(function* () {
          loadAttempts += 1;
          const attempt = loadAttempts;
          const dep = yield* TestDependency;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              finalized.push(`attempt-${attempt}`);
            }),
          );
          if (shouldFail) {
            shouldFail = false;
            return yield* Effect.fail("construction failed" as const);
          }
          return ProviderAdapterV2.of({
            instanceId: INSTANCE_ID,
            driver: DRIVER,
            getCapabilities: () => Effect.succeed(CAPABILITIES),
            planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
            needsOwnTurn: ({ text }) => Effect.succeed(text.startsWith("/skill")),
            openSession: () =>
              Effect.sync(() => {
                openedLabels.push(dep.label);
                return {} as ProviderAdapterV2SessionRuntime;
              }),
          });
        }),
    }).pipe(
      Effect.provideService(TestDependency, { label: "captured-service" }),
      Scope.provide(ownerScope),
    );

    assert.deepStrictEqual(yield* adapter.getCapabilities(), CAPABILITIES);
    assert.deepStrictEqual(
      yield* adapter.planSelectionTransition({
        current: OPEN_INPUT.modelSelection,
        target: OPEN_INPUT.modelSelection,
        sessionCapabilities: CAPABILITIES,
      }),
      turnScopedSelectionTransition(),
    );
    assert.isFalse(
      yield* adapter.needsOwnTurn!({
        text: "/skill run",
        providerThreadId: ProviderThreadId.make("pt-1"),
      }),
    );
    assert.strictEqual(loadAttempts, 0);

    assert.strictEqual(imports, 0);
    yield* adapter.preload!;
    yield* adapter.preload!;
    assert.strictEqual(imports, 1);
    assert.strictEqual(loadAttempts, 0);
    const earlySend = yield* adapter
      .openSession(OPEN_INPUT)
      .pipe(Effect.scoped, Effect.exit, Effect.forkChild({ startImmediately: true }));
    coldImport.reject(new Error("Cannot load module"));
    const failedImport = yield* Fiber.join(earlySend);
    assert.strictEqual(
      Exit.findErrorOption(failedImport).pipe(
        Option.map((error) => error._tag),
        Option.getOrNull,
      ),
      "ProviderAdapterOpenSessionError",
    );
    assert.strictEqual(imports, 1);
    assert.strictEqual(loadAttempts, 0);

    const sessionScope1 = yield* Scope.make();
    const firstExit = yield* Effect.exit(
      adapter.openSession(OPEN_INPUT).pipe(Scope.provide(sessionScope1)),
    );
    yield* Scope.close(sessionScope1, Exit.void);
    assert.strictEqual(
      Exit.findErrorOption(firstExit).pipe(
        Option.map((error) => error._tag),
        Option.getOrNull,
      ),
      "ProviderAdapterOpenSessionError",
    );
    assert.strictEqual(loadAttempts, 1);
    assert.deepStrictEqual(finalized, ["attempt-1"]);

    const sessionScope2 = yield* Scope.make();
    yield* Effect.all([adapter.openSession(OPEN_INPUT), adapter.openSession(OPEN_INPUT)], {
      concurrency: "unbounded",
    }).pipe(Scope.provide(sessionScope2));
    yield* Scope.close(sessionScope2, Exit.void);

    assert.strictEqual(imports, 2);
    assert.strictEqual(loadAttempts, 2);
    assert.deepStrictEqual(openedLabels, ["captured-service", "captured-service"]);
    assert.deepStrictEqual(finalized, ["attempt-1"]);

    assert.isTrue(
      yield* adapter.needsOwnTurn!({
        text: "/skill run",
        providerThreadId: ProviderThreadId.make("pt-1"),
      }),
    );

    yield* Scope.close(ownerScope, Exit.void);
    assert.deepStrictEqual(finalized, ["attempt-1", "attempt-2"]);
  }),
);

it.effect(
  "loads text generation once on first call, retries failed loads, and cleans up scopes",
  () =>
    Effect.gen(function* () {
      const ownerScope = yield* Scope.make();
      let loadAttempts = 0;
      let shouldFail = true;
      const finalized: Array<string> = [];

      const textGen = yield* makeLazyProviderTextGeneration({
        driver: DRIVER,
        load: Effect.gen(function* () {
          loadAttempts += 1;
          const attempt = loadAttempts;
          const dep = yield* TestDependency;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              finalized.push(`attempt-${attempt}`);
            }),
          );
          if (shouldFail) {
            shouldFail = false;
            return yield* Effect.die(new Error("Cannot find module"));
          }
          const unsupported = (operation: string) =>
            Effect.fail(new TextGenerationError({ operation, detail: "unused" }));
          return {
            generateCommitMessage: () => unsupported("generateCommitMessage"),
            generatePrContent: () => unsupported("generatePrContent"),
            generateBranchName: () => unsupported("generateBranchName"),
            generateThreadTitle: () => Effect.succeed({ title: `title:${dep.label}` }),
            generateReviewGuide: () => unsupported("generateReviewGuide"),
            generateTranscriptionPostProcessing: () =>
              unsupported("generateTranscriptionPostProcessing"),
          } satisfies ProviderTextGeneration;
        }),
      }).pipe(
        Effect.provideService(TestDependency, { label: "tg-service" }),
        Scope.provide(ownerScope),
      );

      assert.strictEqual(loadAttempts, 0);

      const input = {
        cwd: "/tmp",
        message: "hello",
        modelSelection: OPEN_INPUT.modelSelection,
      };
      const firstExit = yield* Effect.exit(textGen.generateThreadTitle(input));
      assert.strictEqual(
        Exit.findErrorOption(firstExit).pipe(
          Option.map((error) => error._tag),
          Option.getOrNull,
        ),
        "TextGenerationError",
      );
      assert.strictEqual(loadAttempts, 1);
      assert.deepStrictEqual(finalized, ["attempt-1"]);

      const [r1, r2] = yield* Effect.all(
        [textGen.generateThreadTitle(input), textGen.generateThreadTitle(input)],
        { concurrency: "unbounded" },
      );
      assert.strictEqual(loadAttempts, 2);
      assert.deepStrictEqual(r1, { title: "title:tg-service" });
      assert.deepStrictEqual(r2, { title: "title:tg-service" });
      assert.deepStrictEqual(finalized, ["attempt-1"]);

      yield* Scope.close(ownerScope, Exit.void);
      assert.deepStrictEqual(finalized, ["attempt-1", "attempt-2"]);
    }),
);

it.effect("reads capabilities from the loaded adapter once it has loaded", () =>
  Effect.gen(function* () {
    let loadAttempts = 0;
    const loadedCapabilities: OrchestrationV2ProviderCapabilities = {
      ...CAPABILITIES,
      turns: { ...CAPABILITIES.turns, supportsSteeringByInterruptRestart: true },
    };

    const adapter = yield* makeLazyProviderAdapter({
      instanceId: INSTANCE_ID,
      driver: DRIVER,
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      loadModule: () => Promise.resolve(),
      create: () =>
        Effect.sync(() => {
          loadAttempts += 1;
          return ProviderAdapterV2.of({
            instanceId: INSTANCE_ID,
            driver: DRIVER,
            getCapabilities: () => Effect.succeed(loadedCapabilities),
            planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
            openSession: () => Effect.succeed({} as ProviderAdapterV2SessionRuntime),
          });
        }),
    });

    assert.strictEqual(loadAttempts, 0);
    assert.deepStrictEqual(yield* adapter.getCapabilities(), loadedCapabilities);
    assert.deepStrictEqual(yield* adapter.getCapabilities(), loadedCapabilities);
    assert.strictEqual(loadAttempts, 1);

    // Supplied capabilities only stand in until a session loads the adapter, which may learn
    // more from the live runtime (OpenCode's native goals come from the connected version).
    let constructed = false;
    const withStatic = yield* makeLazyProviderAdapter({
      instanceId: INSTANCE_ID,
      driver: DRIVER,
      getCapabilities: () => Effect.succeed(CAPABILITIES),
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      loadModule: () => Promise.resolve(),
      create: () =>
        Effect.sync(() => {
          constructed = true;
          return ProviderAdapterV2.of({
            instanceId: INSTANCE_ID,
            driver: DRIVER,
            getCapabilities: () => Effect.succeed(loadedCapabilities),
            planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
            openSession: () => Effect.succeed({} as ProviderAdapterV2SessionRuntime),
          });
        }),
    });
    yield* withStatic.preload!;
    assert.isFalse(constructed);
    assert.deepStrictEqual(yield* withStatic.getCapabilities(), CAPABILITIES);
    yield* withStatic.openSession(OPEN_INPUT);
    assert.deepStrictEqual(yield* withStatic.getCapabilities(), loadedCapabilities);
  }).pipe(Effect.scoped),
);

type Step =
  | { readonly type: "use" }
  | { readonly type: "preload" }
  | { readonly type: "interrupt"; readonly index: number }
  | { readonly type: "settle"; readonly ok: boolean };

const steps = fc.array(
  fc.oneof(
    { weight: 4, arbitrary: fc.constant<Step>({ type: "use" }) },
    { weight: 1, arbitrary: fc.constant<Step>({ type: "preload" }) },
    {
      weight: 2,
      arbitrary: fc.nat({ max: 5 }).map((index): Step => ({ type: "interrupt", index })),
    },
    { weight: 3, arbitrary: fc.boolean().map((ok): Step => ({ type: "settle", ok })) },
  ),
  { maxLength: 20 },
);

/** One gate at a time: each import or construction waits here until a step settles it. */
class Gates {
  readonly pending = new Set<PromiseWithResolvers<void>>();
  maxImports = 0;
  imports = 0;
  importsDone = 0;
  maxBuilds = 0;
  building = 0;
  built = 0;
  released = 0;

  wait() {
    const gate = Promise.withResolvers<void>();
    this.pending.add(gate);
    return gate.promise.finally(() => this.pending.delete(gate));
  }

  readonly load = async () => {
    this.imports += 1;
    this.maxImports = Math.max(this.maxImports, this.imports);
    try {
      await this.wait();
      this.importsDone += 1;
    } finally {
      this.imports -= 1;
    }
  };

  readonly build = Effect.fnUntraced({ self: this }, function* () {
    this.building += 1;
    this.maxBuilds = Math.max(this.maxBuilds, this.building);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        this.released += 1;
      }),
    );
    yield* loadProviderModule(() => this.wait()).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          this.building -= 1;
        }),
      ),
    );
    this.built += 1;
  });
}

const settleTurns = Effect.yieldNow.pipe(Effect.repeat({ times: 3 }));

interface Subject {
  readonly errorTag: string;
  readonly preload: Effect.Effect<void>;
  readonly use: Effect.Effect<void, { readonly _tag: string }>;
}

const makeSubjects: Record<
  "adapter" | "textGeneration",
  (gates: Gates) => Effect.Effect<Subject, never, Scope.Scope>
> = {
  adapter: (gates) =>
    makeLazyProviderAdapter({
      instanceId: INSTANCE_ID,
      driver: DRIVER,
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      loadModule: gates.load,
      create: () =>
        gates.build().pipe(
          Effect.as(
            ProviderAdapterV2.of({
              instanceId: INSTANCE_ID,
              driver: DRIVER,
              getCapabilities: () => Effect.die("unused"),
              planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
              openSession: () => Effect.succeed({} as ProviderAdapterV2SessionRuntime),
            }),
          ),
        ),
    }).pipe(
      Effect.map((adapter) => ({
        errorTag: "ProviderAdapterOpenSessionError",
        preload: adapter.preload!,
        use: adapter.openSession(OPEN_INPUT).pipe(Effect.scoped, Effect.asVoid),
      })),
    ),
  textGeneration: (gates) => {
    const unused = (operation: string) => () =>
      Effect.fail(new TextGenerationError({ operation, detail: "unused" }));
    return makeLazyProviderTextGeneration({
      driver: DRIVER,
      load: loadProviderModule(gates.load).pipe(
        Effect.andThen(gates.build()),
        Effect.as({
          generateCommitMessage: unused("generateCommitMessage"),
          generatePrContent: unused("generatePrContent"),
          generateBranchName: unused("generateBranchName"),
          generateReviewGuide: unused("generateReviewGuide"),
          generateTranscriptionPostProcessing: unused("generateTranscriptionPostProcessing"),
          generateThreadTitle: () => Effect.succeed({ title: "title" }),
        } satisfies ProviderTextGeneration),
      ),
    }).pipe(
      Effect.map((service) => ({
        errorTag: "TextGenerationError",
        preload: Effect.void,
        use: service
          .generateThreadTitle({
            cwd: "/tmp",
            message: "hello",
            modelSelection: OPEN_INPUT.modelSelection,
          })
          .pipe(Effect.asVoid),
      })),
    );
  },
};

it.effect.each(["adapter", "textGeneration"] as const)(
  "%s: any order of uses, failures and interrupts loads once and stays usable",
  (kind) =>
    Effect.promise(async () => {
      const witness = { shared: 0, retried: 0, survivedInterrupt: 0 };

      await fc.assert(
        fc.asyncProperty(steps, (script) =>
          // oxlint-disable-next-line n9code/no-manual-effect-runtime-in-tests -- fast-check owns the async case loop.
          Effect.runPromise(
            Effect.gen(function* () {
              const gates = new Gates();
              const ownerScope = yield* Scope.make();
              const subject = yield* makeSubjects[kind](gates).pipe(Scope.provide(ownerScope));
              const uses: Array<{
                fiber: Fiber.Fiber<void, { readonly _tag: string }>;
                interrupted: boolean;
              }> = [];
              let failures = 0;
              let interruptedWhileShared = false;

              for (const step of script) {
                if (step.type === "use") {
                  const fiber = yield* Effect.forkScoped(subject.use, { startImmediately: true });
                  uses.push({ fiber, interrupted: false });
                } else if (step.type === "preload") {
                  yield* subject.preload;
                } else if (step.type === "interrupt") {
                  const use = uses[step.index];
                  if (use && use.fiber.pollUnsafe() === undefined) {
                    use.interrupted = true;
                    yield* Fiber.interrupt(use.fiber);
                    interruptedWhileShared ||= uses.some(
                      (other) => other.fiber.pollUnsafe() === undefined,
                    );
                  }
                } else {
                  const [gate] = gates.pending;
                  if (gate && step.ok) gate.resolve();
                  if (gate && !step.ok) {
                    failures += 1;
                    gate.reject(new Error("load failed"));
                  }
                }
                yield* settleTurns;
                const waiting = uses.filter((use) => use.fiber.pollUnsafe() === undefined).length;
                if (waiting > 1) witness.shared += 1;
              }

              // Whatever happened before, a new use must succeed once loading works.
              const last = yield* Effect.forkScoped(subject.use, { startImmediately: true });
              for (let turn = 0; turn < 6 && last.pollUnsafe() === undefined; turn += 1) {
                yield* settleTurns;
                for (const gate of gates.pending) gate.resolve();
              }
              assert.isTrue(Exit.isSuccess(yield* Fiber.await(last)));

              for (const use of uses) {
                const exit = yield* Fiber.await(use.fiber);
                if (use.interrupted) assert.isTrue(Exit.hasInterrupts(exit));
                else if (Exit.isFailure(exit)) {
                  const error = Option.getOrThrow(Exit.findErrorOption(exit));
                  assert.strictEqual(error._tag, subject.errorTag);
                  assert.isAbove(failures, 0);
                } else if (interruptedWhileShared) witness.survivedInterrupt += 1;
              }
              if (failures > 0) witness.retried += 1;

              // The text-generation import belongs to its waiters, so an abandoned one can overlap.
              if (kind === "adapter") {
                assert.strictEqual(gates.maxImports, 1);
                assert.strictEqual(gates.importsDone, 1);
              }
              assert.strictEqual(gates.maxBuilds, 1);
              assert.strictEqual(gates.built, 1);
              const releasedBefore = gates.released;
              yield* Scope.close(ownerScope, Exit.void);
              assert.strictEqual(gates.released, releasedBefore + 1);
            }).pipe(Effect.scoped),
          ),
        ),
        { numRuns: 150 },
      );

      assert.isAbove(witness.shared, 0);
      assert.isAbove(witness.retried, 0);
      assert.isAbove(witness.survivedInterrupt, 0);
    }),
);

it.effect("preserves supportsIsolatedReadOnly certification on lazy adapters", () =>
  Effect.gen(function* () {
    const adapter = yield* makeLazyProviderAdapter({
      instanceId: INSTANCE_ID,
      driver: DRIVER,
      supportsIsolatedReadOnly: true,
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      loadModule: () => Promise.resolve({}),
      create: () =>
        Effect.succeed(
          ProviderAdapterV2.of({
            instanceId: INSTANCE_ID,
            driver: DRIVER,
            supportsIsolatedReadOnly: true,
            getCapabilities: () => Effect.die("unused"),
            planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
            openSession: () => Effect.succeed({} as ProviderAdapterV2SessionRuntime),
          }),
        ),
    });
    assert.strictEqual(adapter.supportsIsolatedReadOnly, true);
  }).pipe(Effect.scoped),
);
