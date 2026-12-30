// 职责：房间统一右侧抽屉：默认收起，提供「任务 | 文件预览 | 成员 | 上下文」四标签切换，与右侧宽滑出成员明细抽屉和谐共存。
// 边界：只承载右侧辅助面板；文件预览委托 RoomFilePreviewPane，上下文委托嵌入式 RoomContextPanel。
// 不变量：支持 Escape 关闭与焦点回退；无持续重绘 CSS 动画。
import { scopeThreadRef } from "@n9tools/client-runtime/environment";
import {
  ThreadId,
  type EnvironmentId,
  type OrchestrationV2ShellSnapshot,
  type RoomId,
  type RoomMember,
  type RoomPendingDelivery,
  type RoomTimelineItem,
} from "@n9tools/contracts";
import {
  isPendingRoomThreadId,
  roomMemberThreadState,
  type RoomInstanceMember,
} from "@n9tools/client-runtime/state/rooms";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  AtSignIcon,
  FileCode2Icon,
  InfoIcon,
  ListTodoIcon,
  SlidersHorizontalIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, type RefObject } from "react";

import {
  RightPanelExtensionHost,
  type RightPanelExtensionSurface,
} from "../../extensions/rightPanelRegistry";

import { useStableCallback } from "../../hooks/useStableCallback";
import { isElementOfAnyWindow, useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { RoomContextPanel, type RoomContextRoom } from "./RoomContextPanel";
import { RoomFilePreviewPane, type RoomFilePreviewTarget } from "./RoomFilePreviewPane";
import {
  memberAvatarInitial,
  memberAvatarTone,
  resolveRosterMemberStatus,
  shortModelName,
  type RosterMemberLiveStatus,
} from "./roomBubble.logic";
import type { RoomFileQuoteSelection } from "./roomFilePath.logic";

const STATUS_DOT_CLASS: Record<RosterMemberLiveStatus, string> = {
  thinking: "bg-info",
  running_tool: "bg-info",
  waiting_approval: "bg-warning",
  queued: "bg-amber-500/80",
  stalled: "bg-warning",
  crashed: "bg-destructive",
  idle: "bg-muted-foreground/40",
};

function drawerStatusLabel(status: RosterMemberLiveStatus, gt: ReturnType<typeof useGT>): string {
  switch (status) {
    case "thinking":
      return gt`Thinking`;
    case "running_tool":
      return gt`Running tool`;
    case "waiting_approval":
      return gt`Waiting for approval`;
    case "queued":
      return gt`Queued`;
    case "stalled":
      return gt`Stalled`;
    case "crashed":
      return gt`Failed`;
    case "idle":
      return gt`Idle`;
  }
}

export type RoomRightDrawerTab = "tasks" | "file" | "members" | "context";

export function RoomRightDrawer(props: {
  readonly id?: string;
  readonly environmentId: EnvironmentId;
  readonly roomId: RoomId;
  readonly room: RoomContextRoom;
  readonly cwd: string | undefined;
  readonly members: ReadonlyArray<RoomMember>;
  readonly items: ReadonlyArray<RoomTimelineItem>;
  readonly snapshot: OrchestrationV2ShellSnapshot | null;
  readonly pending: ReadonlyArray<RoomPendingDelivery>;
  readonly moderatorInstanceId: string | null;
  readonly activeTab: RoomRightDrawerTab;
  readonly onTabChange: (tab: RoomRightDrawerTab) => void;
  readonly tasksSurface?: RightPanelExtensionSurface | undefined;
  readonly fileTarget: RoomFilePreviewTarget | null;
  readonly onOpenFileInPanel: (target: {
    readonly path: string;
    readonly line?: number | undefined;
    readonly endLine?: number | undefined;
  }) => void;
  readonly onQuoteFileSelection?: ((quote: RoomFileQuoteSelection) => void) | undefined;
  readonly canEdit: boolean;
  readonly canMention: boolean;
  readonly compact?: boolean;
  readonly fallbackFocusRef?: RefObject<HTMLElement | null> | undefined;
  readonly discardPendingPinRemoval?: RefObject<((roomId: RoomId) => (() => void) | null) | null>;
  readonly focusMemberId?: string | null | undefined;
  readonly onClose: () => void;
  readonly onMention: (name: string) => void;
  readonly onOpenMemberSettings: (memberId: string) => void;
  readonly onJumpToTimeline: (messageId: string) => void;
  readonly onOpenThread: (threadId: string) => void;
  readonly onOpenMemberSession: (memberId: string, threadId?: ThreadId | null) => void;
  readonly onRemoveMember?: ((member: RoomInstanceMember) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const ownerWindow = useOwnerWindow();
  const panelRef = useRef<HTMLElement | null>(null);
  const closeDrawer = useStableCallback(props.onClose);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- focuses the compact drawer on open, traps Tab/Escape, and restores trigger focus
  useEffect(() => {
    if (!props.compact) return;
    const panel = panelRef.current;
    if (panel === null) return;
    const doc = panel.ownerDocument;
    const previousFocus = doc.activeElement;
    panel.focus();
    const focusableElements = () =>
      [
        ...panel.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ].filter(
        (element) => element.tabIndex >= 0 && element.getAttribute("aria-hidden") !== "true",
      );
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        closeDrawer();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = focusableElements();
      if (focusable.length === 0) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = doc.activeElement;
      if (event.shiftKey && (active === first || active === panel || !panel.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !panel.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    };
    ownerWindow.addEventListener("keydown", onKeyDown);
    return () => {
      ownerWindow.removeEventListener("keydown", onKeyDown);
      if (
        previousFocus !== null &&
        isElementOfAnyWindow(previousFocus) &&
        previousFocus.isConnected &&
        "focus" in previousFocus &&
        typeof previousFocus.focus === "function"
      ) {
        previousFocus.focus();
      } else {
        props.fallbackFocusRef?.current?.focus();
      }
    };
  }, [closeDrawer, ownerWindow, props.compact, props.fallbackFocusRef]);

  const botMembers = props.members.filter((member) => member.kind === "bot");
  const widthClass =
    props.activeTab === "file"
      ? "w-[min(40rem,52vw)] min-w-80"
      : props.activeTab === "tasks"
        ? "w-96 min-w-80"
        : "w-80 min-w-64";
  const dialogLabel =
    props.activeTab === "tasks"
      ? m(msg("Tasks & Decisions"))
      : props.activeTab === "file"
        ? m(msg("File preview"))
        : props.activeTab === "members"
          ? m(msg("Members"))
          : m(msg("Room context"));

  const drawerContent = (
    <aside
      ref={panelRef}
      id={props.id}
      data-testid="room-right-drawer"
      data-active-tab={props.activeTab}
      role={props.compact ? "dialog" : undefined}
      aria-modal={props.compact ? true : undefined}
      aria-label={props.compact ? dialogLabel : undefined}
      tabIndex={props.compact ? -1 : undefined}
      className={cn(
        "flex min-h-0 shrink-0 flex-col border-l border-border/60 bg-background outline-none",
        props.compact ? "h-full w-[min(36rem,92vw)] max-w-full min-w-0" : widthClass,
      )}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3 py-2">
        <div
          role="tablist"
          aria-label={gt`Room inspector tabs`}
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
        >
          {props.tasksSurface === undefined ? null : (
            <button
              type="button"
              role="tab"
              aria-selected={props.activeTab === "tasks"}
              className={cn(
                "inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                props.activeTab === "tasks"
                  ? "bg-secondary font-medium text-foreground"
                  : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
              )}
              onClick={() => props.onTabChange("tasks")}
            >
              <ListTodoIcon className="size-3.5" aria-hidden />
              <T>Tasks</T>
            </button>
          )}
          <button
            type="button"
            role="tab"
            aria-selected={props.activeTab === "file"}
            className={cn(
              "inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              props.activeTab === "file"
                ? "bg-secondary font-medium text-foreground"
                : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
            )}
            onClick={() => props.onTabChange("file")}
          >
            <FileCode2Icon className="size-3.5" aria-hidden />
            <T>File preview</T>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={props.activeTab === "members"}
            className={cn(
              "inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              props.activeTab === "members"
                ? "bg-secondary font-medium text-foreground"
                : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
            )}
            onClick={() => props.onTabChange("members")}
          >
            <UsersIcon className="size-3.5" aria-hidden />
            <T>Members</T>
            <span className="text-muted-foreground tabular-nums">{botMembers.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={props.activeTab === "context"}
            className={cn(
              "inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              props.activeTab === "context"
                ? "bg-secondary font-medium text-foreground"
                : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
            )}
            onClick={() => props.onTabChange("context")}
          >
            <InfoIcon className="size-3.5" aria-hidden />
            <T>Context</T>
          </button>
        </div>
        <div className="shrink-0">
          <Button size="compact" variant="ghost" aria-label={gt`Close`} onClick={props.onClose}>
            <XIcon className="size-3.5" aria-hidden />
            <span className="sr-only">
              <T>Close</T>
            </span>
          </Button>
        </div>
      </div>

      {props.activeTab === "tasks" && props.tasksSurface !== undefined ? (
        <RightPanelExtensionHost
          surface={props.tasksSurface}
          threadRef={scopeThreadRef(props.environmentId, ThreadId.make(`room:${props.roomId}`))}
          environmentId={props.environmentId}
          visible
          onClose={props.onClose}
        />
      ) : props.activeTab === "file" ? (
        <RoomFilePreviewPane
          environmentId={props.environmentId}
          cwd={props.cwd}
          target={props.fileTarget}
          onQuoteSelection={props.onQuoteFileSelection}
          onOpenFileInPanel={props.onOpenFileInPanel}
        />
      ) : props.activeTab === "members" ? (
        <div
          data-testid="room-drawer-members-tab"
          className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3"
        >
          {botMembers.length === 0 ? (
            <p className="py-6 text-center text-muted-foreground text-xs">
              <T>No bot members in this room yet.</T>
            </p>
          ) : (
            botMembers.map((member) => {
              const status = resolveRosterMemberStatus({
                member,
                threadState: roomMemberThreadState(props.snapshot, member),
                pending: props.pending,
                runningTool: false,
              });
              const isLead =
                props.moderatorInstanceId !== null &&
                member.instanceId !== undefined &&
                member.instanceId === props.moderatorInstanceId;
              const modelLabel = shortModelName(member.defaultModel?.model);
              const seed = String(member.botId ?? member.memberId);
              const activeThreadId = isPendingRoomThreadId(member.threadId)
                ? null
                : member.threadId;
              return (
                <div
                  key={member.memberId}
                  className="flex flex-col gap-2 rounded-lg border border-border/60 bg-card/60 p-2.5"
                >
                  <div className="flex items-center gap-2">
                    <span
                      aria-hidden
                      className={cn(
                        "flex size-7 shrink-0 items-center justify-center rounded-full font-semibold text-xs",
                        memberAvatarTone(seed),
                      )}
                    >
                      {memberAvatarInitial(member.name)}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1">
                        <span className="truncate font-medium text-foreground text-sm">
                          {member.name}
                        </span>
                        {isLead ? (
                          <span className="rounded bg-primary/15 px-1.5 py-0.5 font-medium text-3xs text-primary">
                            <T>Lead</T>
                          </span>
                        ) : null}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-muted-foreground text-xs">
                        <span className="inline-flex items-center gap-1">
                          <span
                            aria-hidden
                            className={cn(
                              "size-1.5 shrink-0 rounded-full",
                              STATUS_DOT_CLASS[status],
                            )}
                          />
                          <span>{drawerStatusLabel(status, gt)}</span>
                        </span>
                        {modelLabel === null ? null : (
                          <>
                            <span aria-hidden>·</span>
                            <span className="font-mono text-3xs">{modelLabel}</span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    <Button
                      size="compact"
                      variant="outline"
                      onClick={() => props.onOpenMemberSession(member.memberId, activeThreadId)}
                    >
                      <ArrowUpRightIcon className="size-3" aria-hidden />
                      <T>Session</T>
                    </Button>
                    {props.canMention ? (
                      <Button
                        size="compact"
                        variant="ghost"
                        onClick={() => props.onMention(member.name)}
                      >
                        <AtSignIcon className="size-3" aria-hidden />
                        <T>Mention</T>
                      </Button>
                    ) : null}
                    <SharedTooltipTrigger
                      label={gt`Member settings`}
                      render={
                        <Button
                          size="compact"
                          variant="ghost"
                          aria-label={gt`Member settings`}
                          onClick={() => props.onOpenMemberSettings(member.memberId)}
                        >
                          <SlidersHorizontalIcon className="size-3" aria-hidden />
                        </Button>
                      }
                    />
                  </div>
                </div>
              );
            })
          )}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 overflow-y-auto">
          <RoomContextPanel
            embedded
            compact={props.compact}
            environmentId={props.environmentId}
            roomId={props.roomId}
            room={props.room}
            members={props.members}
            items={props.items}
            canEdit={props.canEdit}
            discardPendingPinRemoval={props.discardPendingPinRemoval}
            onClose={props.onClose}
            onJumpToTimeline={props.onJumpToTimeline}
            onOpenThread={props.onOpenThread}
            onOpenMemberSession={(memberId) => props.onOpenMemberSession(memberId)}
            onRemoveMember={props.onRemoveMember}
            focusMemberId={props.focusMemberId}
          />
        </div>
      )}
    </aside>
  );

  if (props.compact) {
    return (
      <div
        data-room-context-overlay=""
        role="presentation"
        className="absolute inset-0 z-20 flex justify-end bg-background/40"
        onClick={props.onClose}
      >
        <div
          className="flex h-full min-w-0 max-w-[92%] shadow-2xl"
          onClick={(event) => event.stopPropagation()}
        >
          {drawerContent}
        </div>
      </div>
    );
  }

  return drawerContent;
}
