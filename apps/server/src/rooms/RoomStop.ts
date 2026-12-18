// oxlint-disable effecttsgo/global-date-in-effect, effecttsgo/global-timers -- bounded stop deadline runs on wall time so TestClock cannot stall room teardown.
// 职责：房间有序停机（fence + 有界等待 + forceStopThread 升级 + MCP 同步撤销）与持久化 stop 意图。
import {
  CommandId,
  isOrchestrationV2WorkActive,
  type ProviderSessionId,
  type ProviderTurnId,
  type RoomId,
  type RunId,
  type ThreadId,
  type RoomStopReceipt as RoomStopReceiptType,
} from "@n9tools/contracts";
import { pendingBackgroundTurnItems } from "@n9tools/shared/orchestrationV2PendingBackgroundWork";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpGateway from "../mcp/McpGateway.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { ThreadAccessPolicyPort } from "./access/ThreadAccessPolicyPort.ts";
import { fnv1aHex } from "./roomRouter.ts";

export type { RoomStopReceipt } from "@n9tools/contracts";

export type StopReceiptCarrier<T extends object> = T &
  RoomStopReceiptType & { readonly receipt: RoomStopReceiptType };

export const withStopReceipt = <T extends object>(
  value: T,
  receipt: RoomStopReceiptType,
): StopReceiptCarrier<T> => {
  Object.defineProperties(value, {
    roomId: { value: receipt.roomId, enumerable: false, configurable: true },
    confirmedThreads: { value: receipt.confirmedThreads, enumerable: false, configurable: true },
    confirmedIsolatedSessions: {
      value: receipt.confirmedIsolatedSessions,
      enumerable: false,
      configurable: true,
    },
    unconfirmed: { value: receipt.unconfirmed, enumerable: false, configurable: true },
    receipt: { value: receipt, enumerable: false, configurable: true },
  });
  return value as StopReceiptCarrier<T>;
};

export const ROOM_STOP_WAIT_TIMEOUT_MS = 2_000;

export interface ThreadStopFence {
  readonly threadId: ThreadId;
  readonly runId?: RunId | undefined;
  readonly executedRunId?: RunId | undefined;
  readonly providerTurnId?: ProviderTurnId | undefined;
  readonly providerSessionId?: ProviderSessionId | undefined;
  readonly queuedRunIds?: ReadonlyArray<RunId> | undefined;
  readonly captureUnknown?: boolean | undefined;
  readonly roomId?: RoomId | undefined;
  readonly epoch?: number | undefined;
  readonly routeGeneration?: number | undefined;
}

export interface RoomStopSnapshot {
  readonly roomFound: boolean;
  readonly roomEpoch?: number | undefined;
  readonly roomRouteGeneration?: number | undefined;
}

export interface ThreadStopSnapshotData {
  readonly activeRunId?: RunId | undefined;
  readonly latestExecutedRunId?: RunId | undefined;
  readonly runningProviderTurnId?: ProviderTurnId | undefined;
  readonly providerSessionId?: ProviderSessionId | undefined;
  readonly queuedRunIds?: ReadonlyArray<RunId> | undefined;
}

export interface ThreadStopRecords {
  readonly thread?: {
    readonly id?: ThreadId;
    readonly projectId?: string | null;
    readonly deletedAt?: unknown;
    readonly archivedAt?: unknown;
  };
  readonly runs?: ReadonlyArray<{
    readonly id?: RunId;
    readonly ordinal?: number;
    readonly status?: string;
    readonly startedAt?: string | null | undefined;
    readonly queueHeld?: boolean | null | undefined;
    readonly providerThreadId?: string | null;
    readonly activeAttemptId?: string | null;
  }>;
  readonly providerThreads?: ReadonlyArray<{
    readonly id?: string;
    readonly appThreadId?: ThreadId;
    readonly providerSessionId?: ProviderSessionId | null;
    readonly pendingBackgroundTasks?: ReadonlyArray<unknown>;
  }>;
  readonly providerTurns?: ReadonlyArray<{
    readonly id?: ProviderTurnId;
    readonly providerThreadId?: string;
    readonly runAttemptId?: string | null;
    readonly status?: string;
    readonly ordinal?: number;
  }>;
  readonly subagents?: ReadonlyArray<{
    readonly id?: string;
    readonly status?: string;
  }>;
  readonly turnItems?: ReadonlyArray<{
    readonly id?: unknown;
    readonly type?: unknown;
    readonly status?: unknown;
    readonly title?: string | null;
    readonly runId?: unknown;
    readonly input?: unknown;
    readonly childThreadId?: ThreadId | null;
  }>;
}

