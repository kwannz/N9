// 职责：固化线程模式记忆的规约：各线程互不影响、存取往返一致、数量有界，以及草稿路由切换记在自己的线程上。
// 边界：只测 store 与 switchWorkspaceMode 的纯状态行为，不渲染界面。
// 不变量：每个用例先清空 store；路由器只伪造被读取的字段。
import { scopedThreadKey, scopeThreadRef } from "@n9tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@n9tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import * as fc from "fast-check";
import { describe, expect, it, vi } from "vite-plus/test";

import { useComposerDraftStore } from "../../composerDraftStore";
import {
  readPersistedWorkspaceModes,
  setThreadWorkspaceMode,
  switchWorkspaceMode,
  useWorkspaceModeStore,
  type WorkspaceMode,
} from "./workspaceModeStore";

const environmentId = EnvironmentId.make("local");
const threadRef = (index: number) => scopeThreadRef(environmentId, ThreadId.make(`t${index}`));
const modeArb = fc.constantFrom<WorkspaceMode[]>("coding", "canvas");
const stepArb = fc.record({
  thread: fc.nat({ max: 130 }),
  mode: modeArb,
});

describe("workspace modes", () => {
  it("remembers each recent thread's own mode through storage", () => {
    fc.assert(
      fc.property(fc.array(stepArb, { maxLength: 300 }), (steps) => {
        useWorkspaceModeStore.setState({ byThreadKey: {} });
        const model = new Map<string, { mode: WorkspaceMode }>();
        for (const { thread, mode } of steps) {
          const key = scopedThreadKey(threadRef(thread));
          const before = model.get(key) ?? { mode: "coding" as const };
          setThreadWorkspaceMode(threadRef(thread), mode);
          if (before.mode === mode) continue;
          model.delete(key);
          model.set(key, { mode });
        }
        const kept = Object.fromEntries([...model].slice(-100));
        const state = useWorkspaceModeStore.getState();
        expect(state.byThreadKey).toEqual(kept);
        expect(readPersistedWorkspaceModes(JSON.parse(JSON.stringify(state)))).toEqual(state);
      }),
      { numRuns: 40 },
    );
  });

  it("reads damaged storage or retired agentbot-anc entries as coding instead of failing", () => {
    fc.assert(
      fc.property(fc.dictionary(fc.string(), fc.anything()), (byThreadKey) => {
        for (const entry of Object.values(readPersistedWorkspaceModes({ byThreadKey }).byThreadKey))
          expect(["coding", "canvas"]).toContain(entry.mode);
      }),
    );
    expect(readPersistedWorkspaceModes(null)).toEqual({ byThreadKey: {} });
    expect(
      readPersistedWorkspaceModes({
        byThreadKey: { "local:t1": { mode: "agentbot-anc" } },
      }),
    ).toEqual({ byThreadKey: {} });
  });

  it("keys a draft's mode by its thread, not by the project its session names", () => {
    useWorkspaceModeStore.setState({ byThreadKey: {} });
    const threadId = ThreadId.make("draft-thread");
    using _session = vi.spyOn(useComposerDraftStore.getState(), "getDraftSession").mockReturnValue({
      environmentId,
      threadId,
      projectId: ProjectId.make("p"),
    } as never);
    const router = {
      state: { matches: [{ params: { draftId: "draft" } }] },
    } as unknown as AnyRouter;

    switchWorkspaceMode(router, "canvas");

    expect(Object.keys(useWorkspaceModeStore.getState().byThreadKey)).toEqual([
      scopedThreadKey(scopeThreadRef(environmentId, threadId)),
    ]);
  });
});
