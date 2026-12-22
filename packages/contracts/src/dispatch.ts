// 职责：定义房间 dispatch 的纯契约：ID、根/路由/租约、命令/事件信封、状态视图、输入策略常量、RPC/MCP 输入输出与错误码。
// 边界：只依赖 baseSchemas/modelSelection/providerPolicy/roomAccess/auth 的纯 Schema 与常量；不依赖数据库、Effect 服务或 provider 实现。
// 不变量：dispatch 不扩展 OrchestrationV2DomainEvent 线上联合；输入预算/生命周期/分页/指针/marker 常量与迁移/服务层共享单一来源。
import * as Schema from "effect/Schema";

import {
  CommandId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import { RoomId } from "./room.ts";
import { RoomMemberInstanceId } from "./roomAccess.ts";

export const DISPATCH_INPUT_BUDGET = 32 * 1024;
export const DISPATCH_INPUT_LIFETIME_MS = 60 * 60 * 1000;
export const DISPATCH_INPUT_PAGE_CODE_UNITS = 2048;
export const DISPATCH_INPUT_MARKER = "n9_private_input_v1";
export const DISPATCH_LEGACY_INPUT_MARKER = "orca_private_input_v1";
export const DISPATCH_INPUT_TOOL = "ctx_read_input";

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

const DispatchIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/;
const DispatchIdString = TrimmedNonEmptyString.check(Schema.isPattern(DispatchIdPattern));
export type DispatchIdString = typeof DispatchIdString.Type;

export const DispatchBindingId = DispatchIdString.pipe(Schema.brand("DispatchBindingId"));
export type DispatchBindingId = typeof DispatchBindingId.Type;
export const DispatchTaskId = DispatchIdString.pipe(Schema.brand("DispatchTaskId"));
export type DispatchTaskId = typeof DispatchTaskId.Type;
export const DispatchAttemptId = DispatchIdString.pipe(Schema.brand("DispatchAttemptId"));
export type DispatchAttemptId = typeof DispatchAttemptId.Type;
export const DispatchQuestionId = DispatchIdString.pipe(Schema.brand("DispatchQuestionId"));
export type DispatchQuestionId = typeof DispatchQuestionId.Type;
export const DispatchGrantId = DispatchIdString.pipe(Schema.brand("DispatchGrantId"));
export type DispatchGrantId = typeof DispatchGrantId.Type;

export const DispatchInputPointer = TrimmedNonEmptyString.check(
  Schema.isPattern(/^ctx:\/\/[a-zA-Z0-9_-]{1,80}$/),
);
export type DispatchInputPointer = typeof DispatchInputPointer.Type;

export const DispatchDigest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export type DispatchDigest = typeof DispatchDigest.Type;

export const DispatchCommitDigest = Schema.String.check(
  Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
);
export type DispatchCommitDigest = typeof DispatchCommitDigest.Type;

const EvidenceRef = DispatchIdString;

export const DispatchRole = Schema.Literals([
  "lead",
  "worker",
  "user",
  "runtime",
  "provider",
  "reviewer",
  "repository",
]);
export type DispatchRole = typeof DispatchRole.Type;

export const DispatchRoot = Schema.Struct({
  roomId: RoomId,
  bindingId: DispatchBindingId,
});
export type DispatchRoot = typeof DispatchRoot.Type;

export const DispatchRoute = Schema.Struct({
  roomId: RoomId,
  routeGeneration: NonNegativeInt,
  instanceId: Schema.NullOr(RoomMemberInstanceId),
  threadId: Schema.NullOr(ThreadId),
});
export type DispatchRoute = typeof DispatchRoute.Type;

export const DispatchReviewer = Schema.Union([Schema.Literal("owner"), RoomMemberInstanceId]);
export type DispatchReviewer = typeof DispatchReviewer.Type;

export const DispatchPlacement = Schema.Struct({
  projectId: ProjectId,
  baseRef: TrimmedNonEmptyString,
  modelSelection: Schema.optional(ModelSelection),
  runtimeMode: Schema.optional(RuntimeMode),
});
export type DispatchPlacement = typeof DispatchPlacement.Type;

export const DispatchLease = Schema.Struct({
  dispatchId: DispatchAttemptId,
  epoch: PositiveInt,
  session: TrimmedNonEmptyString,
  incarnation: TrimmedNonEmptyString,
  operation: TrimmedNonEmptyString,
  worker: TrimmedNonEmptyString,
  placement: DispatchPlacement,
  route: Schema.NullOr(DispatchRoute),
});
export type DispatchLease = typeof DispatchLease.Type;

export const DispatchInputSpec = Schema.Struct({
  pointer: DispatchInputPointer,
  digest: DispatchDigest,
  required: Schema.Boolean,
});
export type DispatchInputSpec = typeof DispatchInputSpec.Type;

export const DispatchRule = Schema.Struct({
  key: DispatchIdString,
  kind: Schema.Literals(["check", "approval", "artifact"]),
  issuer: DispatchIdString,
});
export type DispatchRule = typeof DispatchRule.Type;

export const DispatchMergeTarget = Schema.Struct({
  projectId: ProjectId,
  targetRef: TrimmedNonEmptyString,
});
export type DispatchMergeTarget = typeof DispatchMergeTarget.Type;

export const DispatchNodePlan = Schema.Struct({
  task: DispatchTaskId,
  parent: Schema.NullOr(DispatchTaskId),
  dependencies: Schema.Array(DispatchTaskId).check(Schema.isMaxLength(128)),
  inputs: Schema.Array(DispatchInputSpec).check(Schema.isMaxLength(32)),
  rules: Schema.Array(DispatchRule).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
  reviewer: DispatchReviewer,
  merge: Schema.NullOr(DispatchMergeTarget),
});
export type DispatchNodePlan = typeof DispatchNodePlan.Type;

const DispatchReceiptBase = {
  v: Schema.Literal(1),
  task: DispatchTaskId,
  dispatchId: DispatchAttemptId,
  epoch: PositiveInt,
};
export const DispatchReceipt = Schema.Union([
  Schema.Struct({
    ...DispatchReceiptBase,
    outcome: Schema.Literal("succeeded"),
    artifact: EvidenceRef,
  }),
  Schema.Struct({
    ...DispatchReceiptBase,
    outcome: Schema.Literal("failed"),
    artifact: Schema.Null,
  }),
]);
export type DispatchReceipt = typeof DispatchReceipt.Type;

export const DispatchPhase = Schema.Literals([
  "pending",
  "ready",
  "placing",
  "running",
  "rest",
  "lost",
  "completed_unreported",
  "failed",
  "review_pending",
  "accepted",
  "cancel_requested",
  "stop_unknown",
  "canceled",
]);
export type DispatchPhase = typeof DispatchPhase.Type;

export const DispatchDeathEvidenceKind = Schema.Literals([
  "exit-observed",
  "pid-absent",
  "identity-mismatch",
  "kill-delivered",
]);
export type DispatchDeathEvidenceKind = typeof DispatchDeathEvidenceKind.Type;

export const DispatchDeathEvidence = Schema.Struct({
  kind: DispatchDeathEvidenceKind,
  ownerFence: PositiveInt,
  detail: Schema.optional(Schema.String),
  field: Schema.optional(Schema.String),
  observedAt: Schema.optional(IsoDateTime),
});
export type DispatchDeathEvidence = typeof DispatchDeathEvidence.Type;

export const DispatchQuestion = Schema.Struct({
  question: DispatchIdString,
  decision: Schema.NullOr(DispatchIdString),
  user: Schema.NullOr(DispatchIdString),
  answer: Schema.optional(DispatchIdString),
  revoked: Schema.optional(
    Schema.Struct({
      actor: DispatchIdString,
      role: DispatchRole,
      request: DispatchIdString,
      version: NonNegativeInt,
    }),
  ),
});
export type DispatchQuestion = typeof DispatchQuestion.Type;

// v1 attestor semantics: an authenticated owner/reviewer session attests a check wait;
// `attestedBy` records the trusted reviewer principal that signaled it, never a worker-supplied id.
export const DispatchWait = Schema.Struct({
  wait: DispatchIdString,
  provider: DispatchIdString,
  resource: DispatchIdString,
  digest: DispatchCommitDigest,
  deadline: PositiveInt,
  attestedBy: Schema.optional(DispatchIdString),
});
export type DispatchWait = typeof DispatchWait.Type;

const DispatchAttemptFields = {
  lease: DispatchLease,
  mode: Schema.Literals(["initial", "retry", "reassign"]),
  exited: Schema.Boolean,
  missing: Schema.Array(DispatchInputPointer),
  questions: Schema.Array(DispatchQuestion),
  waits: Schema.Array(DispatchWait),
  placementStatus: Schema.optional(Schema.Literals(["pending", "placed", "failed"])),
  deathEvidence: Schema.optional(Schema.NullOr(DispatchDeathEvidence)),
  worktreePath: Schema.optional(Schema.NullOr(Schema.String)),
  runId: Schema.optional(Schema.NullOr(RunId)),
};

export const DispatchAttemptState = Schema.Struct({
  ...DispatchAttemptFields,
  receipt: Schema.optional(DispatchReceipt),
  artifact: Schema.optional(DispatchCommitDigest),
  waiting: Schema.optional(DispatchWait),
  acceptance: Schema.optional(
    Schema.Struct({
      reviewer: DispatchReviewer,
      evidence: Schema.Array(EvidenceRef),
    }),
  ),
  merge: Schema.optional(
    Schema.Struct({
      evidence: EvidenceRef,
      commit: DispatchCommitDigest,
    }),
  ),
});
export type DispatchAttemptState = typeof DispatchAttemptState.Type;

export const DispatchTaskState = Schema.Struct({
  node: DispatchNodePlan,
  phase: DispatchPhase,
  followUpOf: Schema.optional(DispatchAttemptId),
  history: Schema.Array(DispatchAttemptState),
  current: Schema.optional(DispatchAttemptState),
});
export type DispatchTaskState = typeof DispatchTaskState.Type;

export const DispatchBindingState = Schema.Struct({
  root: DispatchRoot,
  run: TrimmedNonEmptyString,
  plan: PositiveInt,
  version: PositiveInt,
  owner: DispatchReviewer,
  closed: Schema.Boolean,
  tasks: Schema.Array(DispatchTaskState),
});
export type DispatchBindingState = typeof DispatchBindingState.Type;

export const DispatchStopRecord = Schema.Struct({
  root: DispatchRoot,
  route: DispatchRoute,
  scope: Schema.Literals(["round", "member"]),
});
export type DispatchStopRecord = typeof DispatchStopRecord.Type;

export const DispatchStateResult = Schema.Struct({
  version: PositiveInt,
  dispatchId: Schema.optional(DispatchAttemptId),
  epoch: Schema.optional(PositiveInt),
});
export type DispatchStateResult = typeof DispatchStateResult.Type;

export const DispatchRequestRecord = Schema.Struct({
  key: Schema.String,
  input: Schema.String,
  result: DispatchStateResult,
});
export type DispatchRequestRecord = typeof DispatchRequestRecord.Type;

export const DispatchState = Schema.Struct({
  items: Schema.Array(DispatchBindingState),
  stops: Schema.Array(DispatchStopRecord),
  requests: Schema.Array(DispatchRequestRecord),
});
export type DispatchState = typeof DispatchState.Type;

const DispatchEvidenceBase = {
  ref: EvidenceRef,
  task: DispatchTaskId,
  lease: DispatchLease,
  plan: PositiveInt,
  root: DispatchRoot,
  digest: DispatchCommitDigest,
  expires: NonNegativeInt,
};

export const DispatchEvidence = Schema.Union([
  Schema.Struct({
    ...DispatchEvidenceBase,
    kind: Schema.Literal("artifact"),
    source: Schema.Literal("workspace"),
  }),
  Schema.Struct({
    ...DispatchEvidenceBase,
    kind: Schema.Literal("rule"),
    rule: DispatchRule,
    result: Schema.Literals(["pass", "fail", "skipped"]),
  }),
  Schema.Struct({
    ...DispatchEvidenceBase,
    kind: Schema.Literal("merge"),
    projectId: ProjectId,
    targetRef: TrimmedNonEmptyString,
    commit: DispatchCommitDigest,
    reachable: Schema.Boolean,
  }),
]);
export type DispatchEvidence = typeof DispatchEvidence.Type;

export const DispatchFactStatus = Schema.Literals(["succeeded", "failed", "accepted", "merged"]);
export type DispatchFactStatus = typeof DispatchFactStatus.Type;

export const DispatchFact = Schema.Struct({
  root: DispatchRoot,
  task: DispatchTaskId,
  dispatchId: DispatchAttemptId,
  epoch: PositiveInt,
  route: Schema.NullOr(DispatchRoute),
  status: DispatchFactStatus,
});
export type DispatchFact = typeof DispatchFact.Type;

export const DispatchSourceRecord = Schema.Struct({
  source: TrimmedNonEmptyString,
  event: TrimmedNonEmptyString,
  sequence: PositiveInt,
  root: DispatchRoot,
  task: DispatchTaskId,
  dispatchId: DispatchAttemptId,
  epoch: PositiveInt,
  route: Schema.NullOr(DispatchRoute),
  kind: Schema.Literals(["execution", "acceptance", "merge"]),
  status: DispatchFactStatus,
});
export type DispatchSourceRecord = typeof DispatchSourceRecord.Type;

const AttemptRefFields = {
  task: DispatchTaskId,
  dispatchId: DispatchAttemptId,
  epoch: PositiveInt,
};

const ExternalFields = {
  wait: DispatchIdString,
  provider: DispatchIdString,
  resource: DispatchIdString,
  digest: DispatchCommitDigest,
};

export const DispatchCommand = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("bind"),
    nodes: Schema.Array(DispatchNodePlan).check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  }),
  Schema.Struct({
    kind: Schema.Literal("followUp"),
    ...AttemptRefFields,
    node: DispatchNodePlan,
  }),
  Schema.Struct({
    kind: Schema.Literal("launch"),
    task: DispatchTaskId,
    mode: Schema.Literals(["initial", "retry", "reassign"]),
    previous: Schema.NullOr(DispatchAttemptId),
    lease: DispatchLease,
  }),
  Schema.Struct({
    kind: Schema.Literal("stop"),
    route: DispatchRoute,
    scope: Schema.Literals(["round", "member"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("cancel"),
    task: DispatchTaskId,
  }),
  Schema.Struct({
    kind: Schema.Literal("close"),
  }),
  Schema.Struct({
    kind: Schema.Literal("observe"),
    ...AttemptRefFields,
    status: Schema.Literals(["rest", "lost", "exitZero", "crash", "stopUnknown"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("report"),
    receipt: DispatchReceipt,
  }),
  Schema.Struct({
    kind: Schema.Literal("ask"),
    ...AttemptRefFields,
    question: DispatchIdString,
  }),
  Schema.Struct({
    kind: Schema.Literal("escalate"),
    ...AttemptRefFields,
    question: DispatchIdString,
    decision: DispatchIdString,
    user: DispatchIdString,
  }),
  Schema.Struct({
    kind: Schema.Literal("answer"),
    ...AttemptRefFields,
    question: DispatchIdString,
    decision: Schema.NullOr(DispatchIdString),
    answer: DispatchIdString,
  }),
  Schema.Struct({
    kind: Schema.Literal("wait"),
    ...AttemptRefFields,
    ...ExternalFields,
    deadline: PositiveInt,
  }),
  Schema.Struct({
    kind: Schema.Literal("signal"),
    ...AttemptRefFields,
    ...ExternalFields,
  }),
  Schema.Struct({
    kind: Schema.Literal("accept"),
    ...AttemptRefFields,
    evidence: Schema.Array(EvidenceRef).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
  }),
  Schema.Struct({
    kind: Schema.Literal("merge"),
    ...AttemptRefFields,
    evidence: EvidenceRef,
  }),
  Schema.Struct({
    kind: Schema.Literals(["progress", "comment", "status"]),
    ...AttemptRefFields,
    body: Schema.String.check(Schema.isMaxLength(1024)),
  }),
]);
export type DispatchCommand = typeof DispatchCommand.Type;

export const DispatchEnvelope = Schema.Struct({
  v: Schema.Literal(1),
  root: DispatchRoot,
  run: TrimmedNonEmptyString,
  plan: PositiveInt,
  expectedVersion: NonNegativeInt,
  request: TrimmedNonEmptyString,
  command: DispatchCommand,
});
export type DispatchEnvelope = typeof DispatchEnvelope.Type;

const decodeEnvelope = Schema.decodeUnknownOption(DispatchEnvelope);

const DISPATCH_RECEIPT_MAX_BYTES = 320;

export function parseDispatchEvent(value: unknown): DispatchEnvelope | null {
  const parsed = decodeEnvelope(value);
  if (parsed._tag === "None") return null;
  const event = parsed.value;
  if (
    event.command.kind === "report" &&
    new TextEncoder().encode(JSON.stringify(event.command.receipt)).length >
      DISPATCH_RECEIPT_MAX_BYTES
  ) {
    return null;
  }
  return event;
}

export const DispatchInputSummary = Schema.Struct({
  grant: DispatchGrantId,
  task: DispatchTaskId,
  reader: TrimmedNonEmptyString,
  epoch: PositiveInt,
  pointer: DispatchInputPointer,
  digest: DispatchDigest,
  required: Schema.Boolean,
  bytes: PositiveInt,
  expires: IsoDateTime,
});
export type DispatchInputSummary = typeof DispatchInputSummary.Type;

export const DispatchSnapshot = Schema.Struct({
  binding: DispatchBindingState,
  stops: Schema.Array(DispatchStopRecord),
  routeGeneration: NonNegativeInt,
});
export type DispatchSnapshot = typeof DispatchSnapshot.Type;

export const DispatchView = DispatchSnapshot;
export type DispatchView = typeof DispatchView.Type;

export const DispatchReceiptView = Schema.Struct({
  source: TrimmedNonEmptyString,
  event: TrimmedNonEmptyString,
  sequence: PositiveInt,
  target: Schema.Literals(["timeline", "hub"]),
  destination: TrimmedNonEmptyString,
  roomId: RoomId,
  routeGeneration: NonNegativeInt,
  bindingId: DispatchBindingId,
  dispatchId: DispatchAttemptId,
  taskId: DispatchTaskId,
  status: Schema.Literals(["succeeded", "failed", "accepted", "merged", "tombstone"]),
  visible: Schema.Boolean,
  summary: Schema.NullOr(TrimmedNonEmptyString),
  denialCode: Schema.NullOr(TrimmedNonEmptyString),
  seal: TrimmedNonEmptyString,
  route: Schema.NullOr(DispatchRoute),
  createdAt: IsoDateTime,
});
export type DispatchReceiptView = typeof DispatchReceiptView.Type;

export const DispatchInputReadResult = Schema.Struct({
  n9_private_input_v1: Schema.Literal(true),
  untrusted_data: Schema.String,
  next_offset: Schema.NullOr(NonNegativeInt),
});
export type DispatchInputReadResult = typeof DispatchInputReadResult.Type;

export const DispatchInputReadToolInput = Schema.Struct({
  pointer: DispatchInputPointer,
  offset: Schema.optional(NonNegativeInt),
});
export type DispatchInputReadToolInput = typeof DispatchInputReadToolInput.Type;

export const DispatchReportToolInput = Schema.Struct({
  outcome: Schema.Literals(["succeeded", "failed"]),
  artifact: Schema.optional(EvidenceRef),
  expectedDigest: Schema.optional(DispatchCommitDigest),
});
export type DispatchReportToolInput = typeof DispatchReportToolInput.Type;

export const DispatchAskToolInput = Schema.Struct({
  question: DispatchIdString,
  decision: Schema.optional(DispatchIdString),
  user: Schema.optional(DispatchIdString),
});
export type DispatchAskToolInput = typeof DispatchAskToolInput.Type;

export const DispatchProgressToolInput = Schema.Struct({
  body: Schema.String.check(Schema.isMaxLength(1024)),
});
export type DispatchProgressToolInput = typeof DispatchProgressToolInput.Type;

const DispatchWaitFields = {
  wait: DispatchIdString,
  provider: DispatchIdString,
  resource: DispatchIdString,
  digest: DispatchCommitDigest,
};

export const DispatchWaitToolInput = Schema.Struct({
  ...DispatchWaitFields,
  deadline: Schema.optional(PositiveInt),
});
export type DispatchWaitToolInput = typeof DispatchWaitToolInput.Type;

export const DispatchToolFailure = Schema.Struct({
  code: Schema.String,
  message: Schema.String,
});
export type DispatchToolFailure = typeof DispatchToolFailure.Type;

export const DispatchErrorCode = Schema.Literals([
  "unauthorized",
  "forbidden",
  "capability_denied",
  "local_only",
  "session_required",
  "lead_required",
  "reviewer_required",
  "owner_unavailable",
  "invalid_reader",
  "stale_version",
  "version_conflict",
  "stale_attempt",
  "stale_question",
  "stale_signal",
  "stale_instance",
  "stale_lease",
  "artifact_changed",
  "head_changed",
  "binding_changed",
  "request_mismatch",
  "replay_conflict",
  "conflict",
  "duplicate",
  "answer_conflict",
  "question_conflict",
  "wait_conflict",
  "receipt_conflict",
  "event_conflict",
  "sequence_conflict",
  "not_found",
  "unknown_task",
  "unknown_route",
  "invalid_request",
  "invalid_event",
  "invalid_graph",
  "invalid_placement",
  "folder_not_allowed",
  "frozen_graph",
  "invalid_state",
  "not_ready",
  "closed",
  "unbound",
  "incomplete_item",
  "decision_pending",
  "attempt_fenced",
  "wrong_lineage",
  "fenced",
  "terminal",
  "unanswered",
  "invalid_follow_up",
  "invalid_artifact",
  "incomplete_evidence",
  "invalid_evidence",
  "unverified_merge",
  "not_reviewable",
  "worker_not_at_rest",
  "unverified_session",
  "missing_assignment",
  "unknown_dispatch",
  "outcome_unknown",
  "host_changed",
  "admission_changed",
  "route_changed",
  "already_bound",
  "dispatch_reused",
  "already_placed",
  "already_attached",
  "already_submitted",
  "invalid_source_records",
  "missing_source_record",
  "unbound_fact",
  "unverified_fact",
  "invalid_delivery",
  "route_unavailable",
  "storage_denied",
  "unauthorized_provider",
  "input_missing",
  "input_denied",
  "input_expired",
  "input_revoked",
  "input_reader_denied",
  "input_version_changed",
  "input_attempt_changed",
  "input_grant_changed",
  "input_digest_changed",
  "input_budget_exceeded",
  "input_invalid_offset",
  "input_limit",
  "input_already_granted",
  "input_not_selected",
  "input_route_changed",
  "input_session_changed",
  "input_stale_worker",
  "input_owner_denied",
  "input_group_denied",
  "input_mcp_unavailable",
  "input_mcp_denied",
  "input_mcp_disconnected",
  "required_context",
  "internal",
]);
export type DispatchErrorCode = typeof DispatchErrorCode.Type;

export class DispatchError extends Schema.TaggedError<DispatchError>()("DispatchError", {
  code: DispatchErrorCode,
  message: Schema.String,
  details: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
}) {}

export const DISPATCH_WS_METHODS = {
  dispatchBind: "dispatch.bind",
  dispatchLaunch: "dispatch.launch",
  dispatchFollowUp: "dispatch.followUp",
  dispatchShow: "dispatch.show",
  dispatchCancel: "dispatch.cancel",
  dispatchAnswer: "dispatch.answer",
  dispatchAccept: "dispatch.accept",
  dispatchMerge: "dispatch.merge",
  dispatchClose: "dispatch.close",
  dispatchStop: "dispatch.stop",
  dispatchInputs: "dispatch.inputs",
  dispatchInputAdmin: "dispatch.inputAdmin",
  dispatchReceipts: "dispatch.receipts",
  dispatchWait: "dispatch.wait",
  dispatchSignal: "dispatch.signal",
} as const;
export type DispatchWsMethod = (typeof DISPATCH_WS_METHODS)[keyof typeof DISPATCH_WS_METHODS];

export const DispatchBindInput = Schema.Struct({
  commandId: Schema.optional(CommandId),
  roomId: RoomId,
  bindingId: Schema.optional(DispatchBindingId),
  run: Schema.optional(TrimmedNonEmptyString),
  plan: Schema.optional(PositiveInt),
  expectedVersion: Schema.optional(NonNegativeInt),
  nodes: Schema.Array(DispatchNodePlan).check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  owner: Schema.optional(DispatchReviewer),
});
export type DispatchBindInput = typeof DispatchBindInput.Type;

export const DispatchLaunchInput = Schema.Struct({
  commandId: Schema.optional(CommandId),
  roomId: RoomId,
  bindingId: DispatchBindingId,
  task: DispatchTaskId,
  mode: Schema.Literals(["initial", "retry", "reassign"]),
  previous: Schema.optional(Schema.NullOr(DispatchAttemptId)),
  expectedVersion: NonNegativeInt,
  projectId: ProjectId,
  baseRef: TrimmedNonEmptyString,
  instanceId: Schema.optional(Schema.NullOr(RoomMemberInstanceId)),
  dispatchId: Schema.optional(DispatchAttemptId),
  session: Schema.optional(TrimmedNonEmptyString),
  incarnation: Schema.optional(TrimmedNonEmptyString),
  modelSelection: Schema.optional(ModelSelection),
  runtimeMode: Schema.optional(RuntimeMode),
});
export type DispatchLaunchInput = typeof DispatchLaunchInput.Type;

export const DispatchFollowUpInput = Schema.Struct({
  commandId: Schema.optional(CommandId),
  roomId: RoomId,
  bindingId: DispatchBindingId,
  expectedVersion: NonNegativeInt,
  task: DispatchTaskId,
  dispatchId: DispatchAttemptId,
  epoch: PositiveInt,
  node: DispatchNodePlan,
});
export type DispatchFollowUpInput = typeof DispatchFollowUpInput.Type;

export const DispatchShowInput = Schema.Struct({
  roomId: RoomId,
  bindingId: Schema.optional(DispatchBindingId),
});
export type DispatchShowInput = typeof DispatchShowInput.Type;

export const DispatchShowResult = Schema.Struct({
  bindings: Schema.Array(DispatchSnapshot),
});
export type DispatchShowResult = typeof DispatchShowResult.Type;

export const DispatchCancelInput = Schema.Struct({
  commandId: Schema.optional(CommandId),
  roomId: RoomId,
  bindingId: DispatchBindingId,
  task: DispatchTaskId,
  expectedVersion: Schema.optional(NonNegativeInt),
});
export type DispatchCancelInput = typeof DispatchCancelInput.Type;

export const DispatchAnswerInput = Schema.Struct({
  commandId: Schema.optional(CommandId),
  roomId: RoomId,
  bindingId: DispatchBindingId,
  task: DispatchTaskId,
  dispatchId: DispatchAttemptId,
  epoch: PositiveInt,
  question: DispatchIdString,
  decision: Schema.NullOr(DispatchIdString),
  answer: DispatchIdString,
  expectedVersion: Schema.optional(NonNegativeInt),
});
export type DispatchAnswerInput = typeof DispatchAnswerInput.Type;

export const DispatchAcceptProof = Schema.Struct({
  ref: EvidenceRef,
  result: Schema.Literals(["pass", "fail", "skipped"]),
  digest: Schema.optional(DispatchCommitDigest),
});
export type DispatchAcceptProof = typeof DispatchAcceptProof.Type;

export const DispatchAcceptInput = Schema.Struct({
  commandId: Schema.optional(CommandId),
  roomId: RoomId,
  bindingId: DispatchBindingId,
  task: DispatchTaskId,
  dispatchId: DispatchAttemptId,
  epoch: PositiveInt,
  evidence: Schema.Array(EvidenceRef).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
  expectedDigest: Schema.optional(DispatchCommitDigest),
  proofs: Schema.optional(Schema.Array(DispatchAcceptProof)),
  expectedVersion: Schema.optional(NonNegativeInt),
});
export type DispatchAcceptInput = typeof DispatchAcceptInput.Type;

export const DispatchMergeInput = Schema.Struct({
  commandId: Schema.optional(CommandId),
  roomId: RoomId,
  bindingId: DispatchBindingId,
  task: DispatchTaskId,
  dispatchId: DispatchAttemptId,
  epoch: PositiveInt,
  evidence: EvidenceRef,
  commit: Schema.optional(DispatchCommitDigest),
  expectedVersion: Schema.optional(NonNegativeInt),
});
export type DispatchMergeInput = typeof DispatchMergeInput.Type;

export const DispatchCloseInput = Schema.Struct({
  commandId: Schema.optional(CommandId),
  roomId: RoomId,
  bindingId: DispatchBindingId,
  expectedVersion: Schema.optional(NonNegativeInt),
});
export type DispatchCloseInput = typeof DispatchCloseInput.Type;

export const DispatchStopInput = Schema.Struct({
  commandId: Schema.optional(CommandId),
  roomId: RoomId,
  bindingId: DispatchBindingId,
  route: DispatchRoute,
  scope: Schema.Literals(["round", "member"]),
  expectedVersion: Schema.optional(NonNegativeInt),
});
export type DispatchStopInput = typeof DispatchStopInput.Type;

export const DispatchWaitInput = Schema.Struct({
  commandId: Schema.optional(CommandId),
  roomId: RoomId,
  bindingId: DispatchBindingId,
  ...AttemptRefFields,
  ...DispatchWaitFields,
  deadline: PositiveInt,
  expectedVersion: Schema.optional(NonNegativeInt),
});
export type DispatchWaitInput = typeof DispatchWaitInput.Type;

export const DispatchSignalInput = Schema.Struct({
  commandId: Schema.optional(CommandId),
  roomId: RoomId,
  bindingId: DispatchBindingId,
  ...AttemptRefFields,
  ...DispatchWaitFields,
  expectedVersion: Schema.optional(NonNegativeInt),
});
export type DispatchSignalInput = typeof DispatchSignalInput.Type;

export const DispatchInputsInput = Schema.Struct({
  roomId: RoomId,
  bindingId: DispatchBindingId,
  task: Schema.optional(DispatchTaskId),
});
export type DispatchInputsInput = typeof DispatchInputsInput.Type;

export const DispatchInputsResult = Schema.Struct({
  inputs: Schema.Array(DispatchInputSummary),
});
export type DispatchInputsResult = typeof DispatchInputsResult.Type;

export const DispatchInputAdminOperation = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("list") }),
  Schema.Struct({
    kind: Schema.Literal("grant"),
    task: DispatchTaskId,
    reader: TrimmedNonEmptyString,
    required: Schema.Boolean,
    content: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(DISPATCH_INPUT_BUDGET)),
  }),
  Schema.Struct({
    kind: Schema.Literal("revoke"),
    grant: DispatchGrantId,
  }),
]);
export type DispatchInputAdminOperation = typeof DispatchInputAdminOperation.Type;

export const DispatchInputAdminInput = Schema.Struct({
  commandId: Schema.optional(CommandId),
  roomId: RoomId,
  bindingId: DispatchBindingId,
  expectedVersion: Schema.optional(NonNegativeInt),
  operation: DispatchInputAdminOperation,
});
export type DispatchInputAdminInput = typeof DispatchInputAdminInput.Type;

export const DispatchReceiptsInput = Schema.Struct({
  roomId: RoomId,
  threadId: Schema.optional(ThreadId),
  instanceId: Schema.optional(RoomMemberInstanceId),
  routeGeneration: Schema.optional(NonNegativeInt),
});
export type DispatchReceiptsInput = typeof DispatchReceiptsInput.Type;

export const DispatchReceiptsResult = Schema.Struct({
  receipts: Schema.Array(DispatchReceiptView),
});
export type DispatchReceiptsResult = typeof DispatchReceiptsResult.Type;

export const DISPATCH_TOOL_NAMES = [
  DISPATCH_INPUT_TOOL,
  "dispatch_report",
  "dispatch_ask",
  "dispatch_progress",
  "dispatch_wait",
] as const;
export type DispatchToolName = (typeof DISPATCH_TOOL_NAMES)[number];
