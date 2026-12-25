// 职责：侧栏 Projects 与 Chats 分区 + 菜单的内容：先新建，分隔线之后是排序与显示选项。
// 边界：随菜单弹出才挂载，设置与环境的订阅只在菜单打开时存在；分组对话框由 Sidebar.tsx 持有。
// 不变量：项目选项直接写 ClientSettings，与设置页同源；会话环境都未启用线程组时不提供 New group…。
import { SidebarProjectSortOrder, type EnvironmentId } from "@n9tools/contracts";
import { msg, T, useMessages } from "gt-react";

import { useScratchProject } from "../../hooks/useScratchProject";
import { persistClientSettingsPatch, useClientSettings } from "../../hooks/useSettings";
import { readEnvironmentThreadGroupsEnabled } from "../../state/entities";
import { MenuCheckboxItem, MenuItem, MenuSeparator } from "../ui/menu";
import { useSidebarMobile } from "../ui/sidebar";
import { SidebarSortMenu } from "./SidebarSortMenu";
import type { SidebarChatSort } from "./sidebarSections.logic";

const PROJECT_SORT_ORDER_LABELS: Record<SidebarProjectSortOrder, string> = {
  updated_at: msg("Last user message"),
  created_at: msg("Created at"),
  manual: msg("Manual"),
};

export function SidebarProjectsMenu(props: {
  readonly canGroup: boolean;
  readonly onNewProject: () => void;
  readonly onNewGroup: () => void;
}) {
  const m = useMessages();
  const multilineRows = useClientSettings((settings) => settings.boringSidebarMultilineRows);
  const showEmptyProjects = useClientSettings((settings) => settings.sidebarShowEmptyProjects);
  const sortOrder = useClientSettings((settings) => settings.sidebarProjectSortOrder);
  return (
    <>
      <MenuItem onClick={props.onNewProject}>
        <T>New project</T>
      </MenuItem>
      <MenuItem disabled={!props.canGroup} onClick={props.onNewGroup}>
        <T>New group…</T>
      </MenuItem>
      <MenuSeparator />
      <SidebarSortMenu
        value={sortOrder}
        options={SidebarProjectSortOrder.literals.map((value) => ({
          value,
          label: m(PROJECT_SORT_ORDER_LABELS[value]),
        }))}
        onChange={(value) => void persistClientSettingsPatch({ sidebarProjectSortOrder: value })}
      />
      <MenuSeparator />
      <MenuCheckboxItem
        checked={multilineRows}
        onCheckedChange={(checked) =>
          void persistClientSettingsPatch({ boringSidebarMultilineRows: Boolean(checked) })
        }
      >
        <T>Two-line folder rows</T>
      </MenuCheckboxItem>
      <MenuCheckboxItem
        checked={showEmptyProjects}
        onCheckedChange={(checked) =>
          void persistClientSettingsPatch({ sidebarShowEmptyProjects: Boolean(checked) })
        }
      >
        <T>Show empty projects</T>
      </MenuCheckboxItem>
    </>
  );
}

export function SidebarChatsMenu(props: {
  /** Where the listed chats run. */
  readonly environmentIds: readonly EnvironmentId[];
  /** The environment on screen, used when the primary one offers no chats. */
  readonly currentEnvironmentId: EnvironmentId | null;
  readonly sort: SidebarChatSort;
  readonly settledExpanded: boolean;
  readonly onSort: (sort: SidebarChatSort) => void;
  readonly onToggleSettled: () => void;
  readonly onNewGroup: () => void;
}) {
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const { scratchEnvironmentId, startScratchThread } = useScratchProject();
  const target = scratchEnvironmentId(props.currentEnvironmentId);
  const hasChats = props.environmentIds.length > 0;
  const groupEnvironmentIds = hasChats ? props.environmentIds : target === null ? [] : [target];
  return (
    <>
      <MenuItem
        disabled={target === null}
        onClick={() => {
          if (target === null) return;
          if (isMobile) setOpenMobile(false);
          void startScratchThread(target);
        }}
      >
        <T>New chat</T>
      </MenuItem>
      {groupEnvironmentIds.some(readEnvironmentThreadGroupsEnabled) ? (
        <MenuItem disabled={!hasChats} onClick={props.onNewGroup}>
          <T>New group…</T>
        </MenuItem>
      ) : null}
      <MenuSeparator />
      <SidebarSortMenu
        value={props.sort}
        options={[
          { value: "activity", label: <T>Last activity</T> },
          { value: "created", label: <T context="sort order">Created</T> },
          { value: "name", label: <T>Name</T> },
        ]}
        onChange={props.onSort}
      />
      <MenuSeparator />
      <MenuItem onClick={props.onToggleSettled}>
        {props.settledExpanded ? <T>Hide settled</T> : <T>Show settled</T>}
      </MenuItem>
    </>
  );
}
