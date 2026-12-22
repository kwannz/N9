// 职责：把停止询问与调低权限模式的流程接到线程命令、编辑器草稿和弹窗。
// 边界：流程规则在 thread-runtime-mode.logic.ts；是否显示按钮由 canStopAskingInThread 决定。
// 不变量：发送前重新核对操作权限；批准请求直接发往服务器，从不进入离线发件箱。
import { errorDisplayMessage } from "@n9tools/client-runtime/errors";
import { type AtomCommandResult, runAtomCommand } from "@n9tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type RuntimeMode,
  type RuntimeRequestId,
  type ScopedThreadRef,
} from "@n9tools/contracts";
import { msg } from "gt-react-native";

import * as Dialog from "../components/ui/Dialog";
import { m } from "../i18n/messages";
import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";
import { environmentServerConfigsAtom } from "./server";
import { readEnvironmentScope } from "./session";
import {
  approveAndStopAsking,
  pickRuntimeMode,
  type RuntimeModePick,
} from "./thread-runtime-mode.logic";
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
    showFailure,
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
    save: () =>
      runAtomCommand(appAtomRegistry, threadEnvironment.setRuntimeMode, {
        environmentId: ref.environmentId,
        input: { threadId: ref.threadId, runtimeMode: mode },
      }),
    showFailure,
  });
}
