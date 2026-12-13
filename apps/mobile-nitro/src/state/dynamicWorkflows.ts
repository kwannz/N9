/**
 * 职责：Nitro 端 workflow 的 RPC 面：保存命令列表，以及审批卡的读取/批准/拒绝与运行停止。
 * 边界：只读 `dynamicWorkflow.*` RPC；保存入口在网页端，Nitro 不写脚本。
 * 不变量：环境未知或未启用时返回空列表；写命令一律经 permissionAtom 与命令守卫授权。
 */
import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t4tools/client-runtime/state/runtime";
import {
  DYNAMIC_WORKFLOW_WS_METHODS,
  type DynamicWorkflowSavedWorkflow,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t4tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime.ts";

const savedWorkflowsVersion = Atom.make(0).pipe(Atom.keepAlive);

const savedWorkflowListQueries = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:dynamic-workflow:saved-list",
  tag: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowSavedList,
  staleTimeMs: 0,
  idleTtlMs: 30_000,
  refreshTrigger: () => savedWorkflowsVersion,
});

interface SavedListResult {
  readonly workflows: ReadonlyArray<DynamicWorkflowSavedWorkflow>;
}

// 审批卡只在协调者等待许可时挂载，所以一份详情读得勤；10s 空闲就丢掉，免得留住整份日志。
const dynamicWorkflowRunQueries = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:dynamic-workflow:get",
  tag: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowGet,
  staleTimeMs: 0,
  idleTtlMs: 10_000,
});

export const dynamicWorkflowEnvironment = {
  get: dynamicWorkflowRunQueries,
  approve: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:dynamic-workflow:approve",
    tag: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowApprove,
  }),
  deny: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:dynamic-workflow:deny",
    tag: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowDeny,
  }),
  stop: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:dynamic-workflow:stop",
    tag: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowStop,
  }),
};

const EMPTY_SAVED_WORKFLOWS = Atom.make(AsyncResult.initial<SavedListResult, unknown>(false)).pipe(
  Atom.withLabel("nitro:saved-workflows:empty"),
);

/** 菜单打开时才查询，避免每次挂载都发一个 RPC。 */
function savedWorkflowCommandsAtom(target: {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly workingDirectory: string | null;
  readonly threadId?: ThreadId | null;
  readonly enabled: boolean;
}): Atom.Atom<AsyncResult.AsyncResult<SavedListResult, unknown>> {
  if (!target.enabled || target.environmentId === null) return EMPTY_SAVED_WORKFLOWS;
  return savedWorkflowListQueries({
    environmentId: target.environmentId,
    input: {
      ...(target.projectId === null ? {} : { projectId: target.projectId }),
      ...(target.workingDirectory === null ? {} : { workingDirectory: target.workingDirectory }),
      ...(target.threadId === null || target.threadId === undefined
        ? {}
        : { threadId: target.threadId }),
    },
  });
}

export function useSavedWorkflowCommands(target: {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly workingDirectory: string | null;
  /** 当前线程；内置命令（如 `/deep-research`）只对具备联网搜索工具的线程返回。 */
  readonly threadId?: ThreadId | null;
  readonly enabled: boolean;
}): {
  readonly workflows: ReadonlyArray<DynamicWorkflowSavedWorkflow>;
  readonly isLoading: boolean;
} {
  const result = useAtomValue(savedWorkflowCommandsAtom(target));
  return {
    workflows: AsyncResult.getOrElse(result, () => null)?.workflows ?? [],
    isLoading: result.waiting === true,
  };
}
