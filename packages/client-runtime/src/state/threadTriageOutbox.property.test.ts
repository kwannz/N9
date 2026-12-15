/**
 * 职责：threadTriageOutbox 的存储协议模型检验与乱序/瞬态失败/跨标签页取消的集成属性测试。
 * 边界：只驱动 client-runtime 的 Atom/Store 与 RPC 假会话；不触碰平台存储或真实网络。
 * 不变量：未认领条目可安全离线取消；已认领条目不得静默成功；瞬态失败按退避重试且条目不丢。
 */
import {
  CommandId,
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadFamily,
} from "@n9tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as fc from "fast-check";
import { RpcClientError } from "effect/rpc";
import { Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import {
  makeThreadTriageOutboxStore,
  type PendingThreadTriage,
  type PendingThreadTriages,
  ThreadTriageOutboxStore,
} from "../platform/threadTriageOutboxStore.ts";
import type { RpcSession } from "../rpc/session.ts";
import { v2ShellSnapshot, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import type {
  EnvironmentShellState,
  EnvironmentShellStatus,
  ShellCommandReceipt,
} from "./shell.ts";
import { createThreadEnvironmentAtoms } from "./threadCommands.ts";
import * as ThreadHistoryController from "./threadHistoryController.ts";
import {
  activePendingTriageEntries,
  createThreadTriageOutbox,
  MAX_TRANSIENT_RETRIES,
  nextTransientRetryDecision,
} from "./threadTriageOutbox.ts";
import type { AtomCommand } from "./runtime.ts";
import {
  claimPendingEntry,
  decodePendingSeen,
  isClaimedEntry,
  isClaimedSeen,
  removePendingEntries,
  restorePendingEntries,
  shouldCancelOnDevice,
} from "./threadTriageOutboxProtocol.ts";

const ENVIRONMENT_ID = EnvironmentId.make("outbox-env");
const THREAD_ID = v2ThreadId;
const NOW = DateTime.makeUnsafe("2026-09-12T10:00:00.000Z");
const SNAPSHOT = {
  ...v2ShellSnapshot,
  snapshotSequence: 1,
  threads: [{ ...v2ShellSnapshot.threads[0]!, id: THREAD_ID }],
};
const SETTLE_INPUT = { threadId: THREAD_ID };
const UNSETTLE_INPUT = { threadId: THREAD_ID, reason: "user" as const };

interface HarnessOptions {
  readonly connected?: boolean;
  readonly storage?: { value: string | null };
  readonly changes?: Stream.Stream<void>;
}

const waitFor = <A>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<A>,
  done: (value: A) => boolean,
) =>
  Effect.callback<void>((resume) => {
    if (done(registry.get(atom))) return resume(Effect.void);
    const unsubscribe = registry.subscribe(atom, (value) => {
      if (!done(value)) return;
      unsubscribe();
      resume(Effect.void);
    });
    return Effect.sync(unsubscribe);
  });

let randomCalls = 0;

const makeHarness = Effect.fn("TestOutboxProperty.makeHarness")(function* (
  options?: HarnessOptions,
) {
  const requests = yield* Queue.unbounded<{
    command: OrchestrationV2Command;
    reply: Deferred.Deferred<{ sequence: number }, Error>;
  }>();
  const liveSession = Option.some({
    client: {
      [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
        Effect.gen(function* () {
          const reply = yield* Deferred.make<{ sequence: number }, Error>();
          yield* Queue.offer(requests, { command, reply });
          return yield* Deferred.await(reply);
        }),
      [ORCHESTRATION_V2_WS_METHODS.getThreadFamily]: (_input: {
        threadId: ThreadId;
      }): Effect.Effect<OrchestrationV2ThreadFamily, Error> => Effect.die("unused"),
    },
  } as unknown as RpcSession);
  const session = yield* SubscriptionRef.make(
    options?.connected === false ? Option.none<RpcSession>() : liveSession,
  );
  const connection = yield* SubscriptionRef.make<SupervisorConnectionState>({
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    phase: "connected",
  });
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: new BearerConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: "Test",
      connectionId: "outbox-test",
    }),
    state: connection,
    session,
  } as EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const storage = options?.storage ?? { value: null };
  const store = makeThreadTriageOutboxStore(
    (next) =>
      Effect.sync(() => {
        storage.value = next(storage.value) ?? storage.value;
      }),
    options?.changes,
  );
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
        run: (_environmentId, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        followStream: (_environmentId, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      Layer.succeed(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => new Uint8Array(size).fill(++randomCalls % 256)),
      ),
      Layer.succeed(ThreadTriageOutboxStore, store),
      Layer.succeed(
        ThreadHistoryController.ThreadHistoryController,
        ThreadHistoryController.ThreadHistoryController.of({
          register: () => Effect.die("unused"),
          unregister: () => Effect.void,
          loadEarlier: () => Effect.die("unused"),
          reconcilePendingWork: () => Effect.void,
        }),
      ),
    ),
  );
  const snapshotAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<typeof SNAPSHOT | null>(SNAPSHOT),
  );
  const statusAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<EnvironmentShellStatus>(options?.connected === false ? "cached" : "live"),
  );
  const history = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<EnvironmentShellState["commandHistory"]>(undefined),
  );
  const commands = createThreadEnvironmentAtoms(runtime, snapshotAtom, statusAtom, history);
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  const pendingSyncAtom = commands.pendingSyncAtom(ENVIRONMENT_ID);
  registry.mount(commands.snapshotAtom(ENVIRONMENT_ID));
  registry.mount(pendingSyncAtom);
  const reconnect = (status: EnvironmentShellStatus = "live") =>
    SubscriptionRef.set(session, liveSession).pipe(
      Effect.andThen(Effect.sync(() => registry.set(statusAtom(ENVIRONMENT_ID), status))),
    );
  return {
    registry,
    commands,
    store,
    storage,
    requests,
    statusAtom,
    snapshotAtom,
    pendingSyncAtom,
    reconnect,
  };
});

