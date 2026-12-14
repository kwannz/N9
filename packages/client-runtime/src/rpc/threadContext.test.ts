// 职责：验证线程上下文 RPC 封装存在并绑定正确的读/写授权作用域。
// 边界：只检查契约与导出符号，不建立真实 WebSocket 连接。
// 不变量：读需要 orchestration:read，写控制需要 orchestration:operate。
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  clientRpcRequiredScopes,
  ORCHESTRATION_V2_WS_METHODS,
} from "@t4tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import * as ThreadContextRpc from "./threadContext.ts";

describe("thread context rpc wrapper", () => {
  it("binds the dedicated read and write methods with their declared scopes", () => {
    expect(typeof ThreadContextRpc.requestThreadContext).toBe("function");
    expect(typeof ThreadContextRpc.createThreadContextEnvironmentCommands).toBe("function");
    expect(clientRpcRequiredScopes(ORCHESTRATION_V2_WS_METHODS.getThreadContext, {})).toEqual([
      AuthOrchestrationReadScope,
    ]);
    expect(clientRpcRequiredScopes(ORCHESTRATION_V2_WS_METHODS.controlThreadContext, {})).toEqual([
      AuthOrchestrationOperateScope,
    ]);
  });
});
