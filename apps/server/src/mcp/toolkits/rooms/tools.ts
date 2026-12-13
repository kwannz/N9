// 职责：声明房间成员线程专用的两个类型化工具 t4_room_ask（提问并等待回答唤醒）与 t4_room_tell（移交给另一个 bot）。
// 边界：只对房间成员线程可见；不解析任何模型输出里的 @，目标成员由参数显式给出。
// 不变量：两个工具都要求调用线程是房间成员；tell 的参数是结构化移交单，证据必须可被其他成员看到。
import {
  OrchestratorMcpFailure,
  RoomAskInput,
  RoomTellInput,
  RoomToolResult,
} from "@t4tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as RoomService from "../../../rooms/RoomService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

const shared = {
  success: RoomToolResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    RoomService.RoomService,
    ThreadManagementService.ThreadManagementService,
  ],
};

const RoomAskTool = Tool.make("t4_room_ask", {
  ...shared,
  description:
    "Ask another bot in this room a question. Its answer arrives as a new message that wakes you. Name the room and the target bot explicitly; write no @mentions in your reply.",
  parameters: RoomAskInput,
})
  .annotate(Tool.Title, "Ask a bot in the room")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessRoomMember);

const RoomTellTool = Tool.make("t4_room_tell", {
  ...shared,
  description:
    "Hand work to another bot in this room with a structured handoff (done, evidence, open questions, next step and an optional pin for the room board) and without waiting for a reply. Evidence is a file with a full commit, a room message, a PR or a URL; uncommitted changes do not count. Name the room and the target bot explicitly.",
  parameters: RoomTellInput,
})
  .annotate(Tool.Title, "Hand off to a bot in the room")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessRoomMember);

export const RoomToolkit = Toolkit.make(RoomAskTool, RoomTellTool);
