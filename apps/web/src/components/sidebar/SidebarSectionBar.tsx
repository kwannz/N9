// 职责：侧栏分区标题栏：左侧折叠按钮（箭头、名称、数量），右侧唯一的 + 菜单按钮。
// 边界：只负责外观与开合，菜单内容由调用方以 children 传入；状态在 useSidebarSections.ts。
// 不变量：每个分区只有一个尾部按钮；标题行参与侧栏方向键导航；侧栏折叠为图标时整栏隐藏。
import { T, useGT } from "gt-react";
import { ChevronDownIcon, PlusIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Menu, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { SidebarSectionId } from "./sidebarSections.logic";

/** The header's sidebar tree row; the rows right under it name it as their parent. */
export function sidebarSectionRowId(section: SidebarSectionId) {
  return `section:${section}`;
}

export function SidebarSectionBar(props: {
  readonly section: SidebarSectionId;
  readonly count: number;
  readonly collapsed: boolean;
  /** Shown after the count, such as a dot for hidden work that needs you. */
  readonly indicator?: ReactNode;
  readonly onToggle: () => void;
  /** The header sits over the sidebar artwork: white on the scrim its section draws. */
  readonly onBackdrop?: boolean;
  /** Use "li" inside the thread list. */
  readonly as?: "div" | "li";
  /** The + menu: creation, a separator, then organizing. */
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const { section, collapsed, onBackdrop = false, as: Root = "div" } = props;
  const rowId = sidebarSectionRowId(section);
  const menuLabel =
    section === "bots"
      ? gt`New and organize bots`
      : section === "projects"
        ? gt`New and organize projects`
        : gt`New and organize chats`;
  return (
    <Root
      data-testid={`sidebar-section-${section}`}
      className={cn(
        "relative flex h-8 shrink-0 list-none items-center rounded-md group-data-[collapsible=icon]:hidden",
        Root === "li" && "mt-2",
      )}
    >
      <button
        type="button"
        data-sidebar-row={rowId}
        aria-expanded={!collapsed}
        onClick={props.onToggle}
        className={cn(
          "flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-left text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset",
          onBackdrop
            ? "text-white hover:bg-white/10 focus-visible:ring-white"
            : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-ring",
        )}
      >
        <ChevronDownIcon aria-hidden className={cn("size-3 shrink-0", collapsed && "-rotate-90")} />
        <span className="min-w-0 truncate">
          {section === "bots" ? (
            <T>Bots</T>
          ) : section === "projects" ? (
            <T>Projects</T>
          ) : (
            <T>Chats</T>
          )}
        </span>
        <span className="shrink-0 font-normal tabular-nums">{props.count}</span>
        {props.indicator}
      </button>
      <Menu>
        <SharedTooltipTrigger
          render={
            <MenuTrigger
              render={
                <Button
                  data-sidebar-action-for={rowId}
                  size="icon-xs"
                  variant={onBackdrop ? "media-navigation" : "ghost-muted"}
                  className={cn(onBackdrop && "relative top-auto translate-y-0")}
                  aria-label={menuLabel}
                />
              }
            />
          }
          label={<T>New and organize</T>}
        >
          <PlusIcon aria-hidden />
        </SharedTooltipTrigger>
        <MenuPopup align="end">{props.children}</MenuPopup>
      </Menu>
    </Root>
  );
}