const queued = (storage: { value: string | null }): PendingThreadTriages => {
  if (storage.value === null) return [];
  return (JSON.parse(storage.value) as { entries: PendingThreadTriages }).entries;
};

describe("threadTriageOutbox protocol modelRun", () => {
  interface Model {
    readonly present: Set<string>;
    readonly claimed: Set<string>;
    readonly applied: Set<string>;
  }
  interface Real {
    entries: PendingThreadTriages;
  }
  const makeEntry = (
    commandId: string,
    threadId = THREAD_ID,
    action: PendingThreadTriage["action"] = { type: "settle" },
  ): PendingThreadTriage => ({
    environmentId: ENVIRONMENT_ID,
    threadId,
    commandId: CommandId.make(commandId),
    action,
    queuedAt: NOW,
    seen: JSON.stringify([null, "idle", 0, null, null]),
  });
  const secondThread = ThreadId.make("thread-other");
  const seed = [
    makeEntry("cmd-1", THREAD_ID, { type: "snooze", snoozedUntil: "2099-01-01T00:00:00.000Z" }),
    makeEntry("cmd-2", secondThread),
  ];
  const assertInvariant = (condition: boolean, message: string) => {
    if (!condition) throw new Error(message);
  };
  const cmd = (
    kind: "claim" | "cancelOffline" | "sendSuccess" | "claimAfterCancel",
    commandId: string,
  ): fc.Command<Model, Real> => ({
    check: () => true,
    run: (model, real) => {
      const present = model.present.has(commandId);
      const claimed = model.claimed.has(commandId);
      if (kind === "claim" || kind === "claimAfterCancel") {
        const result = claimPendingEntry(real.entries, CommandId.make(commandId));
        real.entries = result.entries;
        if (present) {
          assertInvariant(result.entry !== undefined, "present entry must be claimable");
          assertInvariant(
            result.entry!.seen === decodePendingSeen(result.entry!.seen),
            "claim returns the decoded seen state",
          );
          assertInvariant(
            !isClaimedSeen(result.entry!.seen),
            "claim exposes original seen state to senders",
          );
          model.claimed.add(commandId);
        } else {
          assertInvariant(result.entry === undefined, "absent entry cannot be claimed");
          if (kind === "claimAfterCancel") {
            assertInvariant(
              !real.entries.some((entry) => entry.commandId === CommandId.make(commandId)),
              "a cancelled entry must never be claimable or sent afterwards",
            );
          }
        }
      } else if (kind === "cancelOffline") {
        const { entries, removed } = removePendingEntries(
          real.entries,
          (item) => item.commandId === CommandId.make(commandId),
        );
        const mayHaveBeenSent = removed.some((item) => isClaimedEntry(item));
        const canCancel = shouldCancelOnDevice({
          removed: removed.length > 0,
          mayHaveBeenSent,
          live: false,
        });
        assertInvariant(
          removed.length > 0 === present,
          "remove must find exactly the entries present in the model",
        );
        assertInvariant(
          mayHaveBeenSent === claimed,
          "claimed state must match the production claim marker",
        );
        assertInvariant(
          !(canCancel && claimed),
          "offline cancel must not report success for a possibly sent entry",
        );
        if (canCancel) {
          assertInvariant(!claimed, "cancel success requires an unclaimed entry");
          model.present.delete(commandId);
          model.claimed.delete(commandId);
          real.entries = entries;
        } else if (removed.length > 0) {
          assertInvariant(claimed, "restored entries must stay marked as claimed");
          real.entries = restorePendingEntries(entries, removed);
          assertInvariant(
            real.entries.some((entry) => entry.commandId === CommandId.make(commandId)),
            "claimed entry is restored after failed offline undo",
          );
        } else {
          real.entries = entries;
        }
      } else {
        const { entries } = removePendingEntries(
          real.entries,
          (item) => item.commandId === CommandId.make(commandId),
        );
        real.entries = entries;
        if (claimed) model.applied.add(commandId);
        model.present.delete(commandId);
        model.claimed.delete(commandId);
        assertInvariant(
          !real.entries.some((entry) => entry.commandId === CommandId.make(commandId)),
          "successful send/forget removes only the captured command id",
        );
      }
    },
    toString: () => `${kind}(${commandId})`,
  });
  it("keeps claim/cancel/send linearization invariants across interleavings", () => {
    const commands = fc.commands(
      [
        fc
          .constantFrom("cmd-1", "cmd-2")
          .chain((commandId) =>
            fc.constantFrom(
              cmd("claim", commandId),
              cmd("cancelOffline", commandId),
              cmd("sendSuccess", commandId),
              cmd("claimAfterCancel", commandId),
            ),
          ),
      ],
      { maxCommands: 18 },
    );
    fc.assert(
      fc.property(commands, (generated) => {
        fc.modelRun(
          () => ({
            model: {
              present: new Set(["cmd-1", "cmd-2"]),
              claimed: new Set(),
              applied: new Set(),
            } satisfies Model,
            real: { entries: seed } satisfies Real,
          }),
          generated,
        );
      }),
      { numRuns: 250, seed: 17 },
    );
  });
});

