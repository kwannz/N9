// oxlint-disable effecttsgo/node-builtin-import -- Reads production server wiring and creates temp fixtures.
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as Server from "../server.ts";
import * as ServerConfig from "../config.ts";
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

it.effect("propagates interruption instead of swallowing it", () => {
  const logs: Array<string> = [];
  const captureLogger = Logger.make(({ message }) => {
    logs.push(Array.isArray(message) ? message.map(String).join(" ") : String(message));
  });
  return Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const first = yield* Deferred.make<void>();
    const prune: ContextHubService.ContextHubService["Service"]["pruneExpiredEntries"] = () =>
      Effect.gen(function* () {
        yield* Ref.update(calls, (value) => value + 1);
        yield* Deferred.succeed(first, undefined);
        return yield* Effect.interrupt;
      });
    const service = {
      pruneExpiredEntries: prune,
    } as unknown as ContextHubService.ContextHubService["Service"];
    const fiber = yield* Effect.forkChild(PruneWorker.pruneLoop(service, Duration.seconds(10)));
    yield* Deferred.await(first);
    const exit = yield* Fiber.await(fiber);
    assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
    assert.strictEqual(yield* Ref.get(calls), 1);
    assert.isFalse(logs.some((line) => line.includes("Expired entry prune failed")));
  }).pipe(Effect.provide(Logger.layer([captureLogger])));
});
it.effect("wires the real prune worker through the production server layer builder", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const first = yield* Deferred.make<void>();
    const prune: ContextHubService.ContextHubService["Service"]["pruneExpiredEntries"] = () =>
      Effect.gen(function* () {
        yield* Ref.update(calls, (value) => value + 1);
        yield* Deferred.succeed(first, undefined);
        return 0;
      });
    const scope = yield* Scope.make();
    const configContext = yield* Layer.buildWithScope(
      ServerConfig.layerTest(process.cwd(), { prefix: "n9-prune-server-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
      scope,
    );
    const built = yield* Server.buildServerLayer({
      applicationLayersOverride: Layer.empty,
      config: Context.get(configContext, ServerConfig.ServerConfig),
      invokedAs: "n9",
      ownership: { publish: () => Effect.void },
    });
    const applicationLayer = built.applicationLayer as unknown as Layer.Layer<
      never,
      never,
      ContextHubService.ContextHubService
    >;
    yield* Layer.buildWithScope(applicationLayer.pipe(Layer.provide(serviceLayer(prune))), scope);
    yield* Deferred.await(first);
    assert.strictEqual(yield* Ref.get(calls), 1);
    yield* Scope.close(scope, Exit.void);
  }),
);

it.effect("covers production default application layers and entry layer selection", () =>
  Effect.gen(function* () {
    const localLayers = serviceLayer(() => Effect.succeed(0));
    const overrideLayers = serviceLayer(() => Effect.succeed(0));
    const entryLayer = serviceLayer(() => Effect.succeed(0));
    assert.notStrictEqual(localLayers, overrideLayers);
    assert.notStrictEqual(localLayers, entryLayer);

    assert.strictEqual(Server.resolveApplicationLayers(undefined, localLayers), localLayers);
    assert.strictEqual(
      Server.resolveApplicationLayers(overrideLayers, localLayers),
      overrideLayers,
    );
    assert.strictEqual(
      Server.selectServerEntryLayer({ applicationLayer: localLayers, layer: entryLayer }),
      entryLayer,
    );

    const source = NodeFS.readFileSync(new URL("../server.ts", import.meta.url), "utf8");
    assert.match(
      source,
      /selectServerEntryLayer\(\s*yield\* buildServerLayer\(\{ config, ownership, invokedAs \}\)\s*\)/u,
    );
    assert.match(
      source,
      /resolveApplicationLayers\(\s*input\.applicationLayersOverride[\s\S]*?localApplicationLayers,?\s*\)/u,
    );
    yield* Effect.void;
  }),
);
