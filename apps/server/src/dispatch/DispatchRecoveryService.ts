// 职责：启动进程丢失与在线巡检恢复：四类死亡证据派生、attempt 租约 CAS、清理效果入队。
// 边界：同一个 SQL 事务内完成 outbox reconcile 与 attempt CAS/cleanup 入队；不读取 Orca structured registry。
import {
  DispatchAttemptId,
  DispatchError,
  ThreadId,
  type DispatchDeathEvidence,
  type DispatchLease,
  type ProjectId,
} from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Store from "./DispatchStore.ts";
import { deriveDeathEvidence } from "./deathEvidence.ts";
import {
  attemptLane,
  dispatchCleanupEffectId,
  dispatchAttemptEffectId,
  dispatchBootId,
  pendingDispatchEffect,
  type DispatchPendingEffect,
} from "./dispatchStreams.ts";
import { toDispatchError } from "./DispatchService.ts";

interface RecoveryPlan {
  readonly evidence: DispatchDeathEvidence;
  readonly nextPhase: "failed" | "canceled" | "review_pending";
  readonly placementStatus: "pending" | "placed" | "failed";
  readonly cleanup: boolean;
  readonly reason: string;
}

export interface DispatchRecoverySummary {
  readonly requeued: number;
  readonly cancelled: number;
}

export interface DispatchRecoveryServiceShape {
  readonly reconcileAfterProcessLoss: Effect.Effect<DispatchRecoverySummary, DispatchError>;
  readonly reconcileActiveAttempts: Effect.Effect<void, DispatchError>;
}

export class DispatchRecoveryService extends Context.Service<
  DispatchRecoveryService,
  DispatchRecoveryServiceShape
>()("n9/dispatch/DispatchRecoveryService") {}

const ACTIVE_RUN_STATUSES: readonly string[] = [
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
];
const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);
const ACTIVE_PHASES: readonly string[] = [
  "placing",
  "running",
  "rest",
  "cancel_requested",
  "stop_unknown",
  "lost",
  "review_pending",
];
const NOT_FOUND_ERROR_TAGS: ReadonlySet<string> = new Set([
  "ProjectionStoreThreadNotFoundError",
  "ThreadManagementThreadNotFoundError",
]);