describe("threadTriageOutbox retry and cross-tab behavior", () => {
  it.effect("retries a transient send failure while live after backoff", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ connected: false });
      yield* Effect.exit(
        h.commands.settle.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: SETTLE_INPUT,
        }),
      );
      const entry = queued(h.storage)[0]!;
      yield* h.reconnect();
      const first = yield* Queue.take(h.requests);
      expect(first.command).toMatchObject({
        type: "thread.settle",
        commandId: entry.commandId,
      });
      yield* Deferred.fail(
        first.reply,
        new RpcClientError.RpcClientError({
          reason: new RpcClientError.RpcClientDefect({
            message: "socket closed",
            cause: new Error("socket closed"),
          }),
        }),
      );
      yield* TestClock.adjust("250 millis");
      const second = yield* Queue.take(h.requests);
      expect(second.command).toMatchObject({
        type: "thread.settle",
        commandId: entry.commandId,
      });
      yield* Deferred.succeed(second.reply, { sequence: 2 });
      yield* waitFor(h.registry, h.pendingSyncAtom, (threads) => threads.size === 0);
      expect(queued(h.storage)).toEqual([]);
    }),
  );

  it.effect("replays a locally queued change while the shell stays live", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const settle = yield* Effect.forkChild(
        h.commands.settle.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: SETTLE_INPUT,
        }),
        { startImmediately: true },
      );
      const first = yield* Queue.take(h.requests);
      yield* Deferred.fail(
        first.reply,
        new EnvironmentRpcUnavailableError({
          environmentId: ENVIRONMENT_ID,
          message: "offline",
        }),
      );
      yield* Fiber.join(settle);
      const entry = queued(h.storage)[0]!;
      const replay = yield* Queue.take(h.requests);
      expect(replay.command).toMatchObject({
        type: "thread.settle",
        commandId: entry.commandId,
      });
      yield* Deferred.succeed(replay.reply, { sequence: 2 });
      yield* waitFor(h.registry, h.pendingSyncAtom, (threads) => threads.size === 0);
      expect(queued(h.storage)).toEqual([]);
    }),
  );

  it.effect("offline cancel of a claimed queue entry is not silently reported on-device", () =>
    Effect.gen(function* () {
      const storage = { value: null as string | null };
      const changes = yield* Queue.unbounded<void>();
      const pulls = yield* Queue.unbounded<void>();
      const live = yield* makeHarness({
        storage,
        changes: Stream.fromEffectRepeat(
          Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(changes))),
        ),
      });
      yield* Queue.take(pulls);
      const changed = Queue.offer(changes, undefined).pipe(Effect.andThen(Queue.take(pulls)));
      const offline = yield* makeHarness({ connected: false, storage });
      yield* Effect.exit(
        offline.commands.settle.run(offline.registry, {
          environmentId: ENVIRONMENT_ID,
          input: SETTLE_INPUT,
        }),
      );
      const entry = queued(storage)[0]!;
      yield* changed;
      const request = yield* Queue.take(live.requests);
      expect(request.command).toMatchObject({
        type: "thread.settle",
        commandId: entry.commandId,
      });
      const stored = queued(storage);
      expect(stored).toHaveLength(1);
      expect(stored[0]!.commandId).toBe(entry.commandId);
      expect(isClaimedSeen(stored[0]!.seen)).toBe(true);

      const cancelled = yield* Effect.exit(
        offline.commands.unsettle.run(offline.registry, {
          environmentId: ENVIRONMENT_ID,
          input: UNSETTLE_INPUT,
        }),
      );
      expect(Exit.isFailure(cancelled)).toBe(true);
      const restored = queued(storage);
      expect(restored).toHaveLength(1);
      expect(restored[0]!.commandId).toBe(entry.commandId);

      yield* Deferred.succeed(request.reply, { sequence: 2 });
      yield* waitFor(live.registry, live.pendingSyncAtom, (threads) => threads.size === 0);
      expect(queued(storage)).toEqual([]);
    }),
  );
});

