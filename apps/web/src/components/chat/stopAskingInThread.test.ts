// 职责：固化“本会话不再询问”在网页端的规则：成功后清除旧的模式选择。
// 边界：只用真实的草稿 store 与纯函数，不渲染组件、不连接服务器。
// 不变量：失败或用户在途中改选时保留用户的选择。
import {
  EnvironmentId,
  ThreadId,
  type RuntimeMode,
  type ScopedThreadRef,
} from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { useComposerDraftStore } from "../../composerDraftStore";
import { stopAskingInThread } from "./stopAskingInThread";

const picked = (threadRef: ScopedThreadRef) =>
  useComposerDraftStore.getState().getComposerDraft(threadRef)?.runtimeMode ?? null;
const pick = (threadRef: ScopedThreadRef, mode: RuntimeMode) =>
  useComposerDraftStore.getState().setRuntimeMode(threadRef, mode);

describe("stopAskingInThread", () => {
  it.each([
    { name: "drops the mode held from before a success", success: true, during: null, left: null },
    { name: "keeps it on a refusal", success: false, during: null, left: "approval-required" },
    {
      name: "keeps a mode picked while the answer was on its way",
      success: true,
      during: "auto-accept-edits",
      left: "auto-accept-edits",
    },
  ] as const)("$name", async ({ name, success, during, left }) => {
    const threadRef = {
      environmentId: EnvironmentId.make("environment"),
      threadId: ThreadId.make(name),
    };
    pick(threadRef, "approval-required");
    await stopAskingInThread(threadRef, async () => {
      if (during !== null) pick(threadRef, during);
      return success
        ? AsyncResult.success(undefined)
        : AsyncResult.failure(Cause.fail(new Error("refused")));
    });
    expect(picked(threadRef)).toBe(left);
  });
});
