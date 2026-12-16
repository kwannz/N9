// 职责：共享的 atom 查询执行器 hook 工厂：按目标构造查询原子并统一走 executeAtomQuery。
// 边界：不直接依赖 React 或 @effect/atom-react；各端绑定入口注入读取 Registry 的 hook。
// 不变量：显式 label 优先于原子 label，最后回退 "atom query"；report 与 refresh 默认值恒定。
import type { AtomRegistry, AsyncResult, Atom } from "effect/reactivity";

import {
  type AtomCommandResult,
  type AtomQueryOptions,
  executeAtomQuery,
} from "../state/runtime.ts";

export interface AtomQueryRunnerHookBindings {
  readonly useRegistry: () => AtomRegistry.AtomRegistry;
  readonly useMemo: <T>(factory: () => T, deps: readonly unknown[]) => T;
}

export function createAtomQueryRunnerHook(bindings: AtomQueryRunnerHookBindings) {
  return function useAtomQueryRunner<T, A, E>(
    family: (target: T) => Atom.Atom<AsyncResult.AsyncResult<A, E>>,
    options?: string | Omit<AtomQueryOptions, "signal">,
  ): (target: T, call?: Pick<AtomQueryOptions, "signal">) => Promise<AtomCommandResult<A, E>> {
    const registry = bindings.useRegistry();
    const explicitLabel = typeof options === "string" ? options : options?.label;
    const reportFailure = typeof options === "string" ? true : (options?.reportFailure ?? true);
    const reportDefect = typeof options === "string" ? true : (options?.reportDefect ?? true);
    const refresh = typeof options === "string" ? false : (options?.refresh ?? false);

    return bindings.useMemo(
      () => (target, call) => {
        const atom = family(target);
        return executeAtomQuery(registry, atom, {
          label: explicitLabel ?? atom.label?.[0] ?? "atom query",
          reportFailure,
          reportDefect,
          refresh,
          ...call,
        });
      },
      [registry, family, explicitLabel, reportFailure, reportDefect, refresh],
    );
  };
}
