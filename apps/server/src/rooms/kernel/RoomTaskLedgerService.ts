// 职责：实现房间任务账本与 Needs-you 决策卡的事件溯源内核服务（串行写锁、事务单调序、CAS、指纹校验幂等重放、租约认领与回收、决策闭环与跨房间 ACL）。
// 边界：只依赖 SqlClient、RoomWriteLock 与共享契约；不直接触发 provider turn 或修改现有 router/group_engine 状态机。
// 不变量：同一房间所有写操作经 RoomWriteLock + SQLite 事务串行执行，(room_id, seq) 严格单调无空洞；归档房间只读；跨房间 memberId/taskId/decisionId 必被拒绝。
import {
  IsoDateTime,
  PositiveInt,
  ROOM_TASK_EVENTS_MAX_LIMIT,
  ROOM_TERMINAL_TASK_STATUSES,
  RoomDecision,
  RoomDecisionId,
  RoomEventId,
  RoomTask,
  RoomTaskId,
  TrimmedNonEmptyString,
  type RoomDecisionAnswerInput,
  type RoomDecisionCreateInput,
  type RoomDecisionListInput,
  type RoomDecisionListResult,
  type RoomDecisionMutationResult,
  type RoomId,
  type RoomLedgerActor,
  type RoomMemberId,
  type RoomTaskClaimInput,
  type RoomTaskCreateInput,
  type RoomTaskEvent,
  type RoomTaskEventKind,
  type RoomTaskLedgerError,
  type RoomTaskLedgerSnapshot,
  type RoomTaskListInput,
  type RoomTaskListResult,
  type RoomTaskMutationResult,
  type RoomTaskUpdateInput,
} from "@n9tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import { RoomWriteLock, makeRoomWriteLock } from "../RoomWriteLock.ts";
import {
  applyDecisionAnswer,
  applyDecisionAnswerToTask,
  applyDecisionCreateToTask,
  applyTaskClaim,
  applyTaskUpdate,
  buildCreatedTask,
  collectTaskUpdateChangedFields,
  computeRequestFingerprint,
  ledgerError,
  validateDecisionAnswer,
  validateDecisionOptions,
  validateLeaseSeconds,
} from "./roomTaskLedgerReducer.ts";
import {
  HUMAN_ROOM_MEMBER_ID,
  cancelOpenDecisionsForTask,
  findEventByIdempotencyKey,
  hasOtherOpenDecisionsForTask,
  insertDecision,
  insertRoomEvent,
  insertTask,
  listRoomDecisions,
  listRoomEvents,
  listRoomTasks,
  readActiveRoomMemberName,
  readDecisionById,
  readLatestRoomSeq,
  readRoomContextLedgerProjection,
  readRoomGuard,
  readRoomMemberExists,
  readTaskById,
  saveDecision,
  saveTask,
} from "./roomTaskLedgerStore.ts";

const decodeRoomTask = Schema.decodeUnknownOption(RoomTask);
const decodeRoomDecision = Schema.decodeUnknownOption(RoomDecision);

export interface RoomTaskLedgerContextProjection {
  readonly activeTasks: ReadonlyArray<RoomTask>;
  readonly openDecisions: ReadonlyArray<RoomDecision>;
}

export class RoomTaskLedgerService extends Context.Service<
  RoomTaskLedgerService,
  {
    readonly listTasks: (
      input: RoomTaskListInput,
    ) => Effect.Effect<RoomTaskListResult, RoomTaskLedgerError>;
    readonly createTask: (
      input: RoomTaskCreateInput,
      actor?: RoomLedgerActor,
    ) => Effect.Effect<RoomTaskMutationResult, RoomTaskLedgerError>;
    readonly updateTask: (
      input: RoomTaskUpdateInput,
      actor?: RoomLedgerActor,
    ) => Effect.Effect<RoomTaskMutationResult, RoomTaskLedgerError>;
    readonly claimTask: (
      input: RoomTaskClaimInput,
      actor?: RoomLedgerActor,
    ) => Effect.Effect<RoomTaskMutationResult, RoomTaskLedgerError>;
    readonly listDecisions: (
      input: RoomDecisionListInput,
    ) => Effect.Effect<RoomDecisionListResult, RoomTaskLedgerError>;
    readonly createDecision: (
      input: RoomDecisionCreateInput,
      actor?: RoomLedgerActor,
    ) => Effect.Effect<RoomDecisionMutationResult, RoomTaskLedgerError>;
    readonly answerDecision: (
      input: RoomDecisionAnswerInput,
      actor?: RoomLedgerActor,
    ) => Effect.Effect<RoomDecisionMutationResult, RoomTaskLedgerError>;
    readonly getSnapshot: (
      roomId: RoomId,
    ) => Effect.Effect<RoomTaskLedgerSnapshot, RoomTaskLedgerError>;
    readonly getContextProjection: (
      roomId: RoomId,
    ) => Effect.Effect<RoomTaskLedgerContextProjection, RoomTaskLedgerError>;
    readonly resolveMemberDisplayName: (
      roomId: RoomId,
      memberId: RoomMemberId,
    ) => Effect.Effect<string | null, RoomTaskLedgerError>;
  }