describe("threadTriageOutbox snapshot wake and retry exhaustion", () => {
  it.effect(
    "wakes replay when the authoritative snapshot changes and drops stale queued work",
    () =>
      Effect.gen(function* () {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
        const h = yield* makeHarness({ connected: false });
        yield* Effect.exit(
          h.commands.settle.run(h.registry, {
            environmentId: ENVIRONMENT_ID,
            input: SETTLE_INPUT,
          }),
        );
        const entry = queued(h.storage)[0]!;
        yield* h.reconnect();
        const first = yield* Queue.take(h.requests);
        yield* Deferred.fail(
          first.reply,
          new RpcClientError.RpcClientError({
            reason: new RpcClientError.RpcClientDefect({
              message: "socket closed",
              cause: new Error("socket closed"),
            }),
          }),
        );

        // A newer authoritative snapshot that matches the queued action's seen state wakes replay
        // immediately instead of waiting for the backoff tick.
        const authoritative = {
          ...SNAPSHOT,
          snapshotSequence: 2,
          threads: [{ ...SNAPSHOT.threads[0]! }],
        };
        h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), authoritative);
        const resent = yield* Queue.take(h.requests);
        expect(resent.command).toMatchObject({
          type: "thread.settle",
          commandId: entry.commandId,
        });
        yield* Deferred.fail(
          resent.reply,
          new RpcClientError.RpcClientError({
            reason: new RpcClientError.RpcClientDefect({
              message: "socket closed",
              cause: new Error("socket closed"),
            }),
          }),
        );
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(250));
        const third = yield* Queue.take(h.requests);
        yield* Deferred.fail(
          third.reply,
          new RpcClientError.RpcClientError({
            reason: new RpcClientError.RpcClientDefect({
              message: "socket closed",
              cause: new Error("socket closed"),
            }),
          }),
        );

        // A snapshot where the row moved on makes the queued action stale: replay forgets it.
        const settled = {
          ...authoritative,
          snapshotSequence: 3,
          threads: [
            {
              ...authoritative.threads[0]!,
              settledOverride: "settled" as const,
              settledAt: NOW,
            },
          ],
        };
        h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), settled);
        yield* waitFor(h.registry, h.pendingSyncAtom, (threads) => threads.size === 0);
        expect(queued(h.storage)).toEqual([]);
        expect(h.registry.get(h.commands.snapshotAtom(ENVIRONMENT_ID))).toBe(settled);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
        expect(yield* Queue.poll(h.requests)).toBe(Option.none());
      }),
  );

  it.effect(
    "exhausted transient retries stop overlaying stale state and recover on a new shell",
    () =>
      Effect.gen(function* () {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
        const h = yield* makeHarness({ connected: false });
        yield* Effect.exit(
          h.commands.settle.run(h.registry, {
            environmentId: ENVIRONMENT_ID,
            input: SETTLE_INPUT,
          }),
        );
        const entry = queued(h.storage)[0]!;
        yield* h.reconnect();
        for (let attempt = 0; attempt <= MAX_TRANSIENT_RETRIES; attempt += 1) {
          const request = yield* Queue.take(h.requests);
          expect(request.command).toMatchObject({
            type: "thread.settle",
            commandId: entry.commandId,
          });
          yield* Deferred.fail(
            request.reply,
            new RpcClientError.RpcClientError({
              reason: new RpcClientError.RpcClientDefect({
                message: "socket closed",
                cause: new Error("socket closed"),
              }),
            }),
          );
          if (attempt < MAX_TRANSIENT_RETRIES) {
            yield* Effect.promise(() => vi.advanceTimersByTimeAsync(250 * 2 ** attempt));
          }
        }
        yield* waitFor(h.registry, h.pendingSyncAtom, (threads) => threads.size === 0);
        expect(h.registry.get(h.commands.snapshotAtom(ENVIRONMENT_ID))).toBe(SNAPSHOT);
        expect(queued(h.storage).map((item) => item.commandId)).toEqual([entry.commandId]);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
        expect(yield* Queue.poll(h.requests)).toBe(Option.none());

        // A new authoritative snapshot is a controlled reset: the still-stored change retries.
        const refreshed = { ...SNAPSHOT, snapshotSequence: 2 };
        h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), refreshed);
        const recovered = yield* Queue.take(h.requests);
        expect(recovered.command).toMatchObject({
          type: "thread.settle",
          commandId: entry.commandId,
        });
        yield* Deferred.succeed(recovered.reply, { sequence: 2 });
        yield* waitFor(h.registry, h.pendingSyncAtom, (threads) => threads.size === 0);
        expect(queued(h.storage)).toEqual([]);
      }),
  );

  it.effect("observes exhausted entry ids on the outbox and clears them after recovery", () =>
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
      const storage = { value: null as string | null };
      const store = makeThreadTriageOutboxStore((next) =>
        Effect.sync(() => {
          storage.value = next(storage.value) ?? storage.value;
        }),
      );
      const transient = new RpcClientError.RpcClientError({
        reason: new RpcClientError.RpcClientDefect({
          message: "socket closed",
          cause: new Error("socket closed"),
        }),
      });
      const requests = yield* Queue.unbounded<Deferred.Deferred<{ sequence: number }, Error>>();
      const runtime = Atom.runtime(
        Layer.mergeAll(
          Layer.succeed(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size).fill(++randomCalls % 256)),
          ),
          Layer.succeed(ThreadTriageOutboxStore, store),
        ),
      );
      const snapshotAtom = Atom.family((_environmentId: EnvironmentId) =>
        Atom.make<typeof SNAPSHOT | null>(SNAPSHOT),
      );
      const statusAtom = Atom.family((_environmentId: EnvironmentId) =>
        Atom.make<EnvironmentShellStatus>("cached"),
      );
      const outbox = createThreadTriageOutbox({
        runtime,
        sourceSnapshotAtom: snapshotAtom,
        shellStatusAtom: statusAtom,
        apply: (thread, action, queuedAt) =>
          action.type === "settle"
            ? {
                ...thread,
                pendingRuntimeRequest: null,
                settledOverride: "settled",
                settledAt: queuedAt,
              }
            : {
                ...thread,
                snoozedUntil: DateTime.makeUnsafe(action.snoozedUntil),
                snoozedAt: queuedAt,
              },
        send: () =>
          Effect.gen(function* () {
            const reply = yield* Deferred.make<{ sequence: number }, Error>();
            yield* Queue.offer(requests, reply);
            return yield* Deferred.await(reply);
          }),
        readFamily: {
          label: "unused",
          run: () => Effect.die("unused"),
        } satisfies AtomCommand<
          {
            readonly environmentId: EnvironmentId;
            readonly input: { readonly threadId: ThreadId };
          },
          OrchestrationV2ThreadFamily,
          never
        >,
      });
      const offline = {
        label: "offline-settle",
        run: () =>
          Effect.fail(
            new EnvironmentRpcUnavailableError({
              environmentId: ENVIRONMENT_ID,
              message: "offline",
            }),
          ),
      } satisfies AtomCommand<
        { readonly environmentId: EnvironmentId; readonly input: { readonly threadId: ThreadId } },
        ShellCommandReceipt,
        EnvironmentRpcUnavailableError
      >;
      const settle = outbox.queueWhenOffline(offline, () => ({ type: "settle" as const }));
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      registry.mount(outbox.snapshotAtom(ENVIRONMENT_ID));
      registry.mount(outbox.pendingSyncAtom(ENVIRONMENT_ID));
      registry.mount(outbox.failedEntryIdsAtom(ENVIRONMENT_ID));
      yield* Effect.exit(
        settle.run(registry, { environmentId: ENVIRONMENT_ID, input: SETTLE_INPUT }),
      );
      const entry = queued(storage)[0]!;
      registry.set(statusAtom(ENVIRONMENT_ID), "live");
      for (let attempt = 0; attempt <= MAX_TRANSIENT_RETRIES; attempt += 1) {
        const reply = yield* Queue.take(requests);
        yield* Deferred.fail(reply, transient);
        if (attempt < MAX_TRANSIENT_RETRIES) {
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(250 * 2 ** attempt));
        }
      }
      yield* waitFor(registry, outbox.failedEntryIdsAtom(ENVIRONMENT_ID), (ids) =>
        ids.has(entry.commandId),
      );
      expect(registry.get(outbox.pendingSyncAtom(ENVIRONMENT_ID)).size).toBe(0);
      expect(registry.get(outbox.snapshotAtom(ENVIRONMENT_ID))).toBe(SNAPSHOT);
      expect(queued(storage).map((item) => item.commandId)).toEqual([entry.commandId]);

      registry.set(statusAtom(ENVIRONMENT_ID), "cached");
      registry.set(statusAtom(ENVIRONMENT_ID), "live");
      const recovered = yield* Queue.take(requests);
      yield* Deferred.succeed(recovered, { sequence: 2 });
      yield* waitFor(
        registry,
        outbox.pendingSyncAtom(ENVIRONMENT_ID),
        (threads) => threads.size === 0,
      );
      expect(registry.get(outbox.failedEntryIdsAtom(ENVIRONMENT_ID)).size).toBe(0);
      expect(queued(storage)).toEqual([]);
    }),
  );

  it("∀ entries and failed ids: exhausted entries are never overlaid or marked syncing", () => {
    const entryArb = fc
      .tuple(fc.integer({ min: 1, max: 40 }), fc.constantFrom("settle" as const, "snooze" as const))
      .map(([id, kind]): PendingThreadTriage => ({
        environmentId: ENVIRONMENT_ID,
        threadId: ThreadId.make(`thread-${id}`),
        commandId: CommandId.make(`cmd-${id}`),
        action:
          kind === "settle"
            ? { type: "settle" }
            : { type: "snooze", snoozedUntil: "2099-01-01T00:00:00.000Z" },
        queuedAt: NOW,
        seen: "seen",
      }));
    const payload = fc.array(entryArb, { maxLength: 12 }).chain((entries) =>
      fc
        .array(fc.boolean(), { minLength: entries.length, maxLength: entries.length })
        .map((flags) => ({
          entries,
          failed: new Set(
            entries.flatMap((entry, index) => (flags[index] ? [entry.commandId] : [])),
          ),
        })),
    );
    fc.assert(
      fc.property(payload, ({ entries, failed }) => {
        const active = activePendingTriageEntries(entries, failed);
        expect(active.every((entry) => !failed.has(entry.commandId))).toBe(true);
        expect(active.length).toBe(
          entries.length - entries.filter((entry) => failed.has(entry.commandId)).length,
        );
      }),
      { numRuns: 250 },
    );
  });

  it("∀ attempt and retry budget: decisions schedule up to the cap, then exhaust or clear", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 30 }),
        fc.integer({ min: 0, max: 10 }),
        fc.boolean(),
        (attempt, maxRetries, retrying) => {
          const decision = nextTransientRetryDecision({ attempt, retrying, maxRetries });
          if (!retrying) {
            expect(decision).toEqual({ kind: "clear" });
          } else if (attempt >= maxRetries) {
            expect(decision).toEqual({ kind: "exhausted" });
          } else {
            expect(decision).toEqual({ kind: "schedule", attempt: attempt + 1 });
          }
        },
      ),
      { numRuns: 250 },
    );
  });
});
