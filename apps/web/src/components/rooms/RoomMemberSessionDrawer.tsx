// 职责：房间内右侧宽滑出成员明细会话抽屉：不离开 /rooms/$roomId，在右侧覆盖展示完整 MemberSessionView，支持一键切换成员与 Escape 收起。
// 边界：只承载成员会话抽屉壳层与焦点/键盘管理；会话与消息渲染复用 MemberSessionView。
import type { EnvironmentId, RoomId, RoomMember, RoomSummary, ThreadId } from "@n9tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useRef } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { isElementOfAnyWindow, useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { MemberSessionView } from "./MemberSessionView";
import { memberAvatarInitial, memberAvatarTone } from "./roomBubble.logic";

export function RoomMemberSessionDrawer(props: {
  readonly environmentId: EnvironmentId;
  readonly roomId: RoomId;
  readonly memberId: string;
  readonly threadId: ThreadId | null;
  readonly summary: RoomSummary | undefined;
  readonly members: ReadonlyArray<RoomMember>;
  readonly onSelectMember: (memberId: string, threadId?: ThreadId | null) => void;
  readonly onSelectThread: (threadId: ThreadId) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const ownerWindow = useOwnerWindow();
  const drawerRef = useRef<HTMLElement | null>(null);
  const closeDrawer = useStableCallback(props.onClose);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- traps Tab/Escape inside the modal member session drawer and restores focus when dismissed
  useEffect(() => {
    const panel = drawerRef.current;
    if (panel === null) return;
    const document = panel.ownerDocument;
    const previousFocus = document.activeElement;
    panel.focus();
    const focusableElements = () =>
      [
        ...panel.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ].filter(
        (element) => element.tabIndex >= 0 && element.getAttribute("aria-hidden") !== "true",
      );
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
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
      const active = document.activeElement;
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
      }
    };
  }, [closeDrawer, ownerWindow]);

  const botMembers = props.members.filter((member) => member.kind === "bot");
  const activeMember = botMembers.find((member) => member.memberId === props.memberId) ?? null;

  return (
    <div
      data-room-member-drawer-overlay=""
      role="presentation"
      className="absolute inset-0 z-40 flex justify-end bg-background/40"
      onClick={props.onClose}
    >
      <aside
        ref={drawerRef}
        data-testid="room-member-session-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={
          activeMember === null
            ? gt`Member session`
            : gt`Member session: ${{ name: activeMember.name }}`
        }
        tabIndex={-1}
        className="flex h-full w-[min(48rem,92vw)] max-w-full flex-col border-s border-border bg-background shadow-2xl outline-none"
        onClick={(event) => event.stopPropagation()}
      >
        {botMembers.length > 1 ? (
          <div
            aria-label={gt`Switch member session`}
            className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border/60 bg-muted/20 px-3 py-1.5"
          >
            {botMembers.map((member) => {
              const selected = member.memberId === props.memberId;
              const seed = String(member.botId ?? member.memberId);
              return (
                <button
                  key={member.memberId}
                  type="button"
                  aria-current={selected ? "true" : undefined}
                  className={cn(
                    "inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-2.5 py-1 text-xs outline-hidden ring-ring transition-colors focus-visible:ring-2 focus-visible:ring-inset",
                    selected
                      ? "bg-accent font-medium text-foreground"
                      : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                  )}
                  onClick={() => props.onSelectMember(member.memberId, null)}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "flex size-4 shrink-0 items-center justify-center rounded-full font-semibold text-3xs",
                      memberAvatarTone(seed),
                    )}
                  >
                    {memberAvatarInitial(member.name)}
                  </span>
                  <span className="max-w-32 truncate">{member.name}</span>
                </button>
              );
            })}
          </div>
        ) : null}
        <MemberSessionView
          key={`${props.environmentId}:${props.roomId}:${props.memberId}`}
          environmentId={props.environmentId}
          roomId={props.roomId}
          memberId={props.memberId}
          initialSummary={props.summary}
          threadId={props.threadId}
          inDrawer
          onClose={props.onClose}
          onSelectThread={(threadId) => props.onSelectThread(threadId as ThreadId)}
        />
      </aside>
    </div>
  );
}
