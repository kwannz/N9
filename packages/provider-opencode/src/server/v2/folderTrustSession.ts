// 职责：OpenCode 2 一个会话服务实例的所有线程，这里把它拆成“加载项目配置”和“不加载”两个内层会话并分流。
// 边界：只做路由，不解释协议；内层会话由 adapter.ts 打开，各自借用不同的 OpenCode 进程。
// 不变量：带运行策略的调用按策略选路，其余按该线程上次所在的一侧；任一侧事件流结束，外层会话随之结束。
import type { RuntimeRequestId } from "@n9tools/contracts";
import * as ProviderAdapter from "@n9tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

type SessionRuntime = ProviderAdapter.ProviderAdapterV2SessionRuntime;
/** One OpenCode process's session. */
export interface FolderTrustSide extends SessionRuntime {
  /** Ends what the thread still runs here, unloads it and keeps it from running here again. */
  readonly leaveThread: (input: {
    readonly providerThread: ProviderThread;
  }) => Effect.Effect<void, OpenError>;
}
type Policy = ProviderAdapter.ProviderAdapterV2RuntimePolicy;
type ProviderThread = ProviderAdapter.ProviderAdapterV2ReadThreadSnapshotInput["providerThread"];
type OpenError = ProviderAdapter.ProviderAdapterV2Error;

