// 职责：共享动态 workflow RPC 面：保存命令查询、审批读取及批准/拒绝/停止写命令。
// 边界：只读 dynamicWorkflow.* RPC；各端绑定入口注入运行时、空态标签与 useAtomValue。
// 不变量：环境未知或未启用时返回空列表；每个保存列表刷新共用同一版本原子；写命令走权限守卫。
import {
  DYNAMIC_WORKFLOW_WS_METHODS,
  type DynamicWorkflowSavedWorkflow,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@n9tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "../state/runtime.ts";

interface SavedListResult {
  readonly workflows: ReadonlyArray<DynamicWorkflowSavedWorkflow>;
}

// One empty list, so a disabled or pending query keeps `workflows` stable for memo deps.
const NO_SAVED_WORKFLOWS: ReadonlyArray<DynamicWorkflowSavedWorkflow> = [];

interface SavedWorkflowTarget {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly workingDirectory: string | null;
  readonly threadId?: ThreadId | null;
  readonly enabled: boolean;
}

export interface DynamicWorkflowBindings<R, ER> {
  readonly runtime: Atom.AtomRuntime<EnvironmentRegistry | R, ER>;
  readonly emptySavedLabel: string;
  readonly useAtomValue: <A>(atom: Atom.Atom<A>) => A;
}

export function createDynamicWorkflowState<R, ER>(bindings: DynamicWorkflowBindings<R, ER>) {
  const { runtime, useAtomValue } = bindings;
  const savedWorkflowsVersion = Atom.make(0).pipe(Atom.keepAlive);

  const savedWorkflowListQueries = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:dynamic-workflow:saved-list",
    tag: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowSavedList,
    staleTimeMs: 0,
    idleTtlMs: 30_000,
    refreshTrigger: () => savedWorkflowsVersion,
  });

  // 审批卡只在协调者等待许可时挂载，所以一份详情读得勤；10s 空闲就丢掉，免得留住整份日志。
  const dynamicWorkflowRunQueries = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:dynamic-workflow:get",
    tag: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowGet,
    staleTimeMs: 0,
    idleTtlMs: 10_000,
  });

  const dynamicWorkflowEnvironment = {
    get: dynamicWorkflowRunQueries,
    approve: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:dynamic-workflow:approve",
      tag: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowApprove,
    }),
    deny: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:dynamic-workflow:deny",
      tag: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowDeny,
    }),
    stop: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:dynamic-workflow:stop",
      tag: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowStop,
    }),
  };

  const EMPTY_SAVED_WORKFLOWS = Atom.make(
    AsyncResult.initial<SavedListResult, unknown>(false),
  ).pipe(Atom.withLabel(bindings.emptySavedLabel));

  function savedWorkflowCommandsAtom(
    target: SavedWorkflowTarget,
  ): Atom.Atom<AsyncResult.AsyncResult<SavedListResult, unknown>> {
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

  function useSavedWorkflowCommands(target: SavedWorkflowTarget): {
    readonly workflows: ReadonlyArray<DynamicWorkflowSavedWorkflow>;
    readonly isLoading: boolean;
  } {
    const result = useAtomValue(savedWorkflowCommandsAtom(target));
    return {
      workflows: AsyncResult.getOrElse(result, () => null)?.workflows ?? NO_SAVED_WORKFLOWS,
      isLoading: result.waiting === true,
    };
  }

  return { dynamicWorkflowEnvironment, useSavedWorkflowCommands };
}