>()("n9/rooms/kernel/RoomTaskLedgerService") {}

const fallbackSecureRandom = SecureRandom.make((size) =>
  globalThis.crypto.getRandomValues(new Uint8Array(size)),
);

const formatIsoFromMs = (ms: number): IsoDateTime =>
  IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(ms)));

const defaultHumanActor = (humanName: string): RoomLedgerActor => ({
  kind: "human",
  name: TrimmedNonEmptyString.make(humanName.trim().length > 0 ? humanName.trim() : "User"),
  memberId: HUMAN_ROOM_MEMBER_ID,
});

// Shared helper invoked inside a traced RoomTaskLedgerService mutation span.
const replayTaskResult = Effect.fnUntraced(function* (
  existingEvent: RoomTaskEvent,
  expectedKind: RoomTaskEventKind,
  expectedFingerprint: string,
  expectedTaskId?: RoomTaskId,
): Effect.fn.Return<RoomTaskMutationResult, RoomTaskLedgerError> {
  if (existingEvent.kind !== expectedKind) {
    return yield* ledgerError(
      "INVALID_REQUEST",
      `Idempotency key '${existingEvent.idempotencyKey}' was already used for '${existingEvent.kind}', not '${expectedKind}'.`,
      {
        howToFix: "Use a fresh idempotencyKey for each distinct operation.",
      },
    );
  }
  if (expectedTaskId !== undefined && existingEvent.taskId !== expectedTaskId) {
    return yield* ledgerError(
      "INVALID_REQUEST",
      `Idempotency key '${existingEvent.idempotencyKey}' was already used for a different task.`,
      {
        howToFix: "Use a fresh idempotencyKey when targeting another task.",
      },
    );
  }
  if (existingEvent.payload.requestFingerprint !== expectedFingerprint) {
    return yield* ledgerError(
      "INVALID_REQUEST",
      `Idempotency key '${existingEvent.idempotencyKey}' was already used with a different request payload or actor.`,
      {
        howToFix:
          "Use a new idempotencyKey for a modified request or another member, or resend the exact original request parameters.",
      },
    );
  }
  const taskSnapshot = decodeRoomTask(existingEvent.payload.task);
  if (Option.isNone(taskSnapshot)) {
    return yield* ledgerError(
      "INTERNAL",
      `Recorded idempotent event ${existingEvent.eventId} is missing a valid task snapshot.`,
    );
  }
  return {
    task: taskSnapshot.value,
    event: existingEvent,
    replayed: true,
  } satisfies RoomTaskMutationResult;
});

