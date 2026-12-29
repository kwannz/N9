// 职责：把 8 个 Context Hub 工具调用映射到服务方法，并实时解析服务端绑定的 room principal。
// 边界：不接受参数伪造的 roomId/instanceId；tombstoned 与 allowMcp=false 在每次调用时拒绝。
import { OrchestratorMcpFailure } from "@n9tools/contracts";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ContextHubError } from "../../../contextHub/ContextHubService.ts";
import type { ContextHubPrincipal } from "../../../contextHub/skillIndex.ts";
import * as ContextHubModule from "../../../contextHub/ContextHubService.ts";
import { resolveLiveRoomPrincipal, tombstonedRoomMessage } from "../../roomAccessGate.ts";
import { ContextHubToolkit } from "./tools.ts";

const resolveCaller = Effect.fn("contextHub.resolveCaller")(function* (operation: string) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  yield* McpInvocationContext.requireThreadScope(scope, operation);
  const principal = yield* resolveLiveRoomPrincipal(scope);
  if (principal.kind === "unmanaged") {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Context Hub tools are only available to active room members.",
    });
  }
  if (principal.kind === "tombstoned") {
    return yield* new ContextHubError({
      code: "room_member_revoked",
      message: tombstonedRoomMessage(principal),
    });
  }
  if (!principal.roomAccess.allowMcp) {
    return yield* new ContextHubError({
      code: "room_mcp_disabled",
      message: "This room member is not allowed to use N9 MCP tools.",
    });
  }
  return {
    roomId: principal.roomAccess.roomId,
    instanceId: principal.roomAccess.instanceId,
  } satisfies ContextHubPrincipal;
});

const withContextHub = Effect.fn("contextHub.withContextHub")(function* <A>(
  operation: string,
  run: (
    principal: ContextHubPrincipal,
    service: ContextHubModule.ContextHubService["Service"],
  ) => Effect.Effect<A, ContextHubError>,
) {
  const principal = yield* resolveCaller(operation);
  const service = yield* ContextHubModule.ContextHubService;
  return yield* run(principal, service);
});

const handlers = {
  ctx_put: McpToolAccess.actsAsCaller((input) =>
    withContextHub("ctx_put", (principal, service) => service.ctxPut(principal, input)),
  ),
  ctx_get: McpToolAccess.readsAsCaller((input) =>
    withContextHub("ctx_get", (principal, service) => service.ctxGet(principal, input)),
  ),
  ctx_index: McpToolAccess.readsAsCaller((input) =>
    withContextHub("ctx_index", (principal, service) => service.ctxIndex(principal, input)),
  ),
  ctx_search: McpToolAccess.readsAsCaller((input) =>
    withContextHub("ctx_search", (principal, service) => service.ctxSearch(principal, input)),
  ),
  ctx_ssot_get: McpToolAccess.readsAsCaller((input) =>
    withContextHub("ctx_ssot_get", (principal, service) => service.ctxSsotGet(principal, input)),
  ),
  ctx_ssot_patch: McpToolAccess.actsAsCaller((input) =>
    withContextHub("ctx_ssot_patch", (principal, service) =>
      service.ctxSsotPatch(principal, input),
    ),
  ),
  skill_search: McpToolAccess.readsAsCaller((input) =>
    withContextHub("skill_search", (principal, service) => service.skillSearch(principal, input)),
  ),
  skill_get: McpToolAccess.readsAsCaller((input) =>
    withContextHub("skill_get", (principal, service) => service.skillGet(principal, input)),
  ),
} satisfies McpToolAccess.Handlers<typeof ContextHubToolkit.tools>;

export const layer = McpToolAccess.toLayer(ContextHubToolkit, handlers);
