// 职责：动态 workflow 运行的审批读模型与 approve/deny 命令；运行详情按 runId 分键。
// 边界：只走 dynamicWorkflow.* RPC；运行状态仍以线程投影为准，这里只补齐审批卡需要的脚本元数据。
// 不变量：审批查询不缓存（审批窗口很短）；批准与拒绝都受服务端 operate 权限门控。
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@n9tools/client-runtime/state/runtime";
import { DYNAMIC_WORKFLOW_WS_METHODS } from "@n9tools/contracts";

import { connectionAtomRuntime } from "~/connection/runtime";

export const dynamicWorkflowRunQueries = createEnvironmentRpcQueryAtomFamily(
  connectionAtomRuntime,
  {
    label: "environment-data:dynamic-workflow:get",
    tag: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowGet,
    staleTimeMs: 0,
    idleTtlMs: 15_000,
  },
);

export const approveDynamicWorkflow = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:dynamic-workflow:approve",
  tag: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowApprove,
});

export const denyDynamicWorkflow = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:dynamic-workflow:deny",
  tag: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowDeny,
});
