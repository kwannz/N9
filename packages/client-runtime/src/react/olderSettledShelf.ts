// 职责：Settled 旧线程分页货架的共享 hooks：计算可见范围、挂载分页并触发下一页加载。
// 边界：不直接依赖 React 或 @effect/atom-react；各端绑定入口注入 Registry、线程原子与 React 原语。
// 不变量：分页只在展开的 shelf 上挂载；frontier 单调约束列表；卸载时释放已挂载的线程行。
import type { EnvironmentId, ProjectId } from "@n9tools/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentThreadShell } from "../state/models.ts";
import {
  isListedSettledThread,
  settledShelfFrontier,
  sortOlderSettledScopes,
  unloadedOlderSettledCount,
  wantedOlderSettledPages,
  type OlderSettled,
  type OlderSettledScope,
  type createOlderSettledThreadAtoms,
} from "../state/olderSettledThreads.ts";
import type { createThreadFamilyAtoms } from "../state/threadFamilies.ts";

const NO_PAGES: ReadonlyMap<EnvironmentId, number> = new Map();
const NO_OLDER_SETTLED: Atom.Atom<OlderSettled | null> = Atom.make(null);

export interface OlderSettledShelfReactBindings {
  readonly useAtomValue: <A>(atom: Atom.Atom<A>) => A;
  readonly useMemo: <T>(factory: () => T, deps: readonly unknown[]) => T;
  readonly useEffect: (effect: () => void | (() => void), deps: readonly unknown[]) => void;
  readonly useState: <S>(
    initial: S | (() => S),
  ) => readonly [S, (next: S | ((previous: S) => S)) => void];
}

export interface OlderSettledShelfBindings {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly olderSettledThreads: ReturnType<typeof createOlderSettledThreadAtoms>;
  readonly threadFamilies: ReturnType<typeof createThreadFamilyAtoms>;
  readonly react: OlderSettledShelfReactBindings;
}

