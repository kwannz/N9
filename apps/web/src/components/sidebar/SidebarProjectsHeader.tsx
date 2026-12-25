// 职责：平铺列表（未按项目归类）的顶栏与视图选项菜单，用于重新开启按项目归类。
// 边界：只写回 ClientSettings；按项目归类时改由 SidebarSectionBar 与 SidebarSectionMenus 绘制分区标题。
// 不变量：平铺时始终提供开启入口；反向关闭在设置页，两个方向都可到达。
import { T, useGT } from "gt-react";
import { SlidersHorizontalIcon } from "lucide-react";
import { memo } from "react";

import { persistClientSettingsPatch } from "../../hooks/useSettings";
import { Button } from "../ui/button";
import { Menu, MenuCheckboxItem, MenuPopup, MenuTrigger } from "../ui/menu";

export const SidebarProjectsHeader = memo(function SidebarProjectsHeader() {
  const gt = useGT();
  return (
    <div className="mb-1 flex h-7 items-center justify-between px-(--sidebar-row-content-inset)">
      <span className="select-none text-xs font-medium text-sidebar-muted-foreground">
        <T>Threads</T>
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
            checked={false}
            onCheckedChange={(checked) =>
              void persistClientSettingsPatch({ sidebarGroupByProject: Boolean(checked) })
            }
          >
            <T>Group by project</T>
          </MenuCheckboxItem>
        </MenuPopup>
      </Menu>
    </div>
  );
});
