/**
 * 职责：移动端命令面板与输入框 `/` 菜单的数据源：按项目列出可运行的保存命令。
 * 边界：只读 dynamicWorkflow.savedList RPC；保存入口在网页端，移动端只负责运行。
 * 不变量：环境未知或未启用时返回空列表；项目级同名命令由服务端排在个人级之前。
 */
import { useAtomValue } from "@effect/atom-react";
import { createEnvironmentRpcQueryAtomFamily } from "@t4tools/client-runtime/state/runtime";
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
