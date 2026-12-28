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
  selectThreadBots,
  setThreadWorkspaceMode,
  switchWorkspaceMode,
  useWorkspaceModeStore,
  type BotSelection,
  type WorkspaceMode,
} from "./workspaceModeStore";

const environmentId = EnvironmentId.make("local");
const threadRef = (index: number) => scopeThreadRef(environmentId, ThreadId.make(`t${index}`));
const modeArb = fc.constantFrom<WorkspaceMode[]>("coding", "agentbot-anc", "canvas");
const selectionArb: fc.Arbitrary<BotSelection> = fc.oneof(
  fc.record({
    kind: fc.constant("room" as const),
    environmentId: fc.constant(environmentId),
    roomId: fc.string({ minLength: 1 }),
  }),
  fc.record({
    kind: fc.constant("bot" as const),
    environmentId: fc.constant(environmentId),
    projectId: fc.constant(ProjectId.make("p")),
    botId: fc.string({ minLength: 1 }),
  }),
);
const stepArb = fc.record({
  thread: fc.nat({ max: 130 }),
  change: fc.oneof(modeArb, selectionArb),
});

describe("workspace modes", () => {
  it("remembers each recent thread's own mode and pick, through storage", () => {
    fc.assert(
      fc.property(fc.array(stepArb, { maxLength: 300 }), (steps) => {
        useWorkspaceModeStore.setState({ byThreadKey: {} });
        const model = new Map<string, { mode: WorkspaceMode; selection: BotSelection | null }>();
        for (const { thread, change } of steps) {
          const key = scopedThreadKey(threadRef(thread));
          const before = model.get(key) ?? { mode: "coding" as const, selection: null };
          const after =
            typeof change === "string"
              ? { ...before, mode: change }
              : { mode: "agentbot-anc" as const, selection: change };
          if (typeof change === "string") setThreadWorkspaceMode(threadRef(thread), change);
          else selectThreadBots(threadRef(thread), change);
          if (typeof change === "string" && before.mode === change) continue;
          model.delete(key);
          model.set(key, after);
        }
        const kept = Object.fromEntries([...model].slice(-100));
        const state = useWorkspaceModeStore.getState();
        expect(state.byThreadKey).toEqual(kept);
        expect(readPersistedWorkspaceModes(JSON.parse(JSON.stringify(state)))).toEqual(state);
      }),
      { numRuns: 40 },
    );
  });

  it("reads any damaged storage as coding instead of failing", () => {
    fc.assert(
      fc.property(fc.dictionary(fc.string(), fc.anything()), (byThreadKey) => {
        for (const entry of Object.values(readPersistedWorkspaceModes({ byThreadKey }).byThreadKey))
          expect(["coding", "agentbot-anc", "canvas"]).toContain(entry.mode);
      }),
    );
    expect(readPersistedWorkspaceModes(null)).toEqual({ byThreadKey: {} });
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
