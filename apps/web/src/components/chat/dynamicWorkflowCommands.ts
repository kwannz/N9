/**
 * 职责：输入框 `/` 菜单与命令面板共用的保存命令数据源：按项目列出项目级与个人级的可运行命令。
 * 边界：只读 dynamicWorkflow.savedList RPC 与本地版本号；不执行命令、不读文件。
 * 不变量：Labs 关闭时服务端返回空列表；项目级同名命令排在个人级之前（服务端保证）；保存后
 *           调用 markSavedWorkflowsChanged 让已挂载的查询重新拉取。
 */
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
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useEnvironmentQuery } from "~/state/query";

/** 保存成功或切换项目后递增，作为查询的刷新触发器。 */
const savedWorkflowsVersion = Atom.make(0).pipe(Atom.keepAlive);

const savedWorkflowListQueries = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:dynamic-workflow:saved-list",
  tag: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowSavedList,
  staleTimeMs: 0,
  idleTtlMs: 30_000,
  refreshTrigger: () => savedWorkflowsVersion,
});

const markSavedWorkflowsChanged = (): void => {
  appAtomRegistry.update(savedWorkflowsVersion, (version) => version + 1);
};

/** 保存一次运行的脚本为项目级或个人级命令。 */
export const saveDynamicWorkflowCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:dynamic-workflow:save",
  tag: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowSave,
  onSuccess: () =>
    Effect.sync(() => {
      markSavedWorkflowsChanged();
    }),
});

export function useSavedWorkflowCommands(target: {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly workingDirectory: string | null;
  /** 当前线程；内置命令（如 `/deep-research`）只对具备联网搜索工具的线程返回。 */
  readonly threadId?: ThreadId | null;
  /** 输入框只在 `/` 菜单打开时查询，避免每次挂载都多一个 RPC。 */
  readonly enabled?: boolean;
}): {
  readonly workflows: ReadonlyArray<DynamicWorkflowSavedWorkflow>;
  readonly isLoading: boolean;
} {
  const query = useEnvironmentQuery(
    target.enabled === false || target.environmentId === null
      ? null
      : savedWorkflowListQueries({
          environmentId: target.environmentId,
          input: {
            ...(target.projectId === null ? {} : { projectId: target.projectId }),
            ...(target.workingDirectory === null
              ? {}
              : { workingDirectory: target.workingDirectory }),
            ...(target.threadId === null || target.threadId === undefined
              ? {}
              : { threadId: target.threadId }),
          },
        }),
  );
  return {
    workflows: query.data?.workflows ?? [],
    isLoading: query.isPending,
  };
}
