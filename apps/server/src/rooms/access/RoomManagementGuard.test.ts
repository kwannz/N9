import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSessionId,
  BOT_TEMPLATE_WS_METHODS,
  ThreadId,
  mcpClientScopes,
} from "@n9tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  CurrentCaller,
  authorizeBotTemplateAction,
  authorizeRoomAction,
} from "./RoomManagementGuard.ts";

describe("RoomManagementGuard", () => {
  it.effect("fails closed when CurrentCaller is absent", () =>
    Effect.gen(function* () {
      const error = yield* authorizeRoomAction(BOT_TEMPLATE_WS_METHODS.botTemplatesCreate).pipe(
        Effect.flip,
      );
      expect(error.reason).toBe("missing_caller");

      const templateError = yield* authorizeBotTemplateAction(
        BOT_TEMPLATE_WS_METHODS.botTemplatesList,
      ).pipe(Effect.flip);
      expect(templateError.code).toBe("forbidden");
    }),
  );

  it.effect("rejects bot_mcp callers on every botTemplates.* action", () =>
    Effect.gen(function* () {
      for (const action of Object.values(BOT_TEMPLATE_WS_METHODS)) {
        const error = yield* authorizeRoomAction(action).pipe(
          Effect.provideService(CurrentCaller, {
            kind: "bot_mcp",
            threadId: ThreadId.make("thread-bot-1"),
          }),
          Effect.flip,
        );
        expect(error.reason).toBe("bot_caller_forbidden");
      }
    }),
  );

  it.effect("rejects ws_session callers missing providers:manage or filesystem scopes", () =>
    Effect.gen(function* () {
      const sessionId = AuthSessionId.make("sess-1");

      const fullAccessMcpError = yield* authorizeRoomAction(
        BOT_TEMPLATE_WS_METHODS.botTemplatesCreate,
      ).pipe(
        Effect.provideService(CurrentCaller, {
          kind: "ws_session",
          sessionId,
          scopes: [...mcpClientScopes("full-access"), AuthOrchestrationOperateScope],
        }),
        Effect.flip,
      );
      expect(fullAccessMcpError.reason).toBe("missing_scope");
      expect(fullAccessMcpError.missingScope).toBe(AuthProvidersManageScope);

      const missingFsRead = yield* authorizeRoomAction(
        BOT_TEMPLATE_WS_METHODS.botTemplatesImportDirectory,
      ).pipe(
        Effect.provideService(CurrentCaller, {
          kind: "ws_session",
          sessionId,
          scopes: [AuthProvidersManageScope],
        }),
        Effect.flip,
      );
      expect(missingFsRead.reason).toBe("missing_scope");
      expect(missingFsRead.missingScope).toBe(AuthFilesystemReadScope);

      const missingFsWrite = yield* authorizeRoomAction(
        BOT_TEMPLATE_WS_METHODS.botTemplatesExportDirectory,
      ).pipe(
        Effect.provideService(CurrentCaller, {
          kind: "ws_session",
          sessionId,
          scopes: [AuthProvidersManageScope, AuthFilesystemReadScope],
        }),
        Effect.flip,
      );
      expect(missingFsWrite.reason).toBe("missing_scope");
      expect(missingFsWrite.missingScope).toBe(AuthFilesystemWriteScope);

      const allowed = yield* authorizeRoomAction(
        BOT_TEMPLATE_WS_METHODS.botTemplatesExportDirectory,
      ).pipe(
        Effect.provideService(CurrentCaller, {
          kind: "ws_session",
          sessionId,
          scopes: [AuthOrchestrationReadScope, AuthProvidersManageScope, AuthFilesystemWriteScope],
        }),
      );
      expect(allowed.kind).toBe("ws_session");
    }),
  );
});
