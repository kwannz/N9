// 职责：共享的 atom 命令 hook 工厂：从渲染期绑定的 Registry 执行命令并合并上报选项。
// 边界：不直接依赖 React 或 @effect/atom-react；各端绑定入口注入读取 Registry 的 hook。
// 不变量：label/reportFailure/reportDefect 默认值与输入规则恒定；命令执行统一委托 runAtomCommand。
import {
  type AtomCommand,
  type AtomCommandOptions,
  type AtomCommandResult,
  runAtomCommand,
} from "../state/runtime.ts";
import type { AtomRegistry } from "effect/reactivity";

export interface AtomCommandHookBindings {
  readonly useRegistry: () => AtomRegistry.AtomRegistry;
  readonly useMemo: <T>(factory: () => T, deps: readonly unknown[]) => T;
}

export function createAtomCommandHook(bindings: AtomCommandHookBindings) {
  return function useAtomCommand<A, E, W>(
    command: AtomCommand<W, A, E>,
    options?: string | Omit<AtomCommandOptions, "signal">,
  ): (value: W, call?: Pick<AtomCommandOptions, "signal">) => Promise<AtomCommandResult<A, E>> {
    const registry = bindings.useRegistry();
    const label = typeof options === "string" ? options : (options?.label ?? command.label);
    const reportFailure = typeof options === "string" ? true : (options?.reportFailure ?? true);
    const reportDefect = typeof options === "string" ? true : (options?.reportDefect ?? true);

    return bindings.useMemo(
      () => (value, call) =>
        runAtomCommand(registry, command, value, { label, reportFailure, reportDefect, ...call }),
      [registry, command, label, reportFailure, reportDefect],
    );
  };
}