export const makeFolderTrustSession = Effect.fn("OpenCode2.makeFolderTrustSession")(function* (
  policy: Policy,
  open: (
    untrusted: boolean,
    policy: Policy,
  ) => Effect.Effect<FolderTrustSide, OpenError, Scope.Scope>,
) {
  const scope = yield* Effect.scope;
  const events = yield* Queue.unbounded<
    ProviderAdapter.ProviderAdapterV2Event,
    OpenError | Cause.Done
  >();
  const sides = new Map<boolean, FolderTrustSide>();
  const sideOfThread = new Map<string, FolderTrustSide>();
  const sideOfRequest = new Map<RuntimeRequestId, SessionRuntime>();
  const opening = yield* Semaphore.make(1);

  const sideFor = Effect.fnUntraced(function* (wanted: Policy) {
    const untrusted = wanted.untrustedFolder !== undefined;
    // An open side never waits for the other one to start.
    return sides.get(untrusted) ?? (yield* openSide(untrusted, wanted));
  });
  const openSide = (untrusted: boolean, wanted: Policy) =>
    opening.withPermit(
      Effect.gen(function* () {
        const existing = sides.get(untrusted);
        if (existing !== undefined) return existing;
        const runtime = yield* open(untrusted, wanted).pipe(
          Effect.provideService(Scope.Scope, scope),
        );
        sides.set(untrusted, runtime);
        yield* runtime.events.pipe(
          Stream.runForEach((event) => {
            // A side the thread left can still report on it, and must not take it back.
            if (event.type === "provider_thread.updated" && !isPlaced(event.providerThread))
              place(event.providerThread, runtime);
            if (event.type === "runtime_request.updated")
              sideOfRequest.set(event.runtimeRequest.id, runtime);
            return Queue.offer(events, event);
          }),
          Effect.onExit((exit) =>
            Exit.isSuccess(exit) ? Queue.end(events) : Queue.failCause(events, exit.cause),
          ),
          Effect.ignoreCause,
          Effect.forkIn(scope),
        );
        return runtime;
      }),
    );

  const first = yield* sideFor(policy);
  const place = (thread: ProviderThread, runtime: FolderTrustSide) => {
    const nativeId = thread.nativeThreadRef?.nativeId;
    if (nativeId != null) sideOfThread.set(nativeId, runtime);
  };
  const isPlaced = (thread: ProviderThread) =>
    sideOfThread.has(thread.nativeThreadRef?.nativeId ?? "");
  const sideOf = (thread: ProviderThread) =>
    sideOfThread.get(thread.nativeThreadRef?.nativeId ?? "") ?? first;
  /** Where a call with this policy belongs, after the other side let go of the thread. */
  const moveTo = Effect.fnUntraced(function* (thread: ProviderThread, wanted: Policy | undefined) {
    if (wanted === undefined) return sideOf(thread);
    const target = yield* sideFor(wanted);
    const nativeId = thread.nativeThreadRef?.nativeId;
    const current = nativeId == null ? undefined : sideOfThread.get(nativeId);
    if (current !== undefined && current !== target) {
      yield* current.leaveThread({ providerThread: thread }).pipe(Effect.ignore({ log: "Warn" }));
    }
    place(thread, target);
    return target;
  });
  const placed = <E, R>(
    runtime: FolderTrustSide,
    effect: Effect.Effect<ProviderThread, E, R>,
  ): Effect.Effect<ProviderThread, E, R> =>
    Effect.tap(effect, (thread) => Effect.sync(() => place(thread, runtime)));

  return {
    instanceId: first.instanceId,
    driver: first.driver,
    providerSessionId: first.providerSessionId,
    get providerSession() {
      return first.providerSession;
    },
    events: Stream.fromQueue(events),
    hasPendingBackgroundWork: Effect.gen(function* () {
      for (const side of sides.values())
        if (yield* side.hasPendingBackgroundWork ?? Effect.succeed(false)) return true;
      return false;
    }),
    hasPendingBackgroundWorkForThread: (thread, options) =>
      sideOf(thread).hasPendingBackgroundWorkForThread?.(thread, options) ?? Effect.succeed(false),
    getModelContextWindow: (selection, cwd) => {
      for (const side of sides.values()) {
        const window = side.getModelContextWindow?.(selection, cwd);
        if (window !== undefined) return window;
      }
      return undefined;
    },
    ensureThread: Effect.fn("OpenCode2.folderTrust.ensureThread")(function* (input) {
      const side =
        input.existingProviderThread == null
          ? yield* sideFor(input.runtimePolicy)
          : yield* moveTo(input.existingProviderThread, input.runtimePolicy);
      return yield* placed(side, side.ensureThread(input));
    }),
    resumeThread: Effect.fn("OpenCode2.folderTrust.resumeThread")(function* (input) {
      const side = yield* moveTo(input.providerThread, input.runtimePolicy);
      return yield* placed(side, side.resumeThread(input));
    }),
    startTurn: Effect.fn("OpenCode2.folderTrust.startTurn")(function* (input) {
      return yield* (yield* moveTo(input.providerThread, input.runtimePolicy)).startTurn(input);
    }),
    resumeTurn: Effect.fn("OpenCode2.folderTrust.resumeTurn")(function* (input) {
      const side = yield* moveTo(input.providerThread, input.runtimePolicy);
      return yield* side.startTurn(ProviderAdapter.resumeTurnInput(input));
    }),
    compactThread: Effect.fn("OpenCode2.folderTrust.compactThread")(function* (input) {
      const side = yield* moveTo(input.providerThread, input.runtimePolicy);
      return yield* side.compactThread?.(input) ?? Effect.void;
    }),
    forkThread: Effect.fn("OpenCode2.folderTrust.forkThread")(function* (input) {
      const side =
        input.runtimePolicy === undefined
          ? sideOf(input.sourceProviderThread)
          : yield* sideFor(input.runtimePolicy);
      return yield* placed(side, side.forkThread(input));
    }),
    steerTurn: (input) => sideOf(input.providerThread).steerTurn(input),
    interruptTurn: (input) => sideOf(input.providerThread).interruptTurn(input),
    readThreadSnapshot: (input) => sideOf(input.providerThread).readThreadSnapshot(input),
    rollbackThread: Effect.fn("OpenCode2.folderTrust.rollbackThread")(function* (input) {
      const side = yield* moveTo(input.providerThread, input.runtimePolicy);
      return yield* side.rollbackThread(input);
    }),
    unloadThread: (input) => sideOf(input.providerThread).unloadThread?.(input) ?? Effect.void,
    stopTask: (input) => sideOf(input.providerThread).stopTask?.(input) ?? Effect.void,
    awaitBackgroundTasks: (input) =>
      sideOf(input.providerThread).awaitBackgroundTasks?.(input) ?? Effect.succeed({ matched: [] }),
    respondToRuntimeRequest: (input) =>
      (sideOfRequest.get(input.requestId) ?? first).respondToRuntimeRequest(input),
  } satisfies SessionRuntime;
});
