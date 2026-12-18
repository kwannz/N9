// 职责：提供 Room / BotTemplate 管理边界的 CurrentCaller 上下文与 fail-closed 权限守卫。
// 边界：只依据 contracts 中的 ROOM_ACTIONS 与调用方身份判定放行或拒绝，不触碰数据库或业务状态。
// 不变量：CurrentCaller 默认为 undefined（缺失即拒绝）；allowBotCaller=false 时一律拒绝 bot_mcp 调用方；ws_session 必须持有全部 requiredScopes。
import {
  BotTemplateError,
  ROOM_ACTIONS,
  type AuthEnvironmentScope,
  type AuthSessionId,
  type RoomActionName,
  type ThreadId,
} from "@n9tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export type CallerContext =
  | {
      readonly kind: "ws_session";
      readonly sessionId: AuthSessionId;
      readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
    }
  | {
      readonly kind: "bot_mcp";
      readonly threadId: ThreadId;
    };

export const CurrentCaller = Context.Reference<CallerContext | undefined>(
  "n9/rooms/CurrentCaller",
  { defaultValue: () => undefined },
);

export class RoomManagementAuthorizationError extends Schema.TaggedError<RoomManagementAuthorizationError>()(
  "RoomManagementAuthorizationError",
  {
    action: Schema.String,
    reason: Schema.Literals(["missing_caller", "bot_caller_forbidden", "missing_scope"]),
    missingScope: Schema.optional(Schema.String),
    message: Schema.String,
  },
) {}

export const authorizeRoomAction = Effect.fn("RoomManagementGuard.authorizeRoomAction")(function* (
  action: RoomActionName,
) {
  const caller = yield* CurrentCaller;
  if (caller === undefined) {
    return yield* new RoomManagementAuthorizationError({
      action,
      reason: "missing_caller",
      message: `Missing authenticated caller context for ${action}.`,
    });
  }

  const policy = ROOM_ACTIONS[action];
  switch (caller.kind) {
    case "bot_mcp": {
      if (!policy.allowBotCaller) {
        return yield* new RoomManagementAuthorizationError({
          action,
          reason: "bot_caller_forbidden",
          message: `Bot MCP callers are not permitted to invoke ${action}.`,
        });
      }
      return caller;
    }
    case "ws_session": {
      const missingScope = policy.requiredScopes.find((scope) => !caller.scopes.includes(scope));
      if (missingScope !== undefined) {
        return yield* new RoomManagementAuthorizationError({
          action,
          reason: "missing_scope",
          missingScope,
          message: `Caller is missing required scope '${missingScope}' for ${action}.`,
        });
      }
      return caller;
    }
    default: {
      const _exhaustive: never = caller;
      return _exhaustive;
    }
  }
});

export const authorizeBotTemplateAction = (
  action: RoomActionName,
): Effect.Effect<CallerContext, BotTemplateError> =>
  authorizeRoomAction(action).pipe(
    Effect.mapError(
      (error) =>
        new BotTemplateError({
          code: "forbidden",
          message: error.message,
        }),
    ),
  );
