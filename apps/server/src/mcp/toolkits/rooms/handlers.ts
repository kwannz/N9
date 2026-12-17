// 职责：把 n9_room_ask / n9_room_tell / n9_room_post 转成 RoomService 请求，n9_room_members 只读组装成员视图，并把房间错误翻译成 MCP 失败。
// 边界：只处理类型化工具参数；调用线程必须是活跃线程且是房间成员，服务端再做一次成员校验。
// 不变量：工具从不读取模型输出文本，也不解析 @；目标成员只来自参数。
import { OrchestratorMcpFailure, type RoomError } from "@n9tools/contracts";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as RoomService from "../../../rooms/RoomService.ts";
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
} satisfies McpToolAccess.Handlers<typeof RoomToolkit.tools>;

export const layer = McpToolAccess.toLayer(RoomToolkit, handlers);
