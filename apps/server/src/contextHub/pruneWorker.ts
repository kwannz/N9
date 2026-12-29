// 职责：周期清理 Context Hub 的过期条目与 skill 索引；单次失败只告警并继续调度，中断正常终止。
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as ContextHubService from "./ContextHubService.ts";

const CONTEXT_HUB_PRUNE_INTERVAL = Duration.minutes(5);

export const pruneLoop = (
  contextHub: ContextHubService.ContextHubService["Service"],
  interval: Duration.Input = CONTEXT_HUB_PRUNE_INTERVAL,
) =>
  contextHub.pruneExpiredEntries().pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.interrupt
        : Effect.logWarning("[context-hub] Expired entry prune failed", { cause }),
    ),
    Effect.repeat(Schedule.spaced(interval)),
  );

export const makePruneWorker = (interval: Duration.Input = CONTEXT_HUB_PRUNE_INTERVAL) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const contextHub = yield* ContextHubService.ContextHubService;
      yield* pruneLoop(contextHub, interval).pipe(Effect.forkScoped);
    }),
  );

export const layer = makePruneWorker();
