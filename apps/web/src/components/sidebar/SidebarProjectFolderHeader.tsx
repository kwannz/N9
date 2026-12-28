import type { EnvironmentThreadShell } from "@n9tools/client-runtime/state/models";
import { groupIconFallbacks } from "@n9tools/client-runtime/state/project-grouping";
import type { ContextMenuSource } from "@n9tools/contracts";
import { ChevronDownIcon, FolderIcon, PlusIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { memo, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { contextMenuSourceOf } from "../../contextMenuSource";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarHiddenThreadsDot } from "./SidebarHiddenThreadsDot";

/** The folder's sidebar tree row; its thread rows name it as their parent. */
export function sidebarFolderRowId(projectKey: string) {
  return `folder:${projectKey}`;
}

/**
 * A project folder in the boring sidebar. It reads like a shelf header: a trailing
 * count and chevron, with the count only while closed and a status dot whenever hidden
 * threads need you.
 */
export const SidebarProjectFolderHeader = memo(function SidebarProjectFolderHeader(props: {
  group: SidebarProjectSnapshot;
  collapsed: boolean;
  hiddenThreads: readonly EnvironmentThreadShell[];
  /** The tree row of the section or group the folder sits in. */
  navigationParent: string;
  /** Inside a group of projects. */
  indented: boolean;
  /** Right under a heading, so it needs no gap above. */
  first: boolean;
  onToggle: (group: SidebarProjectSnapshot) => void;
  onNewThread?: (group: SidebarProjectSnapshot) => void;
  /** Drawn in place of the new-thread button. */
  action?: ReactNode;
  onContextMenu: (
    group: SidebarProjectSnapshot,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const gt = useGT();
  const { group, collapsed, hiddenThreads } = props;
  const rowId = sidebarFolderRowId(group.projectKey);
  const hasCount = collapsed && hiddenThreads.length > 0;
  return (
    <li
      data-testid="sidebar-project-folder"
      className={cn(
        "group/project-folder relative list-none",
        props.first ? "mt-0.5" : "mt-3",
        props.indented && "ps-3",
      )}
    >
      <button
        type="button"
        data-sidebar-row={rowId}
        data-sidebar-parent={props.navigationParent}
        data-project-folder={group.projectKey}
        aria-expanded={!collapsed}
        onClick={() => props.onToggle(group)}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onContextMenu(
            group,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        }}
        className="flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-(--control-radius) px-(--sidebar-row-content-inset) text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-thread-move-over:bg-sidebar-row-hover data-thread-move-over:ring-1 data-thread-move-over:ring-inset data-thread-move-over:ring-primary/70"
      >
        {group.projectIcon != null ? (
          <ProjectFavicon
            project={group}
            fallbackProjects={groupIconFallbacks(group.memberProjects, group)}
            className="size-4 shrink-0"
          />
        ) : (
          <FolderIcon
            aria-hidden
            className="size-4 shrink-0 text-sidebar-muted-foreground transition-colors group-hover/project-folder:text-sidebar-foreground/80"
          />
        )}
        <span
          className="min-w-0 flex-1 truncate text-sm font-normal text-sidebar-muted-foreground transition-colors group-hover/project-folder:text-sidebar-foreground"
          dir={textDirection(group.displayName)}
        >
          {group.displayName}
        </span>
        <SidebarHiddenThreadsDot threads={hiddenThreads} />
        {/* Widens to the new-thread button while it shows; empty, it also gives back its flex gap. */}
        <span
          className={cn(
            "flex min-w-0 shrink-0 justify-end group-hover/project-folder:min-w-4 group-has-[[data-sidebar-action-for]:focus]/project-folder:min-w-4 pointer-coarse:min-w-4",
            !hasCount &&
              "-ml-2.5 group-hover/project-folder:ml-0 group-has-[[data-sidebar-action-for]:focus]/project-folder:ml-0 pointer-coarse:ml-0",
          )}
        >
          {hasCount ? (
            <span className="text-xs tabular-nums text-sidebar-muted-foreground group-hover/project-folder:invisible group-has-[[data-sidebar-action-for]:focus]/project-folder:invisible pointer-coarse:invisible">
              {hiddenThreads.length}
            </span>
          ) : null}
        </span>
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-sidebar-muted-foreground transition-[transform,opacity]",
            collapsed
              ? "-rotate-90"
              : "opacity-0 group-hover/project-folder:opacity-100 group-focus-within/project-folder:opacity-100 pointer-coarse:opacity-100",
          )}
        />
      </button>
      {/* Sits over the count, which hides on hover or focus, and left of the chevron. */}
      <span className="absolute inset-y-0 right-6 flex items-center opacity-0 focus-within:opacity-100 group-hover/project-folder:opacity-100 pointer-coarse:opacity-100">
        {props.action ?? (
          <SharedTooltipTrigger
            render={
              <Button
                data-sidebar-action-for={rowId}
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`New thread in ${{ project: group.displayName }}`}
                onClick={() => props.onNewThread?.(group)}
              />
            }
            label={
              <>
                <T>
                  New thread in <Var>{group.displayName}</Var>
                </T>
              </>
            }
          >
            <PlusIcon aria-hidden />
          </SharedTooltipTrigger>
        )}
      </span>
    </li>
  );
});
