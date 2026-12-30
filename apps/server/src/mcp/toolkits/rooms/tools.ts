// 职责：声明房间成员线程的旧工具（ask/tell/post/members）与全模式可用的任务账本/决策卡 v2 工具。
// 边界：只对房间成员线程可见；v2 工具绑定会话 (roomId, memberInstanceId)，不接受伪造归属。
// 不变量：调用线程必须是房间成员；v2 任务/决策工具在 router 与 group_engine 全模式下均可用。
import {
  IsoDateTime,
  MessageId,
  OrchestratorMcpFailure,
  ProjectId,
  RoomAskInput,
  RoomDecisionListResult,
  RoomDecisionMutationResult,
  RoomDecisionStatus,
  RoomId,
  RoomMemberHealth,
  RoomMemberId,
  RoomTaskDeliverableRef,
  RoomTaskId,
  RoomTaskLedgerError,
  RoomTaskListResult,
  RoomTaskMutationResult,
  RoomTaskStatus,
  RoomTellInput,
  RoomToolResult,
  TrimmedNonEmptyString,
} from "@n9tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as RoomService from "../../../rooms/RoomService.ts";
import * as RoomTaskLedgerService from "../../../rooms/kernel/RoomTaskLedgerService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  RoomService.RoomService,
  ThreadManagementService.ThreadManagementService,
];

const ledgerDependencies = [
  McpInvocationContext.McpInvocationContext,
  RoomTaskLedgerService.RoomTaskLedgerService,
  ThreadManagementService.ThreadManagementService,
];

const LedgerToolFailure = Schema.Union([RoomTaskLedgerError, OrchestratorMcpFailure]);

const shared = {
  success: RoomToolResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
};

const ledgerShared = {
  failure: LedgerToolFailure,
  failureMode: "return" as const,
  dependencies: ledgerDependencies,
};

const RoomAskTool = Tool.make("n9_room_ask", {
  ...shared,
  description:
    "Ask another bot in this room a question you need answered. Its answer arrives as a new message that wakes you. For an FYI that needs no answer use n9_room_post; to pass ownership of work use n9_room_tell. Name the room and the target bot explicitly; write no @mentions in your reply.",
  parameters: RoomAskInput,
})
  .annotate(Tool.Title, "Ask a bot in the room")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessRoomMember);

const RoomTellTool = Tool.make("n9_room_tell", {
  ...shared,
  description:
    "Hand work to another bot in this room so it owns the next step: a structured handoff (done, evidence, open questions, next step and an optional pin for the room board), without waiting for a reply. It wakes the target. Evidence may reference a committed file, an uncommitted workspace_file inside the bound project, a room message, a PR, a URL, or be an empty array for research/planning handoffs. For a progress note that hands nothing over use n9_room_post. Name the room and the target bot explicitly.",
  parameters: RoomTellInput,
})
  .annotate(Tool.Title, "Hand off to a bot in the room")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessRoomMember);

const RoomPostInput = Schema.Struct({
  /** Room name or id. */
  room: TrimmedNonEmptyString,
  text: TrimmedNonEmptyString,
});

const RoomPostResult = Schema.Struct({
  roomId: RoomId,
  messageId: MessageId,
});

const RoomPostTool = Tool.make("n9_room_post", {
  success: RoomPostResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
  description:
    "Post a short status update to this room's timeline for people and bots to read: progress, a finding, a blocker you are still working on. It wakes nobody, expects no reply, and hands nothing over. Use n9_room_ask when you need an answer and n9_room_tell to pass work to another bot. Name the room explicitly.",
  parameters: RoomPostInput,
})
  .annotate(Tool.Title, "Post a status to the room")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessRoomMember);

const RoomMembersInput = Schema.Struct({
  /** Room name or id. */
  room: TrimmedNonEmptyString,
});

const RoomMembersResult = Schema.Struct({
  roomId: RoomId,
  roomName: TrimmedNonEmptyString,
  paused: Schema.Boolean,
  archived: Schema.Boolean,
  members: Schema.Array(
    Schema.Struct({
      name: TrimmedNonEmptyString,
      role: Schema.Literals(["host", "bot"]),
      you: Schema.Boolean,
      /** Folder (project id) of the member's current thread, or null in zero-folder rooms. */
      folder: Schema.NullOr(ProjectId),
      /** idle, working, stalled (no provider activity for a while) or crashed (latest run failed). */
      health: Schema.optional(RoomMemberHealth),
      lastActivityAt: Schema.optional(IsoDateTime),
      /** Answers the member owes or awaits, and handoffs it received but has not answered. */
      work: Schema.Array(
        Schema.Struct({
          kind: Schema.Literals(["owe_answer", "await_answer", "received_handoff"]),
          with: TrimmedNonEmptyString,
          summary: Schema.String,
          since: IsoDateTime,
        }),
      ),
    }),
  ),
});

const RoomMembersTool = Tool.make("n9_room_members", {
  success: RoomMembersResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
  description:
    "List this room's members: name, whether each is the host or a bot, which folder it works in, whether it is idle, working, stalled or crashed, and the answers it owes or awaits and handoffs it has not answered. Read-only; wakes nobody. Use it before n9_room_ask or n9_room_tell when unsure who to address or who is already busy.",
  parameters: RoomMembersInput,
})
  .annotate(Tool.Title, "List room members")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessRoomMember);

