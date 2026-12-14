// 职责：Nitro 端 workflow RPC 面的绑定入口：注入本端运行时、空态标签与 React 读取 hook。
// 边界：RPC 命令与查询逻辑单源在 client-runtime/react/dynamicWorkflows.ts；保存入口在网页端。
// 不变量：环境未知或未启用时返回空列表；导出对象与 hook 保持既有签名与行为。
import { useAtomValue } from "@effect/atom-react";
import { createDynamicWorkflowState } from "@t4tools/client-runtime/react/dynamic-workflows";

import { connectionAtomRuntime } from "../connection/runtime.ts";

export const { dynamicWorkflowEnvironment, useSavedWorkflowCommands } = createDynamicWorkflowState({
  runtime: connectionAtomRuntime,
  emptySavedLabel: "nitro:saved-workflows:empty",
  useAtomValue,
});
