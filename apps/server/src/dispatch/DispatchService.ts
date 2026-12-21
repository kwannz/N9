// 职责：房间 dispatch 命令/读模型/输入策略/恢复入口的 Effect 服务：授权、事务、命令 receipt、事实与效果入队。
// 边界：纯 reducer 在 model/binding/transition/settlement/projection；本模块负责 N9 原生接入（rooms/threads/outbox/eventsink/git/inputs）。
import {
  CommandId,
  DISPATCH_INPUT_BUDGET,
  DISPATCH_INPUT_LIFETIME_MS,
  DISPATCH_INPUT_TOOL,
  DispatchBindingId,
  DispatchAttemptId,
  DispatchError,
  DispatchErrorCode,
  DispatchGrantId,
  DispatchTaskId,
  MemberFolderAccess,
  ModelSelection,
  RoomMemberInstanceId,
  RuntimeMode,
  ThreadId,
  type DispatchBindingState,
  type DispatchBindInput,
  type DispatchCancelInput,
  type DispatchCommand,
  type DispatchDeathEvidence,
  type DispatchInputAdminInput,
  type DispatchInputsInput,
  type DispatchInputsResult,
  type DispatchInputSummary,
  type DispatchLaunchInput,
  type DispatchLease,
  type DispatchReceiptView,
  type DispatchRoot,
  type DispatchRoute,
  type DispatchShowInput,
  type DispatchShowResult,
  type DispatchSignalInput,
  type DispatchSnapshot,
  type DispatchSourceRecord,
  type DispatchAcceptInput,
  type DispatchAnswerInput,
  type DispatchCloseInput,
  type DispatchFollowUpInput,
  type DispatchMergeInput,
  type DispatchReceiptsInput,
  type DispatchStopInput,
  type DispatchTaskState,
  type DispatchWaitInput,
  type ProjectId,
  type RoomId,
} from "@n9tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { CurrentCaller } from "../rooms/access/RoomManagementGuard.ts";
import { RoomWriteLock, makeRoomWriteLock } from "../rooms/RoomWriteLock.ts";
import { captureThreadStopFence, persistThreadStopIntent } from "../rooms/RoomStop.ts";
import {
  isRealPathWithinRoot,
  resolveThreadAccessOrUnmanaged,
} from "../rooms/access/ThreadAccessPolicyPort.ts";
import * as Store from "./DispatchStore.ts";
import {
  validateInputContent,
  contentDigest,
  inputPointer,
  inputScope,
  pageAtOffset,
  sealLaunchInputs,
  selectLaunchInputs,
} from "./inputPolicy.ts";
import { inputResult } from "./inputRedaction.ts";
import {
  attemptLane,
  dispatchAttemptEffectId,
  dispatchBootId,
  dispatchCleanupEffectId,
  dispatchFactEventId,
  dispatchFactSourceId,
  dispatchForwardEffectId,
  dispatchPublishEffectId,
  dispatchThreadId,
  noticeLane,
  pendingDispatchEffect,
  publishLane,
} from "./dispatchStreams.ts";
import { isDeadEvidence } from "./deathEvidence.ts";
import { effectiveInstanceFolders } from "@n9tools/contracts";
import * as Model from "./model.ts";
import { transition } from "./transition.ts";

const DIGEST = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const decodeErrorCode = Schema.decodeUnknownOption(DispatchErrorCode);
const isDispatchError = Schema.is(DispatchError);
const isDispatchRefusal = Schema.is(Model.DispatchRefusal);
const decodeMemberFolderAccess = Schema.decodeUnknownOption(MemberFolderAccess);
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeModelSelection = Schema.decodeUnknownOption(ModelSelection);
const decodeRuntimeMode = Schema.decodeUnknownOption(RuntimeMode);

export interface DispatchServiceShape {
  readonly bind: (input: DispatchBindInput) => Effect.Effect<DispatchShowResult, DispatchError>;
  readonly launch: (input: DispatchLaunchInput) => Effect.Effect<DispatchShowResult, DispatchError>;
  readonly followUp: (
    input: DispatchFollowUpInput,
  ) => Effect.Effect<DispatchShowResult, DispatchError>;
  readonly show: (input: DispatchShowInput) => Effect.Effect<DispatchShowResult, DispatchError>;
  readonly cancel: (input: DispatchCancelInput) => Effect.Effect<DispatchShowResult, DispatchError>;
  readonly answer: (input: DispatchAnswerInput) => Effect.Effect<DispatchShowResult, DispatchError>;
  readonly accept: (input: DispatchAcceptInput) => Effect.Effect<DispatchShowResult, DispatchError>;
  readonly merge: (input: DispatchMergeInput) => Effect.Effect<DispatchShowResult, DispatchError>;
  readonly close: (input: DispatchCloseInput) => Effect.Effect<DispatchShowResult, DispatchError>;
  readonly stop: (input: DispatchStopInput) => Effect.Effect<DispatchShowResult, DispatchError>;
  readonly inputs: (
    input: DispatchInputsInput,
  ) => Effect.Effect<DispatchInputsResult, DispatchError>;
  readonly inputAdmin: (
    input: DispatchInputAdminInput,
  ) => Effect.Effect<DispatchInputsResult, DispatchError>;
  readonly receipts: (
    input: DispatchReceiptsInput,
  ) => Effect.Effect<{ readonly receipts: ReadonlyArray<DispatchReceiptView> }, DispatchError>;
  readonly readInput: (input: {
    readonly threadId: import("@n9tools/contracts").ThreadId;
    readonly pointer: string;
    readonly offset?: number;
  }) => Effect.Effect<import("@n9tools/contracts").DispatchInputReadResult, DispatchError>;
  readonly workerReport: (input: {
    readonly threadId: import("@n9tools/contracts").ThreadId;
    readonly outcome: "succeeded" | "failed";
    readonly artifact?: string;
    readonly expectedDigest?: string;
  }) => Effect.Effect<DispatchShowResult, DispatchError>;
  readonly workerAsk: (input: {
    readonly threadId: import("@n9tools/contracts").ThreadId;
    readonly question: string;
    readonly decision?: string;
    readonly user?: string;
  }) => Effect.Effect<DispatchShowResult, DispatchError>;
  readonly workerProgress: (input: {
    readonly threadId: import("@n9tools/contracts").ThreadId;
    readonly body: string;
  }) => Effect.Effect<DispatchShowResult, DispatchError>;
  readonly wait: (input: DispatchWaitInput) => Effect.Effect<DispatchShowResult, DispatchError>;
  readonly signal: (input: DispatchSignalInput) => Effect.Effect<DispatchShowResult, DispatchError>;
  readonly workerWait: (input: {
    readonly threadId: import("@n9tools/contracts").ThreadId;
    readonly wait: string;
    readonly provider: string;
    readonly resource: string;
    readonly digest: string;
    readonly deadline?: number | undefined;
  }) => Effect.Effect<DispatchShowResult, DispatchError>;
  readonly workerSignal: (input: {
    readonly threadId: import("@n9tools/contracts").ThreadId;
    readonly wait: string;
    readonly provider: string;
    readonly resource: string;
    readonly digest: string;
  }) => Effect.Effect<DispatchShowResult, DispatchError>;
  readonly pruneExpired: () => Effect.Effect<
    { readonly inputs: number; readonly attempts: number; readonly tombstones: number },
    DispatchError
  >;
}

export class DispatchService extends Context.Service<DispatchService, DispatchServiceShape>()(
  "n9/dispatch/DispatchService",
) {}

export const nowTuple = Effect.gen(function* () {
  const now = yield* DateTime.now;
  return { iso: DateTime.formatIso(now), ms: DateTime.toEpochMillis(now) };
});

export const toDispatchError = (error: unknown): DispatchError => {
  if (isDispatchError(error)) return error;
  if (isDispatchRefusal(error)) {
    const decoded = decodeErrorCode(error.code);
    const code = Option.isSome(decoded) ? decoded.value : "internal";
    return new DispatchError({ code, message: `Dispatch refused: ${error.code}.` });
  }
  return new DispatchError({ code: "internal", message: "Dispatch operation failed." });
};

const refuse = (
  code: DispatchErrorCode,
  message: string,
  details?: Readonly<Record<string, unknown>>,
) =>
  Effect.fail(new DispatchError({ code, message, ...(details === undefined ? {} : { details }) }));

const rejectionError = (code: string): DispatchError => {
  const decoded = decodeErrorCode(code);
  const known = Option.isSome(decoded) ? decoded.value : "conflict";
  return new DispatchError({ code: known, message: `Dispatch command rejected: ${code}.` });
};

function snapshotFromState(
  row: Store.BindingRow,
  state: Store.PersistedBindingState,
): DispatchSnapshot {
  return { binding: state.binding, stops: state.stops, routeGeneration: row.route_generation };
}

function showResultFor(
  row: Store.BindingRow,
  state: Store.PersistedBindingState,
): DispatchShowResult {
  return { bindings: [snapshotFromState(row, state)] };
}

export const resolveRouteAccess = Effect.fn("DispatchService.resolveRouteAccess")(function* (
  sql: SqlClient.SqlClient,
  route: DispatchRoute,
) {
  const room = yield* Store.loadRoomRow(sql, route.roomId);
  if (room === undefined) {
    return { route, exists: false, allowed: false, active: false };
  }
  if (room.archived_at !== null || room.paused !== 0) {
    return { route, exists: true, allowed: false, active: false };
  }
  if (route.routeGeneration !== room.route_generation) {
    return { route, exists: true, allowed: false, active: false };
  }
  if (route.instanceId !== null) {
    const member = yield* Store.loadMemberInstanceRow(sql, route.roomId, route.instanceId);
    const active = member !== undefined && member.status === "active";
    return { route, exists: true, allowed: active, active };
  }
  return { route, exists: true, allowed: true, active: true };
});

const resolveTerminationRouteAccess = Effect.fn("DispatchService.resolveTerminationRouteAccess")(
  function* (sql: SqlClient.SqlClient, route: DispatchRoute) {
    const room = yield* Store.loadRoomRow(sql, route.roomId);
    if (room === undefined) {
      return { route, exists: false, allowed: false, active: false };
    }
    // Termination keeps working after a route generation bump, room pause, or member removal.
    return { route, exists: true, allowed: true, active: true };
  },
);

export const resolvePlacementFolder = Effect.fn("DispatchService.resolvePlacementFolder")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly roomId: RoomId;
      readonly instanceId: RoomMemberInstanceId | null;
      readonly projectId: ProjectId;
    },
  ) {
    const room = yield* Store.loadRoomRow(sql, input.roomId);
    if (room === undefined) return yield* refuse("not_found", `Room '${input.roomId}' not found.`);
    if (room.archived_at !== null) {
      return yield* refuse("folder_not_allowed", "The room is archived.");
    }
    const mounts = yield* Store.loadRoomMounts(sql, input.roomId);
    if (mounts.length === 0) {
      return yield* refuse("invalid_placement", "Dispatch requires a mounted room folder.");
    }
    const roomMounts = mounts.map((mount) => ({
      projectId: mount.project_id as ProjectId,
      access: mount.access === "read-write" ? ("read-write" as const) : ("read-only" as const),
    }));
    let effective = roomMounts;
    if (input.instanceId !== null) {
      const member = yield* Store.loadMemberInstanceRow(sql, input.roomId, input.instanceId);
      if (member === undefined || member.status !== "active") {
        return yield* refuse("folder_not_allowed", "The room member is not active.");
      }
      const parsed = decodeJson(member.folder_access_json);
      const folderAccess = Option.isSome(parsed)
        ? Option.getOrElse(decodeMemberFolderAccess(parsed.value), () => ({
            kind: "none" as const,
          }))
        : { kind: "none" as const };
      effective = [...effectiveInstanceFolders(roomMounts, folderAccess)];
    }
    const access = effective.find((entry) => entry.projectId === input.projectId);
    if (access === undefined) {
      return yield* refuse(
        "folder_not_allowed",
        "The project is not mounted for this room member.",
      );
    }
    if (access.access !== "read-write") {
      return yield* refuse("folder_not_allowed", "Dispatch requires a read-write room folder.");
    }
  },
);

