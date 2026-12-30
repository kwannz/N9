import { scopeThreadRef } from "@n9tools/client-runtime/environment";
import {
  type EnvironmentId,
  INCOGNITO_BROWSER_PROFILE_ID,
  type PreviewSessionSnapshot,
  ThreadId,
} from "@n9tools/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { type ClosedViewEntry, useClosedViewStore } from "./closedViewStore";

const refA = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-A"));
const diff = (threadRef: typeof refA) =>
  ({ kind: "panel-tab", threadRef, surface: { kind: "diff", id: "diff" } }) as const;

beforeEach(() => {
  useClosedViewStore.setState({ entries: [] });
});

const snapshot: PreviewSessionSnapshot = {
  threadId: refA.threadId,
  tabId: "private-tab",
  profileId: INCOGNITO_BROWSER_PROFILE_ID,
  navStatus: { _tag: "Success", url: "https://private.example", title: "Private page" },
  canGoBack: false,
  canGoForward: false,
  updatedAt: "2026-10-06T17:00:00.000Z",
};

describe("closedViewStore", () => {
  it("keeps private tabs available in memory without saving their metadata", async () => {
    const store = useClosedViewStore.getState();
    const publicId = store.remember(diff(refA));
    const privateId = store.remember({ kind: "browser", threadRef: refA, snapshot });
    expect(useClosedViewStore.getState().entries.map((entry) => entry.id)).toEqual([
      privateId,
      publicId,
    ]);
    const { storage, name } = useClosedViewStore.persist.getOptions();
    const saved = JSON.stringify(await storage!.getItem(name!));
    expect(saved).not.toContain("private.example");
    expect(saved).not.toContain("Private page");
    await useClosedViewStore.persist.rehydrate();
    expect(useClosedViewStore.getState().entries.map((entry) => entry.id)).toEqual([publicId]);
  });

  it("removes private metadata and malformed entries from history saved by earlier versions", async () => {
    const store = useClosedViewStore.getState();
    const sideChatId = store.remember({
      kind: "panel-tab",
      threadRef: refA,
      // Saved before a side chat's tab became a `thread` surface.
      surface: { id: "side-chat:side", kind: "side-chat", threadId: "side" } as never,
    });
    const publicId = store.remember(diff(refA));
    const browserId = store.remember({
      kind: "browser",
      threadRef: refA,
      snapshot: {
        ...snapshot,
        tabId: "public-tab",
        profileId: "default",
        navStatus: { _tag: "Success", url: "https://public.example", title: "Public page" },
      },
    });
    store.remember({ kind: "browser", threadRef: refA, snapshot });
    const { storage, name } = useClosedViewStore.persist.getOptions();
    await storage!.setItem(name!, {
      state: {
        entries: [
          null,
          {},
          { kind: "browser" },
          { kind: "browser", snapshot: null },
          ...useClosedViewStore.getState().entries,
        ] as ClosedViewEntry[],
      },
      version: 0,
    });
    await useClosedViewStore.persist.rehydrate();
    expect(useClosedViewStore.persist.hasHydrated()).toBe(true);
    expect(useClosedViewStore.getState().entries.map((entry) => entry.id)).toEqual([
      browserId,
      publicId,
      sideChatId,
    ]);
    expect(useClosedViewStore.getState().entries.at(-1)).toMatchObject({
      surface: { id: "thread:side", kind: "thread", threadId: "side" },
    });
    const saved = JSON.stringify(await storage!.getItem(name!));
    expect(saved).not.toContain("private.example");
    expect(saved).not.toContain("Private page");
  });
});

describe("closedViewStore file tabMode", () => {
  it("keeps valid preview file tabs and drops malformed tabMode values on rehydrate", async () => {
    const store = useClosedViewStore.getState();
    const previewId = store.remember({
      kind: "panel-tab",
      threadRef: refA,
      surface: {
        id: "file:src/app.ts",
        kind: "file",
        relativePath: "src/app.ts",
        revealLine: null,
        revealRequestId: 1,
        tabMode: "preview",
      },
    });
    store.remember({
      kind: "panel-tab",
      threadRef: refA,
      surface: {
        id: "file:src/bad.ts",
        kind: "file",
        relativePath: "src/bad.ts",
        revealLine: null,
        revealRequestId: 2,
        tabMode: "kept",
      } as never,
    });
    const { storage, name } = useClosedViewStore.persist.getOptions();
    await storage!.setItem(name!, {
      state: { entries: useClosedViewStore.getState().entries },
      version: 0,
    });
    await useClosedViewStore.persist.rehydrate();
    expect(useClosedViewStore.getState().entries).toEqual([
      expect.objectContaining({
        id: previewId,
        surface: expect.objectContaining({ tabMode: "preview" }),
      }),
    ]);
  });

  it("drops corrupted same-version extension entries during persist.rehydrate()", async () => {
    const { storage, name, version } = useClosedViewStore.persist.getOptions();
    useClosedViewStore.setState({ entries: [] });
    await storage!.setItem(name!, {
      version: version ?? 4,
      state: {
        entries: [
          {
            id: "bad-null-params",
            kind: "panel-tab",
            threadRef: refA,
            surface: {
              id: "ext:broken",
              kind: "extension",
              extensionId: "harness:bot-memory",
              title: "Broken",
              params: null,
            },
          },
          {
            id: "bad-prefix",
            kind: "panel-tab",
            threadRef: refA,
            surface: {
              id: "not-ext:1",
              kind: "extension",
              extensionId: "harness:bot-memory",
              title: "Bad prefix",
              params: {},
            },
          },
          {
            id: "valid-ext",
            kind: "panel-tab",
            threadRef: refA,
            surface: {
              id: "ext:harness:bot-memory:bot:1",
              kind: "extension",
              extensionId: "harness:bot-memory",
              title: "Bot notes",
              params: { botId: "bot:1" },
            },
          },
        ] as unknown as ClosedViewEntry[],
      },
    });
    await useClosedViewStore.persist.rehydrate();
    expect(useClosedViewStore.getState().entries).toEqual([
      expect.objectContaining({
        id: "valid-ext",
        surface: {
          id: "ext:harness:bot-memory:bot:1",
          kind: "extension",
          extensionId: "harness:bot-memory",
          title: "Bot notes",
          params: { botId: "bot:1" },
        },
      }),
    ]);
  });
});
