// 职责：定义房间事件溯源任务账本与 Needs-you 决策卡的共享契约、错误模型及 WS RPC 输入输出 Schema。
// 边界：纯 Effect Schema 与常量，不依赖数据库或运行时服务；供 server、web、mobile 与 MCP 工具共享。
// 不变量：仅以增量方式扩展房间契约，不改变既有 router / group_engine 类型；所有状态枚举与 H033 表 CHECK 约束逐一对齐。
import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { RoomId, RoomMemberId } from "./room.ts";
import { RoomMemberInstanceId } from "./roomAccess.ts";

const entityId = <Brand extends string>(brand: Parameters<typeof Schema.brand<Brand>>[0]) =>
  TrimmedNonEmptyString.pipe(Schema.brand<Brand>(brand));

export const RoomTaskId = entityId("RoomTaskId");
export type RoomTaskId = typeof RoomTaskId.Type;

export const RoomDecisionId = entityId("RoomDecisionId");
export type RoomDecisionId = typeof RoomDecisionId.Type;

export const RoomEventId = entityId("RoomEventId");
export type RoomEventId = typeof RoomEventId.Type;

export const RoomTaskStatus = Schema.Literals([
  "planned",
  "working",
  "waiting_member",
  "waiting_owner",
  "blocked",
  "done",
  "failed",
  "canceled",
]);
export type RoomTaskStatus = typeof RoomTaskStatus.Type;

export const ROOM_ACTIVE_TASK_STATUSES: ReadonlySet<RoomTaskStatus> = new Set([
  "planned",
  "working",
  "waiting_member",
  "waiting_owner",
  "blocked",
]);

export const ROOM_TERMINAL_TASK_STATUSES: ReadonlySet<RoomTaskStatus> = new Set([
  "done",
  "failed",
  "canceled",
]);

export const RoomDecisionStatus = Schema.Literals(["open", "answered", "canceled", "expired"]);
export type RoomDecisionStatus = typeof RoomDecisionStatus.Type;

export const RoomTaskEventKind = Schema.Literals([
  "task.created",
  "task.updated",
  "task.claimed",
  "decision.created",
  "decision.answered",
]);
export type RoomTaskEventKind = typeof RoomTaskEventKind.Type;

export const RoomLedgerActor = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("human"),
    name: TrimmedNonEmptyString,
    memberId: Schema.optional(RoomMemberId),
  }),
  Schema.Struct({
    kind: Schema.Literal("bot"),
    memberId: RoomMemberId,
    name: TrimmedNonEmptyString,
    instanceId: Schema.optional(RoomMemberInstanceId),
  }),
  Schema.Struct({
    kind: Schema.Literal("system"),
    name: TrimmedNonEmptyString,
  }),
]);
export type RoomLedgerActor = typeof RoomLedgerActor.Type;

export const RoomTaskDeliverableRef = Schema.Struct({
  kind: Schema.Literals(["file", "commit", "pull_request", "url", "message", "artifact"]),
  ref: TrimmedNonEmptyString,
  label: Schema.optional(TrimmedNonEmptyString),
});
export type RoomTaskDeliverableRef = typeof RoomTaskDeliverableRef.Type;

