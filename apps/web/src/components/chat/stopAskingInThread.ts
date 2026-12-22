// 职责：“批准，本会话不再询问”的网页端规则：谁能看到按钮、成功后清掉旧的权限选择、运行中降权立即生效。
// 边界：只读会话、服务器与提供方状态并写输入框草稿；命令由调用方发送，授权由服务端裁决。
// 不变量：会话的 runtimeMode 是唯一真相；请求发出后用户新选的模式绝不被清除。
import { canStopAskingInThread } from "@n9tools/client-runtime/state/thread-requests";
import type { AtomCommandResult } from "@n9tools/client-runtime/state/runtime";
import {
  threadFollowsConnection,
  type EnvironmentThreadShell,
} from "@n9tools/client-runtime/state/shell";
import {
  isRuntimeModeAbove,
  type ExecutionEnvironmentCapabilities,
  type RuntimeMode,
  type ScopedThreadRef,
} from "@n9tools/contracts";
import { projectScriptCwd } from "@n9tools/shared/projectScripts";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useProject, useQuietThreadShell, useServerConfigs } from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import {
  runtimeModeLimitsTarget,
  useProviderRuntimeModeLimits,
} from "../../state/runtimeModeLimits";

export type StopAskingContext = Omit<Parameters<typeof canStopAskingInThread>[0], "approval">;

/**
 * What decides whether a thread's approvals offer to stop asking. Null when the thread is unknown
 * or its provider cannot run in Full access, as in the permissions menu.
 */
export function useStopAskingContext(threadRef: ScopedThreadRef | null): StopAskingContext | null {
  const environmentId = threadRef?.environmentId ?? null;
  const thread = useQuietThreadShell(threadRef);
  const serverConfigs = useServerConfigs();
  const serverConfig = environmentId === null ? undefined : serverConfigs.get(environmentId);
  const capabilities = serverConfig?.environment.capabilities;
  const managedPolicy = serverConfig?.managedPolicy;
  const instanceId = thread?.modelSelection.instanceId;
  const runtimeMode = thread?.runtimeMode;
  const worktreePath = thread?.worktreePath ?? null;
  const projectId = thread?.projectId;
  const workspaceRoot =
    useProject(environmentId && projectId ? { environmentId, projectId } : null)?.workspaceRoot ??
    null;
  const providers = useEnvironmentProviders();
  const supportedModes =
    environmentId === null
      ? undefined
      : providers.get(environmentId)?.find((provider) => provider.instanceId === instanceId)
          ?.supportedRuntimeModes;
  const limits = useProviderRuntimeModeLimits(
    capabilities?.stopAskingInThread === true && workspaceRoot !== null
      ? runtimeModeLimitsTarget(
          environmentId,
          instanceId,
          projectScriptCwd({ project: { cwd: workspaceRoot }, worktreePath }),
        )
      : null,
  );
  if (runtimeMode === undefined) return null;
  if (supportedModes?.length && !supportedModes.includes("full-access")) return null;
  if (limits.some((limit) => limit.mode === "full-access")) return null;
  return { capabilities, managedPolicy, runtimeMode };
}

const pickedMode = (threadRef: ScopedThreadRef) =>
  useComposerDraftStore.getState().getComposerDraft(threadRef)?.runtimeMode ?? null;

/**
 * Sends the answer, then drops the mode the composer still held from before it: the next message
 * would otherwise put the thread back in that mode.
 */
export async function stopAskingInThread<
  Result extends AtomCommandResult<unknown, unknown> | undefined,
>(threadRef: ScopedThreadRef, respond: () => Promise<Result>): Promise<Result> {
  const pickedBefore = pickedMode(threadRef);
  const result = await respond();
  if (result?._tag === "Success" && pickedMode(threadRef) === pickedBefore) {
    useComposerDraftStore.getState().setRuntimeMode(threadRef, null);
  }
  return result;
}

/**
 * Whether a mode pick must be saved now instead of with the next message: the server answers a
 * working thread's approvals while it is in Full access, so a lower pick has to end that at once.
 */
export function savesLowerModeNow(input: {
  readonly capabilities: Pick<ExecutionEnvironmentCapabilities, "stopAskingInThread"> | undefined;
  readonly thread:
    | Pick<EnvironmentThreadShell, "runtime" | "pendingBackgroundTasks" | "runtimeMode">
    | undefined;
  readonly mode: RuntimeMode;
}): boolean {
  return (
    input.capabilities?.stopAskingInThread === true &&
    input.thread !== undefined &&
    input.thread.runtimeMode === "full-access" &&
    isRuntimeModeAbove(input.thread.runtimeMode, input.mode) &&
    threadFollowsConnection(input.thread)
  );
}
