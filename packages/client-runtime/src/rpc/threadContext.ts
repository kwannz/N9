// 职责：线程上下文按需读与 compact/clear 控制的客户端 RPC 封装。
// 边界：只绑定 contracts 中的 orchestration getThreadContext / controlThreadContext 契约，不读取热 shell 快照。
// 不变量：写操作统一通过 createEnvironmentRpcCommand，按环境与线程串行；读走受保护请求。
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ControlThreadContextInput,
  type OrchestrationV2GetThreadContextInput,
  type OrchestrationV2ThreadContext,
} from "@t4tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createAtomCommandScheduler, createEnvironmentRpcCommand } from "../state/runtime.ts";
import { requestGuarded } from "./client.ts";

export const requestThreadContext = (input: OrchestrationV2GetThreadContextInput) =>
  requestGuarded(ORCHESTRATION_V2_WS_METHODS.getThreadContext, input);

export function createThreadContextEnvironmentCommands<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const scheduler = createAtomCommandScheduler();
  const control = createEnvironmentRpcCommand<
    R,
    E,
    typeof ORCHESTRATION_V2_WS_METHODS.controlThreadContext,
    OrchestrationV2ControlThreadContextInput
  >(runtime, {
    label: "environment-data:thread-context:control",
    tag: ORCHESTRATION_V2_WS_METHODS.controlThreadContext,
    scheduler,
    concurrency: {
      mode: "serial",
      key: ({ environmentId, input }) => `${environmentId}:${input.threadId}`,
    },
    onSettled: () => Effect.void,
  });
  return { control };
}

export type ThreadContextQueryResult = OrchestrationV2ThreadContext;
