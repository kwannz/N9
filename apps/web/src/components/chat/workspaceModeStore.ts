// 职责：记住每个线程停在哪个工作区模式（编程 / AgentBot / 画布）以及 AgentBot 里选中的房间或 Bot，并提供唯一的切换入口。
// 边界：只存本机 localStorage，不进服务端；切换器、快捷键、命令面板与侧栏都经由这里。
// 不变量：没有记录或记录损坏的线程就是编程模式；/rooms 永远是 AgentBot，离开它会回到上一个线程；只保留最近用过的若干线程。
import { scopedThreadKey, scopeThreadRef } from "@n9tools/client-runtime/environment";
import { EnvironmentId, ProjectId, type ScopedThreadRef } from "@n9tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { useComposerDraftStore } from "../../composerDraftStore";
import { resolveStorage } from "../../lib/storage";
import { useQuietThreadShell } from "../../state/entities";
import { resolveThreadRouteTarget, type ThreadRouteTarget } from "../../threadRoutes";
import { getMainAppReturn } from "../sidebar/mainAppLocation";

const WORKSPACE_MODES = ["coding", "agentbot-anc", "canvas"] as const;
export type WorkspaceMode = (typeof WORKSPACE_MODES)[number];

/** What the AgentBot workspace shows: a room, or a bot whose private chat may not exist yet. */
export type BotSelection =
  | { readonly kind: "room"; readonly environmentId: EnvironmentId; readonly roomId: string }
  | {
      readonly kind: "bot";
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
      readonly botId: string;
    };

interface ThreadWorkspace {
  readonly mode: WorkspaceMode;
  readonly selection: BotSelection | null;
}

interface WorkspaceModeState {
  readonly byThreadKey: Readonly<Record<string, ThreadWorkspace>>;
}

const MAX_REMEMBERED_THREADS = 100;
const DEFAULT_WORKSPACE: ThreadWorkspace = { mode: "coding", selection: null };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

function readSelection(value: unknown): BotSelection | null {
  if (!isRecord(value)) return null;
  if (typeof value.environmentId !== "string") return null;
  const environmentId = EnvironmentId.make(value.environmentId);
  if (value.kind === "room" && typeof value.roomId === "string")
    return { kind: "room", environmentId, roomId: value.roomId };
  if (
    value.kind === "bot" &&
    typeof value.projectId === "string" &&
    typeof value.botId === "string"
  )
    return {
      kind: "bot",
      environmentId,
      projectId: ProjectId.make(value.projectId),
      botId: value.botId,
    };
  return null;
}

export function readPersistedWorkspaceModes(value: unknown): WorkspaceModeState {
  const stored = isRecord(value) && isRecord(value.byThreadKey) ? value.byThreadKey : {};
  return {
    byThreadKey: Object.fromEntries(
      Object.entries(stored).flatMap(([key, entry]) => {
        const mode = isRecord(entry) && WORKSPACE_MODES.find((known) => known === entry.mode);
        return mode ? [[key, { mode, selection: readSelection(entry.selection) }]] : [];
      }),
    ),
  };
}

export const useWorkspaceModeStore = create<WorkspaceModeState>()(
  persist((): WorkspaceModeState => ({ byThreadKey: {} }), {
    name: "n9code:workspace-modes:v1",
    storage: createJSONStorage(() =>
      resolveStorage(typeof window === "undefined" ? undefined : window.localStorage),
    ),
    merge: (persisted) => readPersistedWorkspaceModes(persisted),
  }),
);

function updateThreadWorkspace(threadRef: ScopedThreadRef, patch: Partial<ThreadWorkspace>) {
  const key = scopedThreadKey(threadRef);
  useWorkspaceModeStore.setState(({ byThreadKey }) => {
    const { [key]: current = DEFAULT_WORKSPACE, ...others } = byThreadKey;
    return {
      byThreadKey: Object.fromEntries([
        ...Object.entries(others).slice(1 - MAX_REMEMBERED_THREADS),
        [key, { ...current, ...patch }],
      ]),
    };
  });
}

export function setThreadWorkspaceMode(threadRef: ScopedThreadRef, mode: WorkspaceMode) {
  if (readThreadWorkspace(threadRef).mode !== mode) updateThreadWorkspace(threadRef, { mode });
}

export function selectThreadBots(threadRef: ScopedThreadRef, selection: BotSelection | null) {
  updateThreadWorkspace(threadRef, { mode: "agentbot-anc", selection });
}

function readThreadWorkspace(threadRef: ScopedThreadRef): ThreadWorkspace {
  return (
    useWorkspaceModeStore.getState().byThreadKey[scopedThreadKey(threadRef)] ?? DEFAULT_WORKSPACE
  );
}

export function useThreadWorkspace(threadRef: ScopedThreadRef | null): ThreadWorkspace {
  const key = threadRef === null ? null : scopedThreadKey(threadRef);
  return useWorkspaceModeStore(
    (state) => (key === null ? undefined : state.byThreadKey[key]) ?? DEFAULT_WORKSPACE,
  );
}

export function useThreadProjectId(threadRef: ScopedThreadRef | null): ProjectId | null {
  const shell = useQuietThreadShell(threadRef);
  const draftProjectId = useComposerDraftStore((store) =>
    threadRef === null ? null : (store.getDraftThreadByRef(threadRef)?.projectId ?? null),
  );
  return shell?.projectId ?? draftProjectId;
}

function threadOfTarget(target: ThreadRouteTarget | null): ScopedThreadRef | null {
  if (target?.kind !== "draft") return target?.threadRef ?? null;
  const drafts = useComposerDraftStore.getState();
  const draft = drafts.getDraftSession(target.draftId);
  // A session also names its project, and a ref with a project is keyed by it.
  return draft === null
    ? drafts.getPromotedDraftRedirect(target.draftId)
    : scopeThreadRef(draft.environmentId, draft.threadId);
}

const shownThread = (router: AnyRouter) =>
  threadOfTarget(resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {}));

/**
 * The one way to change mode by hand. Over a thread it switches in place. A page without one, such
 * as /rooms, is left for the last thread, or for a new draft when there is none.
 */
export function switchWorkspaceMode(router: AnyRouter, mode: WorkspaceMode) {
  const shown = shownThread(router);
  if (shown !== null) {
    setThreadWorkspaceMode(shown, mode);
    return;
  }
  if (mode === "agentbot-anc") {
    if (router.state.location.pathname !== "/rooms") void router.navigate({ to: "/rooms" });
    return;
  }
  const { href, threadTarget } = getMainAppReturn();
  const last = threadOfTarget(threadTarget);
  if (last !== null) {
    setThreadWorkspaceMode(last, mode);
  } else {
    const stop = router.subscribe("onResolved", ({ toLocation }) => {
      const opened = shownThread(router);
      if (opened !== null) setThreadWorkspaceMode(opened, mode);
      // "/" opens a draft next; anywhere else the person has moved on.
      if (opened !== null || toLocation.pathname !== "/") stop();
    });
  }
  void router.navigate({ href });
}
