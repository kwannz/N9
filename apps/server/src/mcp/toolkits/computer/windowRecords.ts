// 职责：记住每个线程最近看到的窗口：哪份树、哪张截图、窗口多大；供元素序号、坐标与树差异的有效性判断。
// 边界：只在内存里，服务重启即失效（随后要求重新 computer_state）；由 computer 工具处理器独占写入。
// 不变量：provider 按 session（线程 id）分开保存快照，所以只有本线程看到的正是自己对该窗口的最新快照时，元素序号才算有效。
import type { ThreadId } from "@n9tools/contracts";

import type { ComputerAppInfo, ComputerSnapshotData } from "../../../computerUse/protocol.ts";
import type { ScreenshotFrame } from "./coordinates.ts";

export interface WindowTarget {
  readonly app: string;
  readonly windowId?: number | undefined;
  readonly windowIndex?: number | undefined;
}

export interface WindowView {
  readonly key: string;
  readonly app: ComputerAppInfo;
  readonly windowId: number | undefined;
  /** The index this thread last read the window by. At most one view of a process holds each. */
  readonly windowIndex: number | undefined;
  readonly title: string;
  readonly snapshotId: string;
  /** Every element line of the snapshot reached the model, so a diff against it is readable. */
  readonly fullTree: boolean;
  readonly screenshot: ScreenshotFrame | undefined;
  /** Every selector this thread used for the app, lowercased. */
  readonly aliases: ReadonlySet<string>;
}

const MAX_THREADS = 256;
const MAX_WINDOWS = 32;
const MAX_SNAPSHOTS = 1024;

/** Insertion order is recency, so the first key is the oldest. */
const touch = <K, V>(map: Map<K, V>, key: K, value: V, limit: number) => {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value!);
};

const windowKey = ({ app, window }: Pick<ComputerSnapshotData, "app" | "window">) =>
  window.id === null || window.id === undefined
    ? `${app.pid}:index:${window.index ?? 0}`
    : `${app.pid}:id:${window.id}`;

const snapshotKey = (threadId: ThreadId, key: string) => `${threadId}\u0000${key}`;

const names = (app: ComputerAppInfo) =>
  [app.name, app.bundleId, String(app.pid), `pid:${app.pid}`].flatMap((name) =>
    name === null ? [] : [name.toLowerCase()],
  );

export const makeWindowRecords = () => {
  const threads = new Map<ThreadId, Map<string, WindowView>>();
  const latestSnapshots = new Map<string, string>();

  /** A read replaced this thread's snapshot in the provider, whether or not its model saw it. */
  const noteSnapshot = (threadId: ThreadId, snapshot: ComputerSnapshotData) =>
    touch(latestSnapshots, snapshotKey(threadId, windowKey(snapshot)), snapshot.id, MAX_SNAPSHOTS);

  return {
    noteSnapshot,
    remember: (
      threadId: ThreadId,
      requestedApp: string,
      snapshot: ComputerSnapshotData,
      seen: {
        readonly fullTree: boolean;
        readonly screenshot?: ScreenshotFrame | undefined;
        readonly windowIndex?: number | undefined;
      },
    ) => {
      noteSnapshot(threadId, snapshot);
      const views = threads.get(threadId) ?? new Map<string, WindowView>();
      const key = windowKey(snapshot);
      const previous = views.get(key);
      const readIndex = snapshot.window.index ?? seen.windowIndex;
      // Window order changes, so an index now read as this window no longer names another one.
      for (const [other, view] of views) {
        if (
          readIndex !== undefined &&
          view.windowIndex === readIndex &&
          view.app.pid === snapshot.app.pid
        ) {
          views.set(other, { ...view, windowIndex: undefined });
        }
      }
      touch(
        views,
        key,
        {
          key,
          app: snapshot.app,
          windowId: snapshot.window.id ?? undefined,
          windowIndex: readIndex ?? previous?.windowIndex,
          title: snapshot.window.title,
          snapshotId: snapshot.id,
          fullTree: seen.fullTree,
          screenshot: seen.screenshot ?? previous?.screenshot,
          aliases: new Set([
            ...(previous?.aliases ?? []),
            ...names(snapshot.app),
            requestedApp.trim().toLowerCase(),
          ]),
        },
        MAX_WINDOWS,
      );
      touch(threads, threadId, views, MAX_THREADS);
    },
    /** The named window, or the one of this app the thread saw last. */
    find: (threadId: ThreadId, target: WindowTarget): WindowView | undefined => {
      const app = target.app.trim().toLowerCase();
      return [...(threads.get(threadId)?.values() ?? [])].findLast(
        (view) =>
          view.aliases.has(app) &&
          (target.windowId === undefined || view.windowId === target.windowId) &&
          (target.windowIndex === undefined || view.windowIndex === target.windowIndex),
      );
    },
    indexesAreCurrent: (threadId: ThreadId, view: WindowView) =>
      latestSnapshots.get(snapshotKey(threadId, view.key)) === view.snapshotId,
    /**
     * The provider may hold a newer snapshot that this thread never saw. Only an id says which
     * window it is of, and an app name this thread never used could be any app.
     */
    outdateIndexes: (threadId: ThreadId, target: WindowTarget) => {
      const views = [...(threads.get(threadId)?.values() ?? [])];
      const app = target.app.trim().toLowerCase();
      const ofApp = views.filter((view) => view.aliases.has(app));
      for (const view of ofApp.length === 0 ? views : ofApp) {
        if (
          target.windowId === undefined ||
          view.windowId === undefined ||
          view.windowId === target.windowId
        ) {
          latestSnapshots.delete(snapshotKey(threadId, view.key));
        }
      }
    },
  };
};
