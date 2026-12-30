// 职责：声明房间成员线程专用的类型化工具：n9_room_ask（提问并等待回答唤醒）、n9_room_tell（移交给另一个 bot）、
// n9_room_post（只写时间线的状态消息，不唤醒任何人）、n9_room_members（只读成员与未完成工作列表）。
// 边界：只对房间成员线程可见；不解析任何模型输出里的 @，目标成员由参数显式给出。
// 不变量：工具都要求调用线程是房间成员；tell 的参数是结构化移交单，证据必须可被其他成员看到。
import {
  IsoDateTime,
  MessageId,
  OrchestratorMcpFailure,
  ProjectId,
  RoomAskInput,
  RoomId,
  RoomMemberHealth,
  RoomTellInput,
  RoomToolResult,
  TrimmedNonEmptyString,
} from "@n9tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as RoomService from "../../../rooms/RoomService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  RoomService.RoomService,
  ThreadManagementService.ThreadManagementService,
];

const shared = {
  success: RoomToolResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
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

export const RoomToolkit = Toolkit.make(RoomAskTool, RoomTellTool, RoomPostTool, RoomMembersTool);
