// 职责：侧栏 Bots 分区的空态：无 Bot 或加载失败的提示与「Add bot」入口（报错上报已提升到顶部的 SidebarFunctionCard）。
// 边界：新建对话框由调用方打开；不发 RPC。
// 不变量：高度固定 4rem，与 index.css 中 data-sidebar-art="empty" 的裁切高度一致；
// 图标折叠时隐藏；onBackdrop 时文字为纯白，底下的遮罩由 SidebarBotCard.tsx 绘制。
import { T } from "gt-react";
import { PlusIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";

export function SidebarBotsEmpty(props: {
  /** Undefined when this person may not create bots. */
  readonly onNewBot: (() => void) | undefined;
  readonly loadError?: string | null | undefined;
  readonly onBackdrop: boolean;
}) {
  const { onBackdrop } = props;

  return (
    <div
      data-testid="sidebar-bot-card-empty"
      className="flex h-16 flex-col justify-center gap-1 px-1.5 group-data-[collapsible=icon]:hidden"
    >
      <div className="flex items-center gap-2">
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-sm",
            onBackdrop ? "font-medium text-white" : "text-sidebar-muted-foreground",
          )}
        >
          {props.loadError ? <T>Could not load bots</T> : <T>No bots yet</T>}
        </span>
        {onBackdrop ? (
          <button
            type="button"
            disabled={props.onNewBot === undefined}
            onClick={props.onNewBot}
            className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 font-medium text-white text-sm outline-hidden ring-white hover:bg-white/10 focus-visible:ring-2 focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-80 [&_svg]:size-3.5 [&_svg]:shrink-0"
          >
            <PlusIcon />
            <T>Add bot</T>
          </button>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={props.onNewBot === undefined}
            onClick={props.onNewBot}
          >
            <PlusIcon />
            <T>Add bot</T>
          </Button>
        )}
      </div>
    </div>
  );
}