// Shared helper invoked inside a traced RoomTaskLedgerService mutation span.
const replayDecisionResult = Effect.fnUntraced(function* (
  existingEvent: RoomTaskEvent,
  expectedKind: "decision.created" | "decision.answered",
  expectedFingerprint: string,
  expectedDecisionId?: RoomDecisionId,
): Effect.fn.Return<RoomDecisionMutationResult, RoomTaskLedgerError> {
  if (existingEvent.kind !== expectedKind) {
    return yield* ledgerError(
      "INVALID_REQUEST",
      `Idempotency key '${existingEvent.idempotencyKey}' was already used for '${existingEvent.kind}', not '${expectedKind}'.`,
      {
        howToFix: "Use a fresh idempotencyKey for each distinct operation.",
      },
    );
  }
  const decisionSnapshot = decodeRoomDecision(existingEvent.payload.decision);
  if (Option.isNone(decisionSnapshot)) {
    return yield* ledgerError(
      "INTERNAL",
      `Recorded idempotent event ${existingEvent.eventId} is missing a valid decision snapshot.`,
    );
  }
  if (
    expectedDecisionId !== undefined &&
    decisionSnapshot.value.decisionId !== expectedDecisionId
  ) {
    return yield* ledgerError(
      "INVALID_REQUEST",
      `Idempotency key '${existingEvent.idempotencyKey}' was already used for a different decision.`,
      {
        howToFix: "Use a fresh idempotencyKey when answering another decision.",
      },
    );
  }
  if (existingEvent.payload.requestFingerprint !== expectedFingerprint) {
    return yield* ledgerError(
      "INVALID_REQUEST",
      `Idempotency key '${existingEvent.idempotencyKey}' was already used with a different request payload or actor.`,
      {
        howToFix:
          "Use a new idempotencyKey for a modified request or another member, or resend the exact original request parameters.",
      },
    );
  }
  const rawTask = existingEvent.payload.task;
  const taskSnapshot =
    rawTask === null || rawTask === undefined ? null : Option.getOrNull(decodeRoomTask(rawTask));
  return {
    decision: decisionSnapshot.value,
    task: taskSnapshot,
    event: existingEvent,
    replayed: true,
  } satisfies RoomDecisionMutationResult;
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const writeLock = Option.getOrElse(yield* Effect.serviceOption(RoomWriteLock), () =>
    makeRoomWriteLock(),
  );
  const random = Option.getOrElse(
    yield* Effect.serviceOption(SecureRandom.SecureRandom),
    () => fallbackSecureRandom,
  );
  const makeId = (prefix: string) =>
    random.uuidV4().pipe(Effect.map((uuid) => `${prefix}:${uuid}`));

  const requireRoomReadable = Effect.fnUntraced(function* (roomId: RoomId) {
    const room = yield* readRoomGuard(sql, roomId);
    if (room === null) {
      return yield* ledgerError("ROOM_NOT_FOUND", `Room ${roomId} was not found.`, {
        howToFix: "Check the roomId and ensure the room still exists.",
      });
    }
    return room;
  });

  const requireRoomWritable = Effect.fnUntraced(function* (roomId: RoomId) {
    const room = yield* requireRoomReadable(roomId);
    if (room.archived_at !== null) {
      return yield* ledgerError(
        "ROOM_ARCHIVED",
        `Room ${roomId} is archived and cannot accept task or decision writes.`,
        {
          howToFix: "Unarchive the room before creating or modifying tasks or decisions.",
        },
      );
    }
    return room;
  });

  const requireMemberInRoom = Effect.fnUntraced(function* (
    roomId: RoomId,
    memberId: RoomMemberId,
    fieldName: string,
  ) {
    const name = yield* readActiveRoomMemberName(sql, roomId, memberId);
    if (name === null) {
      return yield* ledgerError(
        "FORBIDDEN",
        `${fieldName} '${memberId}' is not an active member of room ${roomId}.`,
        {
          howToFix: `Pass a memberId belonging to room ${roomId} (list members with n9_room_members), or omit ${fieldName}.`,
        },
      );
    }
    return name;
  });

  const requireHistoricalOrActiveMemberInRoom = Effect.fnUntraced(function* (
    roomId: RoomId,
    memberId: RoomMemberId,
    fieldName: string,
  ) {
    const exists = yield* readRoomMemberExists(sql, roomId, memberId, { includeRemoved: true });
    if (!exists) {
      return yield* ledgerError(
        "FORBIDDEN",
        `${fieldName} '${memberId}' does not belong to room ${roomId}.`,
        {
          howToFix: `Pass a memberId belonging to room ${roomId}, or omit ${fieldName}.`,
        },
      );
    }
  });

  const requireTaskInRoom = Effect.fnUntraced(function* (roomId: RoomId, taskId: RoomTaskId) {
    const task = yield* readTaskById(sql, taskId);
    if (task === null) {
      return yield* ledgerError("NOT_FOUND", `Task ${taskId} was not found.`, {
        howToFix: "List tasks in this room to verify the taskId.",
      });
    }
    if (task.roomId !== roomId) {
      return yield* ledgerError("FORBIDDEN", `Task ${taskId} does not belong to room ${roomId}.`, {
        howToFix: "Only reference tasks that belong to the current room.",
      });
    }
    return task;
  });

  const requireDecisionInRoom = Effect.fnUntraced(function* (
    roomId: RoomId,
    decisionId: RoomDecisionId,
  ) {
    const decision = yield* readDecisionById(sql, decisionId);
    if (decision === null) {
      return yield* ledgerError("NOT_FOUND", `Decision ${decisionId} was not found.`, {
        howToFix: "List decisions in this room to verify the decisionId.",
      });
    }
    if (decision.roomId !== roomId) {
      return yield* ledgerError(
        "FORBIDDEN",
        `Decision ${decisionId} does not belong to room ${roomId}.`,
        {
          howToFix: "Only answer decisions that belong to the current room.",
        },
      );
    }
    return decision;
  });

  const withRoomTransaction = <A>(
    roomId: RoomId,
    effect: Effect.Effect<A, RoomTaskLedgerError>,
  ): Effect.Effect<A, RoomTaskLedgerError> =>
    writeLock.withRoomWrite(
      roomId,
      sql.withTransaction(effect).pipe(
        Effect.catchTags({
          SqlError: (error) =>
            ledgerError("INTERNAL", `SQLite transaction failed: ${error.message}`),
        }),
      ),
    );

  const allocateNextSeq = (roomId: RoomId) =>
    readLatestRoomSeq(sql, roomId).pipe(Effect.map((latest) => PositiveInt.make(latest + 1)));

  const listTasks = Effect.fn("RoomTaskLedgerService.listTasks")(function* (
    input: RoomTaskListInput,
  ) {
    yield* requireRoomReadable(input.roomId);
    if (input.ownerMemberId !== undefined) {
      yield* requireHistoricalOrActiveMemberInRoom(
        input.roomId,
        input.ownerMemberId,
        "ownerMemberId",
      );
    }
    if (
      input.eventsLimit !== undefined &&
      (!Number.isInteger(input.eventsLimit) ||
        input.eventsLimit < 1 ||
        input.eventsLimit > ROOM_TASK_EVENTS_MAX_LIMIT)
    ) {
      return yield* ledgerError(
        "INVALID_REQUEST",
        `eventsLimit must be an integer between 1 and ${ROOM_TASK_EVENTS_MAX_LIMIT} (got ${input.eventsLimit}).`,
        {
          howToFix: `Pass eventsLimit as an integer between 1 and ${ROOM_TASK_EVENTS_MAX_LIMIT}, or omit it.`,
        },
      );
    }
    const [latestSeq, tasks, events] = yield* Effect.all([
      readLatestRoomSeq(sql, input.roomId),
      listRoomTasks(sql, input.roomId, {
        statuses: input.statuses,
        ownerMemberId: input.ownerMemberId,
      }),
      input.includeEvents === true
        ? listRoomEvents(sql, input.roomId, input.eventsLimit ?? 100)
        : Effect.undefined,
    ]);
    return {
      roomId: input.roomId,
      latestSeq,
      tasks: [...tasks],
      ...(events === undefined ? {} : { events: [...events] }),
    } satisfies RoomTaskListResult;
  });

  const createTask = Effect.fn("RoomTaskLedgerService.createTask")(function* (
    input: RoomTaskCreateInput,
    actor?: RoomLedgerActor,
  ) {
    return yield* withRoomTransaction(
      input.roomId,
      Effect.gen(function* () {
        const room = yield* requireRoomWritable(input.roomId);
        if (input.ownerMemberId !== undefined && input.ownerMemberId !== null) {
          yield* requireMemberInRoom(input.roomId, input.ownerMemberId, "ownerMemberId");
        }
        const resolvedActor = actor ?? defaultHumanActor(room.human_name);
        const requestFingerprint = computeRequestFingerprint({
          op: "task.created",
          roomId: input.roomId,
          actor: resolvedActor,
          payload: {
            title: input.title,
            doneMeans: input.doneMeans,
            description: input.description ?? null,
            ownerMemberId: input.ownerMemberId ?? null,
            status: input.status ?? "planned",
            blockerReason: input.blockerReason ?? null,
            deliverableSummary: input.deliverableSummary ?? null,
            deliverableRefs: input.deliverableRefs ?? [],
          },
        });
        if (input.idempotencyKey !== undefined) {
          const existing = yield* findEventByIdempotencyKey(
            sql,
            input.roomId,
            input.idempotencyKey,
          );
          if (existing !== null) {
            return yield* replayTaskResult(existing, "task.created", requestFingerprint);
          }
        }
        const nowMs = yield* Clock.currentTimeMillis;
        const nowIso = formatIsoFromMs(nowMs);
        const taskId = RoomTaskId.make(yield* makeId("rtask"));
        const eventId = RoomEventId.make(yield* makeId("revt"));
        const seq = yield* allocateNextSeq(input.roomId);
        const task = buildCreatedTask({ taskId, eventId, nowIso, params: input });
        const event: RoomTaskEvent = {
          eventId,
          roomId: input.roomId,
          taskId,
          seq,
          kind: "task.created",
          actor: resolvedActor,
          payload: { requestFingerprint, task },
          idempotencyKey: input.idempotencyKey ?? null,
          createdAt: nowIso,
        };
        yield* insertTask(sql, task);
        yield* insertRoomEvent(sql, event);
        return { task, event, replayed: false } satisfies RoomTaskMutationResult;
      }),
    );
  });

  const updateTask = Effect.fn("RoomTaskLedgerService.updateTask")(function* (
    input: RoomTaskUpdateInput,
    actor?: RoomLedgerActor,
  ) {
    return yield* withRoomTransaction(
      input.roomId,
      Effect.gen(function* () {
        const room = yield* requireRoomWritable(input.roomId);
        const current = yield* requireTaskInRoom(input.roomId, input.taskId);
        if (input.ownerMemberId !== undefined && input.ownerMemberId !== null) {
          yield* requireMemberInRoom(input.roomId, input.ownerMemberId, "ownerMemberId");
        }
        if (collectTaskUpdateChangedFields(input).length === 0) {
          return yield* ledgerError(
            "INVALID_REQUEST",
            "No fields were provided to update on the task.",
            {
              howToFix:
                "Specify at least one field to change (such as status, title, doneMeans, ownerMemberId, blockerReason, deliverableSummary, deliverableRefs, or releaseLease).",
            },
          );
        }
        const resolvedActor = actor ?? defaultHumanActor(room.human_name);
        const requestFingerprint = computeRequestFingerprint({
          op: "task.updated",
          roomId: input.roomId,
          actor: resolvedActor,
          payload: {
            taskId: input.taskId,
            expectedVersion: input.expectedVersion,
            title: input.title,
            doneMeans: input.doneMeans,
            description: input.description,
            ownerMemberId: input.ownerMemberId,
            status: input.status,
            blockerReason: input.blockerReason,
            deliverableSummary: input.deliverableSummary,
            deliverableRefs: input.deliverableRefs,
            releaseLease: input.releaseLease ?? false,
          },
        });
        if (input.idempotencyKey !== undefined) {
          const existing = yield* findEventByIdempotencyKey(
            sql,
            input.roomId,
            input.idempotencyKey,
          );
          if (existing !== null) {
            return yield* replayTaskResult(
              existing,
              "task.updated",
              requestFingerprint,
              input.taskId,
            );
          }
        }
        const nowMs = yield* Clock.currentTimeMillis;
        const nowIso = formatIsoFromMs(nowMs);
        const eventId = RoomEventId.make(yield* makeId("revt"));
        const reduced = applyTaskUpdate({
          current,
          params: input,
          actor: resolvedActor,
          nowMs,
          eventId,
          nowIso,
        });
        if (!reduced.ok) {
          return yield* reduced.error;
        }
        const canceledDecisionIds = ROOM_TERMINAL_TASK_STATUSES.has(reduced.task.status)
          ? yield* cancelOpenDecisionsForTask(sql, input.roomId, current.taskId, nowIso)
          : [];
        const seq = yield* allocateNextSeq(input.roomId);
        const event: RoomTaskEvent = {
          eventId,
          roomId: input.roomId,
          taskId: current.taskId,
          seq,
          kind: "task.updated",
          actor: resolvedActor,
          payload: {
            requestFingerprint,
            previousVersion: current.version,
            nextVersion: reduced.task.version,
            changedFields: [...reduced.changedFields],
            ...(canceledDecisionIds.length === 0
              ? {}
              : { canceledDecisionIds: [...canceledDecisionIds] }),
            task: reduced.task,
          },
          idempotencyKey: input.idempotencyKey ?? null,
          createdAt: nowIso,
        };
        yield* saveTask(sql, reduced.task, current.version);
        yield* insertRoomEvent(sql, event);
        return { task: reduced.task, event, replayed: false } satisfies RoomTaskMutationResult;
      }),
    );
  });

  const claimTask = Effect.fn("RoomTaskLedgerService.claimTask")(function* (
    input: RoomTaskClaimInput,
    actor?: RoomLedgerActor,
  ) {
    return yield* withRoomTransaction(
      input.roomId,
      Effect.gen(function* () {
        const room = yield* requireRoomWritable(input.roomId);
        yield* requireMemberInRoom(input.roomId, input.memberId, "memberId");
        const current = yield* requireTaskInRoom(input.roomId, input.taskId);
        const leaseCheck = validateLeaseSeconds(input.leaseSeconds);
        if (!leaseCheck.ok) {
          return yield* leaseCheck.error;
        }
        const resolvedActor = actor ?? defaultHumanActor(room.human_name);
        const requestFingerprint = computeRequestFingerprint({
          op: "task.claimed",
          roomId: input.roomId,
          actor: resolvedActor,
          payload: {
            taskId: input.taskId,
            expectedVersion: input.expectedVersion,
            memberId: input.memberId,
            leaseSeconds: leaseCheck.value,
            takeOwnership: input.takeOwnership !== false,
          },
        });
        if (input.idempotencyKey !== undefined) {
          const existing = yield* findEventByIdempotencyKey(
            sql,
            input.roomId,
            input.idempotencyKey,
          );
          if (existing !== null) {
            return yield* replayTaskResult(
              existing,
              "task.claimed",
              requestFingerprint,
              input.taskId,
            );
          }
        }
        const nowMs = yield* Clock.currentTimeMillis;
        const nowIso = formatIsoFromMs(nowMs);
        const eventId = RoomEventId.make(yield* makeId("revt"));
        const reduced = applyTaskClaim({ current, params: input, eventId, nowMs, nowIso });
        if (!reduced.ok) {
          return yield* reduced.error;
        }
        const seq = yield* allocateNextSeq(input.roomId);
        const { transition } = reduced;
        const event: RoomTaskEvent = {
          eventId,
          roomId: input.roomId,
          taskId: current.taskId,
          seq,
          kind: "task.claimed",
          actor: resolvedActor,
          payload: {
            requestFingerprint,
            memberId: input.memberId,
            leaseSeconds: transition.leaseSeconds,
            leaseExpiresAt: transition.task.leaseExpiresAt,
            renewed: transition.renewed,
            reclaimedExpiredLease: transition.reclaimedExpiredLease,
            previousLeaseOwner: transition.previousLeaseOwner,
            previousLeaseExpiresAt: transition.previousLeaseExpiresAt,
            task: transition.task,
          },
          idempotencyKey: input.idempotencyKey ?? null,
          createdAt: nowIso,
        };
        yield* saveTask(sql, transition.task, current.version);
        yield* insertRoomEvent(sql, event);
        return { task: transition.task, event, replayed: false } satisfies RoomTaskMutationResult;
      }),
    );
  });

  const listDecisions = Effect.fn("RoomTaskLedgerService.listDecisions")(function* (
    input: RoomDecisionListInput,
  ) {
    yield* requireRoomReadable(input.roomId);
    if (input.taskId !== undefined) {
      yield* requireTaskInRoom(input.roomId, input.taskId);
    }
    const [latestSeq, decisions] = yield* Effect.all([
      readLatestRoomSeq(sql, input.roomId),
      listRoomDecisions(sql, input.roomId, {
        statuses: input.statuses,
        taskId: input.taskId,
      }),
    ]);
    return {
      roomId: input.roomId,
      latestSeq,
      decisions: [...decisions],
    } satisfies RoomDecisionListResult;
  });

  const createDecision = Effect.fn("RoomTaskLedgerService.createDecision")(function* (
    input: RoomDecisionCreateInput,
    actor?: RoomLedgerActor,
  ) {
    return yield* withRoomTransaction(
      input.roomId,
      Effect.gen(function* () {
        const room = yield* requireRoomWritable(input.roomId);
        const validated = validateDecisionOptions(input.options, input.recommendedIndex);
        if (!validated.ok) {
          return yield* validated.error;
        }
        if (input.askerMemberId !== undefined && input.askerMemberId !== null) {
          yield* requireMemberInRoom(input.roomId, input.askerMemberId, "askerMemberId");
        }
        const existingTask =
          input.taskId !== undefined && input.taskId !== null
            ? yield* requireTaskInRoom(input.roomId, input.taskId)
            : null;
        const resolvedActor = actor ?? defaultHumanActor(room.human_name);
        const requestFingerprint = computeRequestFingerprint({
          op: "decision.created",
          roomId: input.roomId,
          actor: resolvedActor,
          payload: {
            taskId: input.taskId ?? null,
            askerMemberId: input.askerMemberId ?? null,
            question: input.question,
            options: validated.options,
            recommendedIndex: validated.recommendedIndex,
          },
        });
        if (input.idempotencyKey !== undefined) {
          const existing = yield* findEventByIdempotencyKey(
            sql,
            input.roomId,
            input.idempotencyKey,
          );
          if (existing !== null) {
            return yield* replayDecisionResult(existing, "decision.created", requestFingerprint);
          }
        }
        const nowMs = yield* Clock.currentTimeMillis;
        const nowIso = formatIsoFromMs(nowMs);
        const decisionId = RoomDecisionId.make(yield* makeId("rdec"));
        const eventId = RoomEventId.make(yield* makeId("revt"));

        let updatedTask: RoomTask | null = null;
        let taskChanged = false;
        let taskTransition: { readonly from: string; readonly to: string } | null = null;
        if (existingTask !== null) {
          const taskResult = applyDecisionCreateToTask({
            current: existingTask,
            eventId,
            nowIso,
          });
          if (!taskResult.ok) {
            return yield* taskResult.error;
          }
          updatedTask = taskResult.task;
          taskChanged = taskResult.changed;
          if (taskChanged) {
            taskTransition = { from: taskResult.previousStatus, to: updatedTask.status };
          }
        }

        const seq = yield* allocateNextSeq(input.roomId);
        const decision: RoomDecision = {
          decisionId,
          roomId: input.roomId,
          taskId: input.taskId ?? null,
          askerMemberId: input.askerMemberId ?? null,
          question: input.question,
          options: validated.options.map((option) => TrimmedNonEmptyString.make(option)),
          recommendedIndex: validated.recommendedIndex,
          status: "open",
          answerText: null,
          selectedOptionIndex: null,
          answeredBy: null,
          answeredAt: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        const event: RoomTaskEvent = {
          eventId,
          roomId: input.roomId,
          taskId: decision.taskId,
          seq,
          kind: "decision.created",
          actor: resolvedActor,
          payload: {
            requestFingerprint,
            decision,
            task: updatedTask,
            ...(taskTransition === null ? {} : { taskStatusTransition: taskTransition }),
          },
          idempotencyKey: input.idempotencyKey ?? null,
          createdAt: nowIso,
        };
        if (updatedTask !== null && taskChanged && existingTask !== null) {
          yield* saveTask(sql, updatedTask, existingTask.version);
        }
        yield* insertDecision(sql, decision);
        yield* insertRoomEvent(sql, event);
        return {
          decision,
          task: updatedTask,
          event,
          replayed: false,
        } satisfies RoomDecisionMutationResult;
      }),
    );
  });

  const answerDecision = Effect.fn("RoomTaskLedgerService.answerDecision")(function* (
    input: RoomDecisionAnswerInput,
    actor?: RoomLedgerActor,
  ) {
    return yield* withRoomTransaction(
      input.roomId,
      Effect.gen(function* () {
        const room = yield* requireRoomWritable(input.roomId);
        const existingDecision = yield* requireDecisionInRoom(input.roomId, input.decisionId);
        const validated = validateDecisionAnswer(
          existingDecision,
          input.answerText,
          input.selectedOptionIndex,
        );
        if (!validated.ok) {
          return yield* validated.error;
        }
        const resolvedActor = actor ?? defaultHumanActor(room.human_name);
        const requestFingerprint = computeRequestFingerprint({
          op: "decision.answered",
          roomId: input.roomId,
          actor: resolvedActor,
          payload: {
            decisionId: input.decisionId,
            answerText: validated.answerText,
            selectedOptionIndex: validated.selectedOptionIndex,
          },
        });
        if (input.idempotencyKey !== undefined) {
          const existing = yield* findEventByIdempotencyKey(
            sql,
            input.roomId,
            input.idempotencyKey,
          );
          if (existing !== null) {
            return yield* replayDecisionResult(
              existing,
              "decision.answered",
              requestFingerprint,
              input.decisionId,
            );
          }
        }
        if (existingDecision.status !== "open") {
          return yield* ledgerError(
            "DECISION_ALREADY_CLOSED",
            `Decision ${existingDecision.decisionId} is already '${existingDecision.status}' and cannot be answered again.`,
            {
              howToFix:
                "Refresh open decisions with rooms.decisions.list before attempting to answer.",
            },
          );
        }
        const nowMs = yield* Clock.currentTimeMillis;
        const nowIso = formatIsoFromMs(nowMs);
        const eventId = RoomEventId.make(yield* makeId("revt"));
        const answeredDecision = applyDecisionAnswer({
          decision: existingDecision,
          answerText: validated.answerText,
          selectedOptionIndex: validated.selectedOptionIndex,
          answeredBy: resolvedActor,
          nowIso,
        });

        let updatedTask: RoomTask | null = null;
        let previousTaskVersion: number | null = null;
        let resumedTask = false;
        if (answeredDecision.taskId !== null) {
          const linkedTask = yield* readTaskById(sql, answeredDecision.taskId);
          if (linkedTask !== null && linkedTask.roomId === input.roomId) {
            const hasOtherOpen = yield* hasOtherOpenDecisionsForTask(
              sql,
              input.roomId,
              answeredDecision.taskId,
              answeredDecision.decisionId,
            );
            const taskTransition = applyDecisionAnswerToTask({
              current: linkedTask,
              eventId,
              nowIso,
              hasOtherOpenDecisions: hasOtherOpen,
            });
            updatedTask = taskTransition.task;
            previousTaskVersion = linkedTask.version;
            resumedTask = taskTransition.transitionedToWorking;
          }
        }

        const seq = yield* allocateNextSeq(input.roomId);
        const event: RoomTaskEvent = {
          eventId,
          roomId: input.roomId,
          taskId: answeredDecision.taskId,
          seq,
          kind: "decision.answered",
          actor: resolvedActor,
          payload: {
            requestFingerprint,
            decision: answeredDecision,
            task: updatedTask,
            ...(resumedTask
              ? { taskStatusTransition: { from: "waiting_owner", to: "working" } }
              : {}),
          },
          idempotencyKey: input.idempotencyKey ?? null,
          createdAt: nowIso,
        };
        if (updatedTask !== null && resumedTask && previousTaskVersion !== null) {
          yield* saveTask(sql, updatedTask, previousTaskVersion);
        }
        yield* saveDecision(sql, answeredDecision);
        yield* insertRoomEvent(sql, event);
        return {
          decision: answeredDecision,
          task: updatedTask,
          event,
          replayed: false,
        } satisfies RoomDecisionMutationResult;
      }),
    );
  });

  const getSnapshot = Effect.fn("RoomTaskLedgerService.getSnapshot")(function* (roomId: RoomId) {
    yield* requireRoomReadable(roomId);
    const [latestSeq, tasks, decisions] = yield* Effect.all([
      readLatestRoomSeq(sql, roomId),
      listRoomTasks(sql, roomId),
      listRoomDecisions(sql, roomId),
    ]);
    return {
      roomId,
      latestSeq,
      tasks: [...tasks],
      decisions: [...decisions],
    } satisfies RoomTaskLedgerSnapshot;
  });

  const getContextProjection = Effect.fn("RoomTaskLedgerService.getContextProjection")(function* (
    roomId: RoomId,
  ) {
    return yield* readRoomContextLedgerProjection(sql, roomId);
  });

  const resolveMemberDisplayName = Effect.fn("RoomTaskLedgerService.resolveMemberDisplayName")(
    function* (roomId: RoomId, memberId: RoomMemberId) {
      return yield* readActiveRoomMemberName(sql, roomId, memberId);
    },
  );

  return RoomTaskLedgerService.of({
    listTasks,
    createTask,
    updateTask,
    claimTask,
    listDecisions,
    createDecision,
    answerDecision,
    getSnapshot,
    getContextProjection,
    resolveMemberDisplayName,
  });
});

export const layer = Layer.effect(RoomTaskLedgerService, make);