function isThreadNotFoundError(error: unknown, depth = 0): boolean {
  if (depth > 8 || typeof error !== "object" || error === null) return false;
  const record = error as { readonly _tag?: unknown; readonly cause?: unknown };
  if (typeof record._tag === "string" && NOT_FOUND_ERROR_TAGS.has(record._tag)) return true;
  return isThreadNotFoundError(record.cause, depth + 1);
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const eventSink = yield* EventSink.EventSinkV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;

  const loadThreadSignals = Effect.fn("DispatchRecoveryService.loadThreadSignals")(function* (
    threadId: ThreadId,
  ) {
    const tombstoned = yield* Store.isThreadTombstoned(sql, threadId).pipe(
      Effect.orElseSucceed(() => false),
    );
    const outcome = yield* Effect.exit(threads.getThreadProjection(threadId));
    if (Exit.isFailure(outcome)) {
      const failure = Option.getOrUndefined(Cause.findErrorOption(outcome.cause));
      if (failure === undefined || !isThreadNotFoundError(failure)) {
        return { readError: true as const };
      }
      return {
        readError: false as const,
        threadMissing: true,
        threadDeleted: false,
        threadTombstoned: tombstoned,
        threadActiveRun: false,
        threadRunsTerminal: false,
      };
    }
    const projection = outcome.value;
    const activeRun = projection.runs.some((run) => ACTIVE_RUN_STATUSES.includes(run.status));
    const activeTurn = projection.providerTurns.some(
      (turn) => turn.status === "pending" || turn.status === "running",
    );
    const runsTerminal =
      projection.runs.length > 0 &&
      projection.runs.every((run) => TERMINAL_RUN_STATUSES.has(run.status));
    return {
      readError: false as const,
      threadMissing: false,
      threadDeleted: projection.thread.deletedAt !== null,
      threadTombstoned: tombstoned,
      threadActiveRun: activeRun || activeTurn,
      threadRunsTerminal: runsTerminal && !activeRun && !activeTurn,
    };
  });

  const stopSettledFor = (threadId: ThreadId) =>
    sql<{ readonly status: string }>`
      SELECT status FROM orchestration_v2_effect_outbox
      WHERE effect_type = 'thread.stop' AND thread_id = ${threadId}
      ORDER BY created_at DESC, effect_id DESC
      LIMIT 1
    `.pipe(
      Effect.orElseSucceed(() => []),
      Effect.map((rows) => rows[0]?.status === "succeeded"),
    );

  const planFor = Effect.fn("DispatchRecoveryService.planFor")(function* (
    row: Store.AttemptRow,
    mode: "process-loss" | "online",
    nowMs: number,
  ) {
    if (!ACTIVE_PHASES.includes(row.phase)) return undefined;
    if (row.phase === "review_pending" && row.death_evidence_json !== null) return undefined;
    if (row.phase === "placing") {
      if (mode === "online") {
        const effect = yield* outbox
          .get(dispatchAttemptEffectId(row.dispatch_id, row.epoch))
          .pipe(Effect.orElseSucceed(() => Option.none()));
        const status = Option.getOrUndefined(effect)?.status;
        if (status !== "cancelled" && status !== "failed") return undefined;
      }
      const evidence = deriveDeathEvidence({
        attempt: { lease: { epoch: row.epoch } as unknown as DispatchLease },
        now: nowMs,
        placeCancelled: true,
        detail: mode,
      });
      if (evidence === undefined) return undefined;
      return {
        evidence,
        nextPhase: "failed" as const,
        placementStatus: "failed" as const,
        cleanup: true,
        reason: mode,
      };
    }
    const threadId = row.thread_id === null ? null : ThreadId.make(row.thread_id);
    const signals =
      threadId === null
        ? {
            readError: false as const,
            threadMissing: true,
            threadDeleted: false,
            threadTombstoned: false,
            threadActiveRun: false,
            threadRunsTerminal: false,
          }
        : yield* loadThreadSignals(threadId);
    if (signals.readError) return undefined;
    if (row.phase === "review_pending") {
      const evidence = deriveDeathEvidence({
        attempt: { lease: { epoch: row.epoch } as unknown as DispatchLease },
        now: nowMs,
        ...signals,
        placeCancelled: false,
        detail: mode,
      });
      if (evidence === undefined) return undefined;
      return {
        evidence,
        nextPhase: "review_pending" as const,
        placementStatus: row.placement_status as "pending" | "placed" | "failed",
        cleanup: false,
        reason: mode,
      };
    }
    if (row.phase === "running" || row.phase === "rest" || row.phase === "lost") {
      const evidence = deriveDeathEvidence({
        attempt: { lease: { epoch: row.epoch } as unknown as DispatchLease },
        now: nowMs,
        ...signals,
        placeCancelled: false,
        detail: mode,
      });
      if (evidence === undefined) return undefined;
      return {
        evidence,
        nextPhase: "failed" as const,
        placementStatus: row.placement_status as "pending" | "placed" | "failed",
        cleanup: true,
        reason: mode,
      };
    }
    if (row.phase === "cancel_requested" || row.phase === "stop_unknown") {
      const stopSettled = threadId === null ? false : yield* stopSettledFor(threadId);
      const evidence = deriveDeathEvidence({
        attempt: { lease: { epoch: row.epoch } as unknown as DispatchLease },
        now: nowMs,
        ...signals,
        stopSettled,
        placeCancelled: false,
        detail: mode,
      });
      if (evidence === undefined) return undefined;
      return {
        evidence,
        nextPhase: "canceled" as const,
        placementStatus: row.placement_status as "pending" | "placed" | "failed",
        cleanup: true,
        reason: mode,
      };
    }
    return undefined;
  });

  const exhaustCleanup = Effect.fn("DispatchRecoveryService.exhaustCleanup")(function* (
    row: Store.AttemptRow,
    nowIso: string,
  ) {
    const latest = yield* Store.loadAttemptRow(sql, row.dispatch_id);
    if (latest === undefined || latest.cleanup_state === "done") return;
    if (latest.error_code === Store.DISPATCH_CLEANUP_EXHAUSTED_CODE) return;
    const marked = yield* Store.exhaustAttemptCleanup(sql, {
      dispatchId: latest.dispatch_id,
      nowIso,
    });
    if (marked.length === 0) return;
    yield* sql`
      DELETE FROM orchestration_v2_effect_outbox
      WHERE effect_type = 'dispatch.cleanup'
        AND status = 'failed'
        AND thread_id = ${attemptLane(latest.dispatch_id)}
    `;
    yield* Effect.logWarning("Dispatch cleanup exhausted retries", {
      dispatchId: latest.dispatch_id,
      generation: latest.cleanup_generation,
      errorCode: Store.DISPATCH_CLEANUP_EXHAUSTED_CODE,
    });
  });

  const recoverRow = Effect.fn("DispatchRecoveryService.recoverRow")(function* (
    row: Store.AttemptRow,
    plan: RecoveryPlan,
    nowIso: string,
  ) {
    const cas = yield* Store.casAttemptRow(sql, {
      dispatchId: row.dispatch_id,
      epoch: row.epoch,
      leaseOwner: row.lease_owner ?? "",
      leaseEpoch: row.lease_epoch,
      phase: row.phase,
      nextPhase: plan.nextPhase,
      placementStatus: plan.placementStatus,
      deathEvidence: plan.evidence,
      nowIso,
    });
    if (cas.length !== 1) return undefined;
    const bindingRow = yield* Store.loadBindingRow(sql, row.room_id, row.binding_id);
    if (bindingRow === undefined) {
      return yield* new DispatchError({
        code: "internal",
        message: "Dispatch binding was missing during recovery.",
      });
    }
    const state = yield* Store.decodeBindingState(bindingRow);
    const task = state.binding.tasks.find(
      (candidate) => candidate.current?.lease.dispatchId === row.dispatch_id,
    );
    const current = task?.current;
    if (task === undefined || current === undefined || current.lease.epoch !== row.epoch) {
      return undefined;
    }
    const updatedTask = {
      ...task,
      phase: plan.nextPhase,
      current: {
        ...current,
        exited: true,
        placementStatus: plan.placementStatus,
        deathEvidence: plan.evidence,
      },
    };
    const nextState: Store.PersistedBindingState = {
      binding: {
        ...state.binding,
        version: state.binding.version + 1,
        tasks: state.binding.tasks.map((candidate) =>
          candidate.node.task === task.node.task ? updatedTask : candidate,
        ),
      },
      stops: state.stops,
    };
    yield* Store.saveBindingState(sql, bindingRow, nextState, nowIso);
    if (!plan.cleanup) return undefined;
    const latest = yield* Store.loadAttemptRow(sql, row.dispatch_id);
    if (latest === undefined || latest.cleanup_state === "done") return undefined;
    // Re-entry: when the current generation's cleanup effect failed (or succeeded without
    // the row reaching done), mint a fresh effect id instead of colliding on ON CONFLICT DO NOTHING.
    let generation = latest.cleanup_generation ?? 0;
    const effectIdFor = (value: number) =>
      dispatchCleanupEffectId(latest.dispatch_id, latest.epoch, value);
    const existing = yield* outbox
      .get(effectIdFor(generation))
      .pipe(Effect.orElseSucceed(() => Option.none()));
    const status = Option.getOrUndefined(existing)?.status;
    if (status === "pending" || status === "running") {
      if (latest.cleanup_state !== "pending") {
        yield* Store.setAttemptCleanupState(sql, {
          dispatchId: latest.dispatch_id,
          cleanupState: "pending",
          nowIso,
          requireNotDone: true,
        });
      }
      return undefined;
    }
    if (generation >= Store.DISPATCH_CLEANUP_MAX_GENERATION) {
      yield* exhaustCleanup(latest, nowIso);
      return undefined;
    }
    if (status !== undefined) {
      const incremented = yield* Store.incrementCleanupGeneration(sql, {
        dispatchId: latest.dispatch_id,
        epoch: latest.epoch,
        nowIso,
        expectedGeneration: generation,
      });
      if (incremented.length === 0) return undefined;
      generation = incremented[0]?.cleanup_generation ?? generation + 1;
    } else {
      const opened = yield* Store.setAttemptCleanupState(sql, {
        dispatchId: latest.dispatch_id,
        cleanupState: "pending",
        nowIso,
        requireNotDone: true,
      });
      if (opened.length === 0) return undefined;
    }
    const request: Extract<
      EffectOutbox.OrchestrationEffectRequestV2,
      { readonly type: "dispatch.cleanup" }
    > = {
      type: "dispatch.cleanup",
      dispatchId: latest.dispatch_id as DispatchAttemptId,
      epoch: latest.epoch,
      reason: plan.reason,
      placement: {
        projectId: current.lease.placement.projectId as ProjectId,
        ...(latest.thread_id === null ? {} : { threadId: ThreadId.make(latest.thread_id) }),
        ...(latest.worktree_path === null ? {} : { worktreePath: latest.worktree_path }),
        baseRef: current.lease.placement.baseRef,
      },
    };
    return pendingDispatchEffect(effectIdFor(generation), attemptLane(latest.dispatch_id), request);
  });

  const cleanupRetryRows = Effect.fn("DispatchRecoveryService.cleanupRetryRows")(function* (
    nowIso: string,
  ) {
    const rows = yield* Store.listCleanupRetryAttemptRows(sql, 64);
    for (const scanned of rows) {
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const row = yield* Store.loadAttemptRow(sql, scanned.dispatch_id);
            if (row === undefined || row.cleanup_state === "done") return;
            if (row.epoch !== scanned.epoch) return;
            const generation = row.cleanup_generation ?? 0;
            const existing = yield* outbox
              .get(dispatchCleanupEffectId(row.dispatch_id, row.epoch, generation))
              .pipe(Effect.orElseSucceed(() => Option.none()));
            const status = Option.getOrUndefined(existing)?.status;
            if (status === "pending" || status === "running") return;
            if (generation >= Store.DISPATCH_CLEANUP_MAX_GENERATION) {
              yield* exhaustCleanup(row, nowIso);
              return;
            }
            const bindingRow = yield* Store.loadBindingRow(sql, row.room_id, row.binding_id);
            let projectId = (row.project_id ?? "unknown") as ProjectId;
            let baseRef: string | undefined;
            if (bindingRow !== undefined) {
              const state = yield* Store.decodeBindingState(bindingRow).pipe(
                Effect.orElseSucceed(() => undefined),
              );
              const task = state?.binding.tasks.find(
                (candidate) => candidate.current?.lease.dispatchId === row.dispatch_id,
              );
              const current = task?.current;
              if (current !== undefined) {
                projectId = current.lease.placement.projectId as ProjectId;
                baseRef = current.lease.placement.baseRef;
              }
            }
            const incremented = yield* Store.incrementCleanupGeneration(sql, {
              dispatchId: row.dispatch_id,
              epoch: row.epoch,
              nowIso,
              expectedGeneration: generation,
            });
            if (incremented.length === 0) return;
            const nextGeneration = incremented[0]?.cleanup_generation ?? generation + 1;
            const request: Extract<
              EffectOutbox.OrchestrationEffectRequestV2,
              { readonly type: "dispatch.cleanup" }
            > = {
              type: "dispatch.cleanup",
              dispatchId: row.dispatch_id as DispatchAttemptId,
              epoch: row.epoch,
              reason: "recovery",
              placement: {
                projectId,
                ...(row.thread_id === null ? {} : { threadId: ThreadId.make(row.thread_id) }),
                ...(row.worktree_path === null ? {} : { worktreePath: row.worktree_path }),
                ...(baseRef === undefined ? {} : { baseRef }),
              },
            };
            yield* eventSink.writeWithEffects({
              events: [],
              effects: [
                pendingDispatchEffect(
                  dispatchCleanupEffectId(row.dispatch_id, row.epoch, nextGeneration),
                  attemptLane(row.dispatch_id),
                  request,
                ),
              ],
            });
          }),
        )
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("Dispatch cleanup recovery failed", {
              dispatchId: scanned.dispatch_id,
              error,
            }).pipe(Effect.asVoid),
          ),
        );
    }
  });

  return DispatchRecoveryService.of({
    reconcileAfterProcessLoss: Effect.gen(function* () {
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const nowMs = DateTime.toEpochMillis(now);
      let after: { readonly updatedAt: string; readonly dispatchId: string } | undefined;
      const plans: Array<{ readonly row: Store.AttemptRow; readonly plan: RecoveryPlan }> = [];
      for (;;) {
        const rows = yield* Store.listProcessLostAttemptRows(sql, dispatchBootId, 64, after);
        if (rows.length === 0) break;
        for (const row of rows) {
          const plan = yield* planFor(row, "process-loss", nowMs);
          if (plan !== undefined) plans.push({ row, plan });
        }
        if (rows.length < 64) break;
        const last = rows[rows.length - 1]!;
        after = { updatedAt: last.updated_at, dispatchId: last.dispatch_id };
      }
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const outboxResult = yield* outbox.reconcileAfterProcessLoss;
          const effects: DispatchPendingEffect[] = [];
          for (const entry of plans) {
            const effect = yield* recoverRow(entry.row, entry.plan, nowIso);
            if (effect !== undefined) effects.push(effect);
          }
          if (effects.length > 0) yield* eventSink.writeWithEffects({ events: [], effects });
          return { requeued: outboxResult.requeued, cancelled: outboxResult.cancelled };
        }),
      );
    }).pipe(
      Effect.catchDefect((defect) => Effect.fail(toDispatchError(defect))),
      Effect.mapError(toDispatchError),
    ),
    reconcileActiveAttempts: Effect.gen(function* () {
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const nowMs = DateTime.toEpochMillis(now);
      let after: { readonly updatedAt: string; readonly dispatchId: string } | undefined;
      for (;;) {
        const rows = yield* Store.listActiveAttemptRows(sql, 32, after);
        if (rows.length === 0) break;
        for (const row of rows) {
          const plan = yield* planFor(row, "online", nowMs);
          if (plan === undefined) continue;
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const effect = yield* recoverRow(row, plan, nowIso);
                if (effect !== undefined) {
                  yield* eventSink.writeWithEffects({ events: [], effects: [effect] });
                }
              }),
            )
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning("Dispatch online recovery failed", {
                  dispatchId: row.dispatch_id,
                  error,
                }).pipe(Effect.asVoid),
              ),
            );
        }
        if (rows.length < 32) break;
        const last = rows[rows.length - 1]!;
        after = { updatedAt: last.updated_at, dispatchId: last.dispatch_id };
      }
      yield* cleanupRetryRows(nowIso);
    }).pipe(
      Effect.catchDefect((defect) => Effect.fail(toDispatchError(defect))),
      Effect.mapError(toDispatchError),
    ),
  });
});

export const layer = Layer.effect(DispatchRecoveryService, make);
