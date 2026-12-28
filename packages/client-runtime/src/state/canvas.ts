// 职责：画布与 Agent 之间的两个 RPC：接收 Agent 请求的订阅，与回执或“正在使用”的上报。
// 边界：只创建 atom；画板内容与执行在 web 端。
// 不变量：没有线程引用时不订阅；无人使用时立即释放，服务端才会把画布视为已关闭。
import { WS_METHODS, type ScopedThreadRef } from "@n9tools/contracts";
import { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

const idleRequests = Atom.make(null);

export function createCanvasEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  // The server sends a window its next request only after this one is answered, so the atom
  // keeping just the last value loses none.
  const requests = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:canvas:agent-requests",
    tag: WS_METHODS.canvasSubscribeAgentRequests,
    idleTtlMs: 0,
  });
  return {
    agentRequests: (ref: ScopedThreadRef | null) =>
      ref === null
        ? idleRequests
        : requests({ environmentId: ref.environmentId, input: { threadId: ref.threadId } }),
    report: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:canvas:report",
      tag: WS_METHODS.canvasReport,
    }),
  };
}
