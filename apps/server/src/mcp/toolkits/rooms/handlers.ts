// 职责：把房间旧工具（ask/tell/post/members）与 v2 任务账本/决策卡工具映射到对应服务端方法，并强制会话级 ACL 与可修复错误提示。
// 边界：只处理类型化工具参数；v2 任务/决策工具通过 resolveLiveRoomPrincipal 绑定会话 (roomId, memberInstanceId)，且全模式可用。
// 不变量：工具从不读取模型输出文本，也不解析 @；v2 工具不允许跨房间访问或伪造调用成员身份。
import {
  NonNegativeInt,
  OrchestratorMcpFailure,
  PositiveInt,
  ROOM_TASK_EVENTS_MAX_LIMIT,
  RoomMemberId,
  RoomTaskLedgerError,
  TrimmedNonEmptyString,
  type RoomError,
  type RoomId,
  type RoomLedgerActor,
  type RoomMemberInstanceId,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { resolveLiveRoomPrincipal, tombstonedRoomMessage } from "../../roomAccessGate.ts";
import * as RoomService from "../../../rooms/RoomService.ts";
import * as RoomTaskLedgerService from "../../../rooms/kernel/RoomTaskLedgerService.ts";
import { ledgerError } from "../../../rooms/kernel/roomTaskLedgerReducer.ts";
import { findCallerRoom, roomMembersView } from "./roomMembers.ts";
import { RoomToolkit } from "./tools.ts";

const failureCode = (error: RoomError): "invalid_request" | "orchestration_error" =>
  error.code === "not_found" ||
  error.code === "unknown_target" ||
  error.code === "conflict" ||
  error.code === "mode_ceiling" ||
  error.code === "folder_not_allowed" ||
  error.code === "invalid_request"
    ? "invalid_request"
    : "orchestration_error";

const toFailure = (error: RoomError) =>
  new OrchestratorMcpFailure({ code: failureCode(error), message: error.message });

interface LedgerCallerPrincipal {
  readonly roomId: RoomId;
  readonly instanceId: RoomMemberInstanceId;
  readonly memberId: RoomMemberId;
}

const resolveLedgerCaller = Effect.fn("rooms.mcp.resolveLedgerCaller")(function* (
  operation: string,
  requestedRoomId?: RoomId,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  yield* McpInvocationContext.requireThreadScope(scope, operation);
  const principal = yield* resolveLiveRoomPrincipal(scope);
  if (principal.kind === "unmanaged") {
    return yield* ledgerError(
      "FORBIDDEN",
      `${operation} is only available to active room member sessions.`,
      { howToFix: "Invoke room task ledger tools only from an active room member thread." },
    );
  }
  if (principal.kind === "tombstoned") {
    return yield* ledgerError("FORBIDDEN", tombstonedRoomMessage(principal), {
      howToFix: "This room member is no longer active and cannot access the room task ledger.",
    });
  }
  if (!principal.roomAccess.allowMcp) {
    return yield* ledgerError("FORBIDDEN", "This room member is not allowed to use N9 MCP tools.", {
      howToFix: "Enable MCP tools for this room member in room settings.",
    });
  }
  if (requestedRoomId !== undefined && requestedRoomId !== principal.roomAccess.roomId) {
    return yield* ledgerError(
      "FORBIDDEN",
      `Cross-room access denied: caller belongs to room ${principal.roomAccess.roomId}, not ${requestedRoomId}.`,
      {
        howToFix: `Omit roomId or pass your bound roomId '${principal.roomAccess.roomId}'.`,
      },
    );
  }
  return {
    roomId: principal.roomAccess.roomId,
    instanceId: principal.roomAccess.instanceId,
    memberId: RoomMemberId.make(principal.roomAccess.instanceId),
  };
});

const resolveBotActor = Effect.fn("rooms.mcp.resolveBotActor")(function* (
  ledger: RoomTaskLedgerService.RoomTaskLedgerService["Service"],
  caller: LedgerCallerPrincipal,
): Effect.fn.Return<RoomLedgerActor, RoomTaskLedgerError> {
  const displayName = yield* ledger.resolveMemberDisplayName(caller.roomId, caller.memberId);
  const resolvedName =
    displayName !== null && displayName.trim().length > 0 ? displayName.trim() : caller.instanceId;
  return {
    kind: "bot",
    memberId: caller.memberId,
    instanceId: caller.instanceId,
    name: TrimmedNonEmptyString.make(resolvedName),
  };
});

const requireTrimmedText = (value: string, fieldName: string) => {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return Effect.fail(
      ledgerError("INVALID_REQUEST", `${fieldName} must be a non-empty string.`, {
        howToFix: `Provide a concise non-empty ${fieldName}.`,
      }),
    );
  }
  return Effect.succeed(TrimmedNonEmptyString.make(trimmed));
};

