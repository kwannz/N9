import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as ContextHubService from "./ContextHubService.ts";
import * as PruneWorker from "./pruneWorker.ts";

const serviceLayer = (
  prune: ContextHubService.ContextHubService["Service"]["pruneExpiredEntries"],
) =>
  Layer.succeed(ContextHubService.ContextHubService, {
    pruneExpiredEntries: prune,
  } as unknown as ContextHubService.ContextHubService["Service"]);

it.effect("runs immediately, repeats at the interval, and stops when its scope closes", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const first = yield* Deferred.make<void>();
    const second = yield* Deferred.make<void>();
    const prune: ContextHubService.ContextHubService["Service"]["pruneExpiredEntries"] = () =>
      Effect.gen(function* () {
        const count = yield* Ref.updateAndGet(calls, (value) => value + 1);
        if (count === 1) yield* Deferred.succeed(first, undefined);
        if (count === 2) yield* Deferred.succeed(second, undefined);
        return 0;
      });
    const scope = yield* Scope.make();
    yield* Layer.buildWithScope(
      PruneWorker.makePruneWorker(Duration.seconds(10)).pipe(Layer.provide(serviceLayer(prune))),
      scope,
    );
    yield* Deferred.await(first);
    assert.strictEqual(yield* Ref.get(calls), 1);
    yield* TestClock.adjust("5 seconds");
    assert.strictEqual(yield* Ref.get(calls), 1);
    yield* TestClock.adjust("5 seconds");
    yield* Deferred.await(second);
    assert.strictEqual(yield* Ref.get(calls), 2);
    yield* Scope.close(scope, Exit.void);
    yield* TestClock.adjust("1 minute");
    assert.strictEqual(yield* Ref.get(calls), 2);
  }),
);

it.effect("logs a prune failure and keeps scheduling after it", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const first = yield* Deferred.make<void>();
    const second = yield* Deferred.make<void>();
    const logs: Array<string> = [];
    const captureLogger = Logger.make(({ message }) => {
      logs.push(Array.isArray(message) ? message.map(String).join(" ") : String(message));
    });
    const prune: ContextHubService.ContextHubService["Service"]["pruneExpiredEntries"] = () =>
      Effect.gen(function* () {
        const count = yield* Ref.updateAndGet(calls, (value) => value + 1);
        if (count === 1) {
          yield* Deferred.succeed(first, undefined);
          return yield* new ContextHubService.ContextHubError({
            code: "INTERNAL",
            message: "boom",
          });
        }
        if (count === 2) yield* Deferred.succeed(second, undefined);
        return 0;
      });
    const scope = yield* Scope.make();
    yield* Layer.buildWithScope(
      PruneWorker.makePruneWorker(Duration.seconds(10)).pipe(Layer.provide(serviceLayer(prune))),
      scope,
    ).pipe(Effect.provide(Logger.layer([captureLogger])));
    yield* Deferred.await(first);
    yield* TestClock.adjust("10 seconds");
    yield* Deferred.await(second);
    assert.strictEqual(yield* Ref.get(calls), 2);
    assert.isTrue(logs.some((line) => line.includes("Expired entry prune failed")));
    yield* Scope.close(scope, Exit.void);
  }),
);

it.effect("propagates interruption instead of swallowing it", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const first = yield* Deferred.make<void>();
    const logs: Array<string> = [];
    const captureLogger = Logger.make(({ message }) => {
      logs.push(Array.isArray(message) ? message.map(String).join(" ") : String(message));
    });
    const prune: ContextHubService.ContextHubService["Service"]["pruneExpiredEntries"] = () =>
      Effect.gen(function* () {
        yield* Ref.update(calls, (value) => value + 1);
        yield* Deferred.succeed(first, undefined);
        return yield* Effect.interrupt;
      });
    const scope = yield* Scope.make();
    yield* Layer.buildWithScope(
      PruneWorker.makePruneWorker(Duration.seconds(10)).pipe(Layer.provide(serviceLayer(prune))),
      scope,
    ).pipe(Effect.provide(Logger.layer([captureLogger])));
    yield* Deferred.await(first);
    yield* TestClock.adjust("1 minute");
    assert.strictEqual(yield* Ref.get(calls), 1);
    assert.isFalse(logs.some((line) => line.includes("Expired entry prune failed")));
    yield* Scope.close(scope, Exit.void);
  }),
);