const ACTIVE_RUN_STATUSES = new Set<string>(ThreadManagementService.ACTIVE_RUN_STATUSES);

const isActiveRunStatus = (status: unknown): boolean =>
  typeof status === "string" && ACTIVE_RUN_STATUSES.has(status);

type StopRunRecord = NonNullable<ThreadStopRecords["runs"]>[number];
type StopProviderThreadRecord = NonNullable<ThreadStopRecords["providerThreads"]>[number];
type StopTurnRecord = NonNullable<ThreadStopRecords["providerTurns"]>[number];

// A run cancelled before it started never ran; aligned with orchestrationV2ThreadError.latestExecutedRun.
const isExecutedStopRun = (run: StopRunRecord): boolean =>
  run.status !== "queued" && !(run.status === "cancelled" && run.startedAt === null);

const turnOwnedByTarget = (
  turn: StopTurnRecord,
  targetRun: StopRunRecord | undefined,
  providerThreads: ReadonlyArray<StopProviderThreadRecord>,
): boolean => {
  if (targetRun === undefined) return false;
  if (turn.runAttemptId != null && targetRun.activeAttemptId != null) {
    return turn.runAttemptId === targetRun.activeAttemptId;
  }
  if (targetRun.providerThreadId != null && turn.providerThreadId != null) {
    return targetRun.providerThreadId === turn.providerThreadId;
  }
  const knownThreads = providerThreads.filter(
    (providerThread): providerThread is StopProviderThreadRecord & { readonly id: string } =>
      typeof providerThread.id === "string",
  );
  if (knownThreads.length !== 1) return false;
  const onlyThread = knownThreads[0]!;
  if (turn.providerThreadId != null) return turn.providerThreadId === onlyThread.id;
  if (targetRun.providerThreadId != null) return targetRun.providerThreadId === onlyThread.id;
  return true;
};

const threadFenceState = (
  records: ThreadStopRecords | null | undefined,
): ThreadStopSnapshotData => {
  const runs = records?.runs ?? [];
  const providerThreads = records?.providerThreads ?? [];
  const providerTurns = records?.providerTurns ?? [];
  const order = (left: { readonly ordinal?: number }, right: { readonly ordinal?: number }) =>
    (left.ordinal ?? 0) - (right.ordinal ?? 0);
  const sortedRuns = [...runs].toSorted(order);
  const activeRun = sortedRuns.findLast((run) => isActiveRunStatus(run.status));
  // Highest-ordinal run that actually started, matching ThreadManagementService.forceStopThread.
  const latestExecutedRun = sortedRuns.findLast(isExecutedStopRun);
  const queuedRuns = sortedRuns.filter((run) => run.status === "queued" && run.queueHeld !== true);
  const queuedRunIds = queuedRuns.flatMap((run) => (run.id === undefined ? [] : [run.id]));
  const targetRun = activeRun ?? latestExecutedRun ?? queuedRuns.at(-1);
  const runningTurns = providerTurns
    .filter(
      (turn) => turn.status === "running" && turnOwnedByTarget(turn, targetRun, providerThreads),
    )
    .toSorted(order);
  const undeclaredRunningTurns = providerTurns
    .filter((turn) => turn.status === "running" && turn.providerThreadId == null)
    .toSorted(order);
  const runningTurn =
    targetRun?.status === "queued"
      ? undefined
      : (runningTurns.at(-1) ??
        (targetRun?.providerThreadId != null && undeclaredRunningTurns.length === 1
          ? undeclaredRunningTurns[0]
          : undefined));
  const providerThreadId = targetRun?.providerThreadId ?? runningTurn?.providerThreadId;
  const selectedProviderThread =
    providerThreadId != null
      ? providerThreads.find((providerThread) => providerThread.id === providerThreadId)
      : targetRun?.status !== "queued" && providerThreads.length === 1
        ? providerThreads[0]
        : undefined;
  return {
    ...(activeRun?.id === undefined ? {} : { activeRunId: activeRun.id }),
    ...(latestExecutedRun?.id === undefined ? {} : { latestExecutedRunId: latestExecutedRun.id }),
    ...(queuedRunIds.length === 0 ? {} : { queuedRunIds }),
    ...(runningTurn?.id === undefined ? {} : { runningProviderTurnId: runningTurn.id }),
    ...(selectedProviderThread?.providerSessionId == null
      ? {}
      : { providerSessionId: selectedProviderThread.providerSessionId }),
  };
};

