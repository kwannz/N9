// 职责：在懒加载面板挂起超过 150ms 后才展示静态低饱和占位骨架，避免快加载闪烁。
// 边界：只负责占位展示与 ownerWindow 定时器生命周期；不发起数据请求，不改变 Suspense 解析时序。
// 不变量：150ms 内解析保持空渲染；展示后不加入持续闪烁/缩放动画；无 400ms 强制滞留；卸载即清理定时器。
import { useGT } from "gt-react";
import { useEffect, useState } from "react";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";

const SURFACE_SKELETON_DELAY_MS = 150;

export function DelayedSurfaceSkeleton({
  delayMs = SURFACE_SKELETON_DELAY_MS,
  className,
}: {
  readonly delayMs?: number;
  readonly className?: string;
}) {
  const gt = useGT();
  const view = useOwnerWindow();
  const [visible, setVisible] = useState(false);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- starts the owner-window delay timer that reveals the skeleton after a slow suspension
  useEffect(() => {
    const timer = view.setTimeout(() => setVisible(true), delayMs);
    return () => view.clearTimeout(timer);
  }, [view, delayMs]);

  if (!visible) return null;
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={gt`Loading panel`}
      data-delayed-surface-skeleton="true"
      className={cn("flex h-full min-h-0 w-full flex-col gap-3 p-3", className)}
    >
      <div className="h-4 w-1/3 rounded-sm bg-muted" aria-hidden="true" />
      <div className="flex min-h-0 flex-1 flex-col gap-2" aria-hidden="true">
        <div className="h-3 w-full rounded-sm bg-muted/80" />
        <div className="h-3 w-11/12 rounded-sm bg-muted/70" />
        <div className="h-3 w-4/5 rounded-sm bg-muted/60" />
        <div className="h-3 w-2/3 rounded-sm bg-muted/50" />
      </div>
      <span className="sr-only">{gt`Loading panel`}</span>
    </div>
  );
}
