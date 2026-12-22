import { CommandId, MessageId, type OrchestrationV2Command } from "@n9tools/contracts";
import * as DateTime from "effect/DateTime";
import type * as ProjectionStore from "./ProjectionStore.ts";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

/** When the thread's latest run could be resumed after its usage limit, or null if it never is. */
function resumableResetMs(thread: ProjectionStore.ProjectionLimitRecoveryCandidate): number | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  return Number.isFinite(resetMs) &&
    resetMs > DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt)
    ? resetMs
    : null;
}

/** Keeps the worker from resuming the thread's limited run, whether or not it was armed yet. */
export function disarmLimitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  nowMs: number,
): OrchestrationV2Command | null {
  const { latestRunId, usageLimitResetAt, limitRecovery } = thread;
  if (resumableResetMs(thread) === null || !latestRunId || !usageLimitResetAt) return null;
  if (
    limitRecovery?.runId === latestRunId &&
    limitRecovery.resetAt === usageLimitResetAt &&
    !limitRecovery.autoResume
  )
    return null;
  return {
    type: "thread.metadata.update",
    commandId: CommandId.make(`limit-disarm:${thread.id}:${latestRunId}:${nowMs}`),
    threadId: thread.id,
    limitRecovery: { runId: latestRunId, resetAt: usageLimitResetAt, autoResume: false },
  };
}

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
): OrchestrationV2Command | null {
  const resetMs = resumableResetMs(thread);
  if (resetMs === null || !thread.latestRunId || !thread.usageLimitResetAt) return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    if (!autoResume && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume,
        snooze: snooze && resetMs > nowMs,
      },
    };
  }
  if (
    !recovery.autoResume ||
    resetMs > nowMs ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}