export interface ActiveWorkerAttempt {
  readonly row: Store.AttemptRow;
  readonly bindingRow: Store.BindingRow;
  readonly state: Store.PersistedBindingState;
  readonly task: DispatchTaskState;
  readonly current: DispatchBindingState["tasks"][number]["current"] & object;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const eventSink = yield* EventSink.EventSinkV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const git = yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver);
  const writeLockOption = yield* Effect.serviceOption(RoomWriteLock);

  const requireGit = Effect.fn("DispatchService.requireGit")(function* () {
    if (Option.isSome(git)) return git.value;
    return yield* refuse("internal", "Git access is unavailable.");
  });

  const requireCaller = Effect.gen(function* () {
    const caller = yield* CurrentCaller;
    if (caller === undefined || caller.kind !== "ws_session") {
      return yield* refuse(
        "session_required",
        "Dispatch control requires an authenticated user session.",
      );
    }
    return caller;
  });

  const assertRouteActive = Effect.fn("DispatchService.assertRouteActive")(function* (
    route: DispatchRoute | null,
  ) {
    if (route === null) return;
    const access = yield* resolveRouteAccess(sql, route);
    if (!access.allowed || !access.active) {
      return yield* refuse("route_unavailable", "The dispatch route is no longer active.");
    }
  });

  const makePrincipal = (
    role: Model.Principal["role"],
    caller: { readonly sessionId: string },
    id = "owner",
  ): Model.Principal => ({
    role,
    id,
    fingerprint: `ws_session:${caller.sessionId}`,
    authorized: true,
  });

  const policyFor = (input: {
    readonly binding: DispatchBindingState;
    readonly actor: Model.Principal;
    readonly now: number;
    readonly access?: Model.Access;
    readonly evidence?: ReadonlyArray<import("@n9tools/contracts").DispatchEvidence>;
    readonly inputs?: ReadonlyArray<Model.InputAvailability>;
    readonly launch?: DispatchLease;
    readonly deathEvidence?: ReadonlyArray<DispatchDeathEvidence>;
  }): Model.Policy => ({
    item: {
      root: input.binding.root,
      owner: input.binding.owner,
      delegates: [],
      version: input.binding.version,
      plan: input.binding.plan,
      open: !input.binding.closed,
    },
    actor: input.actor,
    now: input.now,
    evidence: input.evidence ?? [],
    inputs: input.inputs ?? [],
    byteBudget: DISPATCH_INPUT_BUDGET,
    ...(input.launch === undefined ? {} : { launch: input.launch }),
    ...(input.access === undefined ? {} : { access: input.access }),
    ...(input.deathEvidence === undefined ? {} : { deathEvidence: input.deathEvidence }),
  });

  const stateFor = (state: Store.PersistedBindingState): Model.State => ({
    items: [state.binding],
    stops: state.stops,
    requests: [],
  });

  const writeEffects = (
    effects: ReadonlyArray<import("./dispatchStreams.ts").DispatchPendingEffect>,
  ) =>
    effects.length === 0
      ? Effect.void
      : eventSink.writeWithEffects({ events: [], effects }).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Dispatch effects could not be enqueued", cause),
          ),
          Effect.mapError(
            () =>
              new DispatchError({
                code: "internal",
                message: "Dispatch could not enqueue effects.",
              }),
          ),
          Effect.asVoid,
        );

  const handleActions = Effect.fn("DispatchService.handleActions")(function* (input: {
    readonly row: Store.BindingRow;
    readonly state: Store.PersistedBindingState;
    readonly actions: ReadonlyArray<Model.Action>;
    readonly nowIso: string;
    readonly reason: string;
  }) {
    const effects: Array<import("./dispatchStreams.ts").DispatchPendingEffect> = [];
    const cancelled: string[] = [];
    const room = yield* Store.loadRoomRow(sql, input.row.room_id).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    for (const action of input.actions) {
      if (action.kind === "start") {
        const task = input.state.binding.tasks.find(
          (entry) => entry.current?.lease.dispatchId === action.lease.dispatchId,
        );
        if (task === undefined) continue;
        const effectId = dispatchAttemptEffectId(action.lease.dispatchId, action.lease.epoch);
        effects.push(
          pendingDispatchEffect(effectId, attemptLane(action.lease.dispatchId), {
            type: "dispatch.place",
            bindingId: input.row.binding_id as DispatchBindingId,
            taskId: task.node.task,
            dispatchId: action.lease.dispatchId,
            epoch: action.lease.epoch,
          }),
        );
      } else if (action.kind === "cleanup") {
        const attemptRow = yield* Store.loadAttemptRow(sql, action.lease.dispatchId).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        if (attemptRow === undefined || attemptRow.cleanup_state === "done") continue;
        const effectId = dispatchCleanupEffectId(action.lease.dispatchId, action.lease.epoch);
        effects.push(
          pendingDispatchEffect(effectId, attemptLane(action.lease.dispatchId), {
            type: "dispatch.cleanup",
            dispatchId: action.lease.dispatchId,
            epoch: action.lease.epoch,
            reason: action.reason,
            placement: {
              projectId: (attemptRow.project_id ?? action.lease.placement.projectId) as ProjectId,
              ...(attemptRow.thread_id === null
                ? {}
                : { threadId: attemptRow.thread_id as import("@n9tools/contracts").ThreadId }),
              ...(attemptRow.worktree_path === null
                ? {}
                : { worktreePath: attemptRow.worktree_path }),
              baseRef: action.lease.placement.baseRef,
            },
          }),
        );
        yield* Store.setAttemptCleanupState(sql, {
          dispatchId: action.lease.dispatchId,
          cleanupState: "pending",
          nowIso: input.nowIso,
        });
      } else if (action.kind === "stop") {
        const attemptRow = yield* Store.loadAttemptRow(sql, action.lease.dispatchId).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        const task = input.state.binding.tasks.find(
          (entry) => entry.current?.lease.dispatchId === action.lease.dispatchId,
        );
        if (attemptRow === undefined || task === undefined) continue;
        const placing = attemptRow.placement_status !== "placed" || attemptRow.phase === "placing";
        const workerThreadIdRaw =
          attemptRow.thread_id ?? action.lease.route?.threadId ?? action.lease.worker ?? null;
        if (!placing && workerThreadIdRaw !== null) {
          const threadId = workerThreadIdRaw as import("@n9tools/contracts").ThreadId;
          const records = yield* threads
            .getThreadRecords(threadId, ["runs", "providerThreads", "providerTurns"])
            .pipe(Effect.orElseSucceed(() => null));
          const fence = captureThreadStopFence({
            threadId,
            records: records as never,
            captureUnknown: records === null,
            roomId: input.row.room_id as RoomId,
            epoch: room?.epoch ?? 0,
            routeGeneration: attemptRow.route_generation,
          });
          yield* persistThreadStopIntent(sql, fence, {
            reason: input.reason,
            nowIso: input.nowIso,
          }).pipe(Effect.asVoid);
        }
        const lanes = [
          attemptLane(action.lease.dispatchId),
          ...(workerThreadIdRaw === null ? [] : [ThreadId.make(workerThreadIdRaw)]),
          ...(action.lease.route?.threadId === null || action.lease.route?.threadId === undefined
            ? []
            : [action.lease.route.threadId]),
          noticeLane(input.row.binding_id as DispatchBindingId),
        ].filter((lane, index, all) => all.indexOf(lane) === index);
        const cancelledIds = yield* outbox
          .cancelUnsettled({
            threadId: lanes[0]!,
            threadIds: lanes,
            effectTypes: placing
              ? ["dispatch.place", "dispatch.forward", "dispatch.notice"]
              : ["dispatch.forward", "dispatch.notice"],
            reason: input.reason,
          })
          .pipe(Effect.orElseSucceed(() => []));
        cancelled.push(...cancelledIds);
        if (attemptRow.cleanup_state !== "done") {
          const effectId = dispatchCleanupEffectId(action.lease.dispatchId, action.lease.epoch);
          effects.push(
            pendingDispatchEffect(effectId, attemptLane(action.lease.dispatchId), {
              type: "dispatch.cleanup",
              dispatchId: action.lease.dispatchId,
              epoch: action.lease.epoch,
              reason: input.reason,
              placement: {
                projectId: (attemptRow.project_id ?? action.lease.placement.projectId) as ProjectId,
                ...(attemptRow.thread_id === null
                  ? {}
                  : { threadId: attemptRow.thread_id as import("@n9tools/contracts").ThreadId }),
                ...(attemptRow.worktree_path === null
                  ? {}
                  : { worktreePath: attemptRow.worktree_path }),
                baseRef: action.lease.placement.baseRef,
              },
            }),
          );
          yield* Store.setAttemptCleanupState(sql, {
            dispatchId: action.lease.dispatchId,
            cleanupState: "pending",
            nowIso: input.nowIso,
          });
        }
      } else if (action.kind === "forward") {
        const effectId = dispatchForwardEffectId(
          action.lease.dispatchId,
          action.lease.epoch,
          action.question,
        );
        const lane = ThreadId.make(action.lease.worker);
        effects.push(
          pendingDispatchEffect(effectId, lane, {
            type: "dispatch.forward",
            dispatchId: action.lease.dispatchId,
            epoch: action.lease.epoch,
            question: action.question,
            answer: action.answer,
          }),
        );
      } else if (action.kind === "summary") {
        const fact = action.fact;
        const source = dispatchFactSourceId(fact.root, fact.route);
        const sequence = yield* Store.allocateFactSequence(sql, source);
        const event = dispatchFactEventId(fact);
        const kind =
          fact.status === "accepted"
            ? ("acceptance" as const)
            : fact.status === "merged"
              ? ("merge" as const)
              : ("execution" as const);
        const record: DispatchSourceRecord = {
          source,
          event,
          sequence,
          root: fact.root,
          task: fact.task,
          dispatchId: fact.dispatchId,
          epoch: fact.epoch,
          route: fact.route,
          kind,
          status: fact.status,
        };
        yield* Store.insertFactRow(sql, {
          source,
          sequence,
          bindingId: input.row.binding_id,
          roomId: input.row.room_id,
          routeGeneration: fact.route?.routeGeneration ?? input.row.route_generation,
          dispatchId: fact.dispatchId,
          taskId: fact.task,
          event,
          kind,
          status: fact.status,
          recordJson: Store.encodeFactRecord(record),
          nowIso: input.nowIso,
        });
        for (const target of ["timeline", "hub"] as const) {
          effects.push(
            pendingDispatchEffect(
              dispatchPublishEffectId(event, target),
              publishLane(fact.root.bindingId, source, target),
              { type: "dispatch.publish", factEvent: event, target },
            ),
          );
        }
      }
    }
    yield* writeEffects(effects);
    return { cancelledEffectIds: cancelled };
  });

  const persistAfterTransition = (input: {
    readonly row: Store.BindingRow;
    readonly prevState: Store.PersistedBindingState;
    readonly nextState: Store.PersistedBindingState;
    readonly nowIso: string;
    readonly actor: Model.Principal;
    readonly actions: ReadonlyArray<Model.Action>;
    readonly reason: string;
    readonly errorCode?: string | null;
    readonly leaseOwner?: string | null;
    readonly deathEvidence?: DispatchDeathEvidence | null;
  }) => {
    if (input.nextState.binding.version === input.prevState.binding.version) {
      return Effect.succeed({ cancelledEffectIds: [] as string[] });
    }
    return Effect.gen(function* () {
      yield* Store.saveBindingState(sql, input.row, input.nextState, input.nowIso);
      for (const task of input.nextState.binding.tasks) {
        if (task.current === undefined) continue;
        yield* Store.syncAttemptRow(sql, {
          bindingRow: input.row,
          state: input.nextState,
          taskId: task.node.task,
          nowIso: input.nowIso,
          ...(input.errorCode === undefined ? {} : { errorCode: input.errorCode }),
          ...(input.leaseOwner === undefined ? {} : { leaseOwner: input.leaseOwner }),
          ...(input.deathEvidence === undefined ? {} : { deathEvidence: input.deathEvidence }),
        });
      }
      return yield* handleActions({
        row: input.row,
        state: input.nextState,
        actions: input.actions,
        nowIso: input.nowIso,
        reason: input.reason,
      });
    });
  };

  const executeLocked = Effect.fn("DispatchService.executeLocked")(
    function* <A>(input: {
      readonly action: string;
      readonly commandId?: CommandId;
      readonly roomId: RoomId;
      readonly requestPayload: unknown;
      readonly run: (ctx: {
        readonly now: { readonly iso: string; readonly ms: number };
        readonly nowIso: string;
        readonly commandId: CommandId;
      }) => Effect.Effect<
        { readonly result: A; readonly cancelledEffectIds?: ReadonlyArray<string> },
        DispatchError | Store.DispatchStoreError
      >;
    }) {
      const lock = Option.getOrElse(writeLockOption, () => makeRoomWriteLock());
      const commandId =
        input.commandId ??
        CommandId.make(`dispatch:${input.action}:${SecureRandom.uuidV4Unsafe()}`);
      const now = yield* nowTuple;
      const outcome = yield* lock.withRoomWrite(
        input.roomId,
        sql.withTransaction(
          Effect.gen(function* () {
            const existing = yield* Store.findCommandReceipt(sql, commandId).pipe(
              Effect.orElseSucceed(() => undefined),
            );
            if (existing !== undefined) {
              if (
                existing.domain !== "dispatch" ||
                existing.scope_id !== input.roomId ||
                existing.action !== input.action ||
                existing.request_hash !== Store.receiptRequestHash(input.requestPayload)
              ) {
                if (
                  existing.domain === "dispatch" &&
                  existing.scope_id === input.roomId &&
                  existing.action === "dispatch.inputAdmin" &&
                  input.action === "dispatch.inputAdmin"
                ) {
                  return yield* refuse(
                    "request_mismatch",
                    `commandId '${commandId}' was already used for a different input grant payload.`,
                  );
                }
                return yield* refuse(
                  "conflict",
                  `commandId '${commandId}' was already used for a different dispatch action or payload.`,
                );
              }
              const decoded = Store.decodeStoredJson<A>(existing.result_json);
              if (decoded === undefined) {
                return yield* refuse(
                  "internal",
                  `Stored receipt for '${commandId}' could not be decoded.`,
                );
              }
              return {
                result: decoded,
                cancelledEffectIds: [] as ReadonlyArray<string>,
                replayed: true,
              };
            }
            const runResult = yield* input.run({ now, nowIso: now.iso, commandId });
            yield* Store.insertCommandReceipt(sql, {
              commandId,
              roomId: input.roomId,
              action: input.action,
              requestPayload: input.requestPayload,
              result: runResult.result,
              nowIso: now.iso,
            });
            return {
              result: runResult.result,
              cancelledEffectIds: runResult.cancelledEffectIds ?? [],
              replayed: false,
            };
          }),
        ),
      );
      if (outcome.cancelledEffectIds.length > 0) {
        yield* outbox.signalCancellations(outcome.cancelledEffectIds).pipe(Effect.ignore);
      }
      return outcome.result;
    },
    Effect.catchDefect((defect) => Effect.fail(toDispatchError(defect))),
    Effect.mapError(toDispatchError),
  );

  const loadBinding = Effect.fn("DispatchService.loadBinding")(function* (
    roomId: string,
    bindingId: string,
  ) {
    const row = yield* Store.loadBindingRow(sql, roomId, bindingId);
    if (row === undefined)
      return yield* refuse("not_found", `Dispatch binding '${bindingId}' not found.`);
    const state = yield* Store.decodeBindingState(row).pipe(Effect.mapError(toDispatchError));
    return { row, state };
  });

  const workerAttempt = Effect.fn("DispatchService.workerAttempt")(function* (
    threadId: string,
    options: { readonly allowReviewPending?: boolean } = {},
  ) {
    const row = yield* Store.loadAttemptForThread(sql, threadId);
    if (row === undefined || row.live !== 1) {
      return yield* refuse(
        "unknown_dispatch",
        "No active dispatch attempt is bound to this thread.",
      );
    }
    const reviewPending = options.allowReviewPending === true && row.phase === "review_pending";
    if (row.phase !== "running" && row.phase !== "rest" && !reviewPending) {
      return yield* refuse("fenced", "The dispatch attempt is not running.");
    }
    const bindingRow = yield* Store.loadBindingRow(sql, row.room_id, row.binding_id);
    if (bindingRow === undefined) return yield* refuse("not_found", "Dispatch binding not found.");
    const state = yield* Store.decodeBindingState(bindingRow).pipe(
      Effect.mapError(toDispatchError),
    );
    const task = state.binding.tasks.find((entry) => entry.node.task === row.task_id);
    const current = task?.current;
    if (
      task === undefined ||
      current === undefined ||
      current.lease.dispatchId !== row.dispatch_id ||
      current.lease.epoch !== row.epoch ||
      (current.exited && !reviewPending)
    ) {
      return yield* refuse("stale_attempt", "The dispatch attempt is no longer current.");
    }
    const death = Store.decodeDeathEvidenceJson(row.death_evidence_json);
    const actor: Model.Principal = {
      role: "worker",
      id: threadId,
      fingerprint: `mcp:${threadId}`,
      authorized: true,
      lease: current.lease,
    };
    return { row, bindingRow, state, task, current, actor, death };
  });

  const workerPolicy = Effect.fn("DispatchService.workerPolicy")(function* (input: {
    readonly binding: DispatchBindingState;
    readonly current: { readonly lease: DispatchLease };
    readonly actor: Model.Principal;
    readonly now: number;
    readonly death?: DispatchDeathEvidence;
    readonly evidence?: ReadonlyArray<import("@n9tools/contracts").DispatchEvidence>;
  }) {
    const route = input.current.lease.route;
    const access = route === null ? undefined : yield* resolveRouteAccess(sql, route);
    return policyFor({
      binding: input.binding,
      actor: input.actor,
      now: input.now,
      ...(access === undefined ? {} : { access }),
      ...(input.death === undefined ? {} : { deathEvidence: [input.death] }),
      ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
    });
  });

  const readWorktreePath = Effect.fn("DispatchService.readWorktreePath")(function* (input: {
    readonly row: Store.AttemptRow;
    readonly lease: DispatchLease;
    readonly stateWorktreePath?: string | null | undefined;
  }) {
    if (input.row.worktree_path !== null && input.row.worktree_path.length > 0) {
      return input.row.worktree_path;
    }
    if (
      input.stateWorktreePath !== undefined &&
      input.stateWorktreePath !== null &&
      input.stateWorktreePath.length > 0
    ) {
      return input.stateWorktreePath;
    }
    const threadId = input.row.thread_id ?? input.lease.route?.threadId ?? null;
    if (threadId === null) return null;
    const shell = yield* threads
      .getThreadShell(threadId as import("@n9tools/contracts").ThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    return shell?.worktreePath ?? null;
  });

  const resolveHead = (worktreePath: string) =>
    requireGit().pipe(
      Effect.flatMap((driver) =>
        driver.resolveCommit({ cwd: worktreePath, revision: "HEAD" }).pipe(
          Effect.map((result) => result.commitSha),
          Effect.tapError((cause) => Effect.logWarning("Dispatch HEAD read failed", cause)),
          Effect.mapError(
            () =>
              new DispatchError({
                code: "conflict",
                message: "HEAD could not be read from the worktree.",
              }),
          ),
        ),
      ),
    );

  const threadAtRest = Effect.fn("DispatchService.threadAtRest")(function* (
    threadId: import("@n9tools/contracts").ThreadId,
  ) {
    const access = yield* resolveThreadAccessOrUnmanaged(threadId);
    if (access.kind === "tombstoned") return { atRest: false as const, deleted: true as const };
    const projection = yield* threads
      .getThreadProjection(threadId)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (projection === undefined) return { atRest: false as const, deleted: true as const };
    if (projection.thread.deletedAt !== null)
      return { atRest: false as const, deleted: true as const };
    const activeRun = projection.runs.some((run) =>
      ["queued", "preparing", "starting", "running", "waiting"].includes(run.status),
    );
    const activeTurn = projection.providerTurns.some(
      (turn) => turn.status === "pending" || turn.status === "running",
    );
    return { atRest: !activeRun && !activeTurn, deleted: false as const };
  });

  const bind: DispatchServiceShape["bind"] = (input) =>
    executeLocked({
      action: "dispatch.bind",
      ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
      roomId: input.roomId,
      requestPayload: input,
      run: Effect.fn("run")(function* ({ now, nowIso, commandId }) {
        const caller = yield* requireCaller;
        const actor = makePrincipal("lead", caller);
        if (input.owner !== undefined && input.owner !== "owner") {
          return yield* refuse(
            "forbidden",
            "Only the room owner can bind dispatch work through this session.",
          );
        }
        const bindingId =
          input.bindingId ?? DispatchBindingId.make(`dbind_${SecureRandom.uuidV4Unsafe()}`);
        const root: DispatchRoot = { roomId: input.roomId, bindingId };
        const room = yield* Store.loadRoomRow(sql, input.roomId).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        if (room === undefined)
          return yield* refuse("not_found", `Room '${input.roomId}' not found.`);
        const existingRow = yield* Store.loadBindingRow(sql, input.roomId, bindingId);
        const runName = input.run ?? `run_${SecureRandom.uuidV4Unsafe()}`;
        const plan = input.plan ?? 1;
        const expectedVersion = input.expectedVersion ?? 0;
        if (existingRow !== undefined) {
          return yield* refuse("already_bound", "A binding already exists for this binding id.");
        }
        if (expectedVersion !== 0)
          return yield* refuse("stale_version", "A new binding must expect version 0.");
        const command: DispatchCommand = { kind: "bind", nodes: input.nodes };
        const envelope = {
          v: 1 as const,
          root,
          run: runName,
          plan,
          expectedVersion,
          request: commandId,
          command,
        };
        const policy = policyFor({
          binding: {
            root,
            run: runName,
            plan,
            version: expectedVersion,
            owner: "owner",
            closed: false,
            tasks: [],
          },
          actor,
          now: now.ms,
        });
        const outcome = transition({ items: [], stops: [], requests: [] }, envelope, policy);
        if (outcome.rejection !== undefined) return yield* rejectionError(outcome.rejection);
        const nextBinding = outcome.state.items[0]!;
        const nextState: Store.PersistedBindingState = { binding: nextBinding, stops: [] };
        yield* Store.insertBindingRow(sql, {
          binding: nextBinding,
          routeGeneration: room.route_generation,
          ownerInstanceId: null,
          nowIso,
        });
        const row = yield* Store.loadBindingRow(sql, input.roomId, bindingId);
        if (row === undefined) return yield* refuse("internal", "Binding could not be reloaded.");
        return { result: showResultFor(row, nextState) };
      }),
    });

  const launch: DispatchServiceShape["launch"] = (input) =>
    executeLocked({
      action: "dispatch.launch",
      ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
      roomId: input.roomId,
      requestPayload: input,
      run: Effect.fn("run")(function* ({ now, nowIso, commandId }) {
        const caller = yield* requireCaller;
        const actor = makePrincipal("lead", caller);
        const { row, state } = yield* loadBinding(input.roomId, input.bindingId);
        const task = state.binding.tasks.find((entry) => entry.node.task === input.task);
        if (task === undefined)
          return yield* refuse("unknown_task", `Unknown task '${input.task}'.`);
        const room = yield* Store.loadRoomRow(sql, input.roomId).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        if (room === undefined)
          return yield* refuse("not_found", `Room '${input.roomId}' not found.`);
        const instanceId = input.instanceId ?? null;
        yield* resolvePlacementFolder(sql, {
          roomId: input.roomId,
          instanceId,
          projectId: input.projectId,
        });
        const oldEpoch = task.current?.lease.epoch ?? 0;
        const epoch = oldEpoch + 1;
        const dispatchId =
          input.dispatchId ?? DispatchAttemptId.make(`att_${SecureRandom.uuidV4Unsafe()}`);
        const existingAttempt = yield* Store.loadAttemptRow(sql, dispatchId);
        if (existingAttempt !== undefined) {
          return yield* refuse(
            "dispatch_reused",
            `Dispatch attempt '${dispatchId}' already exists.`,
          );
        }
        if (yield* Store.usedDispatchIdExists(sql, dispatchId)) {
          return yield* refuse(
            "dispatch_reused",
            `Dispatch attempt '${dispatchId}' was already used.`,
          );
        }
        const requestedModelSelection =
          input.modelSelection === undefined
            ? undefined
            : Option.getOrUndefined(decodeModelSelection(input.modelSelection));
        if (input.modelSelection !== undefined && requestedModelSelection === undefined) {
          return yield* refuse("invalid_request", "The launch model selection is invalid.");
        }
        const requestedRuntimeMode =
          input.runtimeMode === undefined
            ? undefined
            : Option.getOrUndefined(decodeRuntimeMode(input.runtimeMode));
        if (input.runtimeMode !== undefined && requestedRuntimeMode === undefined) {
          return yield* refuse("invalid_request", "The launch runtime mode is invalid.");
        }
        const workerThreadId = dispatchThreadId(dispatchId);
        const existingThread = yield* threads
          .getThreadShell(workerThreadId)
          .pipe(Effect.mapError(toDispatchError));
        if (existingThread !== null) {
          return yield* refuse(
            "conflict",
            `Dispatch worker thread '${workerThreadId}' already exists.`,
          );
        }
        const route: DispatchRoute = {
          roomId: input.roomId,
          routeGeneration: room.route_generation,
          instanceId,
          threadId: workerThreadId,
        };
        const lease: DispatchLease = {
          dispatchId,
          epoch,
          session: input.session ?? `session:${dispatchId}`,
          incarnation: input.incarnation ?? `incarnation:${epoch}`,
          operation: "dispatch.worker",
          worker: workerThreadId,
          placement: {
            projectId: input.projectId,
            baseRef: input.baseRef,
            ...(requestedModelSelection === undefined
              ? {}
              : { modelSelection: requestedModelSelection }),
            ...(requestedRuntimeMode === undefined ? {} : { runtimeMode: requestedRuntimeMode }),
          },
          route,
        };
        const access = yield* resolveRouteAccess(sql, route);
        if (!access.allowed || !access.active) {
          return yield* refuse("route_unavailable", "The dispatch route is not active.");
        }
        const scope = inputScope(state.binding.root, state.binding.owner);
        let inputs: Array<Model.InputAvailability> = [];
        let grants: ReadonlyArray<string> = [];
        if (task.node.inputs.length > 0) {
          const selected = yield* selectLaunchInputs(sql, {
            binding: state.binding,
            node: task.node,
            lease,
            now: now.ms,
            scope,
          }).pipe(Effect.mapError(toDispatchError));
          inputs = selected.inputs;
          grants = selected.grants;
        }
        const oldAttemptRow =
          task.current === undefined
            ? undefined
            : yield* Store.loadAttemptRow(sql, task.current.lease.dispatchId).pipe(
                Effect.orElseSucceed(() => undefined),
              );
        const oldDeath = Store.decodeDeathEvidenceJson(oldAttemptRow?.death_evidence_json ?? null);
        const command: DispatchCommand = {
          kind: "launch",
          task: input.task,
          mode: input.mode,
          previous: input.previous ?? null,
          lease,
        };
        const envelope = {
          v: 1 as const,
          root: state.binding.root,
          run: state.binding.run,
          plan: state.binding.plan,
          expectedVersion: input.expectedVersion,
          request: commandId,
          command,
        };
        const policy = policyFor({
          binding: state.binding,
          actor,
          now: now.ms,
          launch: lease,
          access,
          inputs,
          ...(oldDeath === undefined ? {} : { deathEvidence: [oldDeath] }),
        });
        const outcome = transition(stateFor(state), envelope, policy);
        if (outcome.rejection !== undefined) return yield* rejectionError(outcome.rejection);
        const nextState: Store.PersistedBindingState = {
          binding: outcome.state.items[0]!,
          stops: outcome.state.stops,
        };
        const claimedId = yield* Store.claimUsedDispatchId(sql, {
          dispatchId,
          roomId: input.roomId,
          bindingId: row.binding_id,
          nowIso,
        });
        if (claimedId.length !== 1) {
          return yield* refuse(
            "dispatch_reused",
            `Dispatch attempt '${dispatchId}' was already used.`,
          );
        }
        yield* sealLaunchInputs(sql, { dispatchId, grants }).pipe(Effect.mapError(toDispatchError));
        const handled = yield* persistAfterTransition({
          row,
          prevState: state,
          nextState,
          nowIso,
          actor,
          actions: outcome.actions,
          reason: "Dispatch launched",
          leaseOwner: dispatchBootId,
        });
        const updatedRow = yield* Store.loadBindingRow(sql, input.roomId, input.bindingId);
        return {
          result: showResultFor(updatedRow ?? row, nextState),
          cancelledEffectIds: handled.cancelledEffectIds,
        };
      }),
    });

  const followUp: DispatchServiceShape["followUp"] = (input) =>
    executeLocked({
      action: "dispatch.followUp",
      ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
      roomId: input.roomId,
      requestPayload: input,
      run: Effect.fn("run")(function* ({ now, nowIso, commandId }) {
        const caller = yield* requireCaller;
        const actor = makePrincipal("lead", caller);
        const { row, state } = yield* loadBinding(input.roomId, input.bindingId);
        const command: DispatchCommand = {
          kind: "followUp",
          task: input.task,
          dispatchId: input.dispatchId,
          epoch: input.epoch,
          node: input.node,
        };
        const envelope = {
          v: 1 as const,
          root: state.binding.root,
          run: state.binding.run,
          plan: state.binding.plan,
          expectedVersion: input.expectedVersion,
          request: commandId,
          command,
        };
        const outcome = transition(
          stateFor(state),
          envelope,
          policyFor({ binding: state.binding, actor, now: now.ms }),
        );
        if (outcome.rejection !== undefined) return yield* rejectionError(outcome.rejection);
        const nextState: Store.PersistedBindingState = {
          binding: outcome.state.items[0]!,
          stops: outcome.state.stops,
        };
        yield* persistAfterTransition({
          row,
          prevState: state,
          nextState,
          nowIso,
          actor,
          actions: outcome.actions,
          reason: "Dispatch follow-up",
        });
        return { result: showResultFor(row, nextState) };
      }),
    });

  const show: DispatchServiceShape["show"] = Effect.fn("DispatchService.show")(
    function* (input) {
      if (input.bindingId !== undefined) {
        const loaded = yield* loadBinding(input.roomId, input.bindingId);
        return showResultFor(loaded.row, loaded.state);
      }
      const rows = yield* Store.listBindingRows(sql, input.roomId);
      const bindings: DispatchSnapshot[] = [];
      for (const row of rows) {
        const state = yield* Store.decodeBindingState(row).pipe(Effect.mapError(toDispatchError));
        bindings.push(snapshotFromState(row, state));
      }
      return { bindings };
    },
    Effect.catchDefect((defect) => Effect.fail(toDispatchError(defect))),
    Effect.mapError(toDispatchError),
  );

  const cancel: DispatchServiceShape["cancel"] = (input) =>
    executeLocked({
      action: "dispatch.cancel",
      ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
      roomId: input.roomId,
      requestPayload: input,
      run: Effect.fn("run")(function* ({ now, nowIso, commandId }) {
        const caller = yield* requireCaller;
        const actor = makePrincipal("lead", caller);
        const { row, state } = yield* loadBinding(input.roomId, input.bindingId);
        const expectedVersion = input.expectedVersion ?? state.binding.version;
        const envelope = {
          v: 1 as const,
          root: state.binding.root,
          run: state.binding.run,
          plan: state.binding.plan,
          expectedVersion,
          request: commandId,
          command: { kind: "cancel" as const, task: input.task },
        };
        const outcome = transition(
          stateFor(state),
          envelope,
          policyFor({ binding: state.binding, actor, now: now.ms }),
        );
        if (outcome.rejection !== undefined) return yield* rejectionError(outcome.rejection);
        const nextState: Store.PersistedBindingState = {
          binding: outcome.state.items[0]!,
          stops: outcome.state.stops,
        };
        const handled = yield* persistAfterTransition({
          row,
          prevState: state,
          nextState,
          nowIso,
          actor,
          actions: outcome.actions,
          reason: "Dispatch canceled",
        });
        return {
          result: showResultFor(row, nextState),
          cancelledEffectIds: handled.cancelledEffectIds,
        };
      }),
    });

  const answer: DispatchServiceShape["answer"] = (input) =>
    executeLocked({
      action: "dispatch.answer",
      ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
      roomId: input.roomId,
      requestPayload: input,
      run: Effect.fn("run")(function* ({ now, nowIso, commandId }) {
        const caller = yield* requireCaller;
        const actor = makePrincipal("lead", caller);
        const { row, state } = yield* loadBinding(input.roomId, input.bindingId);
        const expectedVersion = input.expectedVersion ?? state.binding.version;
        const envelope = {
          v: 1 as const,
          root: state.binding.root,
          run: state.binding.run,
          plan: state.binding.plan,
          expectedVersion,
          request: commandId,
          command: {
            kind: "answer" as const,
            task: input.task,
            dispatchId: input.dispatchId,
            epoch: input.epoch,
            question: input.question,
            decision: input.decision,
            answer: input.answer,
          },
        };
        const outcome = transition(
          stateFor(state),
          envelope,
          policyFor({ binding: state.binding, actor, now: now.ms }),
        );
        if (outcome.rejection !== undefined) return yield* rejectionError(outcome.rejection);
        const nextState: Store.PersistedBindingState = {
          binding: outcome.state.items[0]!,
          stops: outcome.state.stops,
        };
        const handled = yield* persistAfterTransition({
          row,
          prevState: state,
          nextState,
          nowIso,
          actor,
          actions: outcome.actions,
          reason: "Dispatch answer",
        });
        return {
          result: showResultFor(row, nextState),
          cancelledEffectIds: handled.cancelledEffectIds,
        };
      }),
    });

  const accept: DispatchServiceShape["accept"] = (input) =>
    executeLocked({
      action: "dispatch.accept",
      ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
      roomId: input.roomId,
      requestPayload: input,
      run: Effect.fn("run")(function* ({ now, nowIso, commandId }) {
        const caller = yield* requireCaller;
        const { row, state } = yield* loadBinding(input.roomId, input.bindingId);
        const task = state.binding.tasks.find((entry) => entry.node.task === input.task);
        if (task === undefined)
          return yield* refuse("unknown_task", `Unknown task '${input.task}'.`);
        const current = task.current;
        if (
          current === undefined ||
          current.lease.dispatchId !== input.dispatchId ||
          current.lease.epoch !== input.epoch
        ) {
          return yield* refuse("stale_attempt", "The dispatch attempt is no longer current.");
        }
        const actor = makePrincipal("reviewer", caller, task.node.reviewer);
        if (actor.id !== task.node.reviewer) {
          return yield* refuse(
            "reviewer_required",
            "Only the assigned reviewer can accept this task.",
          );
        }
        if (task.phase !== "review_pending" || !current.artifact || current.waiting) {
          return yield* refuse("not_reviewable", "The task is not ready for review.");
        }
        yield* assertRouteActive(current.lease.route);
        const expectedVersion = input.expectedVersion ?? state.binding.version;
        if (expectedVersion !== state.binding.version) {
          return yield* refuse("stale_version", "The binding changed; reload and retry.");
        }
        const attemptRow = yield* Store.loadAttemptRow(sql, input.dispatchId);
        if (attemptRow === undefined || attemptRow.live !== 1) {
          return yield* refuse("stale_attempt", "The dispatch attempt row is missing.");
        }
        const death = Store.decodeDeathEvidenceJson(attemptRow.death_evidence_json);
        if (death !== undefined && !isDeadEvidence(death, current)) {
          return yield* refuse(
            "worker_not_at_rest",
            "The death evidence does not match this attempt.",
          );
        }
        const threadIdRaw = attemptRow.thread_id ?? current.lease.route?.threadId ?? null;
        if (threadIdRaw === null)
          return yield* refuse("not_reviewable", "The worker has no thread.");
        const threadId = threadIdRaw as import("@n9tools/contracts").ThreadId;
        if (death === undefined) {
          const rest = yield* threadAtRest(threadId);
          if (!rest.atRest) {
            return yield* refuse("worker_not_at_rest", "The worker is not at rest.");
          }
        }
        const worktreePath = yield* readWorktreePath({
          row: attemptRow,
          lease: current.lease,
          stateWorktreePath: current.worktreePath,
        });
        if (worktreePath === null) {
          return yield* refuse("invalid_placement", "The worker worktree is unavailable.");
        }
        const projectId = (attemptRow.project_id ?? current.lease.placement.projectId) as ProjectId;
        const project = yield* Store.loadProjectRow(sql, projectId);
        if (project === undefined || !isRealPathWithinRoot(worktreePath, project.workspace_root)) {
          return yield* refuse("folder_not_allowed", "The worktree is outside the project root.");
        }
        yield* resolvePlacementFolder(sql, {
          roomId: input.roomId,
          instanceId: current.lease.route?.instanceId ?? null,
          projectId,
        });
        const h1 = yield* resolveHead(worktreePath);
        if (h1 !== current.artifact) {
          return yield* refuse("artifact_changed", "HEAD no longer matches the reported artifact.");
        }
        if (input.expectedDigest !== undefined && input.expectedDigest !== h1) {
          return yield* refuse("artifact_changed", "HEAD does not match the expected digest.");
        }
        for (const proof of input.proofs ?? []) {
          const rule = task.node.rules.find((entry) => entry.key === proof.ref);
          if (rule === undefined) {
            return yield* refuse("invalid_evidence", `Unknown rule '${proof.ref}'.`);
          }
          if (proof.result !== "pass") {
            return yield* refuse("invalid_evidence", "Rule evidence must be a passing result.");
          }
          const digest = proof.digest ?? h1;
          if (digest !== current.artifact) {
            return yield* refuse(
              "invalid_evidence",
              "Rule evidence does not match the accepted artifact.",
            );
          }
          const satisfied =
            rule.kind === "approval"
              ? rule.issuer === actor.id
              : rule.kind === "artifact"
                ? rule.issuer === "workspace"
                : !current.waiting &&
                  current.waits.some(
                    (wait) =>
                      wait.provider === rule.issuer &&
                      wait.resource === rule.key &&
                      wait.digest === current.artifact,
                  );
          if (!satisfied) {
            return yield* refuse(
              "invalid_evidence",
              `Rule '${rule.key}' has no verifiable ${rule.kind} evidence.`,
            );
          }
          yield* Store.insertEvidenceRow(sql, {
            bindingId: row.binding_id,
            dispatchId: input.dispatchId,
            evidence: {
              kind: "rule",
              ref: proof.ref,
              task: task.node.task,
              lease: current.lease,
              plan: state.binding.plan,
              root: state.binding.root,
              digest,
              expires: now.ms + 24 * 60 * 60 * 1000,
              rule,
              result: proof.result,
            },
            nowIso,
          });
        }
        const artifactRef = current.receipt?.artifact;
        if (artifactRef !== undefined && artifactRef !== null) {
          yield* Store.insertEvidenceRow(sql, {
            bindingId: row.binding_id,
            dispatchId: input.dispatchId,
            evidence: {
              kind: "artifact",
              ref: artifactRef,
              task: task.node.task,
              lease: current.lease,
              plan: state.binding.plan,
              root: state.binding.root,
              digest: current.artifact,
              expires: now.ms + 24 * 60 * 60 * 1000,
              source: "workspace",
            },
            nowIso,
          });
        }
        const evidence = yield* Store.loadEvidenceRows(sql, row.binding_id, input.dispatchId);
        const policy: Model.Policy = {
          ...policyFor({
            binding: state.binding,
            actor,
            now: now.ms,
            evidence,
          }),
          workerAtRest: true,
        };
        const envelope = {
          v: 1 as const,
          root: state.binding.root,
          run: state.binding.run,
          plan: state.binding.plan,
          expectedVersion,
          request: commandId,
          command: {
            kind: "accept" as const,
            task: input.task,
            dispatchId: input.dispatchId,
            epoch: input.epoch,
            evidence: input.evidence,
          },
        };
        const outcome = transition(stateFor(state), envelope, policy);
        if (outcome.rejection !== undefined) return yield* rejectionError(outcome.rejection);
        const nextState: Store.PersistedBindingState = {
          binding: outcome.state.items[0]!,
          stops: outcome.state.stops,
        };
        const handled = yield* persistAfterTransition({
          row,
          prevState: state,
          nextState,
          nowIso,
          actor,
          actions: outcome.actions,
          reason: "Dispatch accepted",
        });
        // Second HEAD read and worker-rest recheck inside the same transaction/lock.
        const h2 = yield* resolveHead(worktreePath);
        if (h2 !== h1) {
          return yield* refuse("conflict", "The worktree HEAD changed during acceptance.", {
            reason: "head_changed",
            expected: h1,
            actual: h2,
          });
        }
        if (death === undefined) {
          const restAgain = yield* threadAtRest(threadId);
          if (!restAgain.atRest) {
            return yield* refuse("conflict", "The worker resumed during acceptance.", {
              reason: "active_run",
            });
          }
        }
        return {
          result: showResultFor(row, nextState),
          cancelledEffectIds: handled.cancelledEffectIds,
        };
      }),
    });

  const merge: DispatchServiceShape["merge"] = (input) =>
    executeLocked({
      action: "dispatch.merge",
      ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
      roomId: input.roomId,
      requestPayload: input,
      run: Effect.fn("run")(function* ({ now, nowIso, commandId }) {
        const caller = yield* requireCaller;
        const actor = makePrincipal("repository", caller);
        const { row, state } = yield* loadBinding(input.roomId, input.bindingId);
        const task = state.binding.tasks.find((entry) => entry.node.task === input.task);
        if (task === undefined)
          return yield* refuse("unknown_task", `Unknown task '${input.task}'.`);
        const current = task.current;
        if (
          current === undefined ||
          current.lease.dispatchId !== input.dispatchId ||
          current.lease.epoch !== input.epoch
        ) {
          return yield* refuse("stale_attempt", "The dispatch attempt is no longer current.");
        }
        yield* assertRouteActive(current.lease.route);
        if (task.phase !== "accepted")
          return yield* refuse("unverified_merge", "The task is not accepted yet.");
        const target = task.node.merge;
        if (target === null)
          return yield* refuse("unverified_merge", "This task has no merge target.");
        if (!current.artifact)
          return yield* refuse("unverified_merge", "The accepted task has no artifact.");
        if (Option.isNone(git)) {
          return yield* refuse(
            "unverified_merge",
            "Git access is unavailable for merge verification.",
          );
        }
        const driver = git.value;
        const project = yield* Store.loadProjectRow(sql, target.projectId);
        if (project === undefined) {
          return yield* refuse("unverified_merge", "The merge project is unavailable.");
        }
        if (
          target.targetRef.startsWith("-") ||
          /[\s\u0000]/.test(target.targetRef) ||
          target.targetRef.includes("..")
        ) {
          return yield* refuse("unverified_merge", "The merge target ref is invalid.");
        }
        const resolveOne = (revision: string) =>
          driver
            .resolveCommit({ cwd: project.workspace_root, revision })
            .pipe(Effect.orElseSucceed(() => null));
        const artifactResolved = yield* resolveOne(current.artifact);
        if (artifactResolved === null || artifactResolved.commitSha !== current.artifact) {
          return yield* refuse("unverified_merge", "The merge artifact could not be verified.");
        }
        const tipResolved = yield* resolveOne(target.targetRef);
        if (tipResolved === null || !DIGEST.test(tipResolved.commitSha)) {
          return yield* refuse("unverified_merge", "The merge target ref could not be verified.");
        }
        const isAncestor = (ancestor: string, descendant: string) =>
          driver
            .execute({
              operation: "DispatchService.merge.ancestor",
              cwd: project.workspace_root,
              args: ["merge-base", "--is-ancestor", ancestor, descendant],
              allowNonZeroExit: true,
            })
            .pipe(Effect.orElseSucceed(() => null));
        const reachable = yield* isAncestor(artifactResolved.commitSha, tipResolved.commitSha);
        if (reachable === null || reachable.exitCode !== 0) {
          return yield* refuse(
            "unverified_merge",
            "The accepted artifact is not reachable from the merge target ref.",
          );
        }
        let commit = artifactResolved.commitSha;
        if (input.commit !== undefined) {
          const supplied = yield* resolveOne(input.commit);
          if (supplied === null || !DIGEST.test(supplied.commitSha)) {
            return yield* refuse("unverified_merge", "The merge commit could not be verified.");
          }
          const fromArtifact = yield* isAncestor(artifactResolved.commitSha, supplied.commitSha);
          const toTip = yield* isAncestor(supplied.commitSha, tipResolved.commitSha);
          if (
            fromArtifact === null ||
            fromArtifact.exitCode !== 0 ||
            toTip === null ||
            toTip.exitCode !== 0
          ) {
            return yield* refuse(
              "unverified_merge",
              "The merge commit is not on the artifact-to-target path.",
            );
          }
          commit = supplied.commitSha;
        }
        yield* Store.insertEvidenceRow(sql, {
          bindingId: row.binding_id,
          dispatchId: input.dispatchId,
          evidence: {
            kind: "merge",
            ref: input.evidence,
            task: task.node.task,
            lease: current.lease,
            plan: state.binding.plan,
            root: state.binding.root,
            digest: current.artifact,
            expires: now.ms + 24 * 60 * 60 * 1000,
            projectId: target.projectId,
            targetRef: target.targetRef,
            commit,
            reachable: true,
          },
          nowIso,
        });
        const evidence = yield* Store.loadEvidenceRows(sql, row.binding_id, input.dispatchId);
        const expectedVersion = input.expectedVersion ?? state.binding.version;
        const envelope = {
          v: 1 as const,
          root: state.binding.root,
          run: state.binding.run,
          plan: state.binding.plan,
          expectedVersion,
          request: commandId,
          command: {
            kind: "merge" as const,
            task: input.task,
            dispatchId: input.dispatchId,
            epoch: input.epoch,
            evidence: input.evidence,
          },
        };
        const outcome = transition(
          stateFor(state),
          envelope,
          policyFor({ binding: state.binding, actor, now: now.ms, evidence }),
        );
        if (outcome.rejection !== undefined) return yield* rejectionError(outcome.rejection);
        const nextState: Store.PersistedBindingState = {
          binding: outcome.state.items[0]!,
          stops: outcome.state.stops,
        };
        const handled = yield* persistAfterTransition({
          row,
          prevState: state,
          nextState,
          nowIso,
          actor,
          actions: outcome.actions,
          reason: "Dispatch merged",
        });
        return {
          result: showResultFor(row, nextState),
          cancelledEffectIds: handled.cancelledEffectIds,
        };
      }),
    });

  const close: DispatchServiceShape["close"] = (input) =>
    executeLocked({
      action: "dispatch.close",
      ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
      roomId: input.roomId,
      requestPayload: input,
      run: Effect.fn("run")(function* ({ now, nowIso, commandId }) {
        const caller = yield* requireCaller;
        const actor = makePrincipal("lead", caller);
        const { row, state } = yield* loadBinding(input.roomId, input.bindingId);
        const expectedVersion = input.expectedVersion ?? state.binding.version;
        const outcome = transition(
          stateFor(state),
          {
            v: 1 as const,
            root: state.binding.root,
            run: state.binding.run,
            plan: state.binding.plan,
            expectedVersion,
            request: commandId,
            command: { kind: "close" as const },
          },
          policyFor({ binding: state.binding, actor, now: now.ms }),
        );
        if (outcome.rejection !== undefined) return yield* rejectionError(outcome.rejection);
        const nextState: Store.PersistedBindingState = {
          binding: outcome.state.items[0]!,
          stops: outcome.state.stops,
        };
        yield* persistAfterTransition({
          row,
          prevState: state,
          nextState,
          nowIso,
          actor,
          actions: outcome.actions,
          reason: "Dispatch closed",
        });
        return { result: showResultFor(row, nextState) };
      }),
    });

  const stop: DispatchServiceShape["stop"] = (input) =>
    executeLocked({
      action: "dispatch.stop",
      ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
      roomId: input.roomId,
      requestPayload: input,
      run: Effect.fn("run")(function* ({ now, nowIso, commandId }) {
        const caller = yield* requireCaller;
        const actor = makePrincipal("lead", caller);
        const { row, state } = yield* loadBinding(input.roomId, input.bindingId);
        const room = yield* Store.loadRoomRow(sql, input.roomId).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        if (room === undefined || input.route.roomId !== input.roomId) {
          return yield* refuse("unknown_route", "The route is no longer active.");
        }
        const access = yield* resolveTerminationRouteAccess(sql, input.route);
        if (!access.exists) {
          return yield* refuse("unknown_route", "The route is no longer active.");
        }
        const expectedVersion = input.expectedVersion ?? state.binding.version;
        const outcome = transition(
          stateFor(state),
          {
            v: 1 as const,
            root: state.binding.root,
            run: state.binding.run,
            plan: state.binding.plan,
            expectedVersion,
            request: commandId,
            command: { kind: "stop" as const, route: input.route, scope: input.scope },
          },
          policyFor({ binding: state.binding, actor, now: now.ms, access }),
        );
        if (outcome.rejection !== undefined) return yield* rejectionError(outcome.rejection);
        const nextState: Store.PersistedBindingState = {
          binding: outcome.state.items[0]!,
          stops: outcome.state.stops,
        };
        const handled = yield* persistAfterTransition({
          row,
          prevState: state,
          nextState,
          nowIso,
          actor,
          actions: outcome.actions,
          reason: "Dispatch stopped",
        });
        return {
          result: showResultFor(row, nextState),
          cancelledEffectIds: handled.cancelledEffectIds,
        };
      }),
    });

  const summarizeInput = (row: Store.InputRow): DispatchInputSummary => ({
    grant: DispatchGrantId.make(row.grant_id),
    task: DispatchTaskId.make(row.task_id),
    reader: row.reader,
    epoch: row.epoch,
    pointer: row.pointer as import("@n9tools/contracts").DispatchInputPointer,
    digest: row.digest as import("@n9tools/contracts").DispatchDigest,
    required: row.required === 1,
    bytes: row.bytes,
    expires: row.expires_at,
  });

  const listInputsFor = Effect.fn("DispatchService.listInputsFor")(function* (input: {
    readonly binding: DispatchBindingState;
    readonly nowIso: string;
    readonly task?: string;
  }) {
    const scope = inputScope(input.binding.root, input.binding.owner);
    const rows = yield* Store.listInputRows(sql, { scope, nowIso: input.nowIso });
    const usable = rows.filter((row) => row.content !== null && row.expires_at > input.nowIso);
    const filtered =
      input.task === undefined
        ? usable
        : (() => {
            const bound = input.binding.tasks.find((entry) => entry.node.task === input.task);
            const nextEpoch = (bound?.current?.lease.epoch ?? 0) + 1;
            return usable.filter(
              (row) =>
                row.task_id === input.task &&
                row.dispatch_id === null &&
                row.epoch === nextEpoch &&
                row.run === input.binding.run &&
                (bound === undefined ||
                  bound.node.inputs.some((entry) => entry.pointer === row.pointer)),
            );
          })();
    return filtered.map(summarizeInput);
  });

  const inputs: DispatchServiceShape["inputs"] = Effect.fn("DispatchService.inputs")(
    function* (input) {
      const { state } = yield* loadBinding(input.roomId, input.bindingId);
      const now = yield* nowTuple;
      const list = yield* listInputsFor({
        binding: state.binding,
        nowIso: now.iso,
        ...(input.task === undefined ? {} : { task: input.task }),
      });
      return { inputs: list };
    },
    Effect.catchDefect((defect) => Effect.fail(toDispatchError(defect))),
    Effect.mapError(toDispatchError),
  );

  const inputAdmin: DispatchServiceShape["inputAdmin"] = (input) =>
    executeLocked({
      action: "dispatch.inputAdmin",
      ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
      roomId: input.roomId,
      requestPayload: input,
      run: Effect.fn("run")(function* ({ now, nowIso }) {
        yield* requireCaller;
        const { row, state } = yield* loadBinding(input.roomId, input.bindingId);
        if (input.operation.kind === "list") {
          const list = yield* listInputsFor({ binding: state.binding, nowIso });
          return { result: { inputs: list } };
        }
        const expectedVersion = input.expectedVersion ?? state.binding.version;
        if (expectedVersion !== state.binding.version) {
          return yield* refuse("stale_version", "The binding changed; reload and retry.");
        }
        const scope = inputScope(state.binding.root, state.binding.owner);
        if (input.operation.kind === "revoke") {
          const rows = yield* Store.revokeInputRow(sql, input.operation.grant, scope);
          if (rows.length !== 1)
            return yield* refuse("input_missing", "The input grant was not found.");
          const list = yield* listInputsFor({ binding: state.binding, nowIso });
          return { result: { inputs: list } };
        }
        if (state.binding.closed) return yield* refuse("closed", "The dispatch binding is closed.");
        const { task: taskId, reader, content, required } = input.operation;
        const validated = validateInputContent(content);
        if (!validated.ok)
          return yield* toDispatchError(new Model.DispatchRefusal({ code: validated.code }));
        const task = state.binding.tasks.find((entry) => entry.node.task === taskId);
        if (task === undefined) return yield* refuse("unknown_task", `Unknown task '${taskId}'.`);
        const pointer = inputPointer(scope, taskId, validated.digest, required);
        const declared = task.node.inputs.some(
          (entry) =>
            entry.pointer === pointer &&
            entry.digest === validated.digest &&
            entry.required === required,
        );
        if (!declared) {
          return yield* refuse(
            "frozen_graph",
            "The input is not declared by the frozen task graph.",
          );
        }
        if (
          task.current !== undefined &&
          !(
            task.current.exited &&
            (task.phase === "failed" || task.phase === "completed_unreported")
          )
        ) {
          return yield* refuse("attempt_fenced", "An active attempt owns this task.");
        }
        const epoch = (task.current?.lease.epoch ?? 0) + 1;
        yield* Store.expireInputRows(sql, { scope, nowIso });
        const existing = yield* listInputsFor({ binding: state.binding, nowIso });
        if (existing.length >= 128)
          return yield* refuse("input_limit", "Too many active input grants.");
        if (existing.some((entry) => entry.pointer === pointer && entry.epoch === epoch)) {
          return yield* refuse(
            "input_already_granted",
            "This input is already granted for the attempt.",
          );
        }
        const fingerprint = Model.hash([pointer, reader, expectedVersion]);
        yield* Store.insertInputGrantRow(sql, {
          grantId: `grant_${SecureRandom.uuidV4Unsafe()}`,
          fingerprint,
          roomId: input.roomId,
          bindingId: row.binding_id,
          scope,
          version: state.binding.version,
          run: state.binding.run,
          plan: state.binding.plan,
          taskId,
          epoch,
          reader,
          pointer,
          digest: validated.digest,
          required,
          bytes: validated.bytes,
          expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now.ms + DISPATCH_INPUT_LIFETIME_MS)),
          content,
          nowIso,
        });
        const list = yield* listInputsFor({ binding: state.binding, nowIso });
        return { result: { inputs: list } };
      }),
    });

  const receipts: DispatchServiceShape["receipts"] = Effect.fn("DispatchService.receipts")(
    function* (input) {
      const rows = yield* Store.listReceiptRowsForRoom(sql, {
        roomId: input.roomId,
        visibleOnly: true,
        ...(input.routeGeneration === undefined ? {} : { routeGeneration: input.routeGeneration }),
      });
      const views: DispatchReceiptView[] = [];
      for (const row of rows) {
        const record = Store.parseSourceRecord(row.record_json);
        const route = record?.route ?? null;
        if (input.threadId !== undefined) {
          if (route?.threadId !== input.threadId) continue;
        }
        if (input.instanceId !== undefined) {
          if (route?.instanceId !== input.instanceId) continue;
        }
        views.push({
          source: row.source,
          event: row.event,
          sequence: row.sequence,
          target: row.target,
          destination: row.destination as never,
          roomId: row.room_id as RoomId,
          routeGeneration: row.route_generation,
          bindingId: row.binding_id as DispatchBindingId,
          dispatchId: row.dispatch_id as DispatchAttemptId,
          taskId: row.task_id as DispatchTaskId,
          status: row.status as DispatchReceiptView["status"],
          visible: row.visible === 1,
          summary: row.summary as DispatchReceiptView["summary"],
          denialCode: row.denial_code as DispatchReceiptView["denialCode"],
          seal: row.seal,
          route,
          createdAt: row.created_at,
        });
      }
      return { receipts: views };
    },
    Effect.catchDefect((defect) => Effect.fail(toDispatchError(defect))),
    Effect.mapError(toDispatchError),
  );

  const readInput: DispatchServiceShape["readInput"] = Effect.fn("DispatchService.readInput")(
    function* (input) {
      const scope = "dispatch-read-input";
      void scope;
      const threadId = input.threadId;
      const resolution = yield* resolveThreadAccessOrUnmanaged(threadId);
      if (resolution.kind === "tombstoned") {
        return yield* refuse("input_route_changed", "The worker thread has been revoked.");
      }
      if (resolution.kind !== "active_room_member") {
        return yield* refuse(
          "input_route_changed",
          "The input tool is only available to active room workers.",
        );
      }
      if (!resolution.allowMcp) {
        return yield* refuse("input_mcp_denied", "This room member may not use N9 MCP tools.");
      }
      if (
        resolution.allowedTools !== undefined &&
        resolution.allowedTools !== null &&
        !resolution.allowedTools.includes(DISPATCH_INPUT_TOOL)
      ) {
        return yield* refuse(
          "input_mcp_denied",
          `Tool '${DISPATCH_INPUT_TOOL}' is not allowed for this member.`,
        );
      }
      const outcome = yield* sql.withTransaction(
        Effect.gen(function* () {
          const now = yield* nowTuple;
          const attempt = yield* workerAttempt(threadId);
          const node = attempt.task.node;
          const grantPointer = input.pointer;
          const declared = node.inputs.find((entry) => entry.pointer === grantPointer);
          if (declared === undefined) {
            return yield* refuse(
              "input_not_selected",
              "The pointer is not part of this task's inputs.",
            );
          }
          if (attempt.current.lease.route !== null) {
            const routeAccess = yield* resolveRouteAccess(sql, attempt.current.lease.route);
            if (
              !Model.canRoute(
                attempt.state.binding.root,
                attempt.current.lease.route,
                routeAccess,
                attempt.state.stops,
              )
            ) {
              return yield* refuse("input_route_changed", "The worker route is no longer active.");
            }
          }
          const row = yield* Store.loadInputRowForRead(sql, {
            pointer: grantPointer,
            dispatchId: attempt.row.dispatch_id,
          });
          if (row === undefined)
            return yield* refuse("input_missing", "The input grant was not found.");
          if (!(row.expires_at > now.iso)) {
            return { tag: "expired" as const, grantId: row.grant_id };
          }
          if (row.content === null)
            return yield* refuse("input_revoked", "The input grant was revoked.");
          if (row.reader !== attempt.current.lease.worker) {
            return yield* refuse("input_reader_denied", "The input is bound to another reader.");
          }
          if (
            row.dispatch_id !== attempt.current.lease.dispatchId ||
            row.epoch !== attempt.current.lease.epoch
          ) {
            return yield* refuse(
              "input_attempt_changed",
              "The input grant belongs to another attempt.",
            );
          }
          if (row.run !== attempt.state.binding.run || row.plan !== attempt.state.binding.plan) {
            return yield* refuse(
              "input_version_changed",
              "The input grant belongs to another run.",
            );
          }
          if (
            row.task_id !== node.task ||
            row.digest !== declared.digest ||
            row.required !== Number(declared.required) ||
            row.pointer !==
              inputPointer(
                inputScope(attempt.state.binding.root, attempt.state.binding.owner),
                node.task,
                declared.digest,
                declared.required,
              )
          ) {
            return yield* refuse(
              "input_digest_changed",
              "The input grant does not match the declared input.",
            );
          }
          const bytes = Buffer.byteLength(row.content, "utf8");
          if (row.bytes !== bytes || row.digest !== contentDigest(row.content)) {
            return yield* refuse(
              "input_digest_changed",
              "The input content no longer matches its digest.",
            );
          }
          const page = yield* Effect.try({
            try: () => pageAtOffset(row, row.content as string, input.offset ?? 0),
            catch: (error) =>
              isDispatchRefusal(error)
                ? toDispatchError(error)
                : new DispatchError({
                    code: "input_invalid_offset",
                    message: "Invalid input offset.",
                  }),
          });
          if (page.advances) {
            yield* Store.updateInputOffsets(sql, {
              grantId: row.grant_id,
              offset: input.offset ?? 0,
              next: (input.offset ?? 0) + page.text.length,
            });
          }
          return { tag: "ok" as const, value: inputResult(page.text, page.next) };
        }),
      );
      if (outcome.tag === "expired") {
        yield* sql`UPDATE room_dispatch_inputs SET content = NULL WHERE grant_id = ${outcome.grantId}`.pipe(
          Effect.orElseSucceed(() => undefined),
        );
        return yield* refuse("input_expired", "The input grant has expired.");
      }
      return outcome.value;
    },
    Effect.catchDefect((defect) => Effect.fail(toDispatchError(defect))),
    Effect.mapError(toDispatchError),
  );

  const workerReport: DispatchServiceShape["workerReport"] = Effect.fn(
    "DispatchService.workerReport",
  )(
    function* (input) {
      const lock = Option.getOrElse(writeLockOption, () => makeRoomWriteLock());
      const commandId = CommandId.make(
        `dispatch:mcp:report:${input.threadId}:${SecureRandom.uuidV4Unsafe()}`,
      );
      const now = yield* nowTuple;
      const first = yield* sql.withTransaction(
        Effect.gen(function* () {
          const attempt = yield* workerAttempt(input.threadId).pipe(
            Effect.mapError(toDispatchError),
          );
          return attempt.row.room_id as RoomId;
        }),
      );
      const result = yield* lock.withRoomWrite(
        first,
        sql.withTransaction(
          Effect.gen(function* () {
            const attempt = yield* workerAttempt(input.threadId);
            const { row: attemptRow, bindingRow, state, task, current, actor, death } = attempt;
            if (
              input.outcome === "succeeded" &&
              (input.artifact === undefined || input.artifact.length === 0)
            ) {
              return yield* refuse(
                "invalid_request",
                "A succeeded report requires an artifact reference.",
              );
            }
            if (input.outcome === "failed" && input.artifact !== undefined) {
              return yield* refuse("invalid_request", "A failed report cannot carry an artifact.");
            }
            const access = yield* resolveThreadAccessOrUnmanaged(input.threadId);
            if (access.kind === "tombstoned") {
              return yield* refuse("fenced", "The worker thread has been revoked.");
            }
            yield* assertRouteActive(current.lease.route);
            let firstHead: string | undefined;
            if (input.outcome === "succeeded") {
              const worktreePath = yield* readWorktreePath({
                row: attemptRow,
                lease: current.lease,
                stateWorktreePath: current.worktreePath,
              });
              if (worktreePath === null)
                return yield* refuse("invalid_placement", "The worker worktree is unavailable.");
              firstHead = yield* resolveHead(worktreePath);
              if (input.expectedDigest !== undefined && input.expectedDigest !== firstHead) {
                return yield* refuse(
                  "artifact_changed",
                  "HEAD does not match the expected digest.",
                );
              }
              yield* Store.insertEvidenceRow(sql, {
                bindingId: bindingRow.binding_id,
                dispatchId: current.lease.dispatchId,
                evidence: {
                  kind: "artifact",
                  ref: input.artifact!,
                  task: task.node.task,
                  lease: current.lease,
                  plan: state.binding.plan,
                  root: state.binding.root,
                  digest: firstHead as import("@n9tools/contracts").DispatchCommitDigest,
                  expires: now.ms + 24 * 60 * 60 * 1000,
                  source: "workspace",
                },
                nowIso: now.iso,
              });
            }
            const evidence = yield* Store.loadEvidenceRows(
              sql,
              bindingRow.binding_id,
              current.lease.dispatchId,
            );
            const policy = yield* workerPolicy({
              binding: state.binding,
              current,
              actor,
              now: now.ms,
              ...(death === undefined ? {} : { death }),
              evidence,
            });
            const command: DispatchCommand =
              input.outcome === "succeeded"
                ? {
                    kind: "report",
                    receipt: {
                      v: 1,
                      task: task.node.task,
                      dispatchId: current.lease.dispatchId,
                      epoch: current.lease.epoch,
                      outcome: "succeeded",
                      artifact: input.artifact!,
                    },
                  }
                : {
                    kind: "report",
                    receipt: {
                      v: 1,
                      task: task.node.task,
                      dispatchId: current.lease.dispatchId,
                      epoch: current.lease.epoch,
                      outcome: "failed",
                      artifact: null,
                    },
                  };
            const outcome = transition(
              stateFor(state),
              {
                v: 1,
                root: state.binding.root,
                run: state.binding.run,
                plan: state.binding.plan,
                expectedVersion: state.binding.version,
                request: commandId,
                command,
              },
              policy,
            );
            if (outcome.rejection !== undefined) {
              return yield* rejectionError(outcome.rejection);
            }
            const nextState: Store.PersistedBindingState = {
              binding: outcome.state.items[0]!,
              stops: outcome.state.stops,
            };
            const handled = yield* persistAfterTransition({
              row: bindingRow,
              prevState: state,
              nextState,
              nowIso: now.iso,
              actor,
              actions: outcome.actions,
              reason: "Dispatch report",
            });
            if (firstHead !== undefined) {
              const worktreePath = yield* readWorktreePath({
                row: attemptRow,
                lease: current.lease,
                stateWorktreePath: current.worktreePath,
              });
              const secondHead = yield* resolveHead(worktreePath as string);
              if (secondHead !== firstHead) {
                return yield* refuse("conflict", "HEAD changed while the report was recorded.", {
                  reason: "head_changed",
                  expected: firstHead,
                  actual: secondHead,
                });
              }
            }
            return {
              result: showResultFor(bindingRow, nextState),
              cancelledEffectIds: handled.cancelledEffectIds,
            };
          }),
        ),
      );
      if (result.cancelledEffectIds.length > 0) {
        yield* outbox.signalCancellations(result.cancelledEffectIds).pipe(Effect.ignore);
      }
      return result.result;
    },
    Effect.catchDefect((defect) => Effect.fail(toDispatchError(defect))),
    Effect.mapError(toDispatchError),
  );

  const workerAsk: DispatchServiceShape["workerAsk"] = Effect.fn("DispatchService.workerAsk")(
    function* (input) {
      const lock = Option.getOrElse(writeLockOption, () => makeRoomWriteLock());
      const commandId = CommandId.make(
        `dispatch:mcp:ask:${input.threadId}:${SecureRandom.uuidV4Unsafe()}`,
      );
      const now = yield* nowTuple;
      const attempt0 = yield* workerAttempt(input.threadId).pipe(Effect.mapError(toDispatchError));
      const roomId = attempt0.row.room_id as RoomId;
      return yield* lock.withRoomWrite(
        roomId,
        sql.withTransaction(
          Effect.gen(function* () {
            const { bindingRow, state, task, current, actor, death } = yield* workerAttempt(
              input.threadId,
            );
            const hasDecision = input.decision !== undefined;
            const hasUser = input.user !== undefined;
            if (hasDecision !== hasUser) {
              return yield* refuse(
                "invalid_request",
                "Escalation requires both decision and user.",
              );
            }
            if (hasDecision && input.user !== task.node.reviewer) {
              return yield* refuse("invalid_request", "Escalation user must be the task reviewer.");
            }
            yield* assertRouteActive(current.lease.route);
            const policy = yield* workerPolicy({
              binding: state.binding,
              current,
              actor,
              now: now.ms,
              ...(death === undefined ? {} : { death }),
            });
            const command: DispatchCommand =
              input.decision !== undefined && input.user !== undefined
                ? {
                    kind: "escalate",
                    task: task.node.task,
                    dispatchId: current.lease.dispatchId,
                    epoch: current.lease.epoch,
                    question: input.question,
                    decision: input.decision,
                    user: input.user,
                  }
                : {
                    kind: "ask",
                    task: task.node.task,
                    dispatchId: current.lease.dispatchId,
                    epoch: current.lease.epoch,
                    question: input.question,
                  };
            const outcome = transition(
              stateFor(state),
              {
                v: 1,
                root: state.binding.root,
                run: state.binding.run,
                plan: state.binding.plan,
                expectedVersion: state.binding.version,
                request: commandId,
                command,
              },
              policy,
            );
            if (outcome.rejection !== undefined) return yield* rejectionError(outcome.rejection);
            const nextState: Store.PersistedBindingState = {
              binding: outcome.state.items[0]!,
              stops: outcome.state.stops,
            };
            yield* persistAfterTransition({
              row: bindingRow,
              prevState: state,
              nextState,
              nowIso: now.iso,
              actor,
              actions: outcome.actions,
              reason: "Dispatch question",
            });
            return showResultFor(bindingRow, nextState);
          }),
        ),
      );
    },
    Effect.catchDefect((defect) => Effect.fail(toDispatchError(defect))),
    Effect.mapError(toDispatchError),
  );

  const workerProgress: DispatchServiceShape["workerProgress"] = Effect.fn(
    "DispatchService.workerProgress",
  )(
    function* (input) {
      const lock = Option.getOrElse(writeLockOption, () => makeRoomWriteLock());
      const commandId = CommandId.make(
        `dispatch:mcp:progress:${input.threadId}:${SecureRandom.uuidV4Unsafe()}`,
      );
      const now = yield* nowTuple;
      const attempt0 = yield* workerAttempt(input.threadId).pipe(Effect.mapError(toDispatchError));
      const roomId = attempt0.row.room_id as RoomId;
      return yield* lock.withRoomWrite(
        roomId,
        sql.withTransaction(
          Effect.gen(function* () {
            const { bindingRow, state, task, current, actor, death } = yield* workerAttempt(
              input.threadId,
            );
            yield* assertRouteActive(current.lease.route);
            const policy = yield* workerPolicy({
              binding: state.binding,
              current,
              actor,
              now: now.ms,
              ...(death === undefined ? {} : { death }),
            });
            const outcome = transition(
              stateFor(state),
              {
                v: 1,
                root: state.binding.root,
                run: state.binding.run,
                plan: state.binding.plan,
                expectedVersion: state.binding.version,
                request: commandId,
                command: {
                  kind: "progress",
                  task: task.node.task,
                  dispatchId: current.lease.dispatchId,
                  epoch: current.lease.epoch,
                  body: input.body,
                },
              },
              policy,
            );
            if (outcome.rejection !== undefined) return yield* rejectionError(outcome.rejection);
            return showResultFor(bindingRow, state);
          }),
        ),
      );
    },
    Effect.catchDefect((defect) => Effect.fail(toDispatchError(defect))),
    Effect.mapError(toDispatchError),
  );

  const wait: DispatchServiceShape["wait"] = (input) =>
    executeLocked({
      action: "dispatch.wait",
      ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
      roomId: input.roomId,
      requestPayload: input,
      run: Effect.fn("run")(function* ({ now, nowIso, commandId }) {
        const caller = yield* requireCaller;
        const actor = makePrincipal("lead", caller);
        const { row, state } = yield* loadBinding(input.roomId, input.bindingId);
        const task = state.binding.tasks.find((entry) => entry.node.task === input.task);
        if (task === undefined)
          return yield* refuse("unknown_task", `Unknown task '${input.task}'.`);
        const current = task.current;
        if (
          current === undefined ||
          current.lease.dispatchId !== input.dispatchId ||
          current.lease.epoch !== input.epoch
        ) {
          return yield* refuse("stale_attempt", "The dispatch attempt is no longer current.");
        }
        const expectedVersion = input.expectedVersion ?? state.binding.version;
        const outcome = transition(
          stateFor(state),
          {
            v: 1,
            root: state.binding.root,
            run: state.binding.run,
            plan: state.binding.plan,
            expectedVersion,
            request: commandId,
            command: {
              kind: "wait",
              task: task.node.task,
              dispatchId: input.dispatchId,
              epoch: input.epoch,
              wait: input.wait,
              provider: input.provider,
              resource: input.resource,
              digest: input.digest,
              deadline: input.deadline,
            },
          },
          policyFor({ binding: state.binding, actor, now: now.ms }),
        );
        if (outcome.rejection !== undefined) return yield* rejectionError(outcome.rejection);
        const nextState: Store.PersistedBindingState = {
          binding: outcome.state.items[0]!,
          stops: outcome.state.stops,
        };
        const handled = yield* persistAfterTransition({
          row,
          prevState: state,
          nextState,
          nowIso,
          actor,
          actions: outcome.actions,
          reason: "Dispatch wait",
        });
        return {
          result: showResultFor(row, nextState),
          cancelledEffectIds: handled.cancelledEffectIds,
        };
      }),
    });

  const signal: DispatchServiceShape["signal"] = (input) =>
    executeLocked({
      action: "dispatch.signal",
      ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
      roomId: input.roomId,
      requestPayload: input,
      run: Effect.fn("run")(function* ({ now, nowIso, commandId }) {
        const caller = yield* requireCaller;
        const actor = makePrincipal("provider", caller, input.provider);
        const { row, state } = yield* loadBinding(input.roomId, input.bindingId);
        const task = state.binding.tasks.find((entry) => entry.node.task === input.task);
        if (task === undefined)
          return yield* refuse("unknown_task", `Unknown task '${input.task}'.`);
        const current = task.current;
        if (
          current === undefined ||
          current.lease.dispatchId !== input.dispatchId ||
          current.lease.epoch !== input.epoch
        ) {
          return yield* refuse("stale_attempt", "The dispatch attempt is no longer current.");
        }
        const expectedVersion = input.expectedVersion ?? state.binding.version;
        const outcome = transition(
          stateFor(state),
          {
            v: 1,
            root: state.binding.root,
            run: state.binding.run,
            plan: state.binding.plan,
            expectedVersion,
            request: commandId,
            command: {
              kind: "signal",
              task: task.node.task,
              dispatchId: input.dispatchId,
              epoch: input.epoch,
              wait: input.wait,
              provider: input.provider,
              resource: input.resource,
              digest: input.digest,
            },
          },
          policyFor({ binding: state.binding, actor, now: now.ms }),
        );
        if (outcome.rejection !== undefined) return yield* rejectionError(outcome.rejection);
        const nextState: Store.PersistedBindingState = {
          binding: outcome.state.items[0]!,
          stops: outcome.state.stops,
        };
        const handled = yield* persistAfterTransition({
          row,
          prevState: state,
          nextState,
          nowIso,
          actor,
          actions: outcome.actions,
          reason: "Dispatch signal",
        });
        return {
          result: showResultFor(row, nextState),
          cancelledEffectIds: handled.cancelledEffectIds,
        };
      }),
    });

  const workerWait: DispatchServiceShape["workerWait"] = Effect.fn("DispatchService.workerWait")(
    function* (input) {
      const lock = Option.getOrElse(writeLockOption, () => makeRoomWriteLock());
      const commandId = CommandId.make(
        `dispatch:mcp:wait:${input.threadId}:${SecureRandom.uuidV4Unsafe()}`,
      );
      const now = yield* nowTuple;
      const attempt0 = yield* workerAttempt(input.threadId, { allowReviewPending: true }).pipe(
        Effect.mapError(toDispatchError),
      );
      const roomId = attempt0.row.room_id as RoomId;
      return yield* lock.withRoomWrite(
        roomId,
        sql.withTransaction(
          Effect.gen(function* () {
            const { bindingRow, state, task, current, actor, death } = yield* workerAttempt(
              input.threadId,
              { allowReviewPending: true },
            );
            yield* assertRouteActive(current.lease.route);
            const deadline = input.deadline ?? now.ms + 5 * 60 * 1000;
            const policy = yield* workerPolicy({
              binding: state.binding,
              current,
              actor,
              now: now.ms,
              ...(death === undefined ? {} : { death }),
            });
            const outcome = transition(
              stateFor(state),
              {
                v: 1,
                root: state.binding.root,
                run: state.binding.run,
                plan: state.binding.plan,
                expectedVersion: state.binding.version,
                request: commandId,
                command: {
                  kind: "wait",
                  task: task.node.task,
                  dispatchId: current.lease.dispatchId,
                  epoch: current.lease.epoch,
                  wait: input.wait,
                  provider: input.provider,
                  resource: input.resource,
                  digest: input.digest,
                  deadline,
                },
              },
              policy,
            );
            if (outcome.rejection !== undefined) return yield* rejectionError(outcome.rejection);
            const nextState: Store.PersistedBindingState = {
              binding: outcome.state.items[0]!,
              stops: outcome.state.stops,
            };
            yield* persistAfterTransition({
              row: bindingRow,
              prevState: state,
              nextState,
              nowIso: now.iso,
              actor,
              actions: outcome.actions,
              reason: "Dispatch wait",
            });
            return showResultFor(bindingRow, nextState);
          }),
        ),
      );
    },
    Effect.catchDefect((defect) => Effect.fail(toDispatchError(defect))),
    Effect.mapError(toDispatchError),
  );

  const workerSignal: DispatchServiceShape["workerSignal"] = Effect.fn(
    "DispatchService.workerSignal",
  )(
    function* (input) {
      const lock = Option.getOrElse(writeLockOption, () => makeRoomWriteLock());
      const commandId = CommandId.make(
        `dispatch:mcp:signal:${input.threadId}:${SecureRandom.uuidV4Unsafe()}`,
      );
      const now = yield* nowTuple;
      const attempt0 = yield* workerAttempt(input.threadId, { allowReviewPending: true }).pipe(
        Effect.mapError(toDispatchError),
      );
      const roomId = attempt0.row.room_id as RoomId;
      return yield* lock.withRoomWrite(
        roomId,
        sql.withTransaction(
          Effect.gen(function* () {
            const { bindingRow, state, task, current, death } = yield* workerAttempt(
              input.threadId,
              { allowReviewPending: true },
            );
            yield* assertRouteActive(current.lease.route);
            const actor: Model.Principal = {
              role: "provider",
              id: input.provider,
              fingerprint: `mcp:${input.threadId}`,
              authorized: true,
            };
            const policy = yield* workerPolicy({
              binding: state.binding,
              current,
              actor,
              now: now.ms,
              ...(death === undefined ? {} : { death }),
            });
            const outcome = transition(
              stateFor(state),
              {
                v: 1,
                root: state.binding.root,
                run: state.binding.run,
                plan: state.binding.plan,
                expectedVersion: state.binding.version,
                request: commandId,
                command: {
                  kind: "signal",
                  task: task.node.task,
                  dispatchId: current.lease.dispatchId,
                  epoch: current.lease.epoch,
                  wait: input.wait,
                  provider: input.provider,
                  resource: input.resource,
                  digest: input.digest,
                },
              },
              policy,
            );
            if (outcome.rejection !== undefined) return yield* rejectionError(outcome.rejection);
            const nextState: Store.PersistedBindingState = {
              binding: outcome.state.items[0]!,
              stops: outcome.state.stops,
            };
            yield* persistAfterTransition({
              row: bindingRow,
              prevState: state,
              nextState,
              nowIso: now.iso,
              actor,
              actions: outcome.actions,
              reason: "Dispatch signal",
            });
            return showResultFor(bindingRow, nextState);
          }),
        ),
      );
    },
    Effect.catchDefect((defect) => Effect.fail(toDispatchError(defect))),
    Effect.mapError(toDispatchError),
  );

  const pruneExpired: DispatchServiceShape["pruneExpired"] = Effect.fn(
    "DispatchService.pruneExpired",
  )(
    function* () {
      const now = yield* nowTuple;
      const cutoff = DateTime.formatIso(DateTime.makeUnsafe(now.ms - 7 * 24 * 60 * 60 * 1000));
      return yield* Store.pruneDispatchData(sql, {
        nowIso: now.iso,
        cutoffIso: cutoff,
        batch: 200,
      });
    },
    Effect.catchDefect((defect) => Effect.fail(toDispatchError(defect))),
    Effect.mapError(toDispatchError),
  );

  return {
    bind,
    launch,
    followUp,
    show,
    cancel,
    answer,
    accept,
    merge,
    close,
    stop,
    inputs,
    inputAdmin,
    receipts,
    readInput,
    workerReport,
    workerAsk,
    workerProgress,
    wait,
    signal,
    workerWait,
    workerSignal,
    pruneExpired,
  } satisfies DispatchServiceShape;
});

export const layer = Layer.effect(DispatchService, make);
