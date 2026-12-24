// 职责：折叠的项目文件夹、分组与分区标题上的状态点，提示其中被隐藏的线程需要关注。
// 边界：只读取本地已读时间并绘制；状态优先级由 Sidebar.logic 的 resolveSidebarFolderDot 决定。
// 不变量：没有隐藏线程或都不需要关注时不渲染；点本身静态无动画，含义以屏幕阅读器文本给出。
import { scopedThreadKey, scopeThreadRef } from "@n9tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@n9tools/client-runtime/state/models";
import { msg, useMessages } from "gt-react";

import { cn } from "~/lib/utils";
import { useUiStateStore } from "../../uiStateStore";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "../Sidebar.logic";

const DOT_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
} as const;

const DOT_LABEL = {
  attention: msg({ context: "project folder status, read after its name" })`, needs you`,
  failed: msg({ context: "project folder status, read after its name" })`, failed`,
  unread: msg({ context: "project folder status, read after its name" })`, done`,
  working: msg({ context: "project folder status, read after its name" })`, working`,
} as const;

export function SidebarHiddenThreadsDot({
  threads,
}: {
  readonly threads: readonly EnvironmentThreadShell[];
}) {
  const m = useMessages();
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  if (threads.length === 0) return null;
  const dot = resolveSidebarFolderDot(
    threads.map((thread) => ({
      ...thread,
      lastVisitedAt: resolveThreadLastVisitedAt(
        thread.lastVisitedAt,
        localLastVisitedAtById[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))],
      ),
    })),
  );
  if (!dot) return null;
  return (
    <span className={cn("size-1.5 shrink-0 rounded-full", DOT_CLASS_NAME[dot])}>
      <span className="sr-only">{m(DOT_LABEL[dot])}</span>
    </span>
  );
}
