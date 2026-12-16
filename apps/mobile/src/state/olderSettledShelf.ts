// 职责：RN 移动端旧 Settled 分页货架 hook 的绑定入口：注入本端 Registry、线程原子与 React 原语。
// 边界：状态机与挂载逻辑单源在 client-runtime/react/olderSettledShelf.ts；本文件只做依赖装配。
// 不变量：导出 hook/函数与旧实现同语义、同类型；恢复外部路径的既有导出集合。
import { useAtomValue } from "@effect/atom-react";
import {
  createOlderSettledShelfHooks,
  showMoreOlderSettled,
} from "@n9tools/client-runtime/react/older-settled-shelf";
import { useEffect, useMemo, useState } from "react";

import { appAtomRegistry } from "./atom-registry";
import { olderSettledThreads, threadFamilies } from "./threads";

export const {
  useOlderSettledShelf,
  useOlderSettledShelfGrowth,
  readUnloadedThreadCount,
  useOlderSettledCount,
} = createOlderSettledShelfHooks({
  registry: appAtomRegistry,
  olderSettledThreads,
  threadFamilies,
  react: { useAtomValue, useEffect, useMemo, useState },
});

export { showMoreOlderSettled };
