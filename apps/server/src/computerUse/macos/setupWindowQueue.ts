// 职责：安排授权窗口的打开顺序：5 秒内最多打开一次，多余请求排队且只留最新，重置会作废旧请求。
// 边界：不知道窗口如何打开或关闭，两者由调用方传入；所有后台工作归调用方的 Scope 所有。
// 不变量：重置进行中不会打开窗口；重置之前到达的请求在重置后绝不再打开窗口。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import type { ComputerUseError } from "@n9tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import { monotonicMillis } from "./permissionStatusGate.ts";

const LAUNCH_WINDOW_MS = 5_000;

/** Numbered on arrival, so a slow permission read cannot make an old request look new. */
export interface SetupRequest {
  readonly order: number;
  readonly generation: number;
}
interface SetupLaunch extends SetupRequest {
  readonly args: ReadonlyArray<string>;
}

export const make = Effect.fn("computerUse.macos.makeSetupWindowQueue")(function* (window: {
  readonly open: (args: ReadonlyArray<string>) => Effect.Effect<void, ComputerUseError>;
  readonly close: Effect.Effect<void>;
}) {
  const scope = yield* Effect.scope;
  let arrivals = 0;
  let generation = 0;
  let draining = false;
  let queued: SetupLaunch | undefined;
  let launching:
    | {
        readonly order: number;
        readonly done: Deferred.Deferred<"launched" | "cancelled", ComputerUseError>;
      }
    | undefined;
  /** `covers` is the newest request that had arrived when this window opened. */
  let last:
    | {
        readonly order: number;
        readonly covers: number;
        readonly args: string;
        readonly at: number;
      }
    | undefined;
  let resetting: Deferred.Deferred<void, ComputerUseError> | undefined;

  const isCancelled = (request: SetupRequest) => request.generation !== generation;
  const opensAt = () => (last?.at ?? Number.NEGATIVE_INFINITY) + LAUNCH_WINDOW_MS;

  // Runs in the provider's scope: a client that disconnects must not leave a launch half done.
  const launch = (request: SetupLaunch) =>
    Effect.suspend(() => {
      const done = Deferred.makeUnsafe<"launched" | "cancelled", ComputerUseError>();
      launching = { order: request.order, done };
      return window.close.pipe(
        Effect.andThen(
          Effect.suspend(() =>
            isCancelled(request)
              ? Effect.succeed("cancelled" as const)
              : window.open(request.args).pipe(
                  Effect.andThen(monotonicMillis),
                  // Measured after the launch, so a slow start cannot shorten the interval.
                  Effect.map((at) => {
                    last = {
                      order: request.order,
                      covers: arrivals,
                      args: request.args.join(" "),
                      at,
                    };
                    return "launched" as const;
                  }),
                ),
          ),
        ),
        Effect.onExit((exit) =>
          Effect.sync(() => {
            launching = undefined;
            Deferred.doneUnsafe(done, exit);
          }),
        ),
        Effect.forkIn(scope),
        Effect.andThen(Deferred.await(done)),
      );
    });

  const drain = Effect.gen(function* () {
    for (;;) {
      if (queued === undefined) {
        draining = false;
        return;
      }
      if (launching !== undefined) {
        yield* Effect.exit(Deferred.await(launching.done));
        continue;
      }
      const wait = opensAt() - (yield* monotonicMillis);
      if (wait > 0) {
        yield* Effect.sleep(wait);
        continue;
      }
      const next: SetupLaunch | undefined = queued;
      if (next === undefined) continue;
      queued = undefined;
      const alreadyShown =
        last !== undefined &&
        (next.order <= last.order ||
          (next.order <= last.covers && next.args.join(" ") === last.args));
      if (alreadyShown) continue;
      yield* launch(next).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not open the queued computer use permission window.", error),
        ),
      );
    }
  });

  return {
    arrive: Effect.sync((): SetupRequest => ({ order: (arrivals += 1), generation })),
    isCancelled,
    awaitReset: Effect.gen(function* () {
      while (resetting !== undefined) yield* Effect.exit(Deferred.await(resetting));
    }),
    /** `superseded`: a newer request's window is already showing. */
    open: (request: SetupLaunch) =>
      Effect.flatMap(monotonicMillis, (now) => {
        if (isCancelled(request)) return Effect.succeed("cancelled" as const);
        if (last !== undefined && request.order <= last.order) {
          return Effect.succeed("superseded" as const);
        }
        if (launching !== undefined && request.order < launching.order) {
          return Effect.map(Deferred.await(launching.done), (outcome) =>
            outcome === "launched" ? ("superseded" as const) : outcome,
          );
        }
        if (launching === undefined && queued === undefined && now >= opensAt()) {
          return launch(request);
        }
        if (queued === undefined || request.order > queued.order) queued = request;
        if (draining) return Effect.succeed("queued" as const);
        draining = true;
        return Effect.as(Effect.forkIn(drain, scope), "queued" as const);
      }),
    /** Cancels every earlier request, and joins a reset that is already running. */
    reset: (work: Effect.Effect<void, ComputerUseError>) =>
      Effect.suspend(() => {
        generation += 1;
        queued = undefined;
        if (resetting !== undefined) return Deferred.await(resetting);
        const done = Deferred.makeUnsafe<void, ComputerUseError>();
        resetting = done;
        return Effect.suspend(() =>
          launching === undefined ? Effect.void : Effect.exit(Deferred.await(launching.done)),
        ).pipe(
          Effect.andThen(window.close),
          Effect.andThen(work),
          Effect.onExit((exit) =>
            Effect.sync(() => {
              resetting = undefined;
              Deferred.doneUnsafe(done, exit);
            }),
          ),
          Effect.forkIn(scope),
          Effect.andThen(Deferred.await(done)),
        );
      }),
  };
});
