// 职责：把停止询问与调低权限模式的流程接到线程命令、编辑器草稿和弹窗。
// 边界：流程规则与 canStopAskingInThread 在 client-runtime；这里补上提供方在该目录的模式限制。
// 不变量：发送前重新核对操作权限；批准请求直接发往服务器，从不进入离线发件箱。
import { errorDisplayMessage } from "@n9tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@n9tools/client-runtime/state/models";
import { type AtomCommandResult, runAtomCommand } from "@n9tools/client-runtime/state/runtime";
import { threadLimitsRoomBots } from "@n9tools/client-runtime/state/rooms";
import {
  canStopAskingInThread,
  type ThreadPendingApproval,
} from "@n9tools/client-runtime/state/thread-requests";
import {
  approveAndStopAsking,
  pickRuntimeMode,
  type RuntimeModePick,
} from "@n9tools/client-runtime/state/thread-runtime-mode";
import {
  AuthOrchestrationOperateScope,
  type RuntimeMode,
  type RuntimeRequestId,
  type ScopedThreadRef,
  type ServerConfig,
} from "@n9tools/contracts";
import { msg } from "gt-react-native";

import * as Dialog from "../components/ui/Dialog";
import { roomListLookup } from "../features/rooms/roomAtoms";
import { m } from "../i18n/messages";
import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";
import { useProject } from "./entities";
import { useEnvironmentQuery } from "./query";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { readEnvironmentScope } from "./session";
import { environmentThreadShells, threadEnvironment } from "./threads";
import {
  getComposerDraftSnapshot,
  releaseComposerDraftRuntimeMode,
  updateComposerDraftSettings,
} from "./use-composer-drafts";

function draftPick(ref: ScopedThreadRef): RuntimeModePick {
  const threadKey = scopedThreadKey(ref.environmentId, ref.threadId);
  return {
    current: () => getComposerDraftSnapshot(threadKey).runtimeMode,
    set: (runtimeMode) => updateComposerDraftSettings(threadKey, { runtimeMode }),
    release: (runtimeMode) => releaseComposerDraftRuntimeMode(threadKey, runtimeMode),
  };
}

function showFailure(title: string, error: unknown) {
  Dialog.alert(m(title), errorDisplayMessage(error, m) ?? m(msg("Try again.")));
}

/** Whether to offer stopAskingInThread: not where the permissions menu rules out Full access. */
export function useOffersStopAsking(
  thread: EnvironmentThreadShell | null,
  serverConfig: ServerConfig | null | undefined,
  approval: ThreadPendingApproval | null,
): boolean {
  const project = useProject(thread);
  const cwd = thread?.worktreePath ?? project?.workspaceRoot;
  const instanceId = thread?.modelSelection.instanceId;
  const allowed =
    thread !== null &&
    approval !== null &&
    canStopAskingInThread({
      capabilities: serverConfig?.environment.capabilities,
      managedPolicy: serverConfig?.managedPolicy,
      runtimeMode: thread.runtimeMode,
      supportedRuntimeModes: serverConfig?.providers.find(
        (provider) => provider.instanceId === instanceId,
      )?.supportedRuntimeModes,
      approval,
    });
  const limits = useEnvironmentQuery(
    allowed && cwd
      ? serverEnvironment.providerRuntimeModeLimits({
          environmentId: thread.environmentId,
          input: { instanceId: thread.modelSelection.instanceId, cwd },
        })
      : null,
  ).data?.limits;
  return allowed && !limits?.some((limit) => limit.mode === "full-access");
}

/** Approves the request and raises its thread to full access, so the thread stops asking. */
export async function stopAskingInThread(
  ref: ScopedThreadRef,
  requestId: RuntimeRequestId,
  respond: (command: {
    readonly environmentId: ScopedThreadRef["environmentId"];
    readonly input: {
      readonly threadId: ScopedThreadRef["threadId"];
      readonly requestId: RuntimeRequestId;
      readonly decision: "accept";
      readonly stopAsking: true;
    };
  }) => Promise<AtomCommandResult<unknown, unknown>>,
) {
  if (!readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope)) return;
  await approveAndStopAsking({
    pick: draftPick(ref),
    approve: () =>
      respond({
        environmentId: ref.environmentId,
        input: { threadId: ref.threadId, requestId, decision: "accept", stopAsking: true },
      }),
    showFailure: (error) => showFailure(msg("Failed to submit approval decision."), error),
  });
}

export async function pickThreadRuntimeMode(ref: ScopedThreadRef, mode: RuntimeMode) {
  await pickRuntimeMode({
    mode,
    pick: draftPick(ref),
    // Without the grant the pick stays local, as any other draft edit does.
    thread: readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope)
      ? appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref))
      : null,
    capabilities: appAtomRegistry.get(environmentServerConfigsAtom).get(ref.environmentId)
      ?.environment.capabilities,
    limitsRoomBots: async () => {
      const rooms = await runAtomCommand(appAtomRegistry, roomListLookup, {
        environmentId: ref.environmentId,
        input: {},
      });
      return rooms._tag === "Success" && threadLimitsRoomBots(rooms.value.rooms, ref.threadId);
    },
    save: () =>
      runAtomCommand(appAtomRegistry, threadEnvironment.setRuntimeMode, {
        environmentId: ref.environmentId,
        input: { threadId: ref.threadId, runtimeMode: mode },
      }),
    showFailure: (error) => showFailure(msg("Could not change the permission mode"), error),
  });
}
