// 职责：侧边栏项目列表顶栏与视图选项菜单（按项目归类、双行会话、空项目与项目排序）。
// 边界：内部独立订阅与写回 ClientSettings，避免菜单开关触发 Sidebar 线程行重渲染。
// 不变量：分组开启或关闭时均保留同一菜单入口，确保反向切换无单向门。
import { SidebarProjectSortOrder } from "@t4tools/contracts";
import * as Schema from "effect/Schema";
import { msg, T, useGT, useMessages } from "gt-react";
import { SlidersHorizontalIcon } from "lucide-react";
import { memo } from "react";

import { persistClientSettingsPatch, useClientSettings } from "../../hooks/useSettings";
import { Button } from "../ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";

const PROJECT_SORT_ORDER_LABELS: Record<SidebarProjectSortOrder, string> = {
  updated_at: msg("Last user message"),
  created_at: msg("Created at"),
  manual: msg("Manual"),
};
const isSidebarProjectSortOrder = Schema.is(SidebarProjectSortOrder);

export const SidebarProjectsHeader = memo(function SidebarProjectsHeader() {
  const gt = useGT();
  const m = useMessages();
  const sidebarGroupByProject = useClientSettings((settings) => settings.sidebarGroupByProject);
  const folderRowsMultiline = useClientSettings((settings) => settings.boringSidebarMultilineRows);
  const showEmptyProjects = useClientSettings((settings) => settings.sidebarShowEmptyProjects);
  const projectSortOrder = useClientSettings((settings) => settings.sidebarProjectSortOrder);

  return (
    <div className="mb-1 flex h-7 items-center justify-between px-(--sidebar-row-content-inset)">
      <span className="select-none text-xs font-medium text-sidebar-muted-foreground">
        {sidebarGroupByProject ? <T>Projects</T> : <T>Threads</T>}
      </span>
      <Menu>
        <MenuTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Sidebar view options`}
              data-testid="sidebar-view-options-trigger"
            />
          }
        >
          <SlidersHorizontalIcon aria-hidden />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuCheckboxItem
            checked={sidebarGroupByProject}
            onCheckedChange={(checked) =>
              void persistClientSettingsPatch({ sidebarGroupByProject: Boolean(checked) })
            }
          >
            <T>Group by project</T>
          </MenuCheckboxItem>
          {sidebarGroupByProject ? (
            <>
              <MenuCheckboxItem
                checked={folderRowsMultiline}
                onCheckedChange={(checked) =>
                  void persistClientSettingsPatch({
                    boringSidebarMultilineRows: Boolean(checked),
                  })
                }
              >
                <T>Two-line folder rows</T>
              </MenuCheckboxItem>
              <MenuCheckboxItem
                checked={showEmptyProjects}
                onCheckedChange={(checked) =>
                  void persistClientSettingsPatch({
                    sidebarShowEmptyProjects: Boolean(checked),
                  })
                }
              >
                <T>Show empty projects</T>
              </MenuCheckboxItem>
              <MenuSeparator />
              <MenuGroup>
                <MenuGroupLabel>
                  <T>Project order</T>
                </MenuGroupLabel>
                <MenuRadioGroup
                  value={projectSortOrder}
                  onValueChange={(value) => {
                    if (isSidebarProjectSortOrder(value)) {
                      void persistClientSettingsPatch({ sidebarProjectSortOrder: value });
                    }
                  }}
                >
                  {SidebarProjectSortOrder.literals.map((value) => (
                    <MenuRadioItem key={value} value={value}>
                      <span className="flex items-center justify-between gap-3">
                        {m(PROJECT_SORT_ORDER_LABELS[value])}
                        <MenuRadioItemIndicator />
                      </span>
                    </MenuRadioItem>
                  ))}
                </MenuRadioGroup>
              </MenuGroup>
            </>
          ) : null}
        </MenuPopup>
      </Menu>
    </div>
  );
});
