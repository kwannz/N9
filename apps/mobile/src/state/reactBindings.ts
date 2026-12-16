// 职责：RN 移动端共享 React/atom hooks 的唯一绑定入口：注入 RegistryContext 读取与命令/查询 hook。
// 边界：不复制共享 hook 逻辑；本文件只把 React 上下文接到 client-runtime 的 hook 工厂。
// 不变量：所有调用读取同一个 RegistryContext；导出与旧 use-atom-command/query-runner 完全同签名。
import { RegistryContext } from "@effect/atom-react";
import { createAtomCommandHook } from "@n9tools/client-runtime/react/atom-command";
import { createAtomQueryRunnerHook } from "@n9tools/client-runtime/react/atom-query-runner";
import { useContext, useMemo } from "react";

function useRegistry() {
  return useContext(RegistryContext);
}

export const useAtomCommand = createAtomCommandHook({ useRegistry, useMemo });
export const useAtomQueryRunner = createAtomQueryRunnerHook({ useRegistry, useMemo });