const requirePositiveInt = (value: number, fieldName: string, howToFix: string) => {
  if (!Number.isInteger(value) || value < 1) {
    return Effect.fail(
      ledgerError("INVALID_REQUEST", `${fieldName} must be a positive integer (got ${value}).`, {
        howToFix,
      }),
    );
  }
  return Effect.succeed(PositiveInt.make(value));
};

const handlers = {
  n9_room_ask: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const thread = yield* McpInvocationContext.requireThreadScope(scope, "n9_room_ask");
      const rooms = yield* RoomService.RoomService;
      return yield* rooms
        .ask({ ...input, threadId: thread.thread.threadId })
        .pipe(Effect.mapError(toFailure));
    }),
  ),
  n9_room_tell: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const thread = yield* McpInvocationContext.requireThreadScope(scope, "n9_room_tell");
      const rooms = yield* RoomService.RoomService;
      return yield* rooms
        .tell({ ...input, threadId: thread.thread.threadId })
        .pipe(Effect.mapError(toFailure));
    }),
  ),
  n9_room_post: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const thread = yield* McpInvocationContext.requireThreadScope(scope, "n9_room_post");
      const rooms = yield* RoomService.RoomService;
      return yield* rooms
        .post({ ...input, threadId: thread.thread.threadId })
        .pipe(Effect.mapError(toFailure));
    }),
  ),
  n9_room_members: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const thread = yield* McpInvocationContext.requireThreadScope(scope, "n9_room_members");
      const rooms = yield* RoomService.RoomService;
      const all = yield* rooms.listRooms().pipe(Effect.mapError(toFailure));
      const found = findCallerRoom(all, thread.thread.threadId, input.room);
      if (found.kind !== "found") {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            found.kind === "conflict"
              ? "Two rooms have that name. Name the room by id."
              : "This thread is not a member of that room.",
        });
      }
      // Only timeline reads carry member health and last activity.
      const {
        room: roomRecord,
        members,
        state,
      } = yield* rooms
        .timeline({ roomId: found.room.room.id, limit: 1 })
        .pipe(Effect.mapError(toFailure));
      const room = { room: roomRecord, members, state };
      const ledger = yield* rooms.workLedger(room.room.id).pipe(Effect.mapError(toFailure));
      return roomMembersView(room, ledger, found.self.memberId);
    }),
  ),
  n9_room_task_list: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const caller = yield* resolveLedgerCaller("n9_room_task_list", input.roomId);
      let eventsLimit: number | undefined;
      if (input.eventsLimit !== undefined) {
        if (
          !Number.isInteger(input.eventsLimit) ||
          input.eventsLimit < 1 ||
          input.eventsLimit > ROOM_TASK_EVENTS_MAX_LIMIT
        ) {
          return yield* ledgerError(
            "INVALID_REQUEST",
            `eventsLimit must be an integer between 1 and ${ROOM_TASK_EVENTS_MAX_LIMIT} (got ${input.eventsLimit}).`,
            {
              howToFix: `Pass eventsLimit as an integer between 1 and ${ROOM_TASK_EVENTS_MAX_LIMIT}, or omit it.`,
            },
          );
        }
        eventsLimit = input.eventsLimit;
      }
      const ledger = yield* RoomTaskLedgerService.RoomTaskLedgerService;
      return yield* ledger.listTasks({
        roomId: caller.roomId,
        ...(input.statuses === undefined ? {} : { statuses: input.statuses }),
        ...(input.ownerMemberId === undefined ? {} : { ownerMemberId: input.ownerMemberId }),
        ...(input.includeEvents === undefined ? {} : { includeEvents: input.includeEvents }),
        ...(eventsLimit === undefined ? {} : { eventsLimit }),
      });
    }),
  ),
  n9_room_task_create: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const caller = yield* resolveLedgerCaller("n9_room_task_create", input.roomId);
      const title = yield* requireTrimmedText(input.title, "title");
      const doneMeans = yield* requireTrimmedText(input.doneMeans, "doneMeans");
      const ledger = yield* RoomTaskLedgerService.RoomTaskLedgerService;
      const actor = yield* resolveBotActor(ledger, caller);
      return yield* ledger.createTask(
        {
          roomId: caller.roomId,
          title,
          doneMeans,
          ...(input.description === undefined ? {} : { description: input.description }),
          ...(input.ownerMemberId === undefined ? {} : { ownerMemberId: input.ownerMemberId }),
          ...(input.status === undefined ? {} : { status: input.status }),
          ...(input.blockerReason === undefined ? {} : { blockerReason: input.blockerReason }),
          ...(input.deliverableSummary === undefined
            ? {}
            : { deliverableSummary: input.deliverableSummary }),
          ...(input.deliverableRefs === undefined
            ? {}
            : { deliverableRefs: input.deliverableRefs }),
          ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        },
        actor,
      );
    }),
  ),
  n9_room_task_update: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const caller = yield* resolveLedgerCaller("n9_room_task_update", input.roomId);
      const expectedVersion = yield* requirePositiveInt(
        input.expectedVersion,
        "expectedVersion",
        "Call n9_room_task_list to inspect the task's current version and pass expectedVersion >= 1.",
      );
      const title =
        input.title === undefined ? undefined : yield* requireTrimmedText(input.title, "title");
      const doneMeans =
        input.doneMeans === undefined
          ? undefined
          : yield* requireTrimmedText(input.doneMeans, "doneMeans");
      const ledger = yield* RoomTaskLedgerService.RoomTaskLedgerService;
      const actor = yield* resolveBotActor(ledger, caller);
      return yield* ledger.updateTask(
        {
          roomId: caller.roomId,
          taskId: input.taskId,
          expectedVersion,
          ...(title === undefined ? {} : { title }),
          ...(doneMeans === undefined ? {} : { doneMeans }),
          ...(input.description === undefined ? {} : { description: input.description }),
          ...(input.ownerMemberId === undefined ? {} : { ownerMemberId: input.ownerMemberId }),
          ...(input.status === undefined ? {} : { status: input.status }),
          ...(input.blockerReason === undefined ? {} : { blockerReason: input.blockerReason }),
          ...(input.deliverableSummary === undefined
            ? {}
            : { deliverableSummary: input.deliverableSummary }),
          ...(input.deliverableRefs === undefined
            ? {}
            : { deliverableRefs: input.deliverableRefs }),
          ...(input.releaseLease === undefined ? {} : { releaseLease: input.releaseLease }),
          ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        },
        actor,
      );
    }),
  ),
  n9_room_task_claim: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const caller = yield* resolveLedgerCaller("n9_room_task_claim", input.roomId);
      const expectedVersion = yield* requirePositiveInt(
        input.expectedVersion,
        "expectedVersion",
        "Call n9_room_task_list to inspect the task's current version and pass expectedVersion >= 1.",
      );
      if (
        input.leaseSeconds !== undefined &&
        (!Number.isInteger(input.leaseSeconds) ||
          input.leaseSeconds < 1 ||
          input.leaseSeconds > 86_400)
      ) {
        return yield* ledgerError(
          "INVALID_REQUEST",
          `leaseSeconds must be an integer between 1 and 86400 (got ${input.leaseSeconds}).`,
          {
            howToFix: "Pass leaseSeconds as an integer between 1 and 86400, or omit it for 600s.",
          },
        );
      }
      const ledger = yield* RoomTaskLedgerService.RoomTaskLedgerService;
      const actor = yield* resolveBotActor(ledger, caller);
      return yield* ledger.claimTask(
        {
          roomId: caller.roomId,
          taskId: input.taskId,
          expectedVersion,
          memberId: caller.memberId,
          ...(input.leaseSeconds === undefined ? {} : { leaseSeconds: input.leaseSeconds }),
          ...(input.takeOwnership === undefined ? {} : { takeOwnership: input.takeOwnership }),
          ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        },
        actor,
      );
    }),
  ),
  n9_room_decision_ask: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const caller = yield* resolveLedgerCaller("n9_room_decision_ask", input.roomId);
      const question = yield* requireTrimmedText(input.question, "question");
      const options = yield* Effect.forEach(input.options ?? [], (rawOption) =>
        requireTrimmedText(rawOption, "options[]"),
      );
      let recommendedIndex: typeof NonNegativeInt.Type | null | undefined;
      if (input.recommendedIndex === null || input.recommendedIndex === undefined) {
        recommendedIndex = input.recommendedIndex;
      } else if (
        !Number.isInteger(input.recommendedIndex) ||
        input.recommendedIndex < 0 ||
        input.recommendedIndex >= options.length
      ) {
        return yield* ledgerError(
          "INVALID_REQUEST",
          `recommendedIndex ${input.recommendedIndex} is out of range for ${options.length} option(s).`,
          {
            howToFix:
              options.length === 0
                ? "Provide at least one entry in options before setting recommendedIndex, or omit recommendedIndex."
                : `Pass recommendedIndex as an integer between 0 and ${options.length - 1}, or omit it.`,
          },
        );
      } else {
        recommendedIndex = NonNegativeInt.make(input.recommendedIndex);
      }
      const ledger = yield* RoomTaskLedgerService.RoomTaskLedgerService;
      const actor = yield* resolveBotActor(ledger, caller);
      return yield* ledger.createDecision(
        {
          roomId: caller.roomId,
          ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
          askerMemberId: caller.memberId,
          question,
          options,
          ...(recommendedIndex === undefined ? {} : { recommendedIndex }),
          ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        },
        actor,
      );
    }),
  ),
  n9_room_decision_list: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const caller = yield* resolveLedgerCaller("n9_room_decision_list", input.roomId);
      const ledger = yield* RoomTaskLedgerService.RoomTaskLedgerService;
      return yield* ledger.listDecisions({
        roomId: caller.roomId,
        ...(input.statuses === undefined ? {} : { statuses: input.statuses }),
        ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
      });
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof RoomToolkit.tools>;

export const layer = McpToolAccess.toLayer(RoomToolkit, handlers);