export const captureThreadStopFence = (input: {
  readonly threadId: ThreadId;
  readonly records: ThreadStopRecords | null | undefined;
  readonly captureUnknown?: boolean | undefined;
  readonly roomId?: RoomId | undefined;
  readonly epoch?: number | undefined;
  readonly routeGeneration?: number | undefined;
}): ThreadStopFence => {
  const roomFields = {
    ...(input.roomId === undefined ? {} : { roomId: input.roomId }),
    ...(input.epoch === undefined ? {} : { epoch: input.epoch }),
    ...(input.routeGeneration === undefined ? {} : { routeGeneration: input.routeGeneration }),
  };
  if (input.captureUnknown === true || input.records == null) {
    return { threadId: input.threadId, captureUnknown: true, ...roomFields };
  }
  const state = threadFenceState(input.records);
  const runId = state.activeRunId ?? state.queuedRunIds?.at(-1) ?? state.latestExecutedRunId;
  const executedRunId = state.activeRunId ?? state.latestExecutedRunId;
  return {
    threadId: input.threadId,
    ...(runId === undefined ? {} : { runId }),
    ...(executedRunId === undefined ? {} : { executedRunId }),
    ...(state.runningProviderTurnId === undefined
      ? {}
      : { providerTurnId: state.runningProviderTurnId }),
    ...(state.providerSessionId === undefined
      ? {}
      : { providerSessionId: state.providerSessionId }),
    ...(state.queuedRunIds === undefined ? {} : { queuedRunIds: state.queuedRunIds }),
    ...roomFields,
  };
};

export const stopFenceMatches = (
  fence: ThreadStopFence,
  snapshot: {
    readonly room?: RoomStopSnapshot | undefined;
    readonly thread?: ThreadStopSnapshotData | undefined;
  },
): boolean => {
  const thread = snapshot.thread;
  if (thread === undefined) return false;
  if (fence.captureUnknown === true) {
    if (
      fence.epoch !== undefined &&
      snapshot.room?.roomFound === true &&
      snapshot.room.roomEpoch !== fence.epoch
    ) {
      return false;
    }
    return true;
  }
  // Room-level epoch/routeGeneration are provenance only: unrelated member/folder updates bump
  // them while the same run continues. Only a different run or provider session supersedes.
  const capturedRunIds = new Set<RunId>();
  if (fence.runId !== undefined) capturedRunIds.add(fence.runId);
  if (fence.executedRunId !== undefined) capturedRunIds.add(fence.executedRunId);
  const capturedQueuedRunIds = fence.queuedRunIds ?? [];
  for (const queuedRunId of capturedQueuedRunIds) capturedRunIds.add(queuedRunId);
  const activeRunId = thread.activeRunId;
  let promotedCapturedQueuedRun = false;

  if (activeRunId !== undefined) {
    // An active run always takes precedence: an unrelated newer active run R2 is stale even
    // when an old captured queued run Q1 is still waiting.
    if (!capturedRunIds.has(activeRunId)) return false;
    if (capturedQueuedRunIds.includes(activeRunId)) promotedCapturedQueuedRun = true;
  } else {
    const liveQueuedRunIds = thread.queuedRunIds ?? [];
    // A stale fence must not suppress a newer queued run it never captured.
    if (liveQueuedRunIds.some((queuedRunId) => !capturedRunIds.has(queuedRunId))) return false;
    const matchesStillQueued = liveQueuedRunIds.some((queuedRunId) =>
      capturedRunIds.has(queuedRunId),
    );
    const matchesLatestExecuted =
      thread.latestExecutedRunId !== undefined && capturedRunIds.has(thread.latestExecutedRunId);
    if (
      matchesLatestExecuted &&
      thread.latestExecutedRunId !== undefined &&
      capturedQueuedRunIds.includes(thread.latestExecutedRunId)
    ) {
      promotedCapturedQueuedRun = true;
    }
    const noRuns = thread.latestExecutedRunId === undefined && liveQueuedRunIds.length === 0;
    if (!matchesStillQueued && !matchesLatestExecuted && !noRuns) return false;
  }
  if (
    !promotedCapturedQueuedRun &&
    fence.providerSessionId !== undefined &&
    thread.providerSessionId !== undefined &&
    thread.providerSessionId !== fence.providerSessionId
  ) {
    return false;
  }
  if (
    !promotedCapturedQueuedRun &&
    fence.providerTurnId !== undefined &&
    activeRunId !== undefined &&
    (activeRunId === fence.runId || activeRunId === fence.executedRunId) &&
    thread.runningProviderTurnId !== undefined &&
    thread.runningProviderTurnId !== fence.providerTurnId
  ) {
    return false;
  }
  return true;
};

