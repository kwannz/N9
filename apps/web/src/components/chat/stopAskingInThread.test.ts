// 职责：固化“本会话不再询问”在网页端的两条规则：成功后清除旧的模式选择；运行中降权立即保存。
// 边界：只用真实的草稿 store 与纯函数，不渲染组件、不连接服务器。
// 不变量：失败或用户在途中改选时保留用户的选择；会话空闲或服务器不支持时降权仍随下一条消息保存。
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
import { savesLowerModeNow, stopAskingInThread } from "./stopAskingInThread";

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

describe("savesLowerModeNow", () => {
  type Input = Parameters<typeof savesLowerModeNow>[0];
  const runtime = (status: "running" | "idle") =>
    ({ status }) as NonNullable<Input["thread"]>["runtime"];
  const working: Input = {
    capabilities: { stopAskingInThread: true },
    thread: { runtimeMode: "full-access", runtime: runtime("running"), pendingBackgroundTasks: [] },
    mode: "approval-required",
  };

  it.each<[string, Input, boolean]>([
    ["a lower pick while the thread works", working, true],
    ["the same mode", { ...working, mode: "full-access" }, false],
    [
      "an idle thread",
      { ...working, thread: { ...working.thread!, runtime: runtime("idle") } },
      false,
    ],
    [
      "a thread the server does not answer for",
      { ...working, thread: { ...working.thread!, runtimeMode: "auto-accept-edits" } },
      false,
    ],
    ["a server without the capability", { ...working, capabilities: {} }, false],
  ])("%s", (_name, input, expected) => {
    expect(savesLowerModeNow(input)).toBe(expected);
  });
});
