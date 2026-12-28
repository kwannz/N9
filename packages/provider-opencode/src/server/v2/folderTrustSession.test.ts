// 职责：固化分流规约——线程的每次调用都落在与其文件夹信任相符的一侧，信任改变后也不例外。
// 边界：内层会话用记录调用的替身，不起 OpenCode 进程；真实进程的隔离在断网容器里实测。
// 不变量：序列里必须既有换边也有不换边，否则断言没有意义。
import { assert, describe, it } from "@effect/vitest";
import type { OrchestrationV2ProviderThread } from "@n9tools/contracts";
import type * as ProviderAdapter from "@n9tools/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as fc from "fast-check";

import { type FolderTrustSide, makeFolderTrustSession } from "./folderTrustSession.ts";

type Event = ProviderAdapter.ProviderAdapterV2Event;

const policyFor = (untrusted: boolean) =>
  (untrusted
    ? { untrustedFolder: { files: ["opencode.json"] } }
    : {}) as unknown as ProviderAdapter.ProviderAdapterV2RuntimePolicy;
const threadOf = (index: number) =>
  ({
    nativeThreadRef: { nativeId: `native-${index}` },
  }) as unknown as OrchestrationV2ProviderThread;

/** `first` is the side whose thread opened the shared session, as after a restart. */
const makeHarness = Effect.fnUntraced(function* (first: boolean = false) {
  const calls: Array<{ readonly untrusted: boolean; readonly call: string }> = [];
  const events = new Map<boolean, Queue.Queue<Event>>();
  const session = yield* makeFolderTrustSession(
    policyFor(first),
    Effect.fnUntraced(function* (untrusted) {
      const queue = yield* Queue.unbounded<Event>();
      events.set(untrusted, queue);
      const record = (call: string) => Effect.sync(() => void calls.push({ untrusted, call }));
      return {
        instanceId: "opencode",
        driver: "opencode",
        providerSessionId: "shared",
        providerSession: {},
        events: Stream.fromQueue(queue),
        resumeThread: ({ providerThread }: { readonly providerThread: unknown }) =>
          record("resume").pipe(Effect.as(providerThread)),
        startTurn: () => record("start"),
        steerTurn: () => record("steer"),
        interruptTurn: () => record("interrupt"),
        leaveThread: () => record("leave"),
        rollbackThread: () => record("rollback"),
        respondToRuntimeRequest: () => record("respond"),
      } as unknown as FolderTrustSide;
    }),
  );
  return { calls, events, session };
});

const steps = fc.array(
  fc.record({
    thread: fc.nat(2),
    untrusted: fc.boolean(),
    call: fc.constantFrom(
      "resume" as const,
      "start" as const,
      "steer" as const,
      "interrupt" as const,
      "rollback" as const,
    ),
  }),
  { minLength: 1, maxLength: 12 },
);

describe("OpenCode 2 folder trust", () => {
  it.effect("keeps every call of a thread on the side its folder's trust allows", () =>
    Effect.gen(function* () {
      let moves = 0;
      let unseenRollbacks = 0;
      const samples = fc.sample(fc.tuple(fc.boolean(), steps), { numRuns: 200, seed: 20261227 });
      for (const [first, script] of [
        // Editing an old thread first thing after a restart, with a trusted one already open.
        [false, [{ thread: 1, untrusted: true, call: "rollback" }]] as const,
        ...samples,
      ]) {
        const { calls, events, session } = yield* makeHarness(first);
        const placed = new Map<number, boolean>();
        for (const { thread, untrusted, call } of script) {
          const input = { providerThread: threadOf(thread), runtimePolicy: policyFor(untrusted) };
          const before = placed.get(thread);
          calls.length = 0;
          if (call === "rollback" && before === undefined) unseenRollbacks++;
          if (call === "resume" || call === "start" || call === "rollback")
            placed.set(thread, untrusted);
          // Without a policy the thread stays where its last load put it.
          else if (before === undefined) continue;
          if (call === "resume") yield* session.resumeThread(input);
          if (call === "start") yield* session.startTurn(input as never);
          if (call === "rollback") yield* session.rollbackThread(input as never);
          if (call === "steer") yield* session.steerTurn(input as never);
          if (call === "interrupt") yield* session.interruptTurn(input as never);
          const moved = before !== undefined && before !== placed.get(thread);
          if (moved) moves++;
          assert.deepStrictEqual(calls, [
            ...(moved ? [{ untrusted: before, call: "leave" }] : []),
            { untrusted: placed.get(thread)!, call },
          ]);
          if (!moved) continue;
          // The side it left can still have an update on the way.
          const late = { type: "provider_thread.updated", providerThread: threadOf(thread) };
          yield* Queue.offer(events.get(before)!, late as unknown as Event);
          yield* Stream.runDrain(Stream.take(session.events, 1));
          calls.length = 0;
          yield* session.interruptTurn(input as never);
          assert.deepStrictEqual(calls, [{ untrusted: placed.get(thread)!, call: "interrupt" }]);
        }
      }
      assert.isAbove(moves, 0);
      assert.isAbove(unseenRollbacks, 0);
    }).pipe(Effect.scoped),
  );

  it.effect("answers a request on the side that asked", () =>
    Effect.gen(function* () {
      const { calls, events, session } = yield* makeHarness();
      yield* session.resumeThread({ providerThread: threadOf(1), runtimePolicy: policyFor(true) });
      const asked = {
        type: "runtime_request.updated",
        runtimeRequest: { id: "request-1" },
      } as unknown as Event;
      yield* Queue.offer(events.get(true)!, asked);
      assert.deepStrictEqual(yield* Stream.runCollect(Stream.take(session.events, 1)), [asked]);
      calls.length = 0;
      yield* session.respondToRuntimeRequest({ requestId: "request-1" } as never);
      assert.deepStrictEqual(calls, [{ untrusted: true, call: "respond" }]);
    }).pipe(Effect.scoped),
  );

  it.effect("does not hold up a trusted thread while the other side starts", () =>
    Effect.gen(function* () {
      const starting = yield* Deferred.make<void>();
      const calls: Array<string> = [];
      const session = yield* makeFolderTrustSession(
        policyFor(false),
        Effect.fnUntraced(function* (untrusted) {
          if (untrusted) yield* Deferred.await(starting);
          return {
            events: Stream.never,
            startTurn: () => Effect.sync(() => void calls.push(untrusted ? "isolated" : "trusted")),
          } as unknown as FolderTrustSide;
        }),
      );
      const turn = (index: number, untrusted: boolean) =>
        session.startTurn({
          providerThread: threadOf(index),
          runtimePolicy: policyFor(untrusted),
        } as never);
      const waiting = yield* Effect.forkChild(turn(1, true), { startImmediately: true });
      yield* turn(2, false);
      assert.deepStrictEqual(calls, ["trusted"]);
      yield* Deferred.succeed(starting, undefined);
      yield* Fiber.join(waiting);
      assert.deepStrictEqual(calls, ["trusted", "isolated"]);
    }).pipe(Effect.scoped),
  );
});
