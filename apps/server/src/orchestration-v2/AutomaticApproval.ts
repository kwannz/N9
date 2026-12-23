// 职责：判定一个待批准请求能否由服务器代答：线程已是 full-access，而提问的回合仍以更低模式启动。
// 边界：只读投影与纯判定，不写事件；由 Orchestrator（点击时）与 ProviderEventIngestor（到达时）共用。
// 不变量：调用方必须持有该线程的命令锁；缺少批准卡片或回合启动模式时一律不代答，交给用户；
// 以 full-access 启动的回合仍提出的请求任何模式都要问，已要求停止的回合收不到批准，都不得代答。
import {
  isApprovalSkippedByFullAccess,
  isRuntimeModeAbove,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type RunId,
  type ThreadId,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";

/** `item` is the request's timeline card, which holds what the adapter knows about the prompt. */
export const fullAccessWouldSkip = (
  request: OrchestrationV2RuntimeRequest,
  item: OrchestrationV2TurnItem | undefined,
): boolean =>
  request.responseCapability.type === "live" &&
  item?.type === "approval_request" &&
  isApprovalSkippedByFullAccess({
    requestKind: request.kind,
    fullAccessOverride: item.fullAccessOverride,
    pushHooks: item.pushHooks,
    options: item.options,
  });

const ENDED_WITH_ITS_REQUESTS: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "interrupted",
  "cancelled",
  "failed",
]);

/**
 * A turn keeps the mode it started with, so only one that started lower raises prompts full access
 * skips. A request outside any run comes from work the thread's last executed run left behind.
 */
export const askedBelowFullAccess = Effect.fn("AutomaticApproval.askedBelowFullAccess")(function* (
  projections: Pick<ProjectionStoreV2Shape, "getThreadRecords">,
  threadId: ThreadId,
  runId: RunId | null,
) {
  const { runs } = yield* projections.getThreadRecords(
    threadId,
    ["runs"],
    runId === null
      ? { runStatuses: ["running"], includeLatestExecutedRun: true }
      : { runIds: [runId] },
  );
  const run = runs.at(-1);
  const attemptId = run?.activeAttemptId;
  if (run === undefined || attemptId == null) return false;
  // Work a completed run left behind still asks; what a stopped or failed run asks is lost.
  if (runId !== null && ENDED_WITH_ITS_REQUESTS.has(run.status)) return false;
  const { turnItems: signals } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
    turnItemTypes: ["run_interrupt_request", "run_interrupt_result"],
    turnItemRunIds: [run.id],
  });
  const signalled = (type: OrchestrationV2TurnItem["type"]) =>
    signals.some((item) => item.type === type && item.status !== "cancelled");
  if (signalled("run_interrupt_request") && !signalled("run_interrupt_result")) return false;
  const { attempts } = yield* projections.getThreadRecords(threadId, ["attempts"], {
    attemptIds: [attemptId],
  });
  const startedMode = attempts[0]?.startedModes?.runtimeMode;
  return startedMode !== undefined && isRuntimeModeAbove("full-access", startedMode);
});
