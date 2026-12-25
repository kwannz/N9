// 职责：Bots / Projects 分区中本地分组的标题行：折叠按钮（箭头、名称、数量）与「…」菜单（编辑、取消分组）。
// 边界：只负责外观；分组数据与操作由调用方传入。Chats 的分组标题用 SidebarThreadGroup.tsx。
// 不变量：标题行参与侧栏方向键导航；侧栏折叠为图标时隐藏；取消分组不影响组内条目本身。
import { T, useGT } from "gt-react";
import { ChevronDownIcon, EllipsisIcon, PencilIcon, UngroupIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { sidebarSectionRowId } from "./SidebarSectionBar";
import type { LocalGroupSection, SidebarLocalGroup } from "./sidebarSections.logic";

/** The heading's sidebar tree row; the rows of its members name it as their parent. */
export function sidebarSectionGroupRowId(section: LocalGroupSection, groupId: string) {
  return `section-group:${section}:${groupId}`;
}

export function SidebarSectionGroupHeading(props: {
  readonly section: LocalGroupSection;
  readonly group: SidebarLocalGroup;
  readonly count: number;
  /** Shown before the count, such as a dot for hidden work that needs you. */
  readonly indicator?: ReactNode;
  readonly onToggle: () => void;
  readonly onEdit: () => void;
  readonly onUngroup: () => void;
  /** The heading sits over the sidebar artwork: white on the scrim its section draws. */
  readonly onBackdrop?: boolean;
}) {
  const gt = useGT();
  const { section, group, onBackdrop = false } = props;
  const rowId = sidebarSectionGroupRowId(section, group.id);
  return (
    <li
      data-testid="sidebar-section-group"
      className="relative flex h-8 shrink-0 list-none items-center rounded-md group-data-[collapsible=icon]:hidden"
    >
      <button
        type="button"
        data-sidebar-row={rowId}
        data-sidebar-parent={sidebarSectionRowId(section)}
        aria-expanded={!group.collapsed}
        onClick={props.onToggle}
        className={cn(
          "flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-1.5 text-left text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset",
          onBackdrop
            ? "text-white hover:bg-white/10 focus-visible:ring-white"
            : "text-sidebar-foreground/75 hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-ring",
        )}
      >
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3 shrink-0", group.collapsed && "-rotate-90")}
        />
        <span className="min-w-0 flex-1 truncate" dir={textDirection(group.name)}>
          {group.name}
        </span>
        {props.indicator}
        <span className="shrink-0 text-xs font-normal tabular-nums">{props.count}</span>
      </button>
      <Menu>
        <MenuTrigger
          render={
            <Button
              data-sidebar-action-for={rowId}
              size="icon-xs"
              variant={onBackdrop ? "media-navigation" : "ghost-muted"}
              className={cn(onBackdrop && "relative top-auto translate-y-0")}
              aria-label={gt`Group actions for ${{ name: group.name }}`}
            />
          }
        >
          <EllipsisIcon aria-hidden />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuItem onClick={props.onEdit}>
            <PencilIcon />
            <T>Edit group…</T>
          </MenuItem>
          <MenuItem onClick={props.onUngroup}>
            <UngroupIcon />
            <T>Ungroup</T>
          </MenuItem>
        </MenuPopup>
      </Menu>
    </li>
  );
}