const RoomTaskListTool = Tool.make("n9_room_task_list", {
  ...ledgerShared,
  description:
    "List tasks in the current room's task ledger, optionally filtered by statuses or ownerMemberId. Available in all room orchestration modes (router and group_engine).",
  parameters: Schema.Struct({
    /** Optional sanity check; must match your current roomId when provided. */
    roomId: Schema.optional(RoomId),
    statuses: Schema.optional(Schema.Array(RoomTaskStatus)),
    ownerMemberId: Schema.optional(RoomMemberId),
    includeEvents: Schema.optional(Schema.Boolean),
    eventsLimit: Schema.optional(Schema.Number),
  }),
  success: RoomTaskListResult,
})
  .annotate(Tool.Title, "List room tasks")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessRoomMember);

const RoomTaskCreateTool = Tool.make("n9_room_task_create", {
  ...ledgerShared,
  description:
    "Create a task in the current room's event-sourced task ledger. Specify title and doneMeans; optionally set ownerMemberId, status, description, blockerReason, deliverableSummary, deliverableRefs, and idempotencyKey. Available in all room modes.",
  parameters: Schema.Struct({
    roomId: Schema.optional(RoomId),
    title: Schema.String,
    doneMeans: Schema.String,
    description: Schema.optional(Schema.NullOr(Schema.String)),
    ownerMemberId: Schema.optional(Schema.NullOr(RoomMemberId)),
    status: Schema.optional(RoomTaskStatus),
    blockerReason: Schema.optional(Schema.NullOr(Schema.String)),
    deliverableSummary: Schema.optional(Schema.NullOr(Schema.String)),
    deliverableRefs: Schema.optional(Schema.Array(RoomTaskDeliverableRef)),
    idempotencyKey: Schema.optional(TrimmedNonEmptyString),
  }),
  success: RoomTaskMutationResult,
})
  .annotate(Tool.Title, "Create room task")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessRoomMember);

const RoomTaskUpdateTool = Tool.make("n9_room_task_update", {
  ...ledgerShared,
  description:
    "Update a task in the current room using optimistic concurrency (expectedVersion). On VERSION_CONFLICT, follow howToFix to re-read and retry. Available in all room modes.",
  parameters: Schema.Struct({
    roomId: Schema.optional(RoomId),
    taskId: RoomTaskId,
    expectedVersion: Schema.Number,
    title: Schema.optional(Schema.String),
    doneMeans: Schema.optional(Schema.String),
    description: Schema.optional(Schema.NullOr(Schema.String)),
    ownerMemberId: Schema.optional(Schema.NullOr(RoomMemberId)),
    status: Schema.optional(RoomTaskStatus),
    blockerReason: Schema.optional(Schema.NullOr(Schema.String)),
    deliverableSummary: Schema.optional(Schema.NullOr(Schema.String)),
    deliverableRefs: Schema.optional(Schema.Array(RoomTaskDeliverableRef)),
    releaseLease: Schema.optional(Schema.Boolean),
    idempotencyKey: Schema.optional(TrimmedNonEmptyString),
  }),
  success: RoomTaskMutationResult,
})
  .annotate(Tool.Title, "Update room task")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessRoomMember);

const RoomTaskClaimTool = Tool.make("n9_room_task_claim", {
  ...ledgerShared,
  description:
    "Claim or renew a timed lease on a task in the current room for yourself using expectedVersion. Reclaims expired leases; refuses active leases held by another member. Available in all room modes.",
  parameters: Schema.Struct({
    roomId: Schema.optional(RoomId),
    taskId: RoomTaskId,
    expectedVersion: Schema.Number,
    leaseSeconds: Schema.optional(Schema.Number),
    takeOwnership: Schema.optional(Schema.Boolean),
    idempotencyKey: Schema.optional(TrimmedNonEmptyString),
  }),
  success: RoomTaskMutationResult,
})
  .annotate(Tool.Title, "Claim room task lease")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessRoomMember);

const RoomDecisionAskTool = Tool.make("n9_room_decision_ask", {
  ...ledgerShared,
  description:
    "Create an open Needs-you decision card for the room owner. If taskId is provided, atomically moves that task to waiting_owner. Provide concise options and optional 0-based recommendedIndex. Available in all room modes.",
  parameters: Schema.Struct({
    roomId: Schema.optional(RoomId),
    taskId: Schema.optional(Schema.NullOr(RoomTaskId)),
    question: Schema.String,
    options: Schema.optional(Schema.Array(Schema.String)),
    recommendedIndex: Schema.optional(Schema.NullOr(Schema.Number)),
    idempotencyKey: Schema.optional(TrimmedNonEmptyString),
  }),
  success: RoomDecisionMutationResult,
})
  .annotate(Tool.Title, "Ask owner for a decision")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessRoomMember);

const RoomDecisionListTool = Tool.make("n9_room_decision_list", {
  ...ledgerShared,
  description:
    "List Needs-you decision cards in the current room, optionally filtered by statuses or taskId. Available in all room modes.",
  parameters: Schema.Struct({
    roomId: Schema.optional(RoomId),
    statuses: Schema.optional(Schema.Array(RoomDecisionStatus)),
    taskId: Schema.optional(RoomTaskId),
  }),
  success: RoomDecisionListResult,
})
  .annotate(Tool.Title, "List room decisions")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessRoomMember);

export const RoomToolkit = Toolkit.make(
  RoomAskTool,
  RoomTellTool,
  RoomPostTool,
  RoomMembersTool,
  RoomTaskListTool,
  RoomTaskCreateTool,
  RoomTaskUpdateTool,
  RoomTaskClaimTool,
  RoomDecisionAskTool,
  RoomDecisionListTool,
);