const TERMINAL_SUBAGENT_STATUSES = new Set([
  "idle",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

const isThreadObservedTerminal = (records: ThreadStopRecords | null | undefined): boolean => {
  if (records === null || records === undefined) return false;
  const runs = Array.isArray(records.runs) ? records.runs : [];
  if (runs.some((run) => isActiveRunStatus(run.status))) return false;
  if (runs.some((run) => run.status === "queued" && run.queueHeld !== true)) return false;
  const turns = Array.isArray(records.providerTurns) ? records.providerTurns : [];
  if (turns.some((turn) => turn.status === "running")) return false;
  const subagents = Array.isArray(records.subagents) ? records.subagents : [];
  if (
    subagents.some(
      (subagent) =>
        typeof subagent.status !== "string" ||
        isOrchestrationV2WorkActive(
          subagent.status as Parameters<typeof isOrchestrationV2WorkActive>[0],
        ) ||
        !TERMINAL_SUBAGENT_STATUSES.has(subagent.status),
    )
  ) {
    return false;
  }
  const providerThreads = Array.isArray(records.providerThreads) ? records.providerThreads : [];
  if (
    providerThreads.some(
      (thread) =>
        Array.isArray(thread.pendingBackgroundTasks) && thread.pendingBackgroundTasks.length > 0,
    )
  ) {
    return false;
  }
  const turnItems = Array.isArray(records.turnItems) ? records.turnItems : [];
  if (
    pendingBackgroundTurnItems({
      turnItems: turnItems as never,
      runs: runs as never,
    }).length > 0
  ) {
    return false;
  }
  return true;
};

export const roomStopEffectId = (fence: ThreadStopFence): string =>
  `room-stop:${fnv1aHex(
    [
      fence.threadId,
      fence.runId ?? "",
      fence.executedRunId ?? "",
      fence.providerTurnId ?? "",
      fence.providerSessionId ?? "",
      fence.queuedRunIds?.join(",") ?? "",
      fence.captureUnknown === true ? "unknown" : "",
      fence.roomId ?? "",
      String(fence.epoch ?? ""),
      String(fence.routeGeneration ?? ""),
    ].join("\u0000"),
  )}`;

export const persistThreadStopIntent = Effect.fn("RoomStop.persistThreadStopIntent")(function* (
  sql: SqlClient.SqlClient,
  fence: ThreadStopFence,
  options: {
    readonly stopDelegatedTasks?: boolean | undefined;
    readonly reason?: string | undefined;
    readonly nowIso?: string | undefined;
    readonly forceAfterMs?: number | undefined;
  } = {},
) {
  const effectId = roomStopEffectId(fence);
  const request: EffectOutbox.OrchestrationEffectRequestV2 = {
    type: "thread.stop",
    ...(fence.runId === undefined ? {} : { runId: fence.runId }),
    ...(fence.executedRunId === undefined ? {} : { executedRunId: fence.executedRunId }),
    ...(fence.providerTurnId === undefined ? {} : { providerTurnId: fence.providerTurnId }),
    ...(fence.providerSessionId === undefined
      ? {}
      : { providerSessionId: fence.providerSessionId }),
    ...(fence.queuedRunIds === undefined || fence.queuedRunIds.length === 0
      ? {}
      : { queuedRunIds: fence.queuedRunIds }),
    ...(fence.captureUnknown === true ? { captureUnknown: true } : {}),
    ...(fence.roomId === undefined ? {} : { roomId: fence.roomId }),
    ...(fence.epoch === undefined ? {} : { epoch: fence.epoch }),
    ...(fence.routeGeneration === undefined ? {} : { routeGeneration: fence.routeGeneration }),
    ...(options.stopDelegatedTasks === undefined
      ? {}
      : { stopDelegatedTasks: options.stopDelegatedTasks }),
    ...(options.reason === undefined ? {} : { reason: options.reason }),
    ...(options.forceAfterMs === undefined ? {} : { forceAfterMs: options.forceAfterMs }),
  };
  const payloadJson = EffectOutbox.encodeOrchestrationEffectRequestV2(request);
  const nowIso = options.nowIso ?? DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT INTO orchestration_v2_effect_outbox (
      effect_id, command_id, thread_id, effect_type, payload_json,
      status, attempt_count, available_at, created_at, updated_at
    )
    VALUES (
      ${effectId}, ${CommandId.make(effectId)}, ${fence.threadId}, 'thread.stop',
      ${payloadJson}, 'pending', 0, ${nowIso}, ${nowIso}, ${nowIso}
    )
    ON CONFLICT(effect_id) DO NOTHING
  `;
  return effectId;
});

const settleThreadStopIntent = Effect.fn("RoomStop.settleThreadStopIntent")(function* (
  sql: SqlClient.SqlClient,
  effectId: string,
) {
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    UPDATE orchestration_v2_effect_outbox
    SET
      status = 'succeeded',
      lease_owner = NULL,
      completed_at = ${nowIso},
      updated_at = ${nowIso},
      last_error = NULL
    WHERE effect_id = ${effectId}
      AND effect_type = 'thread.stop'
      AND (status = 'pending' OR (status = 'running' AND lease_owner IS NULL))
  `.pipe(Effect.orElseSucceed(() => undefined));
});

export const revokeThreadMcpAccess = Effect.fn("RoomStop.revokeThreadMcpAccess")(function* (
  threadId: ThreadId,
  provided: {
    readonly providerSessions?:
      | ProviderSessionManager.ProviderSessionManagerV2["Service"]
      | undefined;
    readonly mcpRegistry?: McpSessionRegistry.McpSessionRegistry["Service"] | undefined;
    readonly gateway?: McpGateway.McpGateway["Service"] | undefined;
  } = {},
) {
  const registry =
    provided.mcpRegistry ??
    Option.getOrUndefined(yield* Effect.serviceOption(McpSessionRegistry.McpSessionRegistry));
  const manager =
    provided.providerSessions ??
    Option.getOrUndefined(
      yield* Effect.serviceOption(ProviderSessionManager.ProviderSessionManagerV2),
    );
  const gateway =
    provided.gateway ?? Option.getOrUndefined(yield* Effect.serviceOption(McpGateway.McpGateway));
  if (registry !== undefined) {
    yield* registry.revokeThread(threadId).pipe(Effect.ignore);
  }
  if (manager !== undefined && typeof manager.clearMcpSession === "function") {
    yield* manager.clearMcpSession(threadId).pipe(Effect.ignore);
  }
  if (gateway !== undefined) {
    yield* gateway.forgetThread(threadId).pipe(Effect.ignore);
  }
  return undefined;
});

interface ThreadStopAccessAudit {
  readonly isTombstonedOrTerminated: boolean;
  readonly shouldRevokeMcpOnStale: boolean;
}

const auditThreadStopAccess = Effect.fn("RoomStop.auditThreadStopAccess")(function* (
  sql: SqlClient.SqlClient | undefined,
  threadId: ThreadId,
): Effect.fn.Return<ThreadStopAccessAudit> {
  let isTombstonedOrTerminated = false;
  let shouldRevokeMcpOnStale = false;
  const port = yield* ThreadAccessPolicyPort;
  if (port !== undefined) {
    const resolution = yield* port
      .resolveThreadAccess(threadId)
      .pipe(Effect.catchCause(() => Effect.succeed({ kind: "tombstoned" as const })));
    if (resolution.kind === "tombstoned") {
      isTombstonedOrTerminated = true;
      shouldRevokeMcpOnStale = true;
    } else if (resolution.kind === "active_room_member" && !resolution.allowMcp) {
      shouldRevokeMcpOnStale = true;
    }
  }
  if (sql === undefined) {
    return { isTombstonedOrTerminated, shouldRevokeMcpOnStale };
  }
  const deleted = yield* sql<{ readonly thread_id: string }>`
    SELECT thread_id FROM room_deleted_tombstoned_threads WHERE thread_id = ${threadId} LIMIT 1
  `.pipe(Effect.orElseSucceed(() => []));
  if (deleted.length > 0) {
    isTombstonedOrTerminated = true;
    shouldRevokeMcpOnStale = true;
  }
  const bindings = yield* sql<{
    readonly binding_status: string;
    readonly member_status: string;
    readonly archived_at: string | null;
  }>`
    SELECT rit.binding_status, rmi.status AS member_status, r.archived_at
    FROM room_instance_threads rit
    JOIN room_member_instances rmi ON rmi.instance_id = rit.instance_id
    JOIN rooms r ON r.room_id = rit.room_id
    WHERE rit.thread_id = ${threadId}
    LIMIT 1
  `.pipe(Effect.orElseSucceed(() => []));
  const row = bindings[0];
  const terminated =
    row !== undefined &&
    (row.binding_status !== "active" ||
      row.member_status === "removed" ||
      row.archived_at !== null);
  return {
    isTombstonedOrTerminated: isTombstonedOrTerminated || terminated,
    shouldRevokeMcpOnStale: shouldRevokeMcpOnStale || terminated,
  };
});

export interface ExecuteThreadStopInput {
  readonly fence: ThreadStopFence;
  readonly effectId: string;
  readonly threads: ThreadManagementService.ThreadManagementService["Service"];
  readonly sql?: SqlClient.SqlClient | undefined;
  readonly providerSessions?:
    | ProviderSessionManager.ProviderSessionManagerV2["Service"]
    | undefined;
  readonly mcpRegistry?: McpSessionRegistry.McpSessionRegistry["Service"] | undefined;
  readonly gateway?: McpGateway.McpGateway["Service"] | undefined;
  readonly stopDelegatedTasks?: boolean | undefined;
  readonly reason?: string | undefined;
  readonly waitTimeoutMs?: number | undefined;
  readonly forceCommandId?: CommandId | undefined;
}

export const executeThreadStop = Effect.fn("RoomStop.executeThreadStop")(function* (
  input: ExecuteThreadStopInput,
) {
  const { fence } = input;
  const sql = input.sql ?? Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
  const stopCommandId = CommandId.make(`${input.effectId}:stop`);
  const forceCommandId = input.forceCommandId ?? CommandId.make(`${input.effectId}:force-stop`);
  const readRecords = () =>
    input.threads
      .getThreadRecords(
        fence.threadId,
        ["runs", "providerThreads", "providerTurns", "subagents", "turnItems"],
        { turnItemStatuses: ["pending", "running", "waiting"] },
      )
      .pipe(
        Effect.map((records) => records as unknown as ThreadStopRecords),
        Effect.orElseSucceed(() => null),
        Effect.catchDefect(() => Effect.succeed(null)),
      );
  const readRoom = () =>
    sql === undefined || fence.roomId === undefined
      ? Effect.undefined
      : sql<{ readonly epoch: number; readonly route_generation: number }>`
          SELECT epoch, route_generation FROM rooms WHERE room_id = ${fence.roomId} LIMIT 1
        `.pipe(
          Effect.map((rows): RoomStopSnapshot => {
            const row = rows[0];
            return row === undefined
              ? { roomFound: false }
              : {
                  roomFound: true,
                  roomEpoch: row.epoch,
                  roomRouteGeneration: row.route_generation,
                };
          }),
        );
  const readState = Effect.fn("RoomStop.readState")(function* () {
    const records = yield* readRecords();
    const room = yield* readRoom();
    return {
      records,
      snapshot: {
        ...(room === undefined ? {} : { room }),
        ...(records === null ? {} : { thread: threadFenceState(records) }),
      },
    };
  });
  // readRoom SQL failures must surface as unknown/unconfirmed, never as a missing room.
  const readStateSafe = Effect.fn("RoomStop.readStateSafe")(function* () {
    return yield* readState().pipe(
      Effect.map((state) => ({ ok: true as const, state })),
      Effect.catchCause(() => Effect.succeed({ ok: false as const })),
    );
  });
  const revoke = () =>
    revokeThreadMcpAccess(fence.threadId, {
      ...(input.providerSessions === undefined ? {} : { providerSessions: input.providerSessions }),
      ...(input.mcpRegistry === undefined ? {} : { mcpRegistry: input.mcpRegistry }),
      ...(input.gateway === undefined ? {} : { gateway: input.gateway }),
    });
  const classify = Effect.fn("RoomStop.classify")(function* () {
    const read = yield* readStateSafe();
    if (!read.ok) {
      return { kind: "unknown" as const } as const;
    }
    const state = read.state;
    if (state.records === null) {
      return { kind: "unknown" as const } as const;
    }
    const access = yield* auditThreadStopAccess(sql, fence.threadId);
    const forced = access.isTombstonedOrTerminated;
    if (!forced && !stopFenceMatches(fence, state.snapshot)) {
      return {
        kind: "stale" as const,
        revokeMcp: access.shouldRevokeMcpOnStale,
      } as const;
    }
    if (isThreadObservedTerminal(state.records)) {
      return {
        kind: "terminal" as const,
        forced,
        revokeMcp: access.shouldRevokeMcpOnStale,
        thread: state.snapshot.thread,
      } as const;
    }
    return {
      kind: "active" as const,
      forced,
      revokeMcp: access.shouldRevokeMcpOnStale,
      thread: state.snapshot.thread,
    } as const;
  });
  // A read failure must retry instead of settling as a successful stale stop.
  const unconfirmedOutcome = (commandId: CommandId) => ({
    status: "unconfirmed" as const,
    forced: false,
    commandId,
  });
  const unknownOutcome = Effect.fn("RoomStop.unknownOutcome")(function* (commandId: CommandId) {
    const access = yield* auditThreadStopAccess(sql, fence.threadId);
    if (access.shouldRevokeMcpOnStale) {
      yield* revoke();
    }
    return unconfirmedOutcome(commandId);
  });
  const settle = () =>
    sql === undefined ? Effect.void : settleThreadStopIntent(sql, input.effectId);
  const staleOutcome = Effect.fn("RoomStop.staleOutcome")(function* (revokeMcp: boolean) {
    if (revokeMcp) {
      yield* revoke();
    }
    yield* settle();
    return { status: "stale" as const, forced: false, commandId: stopCommandId };
  });
  const dispatchStop = () =>
    typeof input.threads.dispatch === "function"
      ? Effect.ignore(
          input.threads.dispatch({
            type: "thread.stop",
            commandId: stopCommandId,
            threadId: fence.threadId,
            stopDelegatedTasks: input.stopDelegatedTasks !== false,
            ...(input.reason === undefined ? {} : { reason: input.reason }),
          }),
        )
      : Effect.void;

  const initial = yield* classify();
  if (initial.kind === "unknown") return yield* unknownOutcome(stopCommandId);
  if (initial.kind === "stale") return yield* staleOutcome(initial.revokeMcp);
  if (initial.kind === "terminal") {
    if (initial.forced) yield* dispatchStop();
    yield* revoke();
    yield* settle();
    return {
      status: (initial.forced ? "stopped" : "terminal") as "stopped" | "terminal",
      forced: false,
      commandId: stopCommandId,
    };
  }
  yield* dispatchStop();
  const afterDispatch = yield* classify();
  if (afterDispatch.kind === "unknown") return yield* unknownOutcome(stopCommandId);
  if (afterDispatch.kind === "stale") return yield* staleOutcome(afterDispatch.revokeMcp);
  if (afterDispatch.kind === "terminal") {
    yield* revoke();
    yield* settle();
    return { status: "stopped" as const, forced: false, commandId: stopCommandId };
  }
  const waitMs = Math.max(0, input.waitTimeoutMs ?? ROOM_STOP_WAIT_TIMEOUT_MS);
  const deadline = waitMs > 0 ? Date.now() + waitMs : 0;
  while (waitMs > 0) {
    const current = yield* classify();
    if (current.kind === "unknown") return yield* unknownOutcome(stopCommandId);
    if (current.kind === "stale") return yield* staleOutcome(current.revokeMcp);
    if (current.kind === "terminal") {
      yield* revoke();
      yield* settle();
      return { status: "stopped" as const, forced: false, commandId: stopCommandId };
    }
    if (Date.now() >= deadline) break;
    yield* Effect.promise<void>(
      () => new Promise((resolve) => setTimeout(resolve, Math.min(10, waitMs))),
    );
  }
  const beforeForce = yield* classify();
  if (beforeForce.kind === "unknown") return yield* unknownOutcome(stopCommandId);
  if (beforeForce.kind === "stale") return yield* staleOutcome(beforeForce.revokeMcp);
  if (beforeForce.kind === "terminal") {
    yield* revoke();
    yield* settle();
    return { status: "stopped" as const, forced: false, commandId: stopCommandId };
  }
  const forceMethod = input.threads.forceStopThread;
  if (typeof forceMethod !== "function") {
    yield* revoke();
    return { status: "unconfirmed" as const, forced: false, commandId: forceCommandId };
  }
  const forceFence = beforeForce.forced;
  const matchedThread = forceFence ? undefined : beforeForce.thread;
  // Escalate only onto an executed run (active or latest non-queued), matching
  // ThreadManagementService.forceStopThread. Queued runs are never forced directly; with only a
  // queued run left, retry through the outbox instead of letting forceStopThread report stale.
  const targetExecutedRunId = matchedThread?.activeRunId ?? matchedThread?.latestExecutedRunId;
  const capturedRunIds = new Set<RunId>();
  if (fence.runId !== undefined) capturedRunIds.add(fence.runId);
  if (fence.executedRunId !== undefined) capturedRunIds.add(fence.executedRunId);
  for (const queuedRunId of fence.queuedRunIds ?? []) capturedRunIds.add(queuedRunId);
  const targetAllowed =
    targetExecutedRunId !== undefined &&
    (forceFence || fence.captureUnknown === true || capturedRunIds.has(targetExecutedRunId));
  if (!forceFence && !targetAllowed) {
    yield* revoke();
    return { status: "unconfirmed" as const, forced: false, commandId: forceCommandId };
  }
  const forcedExit = yield* Effect.exit(
    forceMethod.call(input.threads, {
      threadId: fence.threadId,
      ...(forceFence
        ? {}
        : {
            ...(targetExecutedRunId === undefined ? {} : { runId: targetExecutedRunId }),
            ...(matchedThread?.runningProviderTurnId === undefined
              ? {}
              : { providerTurnId: matchedThread.runningProviderTurnId }),
            ...(matchedThread?.providerSessionId === undefined
              ? {}
              : { providerSessionId: matchedThread.providerSessionId }),
          }),
      commandId: forceCommandId,
    }),
  );
  if (Exit.isFailure(forcedExit)) {
    const failure = Cause.findErrorOption(forcedExit.cause);
    const error = Option.getOrUndefined(failure) as { readonly reason?: string } | undefined;
    if (error?.reason === "superseded" && !forceFence) {
      return yield* staleOutcome(beforeForce.revokeMcp);
    }
    yield* Effect.logWarning("room-stop.force-stop-failed", {
      threadId: fence.threadId,
      cause: forcedExit.cause,
    });
  }
  const finalRead = yield* readStateSafe();
  const finalRecords = finalRead.ok ? finalRead.state.records : null;
  yield* revoke();
  if (
    Exit.isSuccess(forcedExit) &&
    (finalRecords === null || !isThreadObservedTerminal(finalRecords))
  ) {
    return { status: "unconfirmed" as const, forced: false, commandId: forceCommandId };
  }
  const forced = Exit.isSuccess(forcedExit);
  if (forced) yield* settle();
  return {
    status: (forced ? "forced" : "unconfirmed") as "forced" | "unconfirmed",
    forced,
    commandId: forceCommandId,
  };
});