export const RoomTask = Schema.Struct({
  taskId: RoomTaskId,
  roomId: RoomId,
  title: TrimmedNonEmptyString,
  doneMeans: TrimmedNonEmptyString,
  description: Schema.NullOr(Schema.String),
  ownerMemberId: Schema.NullOr(RoomMemberId),
  status: RoomTaskStatus,
  blockerReason: Schema.NullOr(Schema.String),
  deliverableSummary: Schema.NullOr(Schema.String),
  deliverableRefs: Schema.Array(RoomTaskDeliverableRef),
  leaseOwner: Schema.NullOr(RoomMemberId),
  leaseExpiresAt: Schema.NullOr(IsoDateTime),
  version: PositiveInt,
  lastEventId: Schema.NullOr(RoomEventId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type RoomTask = typeof RoomTask.Type;

export const RoomTaskEvent = Schema.Struct({
  eventId: RoomEventId,
  roomId: RoomId,
  taskId: Schema.NullOr(RoomTaskId),
  seq: PositiveInt,
  kind: RoomTaskEventKind,
  actor: RoomLedgerActor,
  payload: Schema.Record(Schema.String, Schema.Unknown),
  idempotencyKey: Schema.NullOr(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
});
export type RoomTaskEvent = typeof RoomTaskEvent.Type;

export const RoomDecision = Schema.Struct({
  decisionId: RoomDecisionId,
  roomId: RoomId,
  taskId: Schema.NullOr(RoomTaskId),
  askerMemberId: Schema.NullOr(RoomMemberId),
  question: TrimmedNonEmptyString,
  options: Schema.Array(TrimmedNonEmptyString),
  recommendedIndex: Schema.NullOr(NonNegativeInt),
  status: RoomDecisionStatus,
  answerText: Schema.NullOr(Schema.String),
  selectedOptionIndex: Schema.NullOr(NonNegativeInt),
  answeredBy: Schema.NullOr(RoomLedgerActor),
  answeredAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type RoomDecision = typeof RoomDecision.Type;

export const RoomTaskLedgerSnapshot = Schema.Struct({
  roomId: RoomId,
  latestSeq: NonNegativeInt,
  tasks: Schema.Array(RoomTask),
  decisions: Schema.Array(RoomDecision),
});
export type RoomTaskLedgerSnapshot = typeof RoomTaskLedgerSnapshot.Type;

export const RoomTaskLedgerErrorCode = Schema.Literals([
  "NOT_FOUND",
  "ROOM_NOT_FOUND",
  "ROOM_ARCHIVED",
  "FORBIDDEN",
  "INVALID_REQUEST",
  "VERSION_CONFLICT",
  "LEASE_HELD",
  "DECISION_ALREADY_CLOSED",
  "INTERNAL",
]);
export type RoomTaskLedgerErrorCode = typeof RoomTaskLedgerErrorCode.Type;

export class RoomTaskLedgerError extends Schema.TaggedError<RoomTaskLedgerError>()(
  "RoomTaskLedgerError",
  {
    code: RoomTaskLedgerErrorCode,
    message: Schema.String,
    howToFix: Schema.optional(Schema.String),
    currentVersion: Schema.optional(PositiveInt),
    leaseOwner: Schema.optional(RoomMemberId),
    leaseExpiresAt: Schema.optional(IsoDateTime),
  },
) {}

export const ROOM_TASK_LEDGER_WS_METHODS = {
  roomsTasksList: "rooms.tasks.list",
  roomsTasksCreate: "rooms.tasks.create",
  roomsTasksUpdate: "rooms.tasks.update",
  roomsTasksClaim: "rooms.tasks.claim",
  roomsDecisionsList: "rooms.decisions.list",
  roomsDecisionsCreate: "rooms.decisions.create",
  roomsDecisionsAnswer: "rooms.decisions.answer",
} as const;

export const ROOM_TASK_EVENTS_MAX_LIMIT = 500;

export const RoomTaskListInput = Schema.Struct({
  roomId: RoomId,
  statuses: Schema.optional(Schema.Array(RoomTaskStatus)),
  ownerMemberId: Schema.optional(RoomMemberId),
  includeEvents: Schema.optional(Schema.Boolean),
  eventsLimit: Schema.optional(
    Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(ROOM_TASK_EVENTS_MAX_LIMIT),
    ),
  ),
});
export type RoomTaskListInput = typeof RoomTaskListInput.Type;

export const RoomTaskListResult = Schema.Struct({
  roomId: RoomId,
  latestSeq: NonNegativeInt,
  tasks: Schema.Array(RoomTask),
  events: Schema.optional(Schema.Array(RoomTaskEvent)),
});
export type RoomTaskListResult = typeof RoomTaskListResult.Type;

export const RoomTaskCreateInput = Schema.Struct({
  roomId: RoomId,
  title: TrimmedNonEmptyString,
  doneMeans: TrimmedNonEmptyString,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  ownerMemberId: Schema.optional(Schema.NullOr(RoomMemberId)),
  status: Schema.optional(RoomTaskStatus),
  blockerReason: Schema.optional(Schema.NullOr(Schema.String)),
  deliverableSummary: Schema.optional(Schema.NullOr(Schema.String)),
  deliverableRefs: Schema.optional(Schema.Array(RoomTaskDeliverableRef)),
  idempotencyKey: Schema.optional(TrimmedNonEmptyString),
});
export type RoomTaskCreateInput = typeof RoomTaskCreateInput.Type;

export const RoomTaskUpdateInput = Schema.Struct({
  roomId: RoomId,
  taskId: RoomTaskId,
  expectedVersion: PositiveInt,
  title: Schema.optional(TrimmedNonEmptyString),
  doneMeans: Schema.optional(TrimmedNonEmptyString),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  ownerMemberId: Schema.optional(Schema.NullOr(RoomMemberId)),
  status: Schema.optional(RoomTaskStatus),
  blockerReason: Schema.optional(Schema.NullOr(Schema.String)),
  deliverableSummary: Schema.optional(Schema.NullOr(Schema.String)),
  deliverableRefs: Schema.optional(Schema.Array(RoomTaskDeliverableRef)),
  releaseLease: Schema.optional(Schema.Boolean),
  idempotencyKey: Schema.optional(TrimmedNonEmptyString),
});
export type RoomTaskUpdateInput = typeof RoomTaskUpdateInput.Type;

export const RoomTaskClaimInput = Schema.Struct({
  roomId: RoomId,
  taskId: RoomTaskId,
  expectedVersion: PositiveInt,
  memberId: RoomMemberId,
  /** Lease duration in seconds (default 600, max 86400). */
  leaseSeconds: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(86_400)),
  ),
  /** Defaults to true: assigns ownerMemberId to memberId and moves planned tasks to working. */
  takeOwnership: Schema.optional(Schema.Boolean),
  idempotencyKey: Schema.optional(TrimmedNonEmptyString),
});
export type RoomTaskClaimInput = typeof RoomTaskClaimInput.Type;

export const RoomTaskMutationResult = Schema.Struct({
  task: RoomTask,
  event: RoomTaskEvent,
  replayed: Schema.Boolean,
});
export type RoomTaskMutationResult = typeof RoomTaskMutationResult.Type;

export const RoomDecisionListInput = Schema.Struct({
  roomId: RoomId,
  statuses: Schema.optional(Schema.Array(RoomDecisionStatus)),
  taskId: Schema.optional(RoomTaskId),
});
export type RoomDecisionListInput = typeof RoomDecisionListInput.Type;

export const RoomDecisionListResult = Schema.Struct({
  roomId: RoomId,
  latestSeq: NonNegativeInt,
  decisions: Schema.Array(RoomDecision),
});
export type RoomDecisionListResult = typeof RoomDecisionListResult.Type;

export const RoomDecisionCreateInput = Schema.Struct({
  roomId: RoomId,
  taskId: Schema.optional(Schema.NullOr(RoomTaskId)),
  askerMemberId: Schema.optional(Schema.NullOr(RoomMemberId)),
  question: TrimmedNonEmptyString,
  options: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  recommendedIndex: Schema.optional(Schema.NullOr(NonNegativeInt)),
  idempotencyKey: Schema.optional(TrimmedNonEmptyString),
});
export type RoomDecisionCreateInput = typeof RoomDecisionCreateInput.Type;

export const RoomDecisionAnswerInput = Schema.Struct({
  roomId: RoomId,
  decisionId: RoomDecisionId,
  answerText: Schema.optional(Schema.NullOr(Schema.String)),
  selectedOptionIndex: Schema.optional(Schema.NullOr(NonNegativeInt)),
  idempotencyKey: Schema.optional(TrimmedNonEmptyString),
});
export type RoomDecisionAnswerInput = typeof RoomDecisionAnswerInput.Type;

export const RoomDecisionMutationResult = Schema.Struct({
  decision: RoomDecision,
  task: Schema.NullOr(RoomTask),
  event: RoomTaskEvent,
  replayed: Schema.Boolean,
});
export type RoomDecisionMutationResult = typeof RoomDecisionMutationResult.Type;
