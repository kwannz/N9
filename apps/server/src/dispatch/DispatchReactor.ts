// 职责：通过 N9 Scheduler 周期触发 dispatch 在线巡检与保留期清理（只调用 Service 的 CAS/恢复原语）。
// 边界：不执行副作用、不轮询 outbox；测试直接调用服务方法，不依赖 sleep。
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Scheduler from "../scheduling/Scheduler.ts";
import * as DispatchRecoveryService from "./DispatchRecoveryService.ts";
import * as DispatchService from "./DispatchService.ts";

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const scheduler = yield* Scheduler.Scheduler;
    const recovery = yield* DispatchRecoveryService.DispatchRecoveryService;
    const service = yield* DispatchService.DispatchService;
    yield* scheduler.register("dispatch-recovery", recovery.reconcileActiveAttempts);
    yield* scheduler.register("dispatch-prune", service.pruneExpired().pipe(Effect.asVoid));
  }),
);