export function createOlderSettledShelfHooks(bindings: OlderSettledShelfBindings) {
  const { olderSettledThreads, threadFamilies, registry } = bindings;
  const { useAtomValue, useEffect, useMemo, useState } = bindings.react;

  /**
   * The Settled shelf for one scope when shells leave older settled threads out: which rows it may
   * list, how many threads it holds in all, and the pages read below each environment's cut, whose
   * rows merge into the thread list. `useOlderSettledShelfGrowth` reads the next pages.
   */
  function useOlderSettledShelf(input: {
    readonly scopes: ReadonlyArray<OlderSettledScope>;
    /** A collapsed shelf mounts no pages, so a reconnect reads none; expanding restores them. */
    readonly expanded: boolean;
    /** Rows the shelf shows; pages are read until it lists that many. */
    readonly visibleCount: number;
  }) {
    // Callers may pass new scope arrays each render; keying on content keeps every result stable.
    const scopeKey = JSON.stringify(sortOlderSettledScopes(input.scopes));
    const scopes = useMemo(
      () => JSON.parse(scopeKey) as ReadonlyArray<OlderSettledScope>,
      [scopeKey],
    );
    const [requested, setRequested] = useState({ scopeKey, pages: NO_PAGES });
    const pages = requested.scopeKey === scopeKey && input.expanded ? requested.pages : NO_PAGES;
    const shelfScopes = useMemo(
      () => scopes.map((scope) => ({ scope, pages: pages.get(scope.environmentId) ?? 0 })),
      [scopes, pages],
    );
    const shelfKey = JSON.stringify(shelfScopes);
    const shelf = useAtomValue(olderSettledThreads.shelfAtom(shelfScopes));
    // oxlint-disable-next-line t4code/no-unreasoned-state-sync -- mounts the requested older settled pages into the thread family registry while shown
    useEffect(() => {
      const releases = (JSON.parse(shelfKey) as typeof shelfScopes).flatMap(({ scope, pages }) =>
        pages === 0
          ? []
          : [
              threadFamilies.mountRows(
                registry,
                scope.environmentId,
                olderSettledThreads.rowsKey(scope, pages),
                olderSettledThreads.pageRowsAtom(scope, pages),
              ),
            ],
      );
      return () => {
        for (const release of releases) release();
      };
    }, [shelfKey]);

    const isListed = useMemo(() => {
      const frontier = settledShelfFrontier([...shelf.values()]);
      return (thread: EnvironmentThreadShell) => isListedSettledThread(thread.source, frontier);
    }, [shelf]);
    const unloadedCount = useMemo(
      () => (threads: ReadonlyArray<EnvironmentThreadShell>) =>
        unloadedOlderSettledCount({
          olderSettled: (environmentId) => shelf.get(environmentId)?.older ?? null,
          scopes,
          threads,
        }),
      [shelf, scopes],
    );
    const grow = useMemo(
      () => (next: ReadonlyMap<EnvironmentId, number>) => setRequested({ scopeKey, pages: next }),
      [scopeKey],
    );
    const loaded = shelfScopes.filter(({ pages }) => pages > 0);
    const pagesOf = (environmentId: EnvironmentId) => shelf.get(environmentId)?.pages;
    return {
      environments: shelf,
      visibleCount: input.expanded ? input.visibleCount : 0,
      pages,
      grow,
      isListed,
      /** Older settled threads in scope that are not local; add it to the local Settled rows. */
      unloadedCount,
      loading: loaded.some(({ scope }) => pagesOf(scope.environmentId)?.status === "pending"),
      failed: loaded.some(({ scope }) => pagesOf(scope.environmentId)?.status === "failed"),
      retry: () => {
        for (const { scope, pages } of loaded) {
          olderSettledThreads.retryPages(registry, scope, pages);
        }
      },
    };
  }

  /** Reads the next pages while the shelf lists fewer rows than it shows. */
  function useOlderSettledShelfGrowth(
    shelf: ReturnType<typeof useOlderSettledShelf>,
    listedSettledThreads: ReadonlyArray<EnvironmentThreadShell>,
  ) {
    const wanted = wantedOlderSettledPages({
      requested: shelf.pages,
      environments: shelf.environments,
      listedCount: listedSettledThreads.length,
      visibleCount: shelf.visibleCount,
    });
    const { grow, pages } = shelf;
    // oxlint-disable-next-line t4code/no-unreasoned-state-sync -- requests more older settled pages when the listed threads cannot fill the visible count
    useEffect(() => {
      if (wanted !== pages) grow(wanted);
    }, [wanted, pages, grow]);
  }

  /**
   * Threads of these projects that this client does not hold (older settled threads), for counts
   * shown outside the shelf, such as a removal confirm.
   */
  function readUnloadedThreadCount(
    members: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly id: ProjectId }>,
    threads: ReadonlyArray<EnvironmentThreadShell>,
  ): number {
    return unloadedOlderSettledCount({
      olderSettled: (environmentId) =>
        registry.get(olderSettledThreads.olderSettledAtom(environmentId)),
      scopes: [...new Set(members.map((member) => member.environmentId))].map((environmentId) => ({
        environmentId,
        projectIds: members.flatMap((member) =>
          member.environmentId === environmentId ? [member.id] : [],
        ),
      })),
      threads: threads.filter((thread) =>
        members.some(
          (member) =>
            member.environmentId === thread.environmentId && member.id === thread.projectId,
        ),
      ),
    });
  }

  /** How many older settled threads one project has, loaded or not, kept current for render. */
  function useOlderSettledCount(
    project: { readonly environmentId: EnvironmentId; readonly id: ProjectId } | null,
  ): number {
    const older = useAtomValue(
      project === null
        ? NO_OLDER_SETTLED
        : olderSettledThreads.olderSettledAtom(project.environmentId),
    );
    return project === null ? 0 : (older?.counts.get(project.id) ?? 0);
  }

  return {
    useOlderSettledShelf,
    useOlderSettledShelfGrowth,
    readUnloadedThreadCount,
    useOlderSettledCount,
  };
}

/** A failed page was already counted when it was first asked for, so retrying it shows no more. */
export function showMoreOlderSettled(
  shelf: { readonly failed: boolean; readonly retry: () => void },
  showMore: () => void,
) {
  const { failed } = shelf;
  shelf.retry();
  if (!failed) showMore();
}
