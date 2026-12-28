// 职责：守护画布桥的安全与可靠性：回执只认被选中的窗口，画布没开或断线时如实失败，从不排队或重发。
// 边界：直接驱动服务；RPC 权限由 RpcAuthorization 覆盖，画板规则由网页端覆盖。
// 不变量：超时用 TestClock 推进，不等真实时间。
import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  type CanvasAgentOutcome,
  type CanvasAgentRequest,
  RunId,
  ThreadId,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CanvasBridge from "./CanvasBridge.ts";

const thread = ThreadId.make("thread-1");
const layer = CanvasBridge.layer.pipe(Layer.provide(NodeCrypto.layer));
const outcome = (revision: string): CanvasAgentOutcome => ({
  status: "done",
  snapshot: { revision, totalDurationMs: 0, cards: [], otherAssets: [] },
});

/** Opens a window's canvas; closing the returned scope closes it. */
const openWindow = Effect.fnUntraced(function* (client: string, threadId = thread) {
  const bridge = yield* CanvasBridge.CanvasBridge;
  const scope = yield* Scope.make();
  const received = yield* Queue.unbounded<CanvasAgentRequest>();
  yield* bridge.subscribe(threadId, client).pipe(
    Stream.runForEach((request) => Queue.offer(received, request)),
    Effect.forkIn(scope, { startImmediately: true }),
  );
  return {
    received,
    close: Scope.close(scope, Exit.void),
    answer: (requestId: string, revision: string) =>
      bridge.report(client, {
        type: "outcome",
        threadId,
        requestId,
        outcome: outcome(revision),
      }),
  };
});

it.layer(layer)("CanvasBridge", (it) => {
  it.effect("takes an answer only from the window it asked", () =>
    Effect.gen(function* () {
      const bridge = yield* CanvasBridge.CanvasBridge;
      const first = yield* openWindow("socket-a");
      const second = yield* openWindow("socket-b");
      // The person goes back to the first window.
      yield* bridge.report("socket-a", { type: "active", threadId: thread });
      const run = RunId.make("run-1");
      const asked = yield* Effect.forkChild(bridge.request(thread, { type: "read" }, run), {
        startImmediately: true,
      });
      const { requestId, runId } = yield* Queue.take(first.received);
      expect(runId).toBe(run);

      yield* second.answer(requestId, "forged");
      yield* first.answer(requestId, "real");

      expect(yield* Fiber.join(asked)).toEqual(outcome("real"));
      expect(yield* Queue.size(second.received)).toBe(0);
      yield* first.close;
      yield* second.close;
    }),
  );

  it.effect("fails at once without an open canvas, and sends nothing when one opens later", () =>
    Effect.gen(function* () {
      const bridge = yield* CanvasBridge.CanvasBridge;
      const other = yield* openWindow("socket-a", ThreadId.make("thread-2"));
      expect(yield* Effect.flip(bridge.request(thread, { type: "read" }))).toMatchObject({
        _tag: "CanvasNotOpenError",
      });
      const late = yield* openWindow("socket-b");
      expect(yield* Queue.size(late.received)).toBe(0);
      expect(yield* Queue.size(other.received)).toBe(0);
      yield* other.close;
      yield* late.close;
    }),
  );

  it.effect("says the result is unknown when the window closes or stays silent", () =>
    Effect.gen(function* () {
      const bridge = yield* CanvasBridge.CanvasBridge;
      const lost = { _tag: "CanvasAnswerLostError" };
      const closing = yield* openWindow("socket-a");
      const first = yield* Effect.forkChild(Effect.flip(bridge.request(thread, { type: "read" })), {
        startImmediately: true,
      });
      yield* Queue.take(closing.received);
      // Waits for its turn behind the first, so its window is gone before it was ever sent.
      const queued = yield* Effect.forkChild(
        Effect.flip(bridge.request(thread, { type: "read" })),
        { startImmediately: true },
      );
      yield* closing.close;
      expect(yield* Fiber.join(first)).toMatchObject(lost);
      expect(yield* Fiber.join(queued)).toMatchObject({ _tag: "CanvasNotOpenError" });

      const silent = yield* openWindow("socket-b");
      const waiting = yield* Effect.forkChild(
        Effect.flip(bridge.request(thread, { type: "read" })),
        { startImmediately: true },
      );
      const { requestId } = yield* Queue.take(silent.received);
      yield* TestClock.adjust("10 seconds");
      expect(yield* Fiber.join(waiting)).toMatchObject(lost);
      // An answer after that belongs to no one, and the next request is a new one.
      yield* silent.answer(requestId, "late");
      const next = yield* Effect.forkChild(bridge.request(thread, { type: "read" }), {
        startImmediately: true,
      });
      yield* silent.answer((yield* Queue.take(silent.received)).requestId, "next");
      expect(yield* Fiber.join(next)).toEqual(outcome("next"));
      yield* silent.close;
    }),
  );

  it.effect("offers the tools only to sessions that found the canvas open", () =>
    Effect.gen(function* () {
      const bridge = yield* CanvasBridge.CanvasBridge;
      expect(bridge.offersTools(thread, "session-1")).toBe(false);
      const window = yield* openWindow("socket-a");
      expect(bridge.offersTools(thread, "session-1")).toBe(true);
      expect(bridge.offersTools(ThreadId.make("thread-2"), "session-2")).toBe(false);
      yield* window.close;
      expect(bridge.isOpen(thread)).toBe(false);
      expect(bridge.offersTools(thread, "session-1")).toBe(true);
      expect(bridge.offersTools(thread, "session-3")).toBe(false);
    }),
  );
});
