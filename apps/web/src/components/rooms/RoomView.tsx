// 职责：一个房间的完整视图：成员名册、合流时间线、待审批提议、上下文面板（摘要/置顶/未完成事项/bot 记事）与停止/恢复；并跳转到成员线程。
// 边界：只消费 rooms 的 get/timeline/context 读模型与 stop/resume/acceptPending/removeMember 命令；上下文面板自带读写命令。
// 不变量：时间线按 mergeRoomTimeline 排序去重；被移除成员不再出现在名册与候选；仅当前 epoch 的提议可接受或忽略；摘要出处跳转只滚动到已加载的消息。
import type {
  EnvironmentId,
  MessageId,
  RoomId,
  RoomMember,
  RoomTimelineItem,
  ThreadId,
} from "@t4tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import type { AsyncResult } from "effect/reactivity";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  BotIcon,
  PanelRightIcon,
  PlayIcon,
  PlusIcon,
  SquareIcon,
  Trash2Icon,
  UserIcon,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { environmentSnapshotAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { RelativeTime } from "../RelativeTime";
import { roomEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";
import { useDismissedRoomProposals } from "./roomDismissedProposals";
import { RoomContextPanel } from "./RoomContextPanel";
import { mergeRoomTimeline } from "./roomTimeline.logic";
import { RoomComposer } from "./RoomComposer";

const ROOM_REFRESH_INTERVAL_MS = 4_000;

export function RoomView(props: {
  readonly environmentId: EnvironmentId;
  readonly roomId: RoomId;
  readonly onAddMember: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const summaryQuery = useEnvironmentQuery(
    roomEnvironment.get({ environmentId: props.environmentId, input: { roomId: props.roomId } }),
  );
  const timelineQuery = useEnvironmentQuery(
    roomEnvironment.timeline({
      environmentId: props.environmentId,
      input: { roomId: props.roomId },
    }),
  );
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  const stop = useAtomCommand(roomEnvironment.stop, { reportFailure: false });
  const resume = useAtomCommand(roomEnvironment.resume, { reportFailure: false });
  const acceptPending = useAtomCommand(roomEnvironment.acceptPending, { reportFailure: false });
  const removeMember = useAtomCommand(roomEnvironment.removeMember, { reportFailure: false });
  // 所有房间写操作共用一个作用域；只读客户端看得到界面，但按钮不可用。
  const canOperate = useAtomValue(roomEnvironment.postMessage.permissionAtom(props.environmentId));
  const { dismissed, dismiss, restore } = useDismissedRoomProposals();
  const [showIgnored, setShowIgnored] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedToBottom = useRef(true);

  const refreshTimeline = timelineQuery.refresh;
  const refreshSummary = summaryQuery.refresh;
  // 服务端只在成员线程里推事件，房间本身没有订阅；打开房间时每 4 秒读一次，
  // 标签页不可见或窗口失焦时停手，把流量留给正在对话的线程。
  // oxlint-disable-next-line t4code/no-unreasoned-state-sync -- keeps the open room's queries in step with the server while the tab is visible
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      refreshTimeline();
      refreshSummary();
    }, ROOM_REFRESH_INTERVAL_MS);
    const refresh = () => {
      refreshTimeline();
      refreshSummary();
    };
    window.addEventListener("focus", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [refreshSummary, refreshTimeline]);

  const summary = summaryQuery.data ?? null;
  const timeline = timelineQuery.data ?? null;
  const room = timeline?.room ?? summary?.room ?? null;
  const members = timeline?.members ?? summary?.members ?? [];
  const state = timeline?.state ?? summary?.state ?? null;
  const items = mergeRoomTimeline({
    members,
    items: timeline?.items ?? [],
    ...(state === null ? {} : { epoch: state.epoch }),
  });
  const proposalCount = items.filter(
    (item) => item.type === "proposal" && dismissed.has(item.delivery.deliveryId),
  ).length;

  // oxlint-disable-next-line t4code/no-unreasoned-state-sync -- keeps the scroll container pinned to the newest room message
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element !== null && pinnedToBottom.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- reruns when the merged timeline grows
    items.length,
  ]);

  const run = async <A, E>(operation: () => Promise<AsyncResult.AsyncResult<A, E>>) => {
    setActionError(null);
    const result = await operation();
    const failure = roomCommandFailure(result);
    if (failure !== null) setActionError(failure);
  };

  if (room === null || state === null) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
        {summaryQuery.error ?? timelineQuery.error ?? <T>Loading the room…</T>}
      </div>
    );
  }

  const threadTitle = (threadId: string) =>
    snapshot?.threads.find((thread) => thread.id === threadId)?.title ?? null;
  const memberName = (memberId: string) =>
    members.find((member) => member.memberId === memberId)?.name ?? memberId;
  const openThread = (threadId: string) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: props.environmentId, threadId: threadId as ThreadId },
    });
  const jumpToMessage = (messageId: string) => {
    const element = scrollRef.current?.querySelector(`[data-room-message-id="${messageId}"]`);
    if (element === null || element === undefined) return;
    // Pinning is released so a new delivery does not snap the view away from the source message.
    pinnedToBottom.current = false;
    setHighlightedMessageId(messageId);
    element.scrollIntoView({ block: "center" });
  };
  const visibleItems = items.filter(
    (item) => showIgnored || item.type !== "proposal" || !dismissed.has(item.delivery.deliveryId),
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex flex-col gap-2 border-b border-border/60 px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="min-w-0 flex-1 truncate font-semibold text-lg">{room.name}</h1>
          <Button
            size="compact"
            variant={contextOpen ? "secondary" : "outline"}
            aria-expanded={contextOpen}
            onClick={() => setContextOpen((open) => !open)}
          >
            <PanelRightIcon aria-hidden />
            <T>Context</T>
          </Button>
          <Button
            size="compact"
            variant="outline"
            disabled={!canOperate}
            onClick={props.onAddMember}
          >
            <PlusIcon aria-hidden />
            <T>Add member</T>
          </Button>
          {state.paused ? (
            <Button
              size="compact"
              disabled={!canOperate}
              onClick={() =>
                void run(() =>
                  resume({ environmentId: props.environmentId, input: { roomId: props.roomId } }),
                )
              }
            >
              <PlayIcon aria-hidden />
              <T>Resume</T>
            </Button>
          ) : (
            <Button
              size="compact"
              variant="outline"
              disabled={!canOperate}
              onClick={() =>
                void run(() =>
                  stop({ environmentId: props.environmentId, input: { roomId: props.roomId } }),
                )
              }
            >
              <SquareIcon aria-hidden />
              <T>Stop</T>
            </Button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span>
            {room.replyPolicy === "mentions" ? (
              <T>Only @-mentioned bots reply</T>
            ) : (
              <T>Every bot member replies</T>
            )}
          </span>
          <span>
            {m(msg`Handoffs ${{ count: state.handoffCount }} of ${{ limit: state.handoffLimit }}`)}
          </span>
          <span>{state.paused ? <T>Stopped</T> : <T>Active</T>}</span>
        </div>
        <ul aria-label={gt`Room members`} className="flex flex-wrap gap-1.5">
          {members.map((member) => (
            <li key={member.memberId}>
              <MemberChip
                member={member}
                threadTitle={threadTitle(member.threadId)}
                onOpenThread={() => openThread(member.threadId)}
                onRemove={
                  member.kind === "bot" && canOperate
                    ? () =>
                        void run(() =>
                          removeMember({
                            environmentId: props.environmentId,
                            input: { roomId: props.roomId, memberId: member.memberId },
                          }),
                        )
                    : null
                }
              />
            </li>
          ))}
        </ul>
        {actionError !== null ? (
          <p role="alert" className="text-sm text-destructive">
            {actionError}
          </p>
        ) : null}
      </div>
      <div className="flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div
            ref={scrollRef}
            className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-4"
            onScroll={(event) => {
              const element = event.currentTarget;
              pinnedToBottom.current =
                element.scrollHeight - element.scrollTop - element.clientHeight < 120;
            }}
          >
            {visibleItems.length === 0 ? (
              <p className="py-10 text-center text-sm text-muted-foreground">
                <T>No messages yet. Type @ to wake a member.</T>
              </p>
            ) : (
              visibleItems.map((item) => (
                <TimelineRow
                  key={
                    item.type === "message"
                      ? `message:${item.messageId}`
                      : item.type === "proposal"
                        ? `proposal:${item.delivery.deliveryId}`
                        : `notice:${item.kind}`
                  }
                  item={item}
                  members={members}
                  ignored={item.type === "proposal" && dismissed.has(item.delivery.deliveryId)}
                  highlighted={item.type === "message" && item.messageId === highlightedMessageId}
                  memberName={memberName}
                  canAccept={
                    canOperate && (item.type !== "proposal" || item.delivery.epoch === state.epoch)
                  }
                  onOpenThread={openThread}
                  onAccept={(deliveryId) =>
                    void run(() =>
                      acceptPending({
                        environmentId: props.environmentId,
                        input: { roomId: props.roomId, deliveryId },
                      }),
                    )
                  }
                  onIgnore={(deliveryId) =>
                    dismissed.has(deliveryId) ? restore(deliveryId) : dismiss(deliveryId)
                  }
                />
              ))
            )}
            {proposalCount > 0 ? (
              <Button
                size="compact"
                variant="ghost"
                className="self-center"
                onClick={() => setShowIgnored((shown) => !shown)}
              >
                {showIgnored ? (
                  <T>Hide ignored proposals</T>
                ) : (
                  m(msg`Show ${{ count: proposalCount }} ignored proposals`)
                )}
              </Button>
            ) : null}
          </div>
          <RoomComposer
            environmentId={props.environmentId}
            roomId={props.roomId}
            members={members}
            paused={state.paused}
            canPost={canOperate}
          />
        </div>
        {contextOpen ? (
          <RoomContextPanel
            environmentId={props.environmentId}
            roomId={props.roomId}
            members={members}
            items={items}
            canEdit={canOperate}
            onClose={() => setContextOpen(false)}
            onJumpToTimeline={jumpToMessage}
            onOpenThread={openThread}
          />
        ) : null}
      </div>
    </div>
  );
}

function MemberChip(props: {
  readonly member: RoomMember;
  readonly threadTitle: string | null;
  readonly onOpenThread: () => void;
  readonly onRemove: (() => void) | null;
}) {
  const gt = useGT();
  return (
    <span className="inline-flex max-w-full items-center gap-1 rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-xs">
      {props.member.kind === "bot" ? (
        <BotIcon className="size-3 shrink-0" aria-hidden />
      ) : (
        <UserIcon className="size-3 shrink-0" aria-hidden />
      )}
      <span className="truncate font-medium">{props.member.name}</span>
      {props.threadTitle === null ? null : (
        <span className="max-w-40 truncate text-muted-foreground">{props.threadTitle}</span>
      )}
      <button
        type="button"
        className="cursor-pointer rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
        aria-label={gt`Open member thread`}
        onClick={props.onOpenThread}
      >
        <ArrowUpRightIcon className="size-3" aria-hidden />
      </button>
      {props.onRemove === null ? null : (
        <button
          type="button"
          className="cursor-pointer rounded-sm p-0.5 text-muted-foreground hover:text-destructive"
          aria-label={gt`Remove member`}
          onClick={props.onRemove}
        >
          <Trash2Icon className="size-3" aria-hidden />
        </button>
      )}
    </span>
  );
}

function TimelineRow(props: {
  readonly item: RoomTimelineItem;
  readonly members: ReadonlyArray<RoomMember>;
  readonly ignored: boolean;
  readonly highlighted: boolean;
  readonly canAccept: boolean;
  readonly memberName: (memberId: string) => string;
  readonly onOpenThread: (threadId: string) => void;
  readonly onAccept: (deliveryId: MessageId) => void;
  readonly onIgnore: (deliveryId: MessageId) => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const { item } = props;
  if (item.type === "notice") {
    return (
      <p className="self-center rounded-full bg-muted px-3 py-1 text-xs text-muted-foreground">
        {item.kind === "handoff_limit"
          ? m(msg`Handed off ${{ count: item.handoffCount }} times. Reply to continue.`)
          : m(msg("The room is stopped. Reply to continue."))}
      </p>
    );
  }
  if (item.type === "proposal") {
    return (
      <div
        className={[
          "rounded-lg border p-2.5 text-sm",
          props.ignored
            ? "border-border/60 bg-muted/30 opacity-70"
            : "border-warning/40 bg-warning/10",
        ].join(" ")}
      >
        <p className="font-medium">
          {m(
            msg`${{ from: item.delivery.author.name }} proposes a ${{ to: props.memberName(item.delivery.targetMemberId) }} request`,
          )}
        </p>
        <p className="mt-1 whitespace-pre-wrap text-foreground/90">{item.delivery.text}</p>
        <div className="mt-2 flex items-center gap-1.5">
          <Button
            size="compact"
            disabled={!props.canAccept}
            onClick={() => props.onAccept(item.delivery.deliveryId)}
          >
            <T>Accept</T>
          </Button>
          <Button
            size="compact"
            variant="ghost"
            onClick={() => props.onIgnore(item.delivery.deliveryId)}
          >
            {props.ignored ? <T>Restore</T> : <T>Ignore</T>}
          </Button>
        </div>
      </div>
    );
  }
  const bot = item.author.kind === "bot";
  return (
    <div
      data-room-message-id={item.messageId}
      className={[
        "flex flex-col gap-1 rounded-md [content-visibility:auto]",
        props.highlighted ? "bg-accent/40 ring-1 ring-ring/40" : "",
      ].join(" ")}
    >
      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        {bot ? (
          <BotIcon className="size-3.5" aria-hidden />
        ) : (
          <UserIcon className="size-3.5" aria-hidden />
        )}
        <span className="font-medium text-foreground">{item.author.name}</span>
        <RelativeTime timestamp={item.createdAt} />
        <button
          type="button"
          className="inline-flex cursor-pointer items-center gap-0.5 rounded-sm text-muted-foreground hover:text-foreground"
          onClick={() => props.onOpenThread(item.threadId)}
        >
          <T>Open thread</T>
          <ArrowUpRightIcon className="size-3" aria-hidden />
        </button>
        <span className="sr-only">{gt`Room timeline message`}</span>
      </div>
      <p
        className={[
          "max-w-prose whitespace-pre-wrap break-words text-sm",
          bot ? "text-muted-foreground" : "text-foreground",
        ].join(" ")}
      >
        {item.text}
      </p>
    </div>
  );
}
