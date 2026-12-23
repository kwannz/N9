import { OrchestratorMcpFailure } from "@n9tools/contracts";
import { isRealPathWithinRoot } from "../../../rooms/access/ThreadAccessPolicyPort.ts";
import { resolveLiveRoomPrincipal, tombstonedRoomMessage } from "../../roomAccessGate.ts";
import * as Option from "effect/Option";
import * as Project from "../../../project/ProjectService.ts";
import { readThread, unavailable } from "../../threadAccess.ts";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as WorktreeMcpService from "../../WorktreeMcpService.ts";
import { WorktreeToolkit } from "./tools.ts";

const handlers = {
  n9_worktree_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const context = yield* McpInvocationContext.McpInvocationContext;
      if (!context.capabilities.has("worktree"))
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "This credential cannot inspect worktrees.",
        });
      const { threadId, ...refs } = input;
      const {
        projection: { thread },
      } = yield* readThread(threadId);
      const projects = yield* Project.ProjectService;
      const project = yield* projects.getById(thread.projectId).pipe(Effect.mapError(unavailable));
      if (Option.isNone(project))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The project was not found.",
        });
      const roomPrincipal = yield* resolveLiveRoomPrincipal(context);
      if (roomPrincipal.kind === "tombstoned") {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: tombstonedRoomMessage(roomPrincipal),
        });
      }
      if (roomPrincipal.kind === "active_room_member") {
        const access = roomPrincipal.roomAccess;
        if (!access.allowedFolders.some((entry) => entry.projectId === thread.projectId)) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "This room member is not authorized for the target thread's folder.",
          });
        }
        if (
          thread.worktreePath !== null &&
          !isRealPathWithinRoot(thread.worktreePath, project.value.workspaceRoot) &&
          !(
            access.scratchDir !== undefined &&
            isRealPathWithinRoot(thread.worktreePath, access.scratchDir)
          )
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "The thread's worktree is outside the allowed room folder.",
          });
        }
      }
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      return yield* service
        .listRefs({
          ...refs,
          worktreePath: thread.worktreePath,
          workspaceRoot: project.value.workspaceRoot,
        })
        .pipe(Effect.mapError(unavailable));
    }),
  ),
  n9_worktree_handoff: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const roomPrincipal = yield* resolveLiveRoomPrincipal(scope);
      if (roomPrincipal.kind !== "unmanaged") {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Room members cannot use worktree tools.",
        });
      }
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      return yield* service.handoff(scope, input);
    }),
  ),
  n9_worktree_status: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      return yield* service.status(scope);
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof WorktreeToolkit.tools>;

export const layer = McpToolAccess.toLayer(WorktreeToolkit, handlers);
