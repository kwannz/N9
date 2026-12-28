// 职责：一个房间的完整视图：成员名册与线程状态、合流时间线、待审批提议、上下文面板、停止/恢复与归档/还原/删除；并跳转到成员线程或消息。
// 边界：只消费 rooms 的读模型与 stop/resume/archive/unarchive/delete/acceptPending/removeMemberInstance 命令；上下文面板自带读写命令。
// 不变量：时间线按 mergeRoomTimeline 排序去重；被移除成员在撤回期内已从名册与候选中消失；仅当前 epoch 的提议可接受或忽略；
//         已归档房间只读，只能还原或删除。
import {
  roomProjectBinding,
  type EnvironmentId,
  type MessageId,
  type ProjectId,
  type RoomId,
  type RoomMember,
  type RoomMemberInstanceId,
  type RoomTimeline,
  type RoomTimelineItem,
  type ScopedThreadRef,
  type ThreadId,
} from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import {
  mergeRoomTimelineIncrement,
  roomMemberThreadIds,
  roomMemberThreadState,
  roomMountedFolders,
  roomOrchestration,
  roomThreadOpenable,
  roomTimelineAfterSequence,
  roomTimelineItemIdentity,
  roomTimelineSignature,
  type RoomInstanceMember,
  type RoomMemberThreadState,
} from "@n9tools/client-runtime/state/rooms";
import type { AsyncResult } from "effect/reactivity";
import { useNavigate } from "@tanstack/react-router";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ArrowUpRightIcon,
  BotIcon,
  FolderIcon,
  HeartPulseIcon,
  MoreHorizontalIcon,
  PanelRightIcon,
  PlayIcon,
  PlusIcon,
  SquareIcon,
  Trash2Icon,
  UserIcon,
} from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { useRightPanelStore } from "../../rightPanelStore";
import { COYOTE_UNDO_GRACE_MS, useCoyoteUndo } from "../../hooks/useCoyoteUndo";
import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { useClientSettings } from "../../hooks/useSettings";
import { ROOM_COMPACT_MAX_WIDTH, useObservedWidth } from "../../hooks/useObservedWidth";
import { useRoomSnapshotRefresh } from "../../hooks/useRoomSnapshotRefresh";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentSnapshotAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { CoyoteUndoBanner } from "../CoyoteUndoBanner";
import { ImpactFrame } from "../ImpactFrame";
import { RelativeTime } from "../RelativeTime";
import { botTemplateEnvironment, fetchTimelineIncrement, roomEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";
import { useDismissedRoomProposals } from "./roomDismissedProposals";
import { RoomContextPanel } from "./RoomContextPanel";
import { roomMemberCurrentFolder } from "./roomContext.logic";
import { RoomHandoffCapsule } from "./RoomHandoffCapsule";
import {
  failOptimisticRoomMessage,
  mergeRoomOptimisticMessages,
  mergeRoomTimeline,
  reclaimDeliveredOptimisticMessages,
  roomCoyoteTarget,
  roomTimelineTailKey,
  settleOptimisticRoomMessage,
  type OptimisticRoomMessage,
  type RoomCoyoteAction,
} from "./roomTimeline.logic";
import { RoomComposer } from "./RoomComposer";
import { setThreadWorkspaceMode } from "../chat/workspaceModeStore";

const HIGHLIGHT_MS = 1_400;

const ALWAYS_ALLOWED = Atom.make(true);
const permissionAtomFor = (
  command: { readonly permissionAtom?: (environmentId: EnvironmentId) => Atom.Atom<boolean> },
  environmentId: EnvironmentId,
) => command.permissionAtom?.(environmentId) ?? ALWAYS_ALLOWED;

/** The cursor pages fetched since the window loaded, with the room state the server sent. */
interface RoomTimelineTail {
  readonly roomId: RoomId;
  readonly items: ReadonlyArray<RoomTimelineItem>;
  readonly room: RoomTimeline["room"];
  readonly members: RoomTimeline["members"];
  readonly state: RoomTimeline["state"];
  readonly fetchedAt: number;
}

/** What the next cursor page merges into: the newest window, and when that window landed. */
interface RoomTimelineWindow {
  readonly roomId: RoomId;
  readonly items: ReadonlyArray<RoomTimelineItem>;
  readonly timelineUpdatedAt: number;
}

const timelineRowKey = (item: RoomTimelineItem, highlight: { messageId: string; nonce: number }) =>
  item.type === "message"
    ? `message:${item.messageId}:${item.messageId === highlight.messageId ? highlight.nonce : 0}`
    : item.type === "proposal"
      ? `proposal:${item.delivery.deliveryId}`
      : roomTimelineItemIdentity(item);

type MemberStatus = "attention" | "working" | "idle" | "stalled" | "crashed";

function groupEngineModeLabel(
  mode: "free_form" | "moderated" | "round_robin",
  resolve: ReturnType<typeof useMessages>,
): string {
  if (mode === "moderated") return resolve(msg("Moderated"));
  if (mode === "round_robin") return resolve(msg("Round robin"));
  return resolve(msg("Free form"));
}

/** The server's health wins when it reports trouble; otherwise the live thread state is fresher. */
function memberStatus(
  member: RoomMember,
  threadState: RoomMemberThreadState | null,
): MemberStatus | null {
  if (member.health === "stalled" || member.health === "crashed") return member.health;
  if (member.health === "waiting") return "attention";
  if (threadState !== null) {
    return threadState.needsAttention ? "attention" : threadState.active ? "working" : "idle";
  }
  return member.health === undefined ? null : member.health;
}

export function RoomView(props: {
  readonly environmentId: EnvironmentId;
  readonly roomId: RoomId;
  readonly onAddMember: () => void;
  /** Called once the room is deleted, so the host can move off it. */
  readonly onDeleted: () => void;
  readonly compact?: boolean;
  readonly hostPanelRef?: ScopedThreadRef;
  /** Opens the context panel focused on this member's settings editor. */
  readonly openContextForMemberId?: string | null | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const view = useOwnerWindow();
  const navigate = useNavigate();
  const [roomRootRef, roomCompact] = useObservedWidth<HTMLDivElement>(ROOM_COMPACT_MAX_WIDTH);
  const compactLayout = props.compact === true || roomCompact;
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
  const templatesQuery = useEnvironmentQuery(
    botTemplateEnvironment.list({ environmentId: props.environmentId, input: {} }),
  );
  const scheduledTasksQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId: props.environmentId, input: {} }),
    m,
  );
  const activeScheduledTaskCount = (scheduledTasksQuery.data?.tasks ?? []).filter(
    (task) => task.roomId === props.roomId && task.enabled,
  ).length;
  const stop = useAtomCommand(roomEnvironment.stop, { reportFailure: false });
  const resume = useAtomCommand(roomEnvironment.resume, { reportFailure: false });
  const archive = useAtomCommand(roomEnvironment.archive, { reportFailure: false });
  const unarchive = useAtomCommand(roomEnvironment.unarchive, { reportFailure: false });
  const deleteRoom = useAtomCommand(roomEnvironment.delete, { reportFailure: false });
  const acceptPending = useAtomCommand(roomEnvironment.acceptPending, { reportFailure: false });
  const removeMemberInstance = useAtomCommand(roomEnvironment.removeMemberInstance, {
    reportFailure: false,
  });
  const fetchIncrement = useAtomCommand(fetchTimelineIncrement, { reportFailure: false });
  // 操作类与成员管理类写操作分别按各自命令的 permissionAtom 门控。
  const canOperate = useAtomValue(roomEnvironment.postMessage.permissionAtom(props.environmentId));
  const canInstantiate = useAtomValue(
    permissionAtomFor(roomEnvironment.instantiateMember, props.environmentId),
  );
  const canArchive = useAtomValue(permissionAtomFor(roomEnvironment.archive, props.environmentId));
  const canUnarchive = useAtomValue(
    permissionAtomFor(roomEnvironment.unarchive, props.environmentId),
  );
  const canDeleteRoom = useAtomValue(
    permissionAtomFor(roomEnvironment.delete, props.environmentId),
  );
  const canRemoveMember = useAtomValue(
    permissionAtomFor(roomEnvironment.removeMemberInstance, props.environmentId),
  );
  const { dismissed, dismiss, restore } = useDismissedRoomProposals();
  const [showIgnored, setShowIgnored] = useState(false);
  const [contextOpen, setContextOpen] = useState(
    () => props.openContextForMemberId !== undefined && props.openContextForMemberId !== null,
  );
  const showMemberRoster = props.compact === true;
  const contextPanelId = useId();
  const roomHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const [highlight, setHighlight] = useState<{
    readonly messageId: string;
    readonly nonce: number;
  }>({ messageId: "", nonce: 0 });
  const [acceptedProposals, setAcceptedProposals] = useState<ReadonlySet<string>>(() => new Set());
  const [optimisticPosts, setOptimisticPosts] = useState<ReadonlyArray<OptimisticRoomMessage>>([]);
  const [actionError, setActionError] = useState<string | null>(null);
  // The host moves off a deleted room only once its room list reloads; until then reads of it fail.
  const [deleted, setDeleted] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedToBottom = useRef(true);
  const highlightTimer = useRef<number | null>(null);
  const [tail, setTail] = useState<RoomTimelineTail | null>(null);
  const incrementInFlight = useRef(false);
  const pendingIncrement = useRef(false);

  const timeline = timelineQuery.data ?? null;
  // A cursor page read after the window is newer than the window it extends; a full refresh that
  // lands later wins outright, so nothing here shadows fresh server state.
  const tailCurrent = tail !== null && tail.roomId === props.roomId;
  const tailIsNewer = tailCurrent && tail.fetchedAt >= timelineQuery.dataUpdatedAt;
  const room =
    (tailIsNewer ? tail.room : null) ?? timeline?.room ?? summaryQuery.data?.room ?? null;
  const members =
    (tailIsNewer ? tail.members : null) ?? timeline?.members ?? summaryQuery.data?.members ?? [];
  const state =
    (tailIsNewer ? tail.state : null) ?? timeline?.state ?? summaryQuery.data?.state ?? null;
  const windowItems = timeline?.items ?? [];
  const serverItems = tailIsNewer ? tail.items : windowItems;
  const refreshTimeline = timelineQuery.refresh;
  const refreshSummary = summaryQuery.refresh;
  const latestItemsRef = useRef<RoomTimelineWindow>({
    roomId: props.roomId,
    items: serverItems,
    timelineUpdatedAt: timelineQuery.dataUpdatedAt,
  });

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- the next cursor page merges into the newest window, not the one this render captured
  useEffect(() => {
    latestItemsRef.current = {
      roomId: props.roomId,
      items: serverItems,
      timelineUpdatedAt: timelineQuery.dataUpdatedAt,
    };
  }, [props.roomId, serverItems, timelineQuery.dataUpdatedAt]);

  // The cursor moves with every delivery, so a query per cursor would keep a cache entry per
  // message: the increment is a one-shot command merged into what this view already shows.
  const refreshFromCursor = async (): Promise<boolean> => {
    if (incrementInFlight.current) {
      // A read is already running: fold this request into one trailing pass instead of paying for a
      // second request that would read the same cursor.
      pendingIncrement.current = true;
      return true;
    }
    incrementInFlight.current = true;
    // Every pass exits by returning, so the flag is the loop's own condition.
    while (incrementInFlight.current) {
      pendingIncrement.current = false;
      const latest = latestItemsRef.current;
      const requestRoomId = latest.roomId;
      const baseTimelineUpdatedAt = latest.timelineUpdatedAt;
      const cursor = roomTimelineAfterSequence(latest.items);
      if (cursor === undefined) {
        incrementInFlight.current = false;
        return false;
      }
      const result = await fetchIncrement({
        environmentId: props.environmentId,
        input: { roomId: requestRoomId, afterSequence: cursor },
      });
      if (result._tag === "Failure") {
        pendingIncrement.current = false;
        incrementInFlight.current = false;
        return false;
      }
      if (latestItemsRef.current.roomId !== requestRoomId) {
        // The window now shows another room: this page belongs to the one the user left.
        pendingIncrement.current = false;
        incrementInFlight.current = false;
        return false;
      }
      if (latestItemsRef.current.timelineUpdatedAt !== baseTimelineUpdatedAt) {
        // A full window landed while this page was in flight: it already carries the newest state,
        // so the older page must not overwrite it. A queued request still merges into that window.
        if (pendingIncrement.current) continue;
        setTail(null);
        incrementInFlight.current = false;
        return true;
      }
      const delta = result.value;
      const nextItems = mergeRoomTimelineIncrement(latestItemsRef.current.items, delta.items);
      // The trailing pass reads this cursor and baseline, so the ref moves before the render does.
      latestItemsRef.current = {
        roomId: requestRoomId,
        items: nextItems,
        timelineUpdatedAt: baseTimelineUpdatedAt,
      };
      setTail({
        roomId: requestRoomId,
        items: nextItems,
        room: delta.room,
        members: delta.members,
        state: delta.state,
        fetchedAt: Date.now(),
      });
      setOptimisticPosts((current) =>
        reclaimDeliveredOptimisticMessages(current, nextItems, requestRoomId),
      );
      // `rooms.get` backs the fallback room/member view and the context panel's summary refresh.
      if (delta.items.length > 0) refreshSummary();
      if (!pendingIncrement.current) {
        incrementInFlight.current = false;
        return true;
      }
    }
    // Unreachable while the flag is only cleared on the returns above; a cleared read is owed one.
    return false;
  };

  // The server pushes events into member threads, not into rooms: a room re-reads when the shell
  // snapshot's signature moves, and when its window comes back. No timer, no idle traffic.
  useRoomSnapshotRefresh({
    signature: roomTimelineSignature(snapshot, members),
    refresh: () => {
      void refreshFromCursor().then((incremented) => {
        if (incremented) return;
        refreshTimeline();
        refreshSummary();
      });
    },
    enabled: members.length > 0 && !deleted,
  });

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- clears the jump highlight after its one-shot impact
  useEffect(
    () => () => {
      if (highlightTimer.current !== null) view.clearTimeout(highlightTimer.current);
    },
    [view],
  );

  const run = async <A, E>(operation: () => Promise<AsyncResult.AsyncResult<A, E>>) => {
    setActionError(null);
    const result = await operation();
    const failure = roomCommandFailure(result);
    if (failure !== null) setActionError(failure);
    return failure === null;
  };

  const removeMemberNow = async (roomId: RoomId, instanceId: RoomMemberInstanceId) => {
    await run(() =>
      removeMemberInstance({
        environmentId: props.environmentId,
        input: { roomId, instanceId },
      }),
    );
  };
  const stopNow = async (roomId: RoomId) => {
    await run(() => stop({ environmentId: props.environmentId, input: { roomId } }));
  };
  const commitAction = (action: RoomCoyoteAction) => {
    const target = roomCoyoteTarget(action);
    if (target.kind === "stop") void stopNow(target.roomId);
    else void removeMemberNow(target.roomId, target.instanceId);
  };
  const coyote = useCoyoteUndo<RoomCoyoteAction>(commitAction);
  /** Only one action can wait for undo, so a second one flushes the first atomically. */
  const armAction = (action: RoomCoyoteAction) => {
    coyote.arm(action, { flushPrevious: true });
  };
  const discardPendingPinRemoval = useRef<((roomId: RoomId) => (() => void) | null) | null>(null);
  const armedAction = coyote.state.status === "armed" ? coyote.state.action : null;
  const pendingAction = armedAction?.roomId === props.roomId ? armedAction : null;
  const pendingMemberId = pendingAction?.kind === "removeMember" ? pendingAction.memberId : null;
  const stopPending = pendingAction?.kind === "stop";
  const visibleMembers = members.filter((member) => member.memberId !== pendingMemberId);
  const items = mergeRoomTimeline({
    members,
    items: serverItems,
    ...(state === null ? {} : { epoch: state.epoch }),
  });
  const threadedItems = mergeRoomOptimisticMessages(items, optimisticPosts, props.roomId);
  const proposalCount = threadedItems.filter(
    (item) =>
      item.type === "proposal" &&
      !acceptedProposals.has(item.delivery.deliveryId) &&
      dismissed.has(item.delivery.deliveryId),
  ).length;
  const visibleItems = threadedItems.filter(
    (item) =>
      (showIgnored || item.type !== "proposal" || !dismissed.has(item.delivery.deliveryId)) &&
      (item.type !== "proposal" || !acceptedProposals.has(item.delivery.deliveryId)),
  );
  const tailKey = roomTimelineTailKey(visibleItems);
  // P62-L03: follow the tail's identity and order, not the item count, and only while the reader
  // is already at the bottom.
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- keeps the scroll container pinned to the newest room message
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element === null || !pinnedToBottom.current) return;
    element.scrollTop = element.scrollHeight;
  }, [
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- reruns when the merged timeline's last item changes
    tailKey,
  ]);

  if (deleted) return null;
  if (room === null || state === null) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
        {summaryQuery.error ?? timelineQuery.error ?? <T>Loading the room…</T>}
      </div>
    );
  }

  const archived = room.archivedAt !== null;
  const legacyRoom = roomProjectBinding(room) !== "project";
  // The server refuses every room write while archived or unbound legacy; only lifecycle stays.
  const canChange = canOperate && !archived && !legacyRoom;
  const deleteNow = async () => {
    const confirmMessage =
      activeScheduledTaskCount > 0
        ? gt`Delete ${{ name: room.name }}? Its timeline and Context Hub data are removed permanently. Member threads remain as read-only archived records, and ${plural({ count: activeScheduledTaskCount }, { one: part`${{ count: activeScheduledTaskCount }} active scheduled task`, other: part`${{ count: activeScheduledTaskCount }} active scheduled tasks` })} targeting this room will be paused.`
        : gt`Delete ${{ name: room.name }}? Its timeline and Context Hub data are removed permanently. Member threads remain as read-only archived records.`;
    const confirmed = await (requestConfirmDialog(
      confirmMessage,
      { variant: "destructive" },
      view,
    ) ?? Promise.resolve(false));
    if (!confirmed) return;
    const succeeded = await run(() =>
      deleteRoom({ environmentId: props.environmentId, input: { roomId: props.roomId } }),
    );
    if (!succeeded) return;
    setDeleted(true);
    props.onDeleted();
  };
  const archiveNow = () => {
    // Archiving stops the room itself, and an archived room refuses member and pin changes.
    const dropped = pendingAction !== null ? coyote.undo() : null;
    const restorePin = discardPendingPinRemoval.current?.(props.roomId) ?? null;
    void run(() =>
      archive({
        environmentId: props.environmentId,
        input: { roomId: props.roomId },
      }),
    ).then((wasArchived) => {
      // The room stays open, so the dropped actions are still wanted.
      if (wasArchived) return;
      if (dropped !== null) coyote.restore(dropped);
      restorePin?.();
    });
  };
  const threadTitle = (threadId: string) =>
    snapshot?.threads.find((thread) => thread.id === threadId)?.title ?? null;
  const folderName = (projectId: ProjectId) =>
    snapshot?.projects.find((project) => project.id === projectId)?.title ??
    m(msg("Unavailable folder"));
  const folderCount = roomMountedFolders(room).length;
  const projectBinding = roomProjectBinding(room);
  const boundProject =
    projectBinding === "project"
      ? (snapshot?.projects.find((project) => project.id === room.projectId) ?? null)
      : null;
  const boundProjectArchived = projectBinding === "project" && boundProject?.archivedAt != null;
  const templateHeadById = new Map(
    (templatesQuery.data?.templates ?? [])
      .filter((template) => template.status === "active")
      .map((template) => [template.templateId, template.headVersion]),
  );
  const orchestration = roomOrchestration(room);
  const memberName = (memberId: string) =>
    members.find((member) => member.memberId === memberId)?.name ?? memberId;
  const threadCanOpen = (threadId: string, openable?: boolean | undefined) =>
    roomThreadOpenable(threadId, room, openable);
  const openThread = (threadId: string) => {
    if (!threadCanOpen(threadId)) return;
    if (props.hostPanelRef !== undefined) {
      useRightPanelStore.getState().openThread(props.hostPanelRef, threadId as ThreadId);
      return;
    }
    const member = visibleMembers.find(
      (candidate) =>
        candidate.kind === "bot" && roomMemberThreadIds(candidate).includes(threadId as ThreadId),
    );
    if (member !== undefined) {
      void navigate({
        to: "/rooms/$roomId",
        params: { roomId: props.roomId },
        search: {
          env: props.environmentId,
          member: member.memberId,
          thread: threadId,
        },
      });
      return;
    }
    // The thread may be the one behind this room, or remembered in another mode.
    setThreadWorkspaceMode(
      { environmentId: props.environmentId, threadId: threadId as ThreadId },
      "coding",
    );
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: props.environmentId, threadId: threadId as ThreadId },
    });
  };
  const jumpToMessage = (messageId: string) => {
    const element = scrollRef.current?.querySelector(`[data-room-message-id="${messageId}"]`);
    if (element === null || element === undefined) return;
    // Pinning is released so a new delivery does not snap the view away from the source message.
    pinnedToBottom.current = false;
    setHighlight((current) => ({ messageId, nonce: current.nonce + 1 }));
    element.scrollIntoView({ block: "center" });
    if (highlightTimer.current !== null) view.clearTimeout(highlightTimer.current);
    highlightTimer.current = view.setTimeout(() => {
      highlightTimer.current = null;
      setHighlight({ messageId: "", nonce: 0 });
    }, HIGHLIGHT_MS);
  };
  const accept = async (deliveryId: MessageId) => {
    pinnedToBottom.current = true;
    setAcceptedProposals((current) => new Set([...current, deliveryId]));
    const ok = await run(() =>
      acceptPending({
        environmentId: props.environmentId,
        input: { roomId: props.roomId, deliveryId },
      }),
    );
    if (ok) return;
    setAcceptedProposals((current) => {
      const next = new Set(current);
      next.delete(deliveryId);
      return next;
    });
  };
  const startPost = (text: string): string => {
    const host = members.find((member) => member.kind === "human");
    const localId = `post-${optimisticPosts.length}-${Date.now()}`;
    let afterOrder = -Infinity;
    let afterUtteranceNumber = -Infinity;
    for (const item of items) {
      if (item.type !== "message") continue;
      afterOrder = Math.max(afterOrder, item.order);
      if (item.utteranceNumber !== undefined) {
        afterUtteranceNumber = Math.max(afterUtteranceNumber, item.utteranceNumber);
      }
    }
    setOptimisticPosts((current) => [
      ...reclaimDeliveredOptimisticMessages(current, items, props.roomId),
      {
        roomId: props.roomId,
        localId,
        threadId: host?.threadId ?? "",
        author: { kind: "human", name: host?.name ?? "" },
        text,
        createdAt: new Date().toISOString(),
        afterOrder,
        afterUtteranceNumber,
      },
    ]);
    pinnedToBottom.current = true;
    return localId;
  };
  const failPost = (localId: string) => {
    setOptimisticPosts((current) =>
      failOptimisticRoomMessage(current, localId, latestItemsRef.current.items, props.roomId),
    );
  };
  const settlePost = async (localId: string, utteranceNumber?: number) => {
    setOptimisticPosts((current) =>
      settleOptimisticRoomMessage(
        current,
        localId,
        latestItemsRef.current.items,
        props.roomId,
        utteranceNumber,
      ),
    );
    const incremented = await refreshFromCursor();
    if (!incremented) {
      refreshTimeline();
      refreshSummary();
    }
    setOptimisticPosts((current) =>
      reclaimDeliveredOptimisticMessages(current, latestItemsRef.current.items, props.roomId),
    );
  };

  const actionLabelClass = compactLayout ? "sr-only" : undefined;
  const replyPolicy =
    orchestration.mode === "router" ? orchestration.replyPolicy : room.replyPolicy;
  const backgroundInert = compactLayout && contextOpen;
  return (
    <div ref={roomRootRef} className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        inert={backgroundInert}
        className={
          props.compact
            ? "flex min-w-0 flex-col gap-1.5 border-b border-border/60 px-3 py-2"
            : "flex min-w-0 flex-col gap-2 border-b border-border/60 px-4 py-3"
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <h1
            ref={roomHeadingRef}
            tabIndex={-1}
            className={
              props.compact
                ? "min-w-24 flex-1 truncate whitespace-nowrap font-semibold text-sm outline-none"
                : "min-w-24 flex-1 truncate whitespace-nowrap font-semibold text-lg outline-none"
            }
          >
            {room.name}
          </h1>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="compact"
              variant="outline"
              aria-expanded={contextOpen}
              aria-controls={contextOpen ? contextPanelId : undefined}
              aria-label={gt`Folders`}
              title={gt`Folders`}
              onClick={() => setContextOpen(true)}
            >
              <FolderIcon aria-hidden />
              <span className={actionLabelClass}>
                <T>Folders</T>
              </span>
              <span className="text-muted-foreground tabular-nums">{folderCount}</span>
            </Button>
            <Button
              size="compact"
              variant={contextOpen ? "secondary" : "outline"}
              aria-expanded={contextOpen}
              aria-controls={contextOpen ? contextPanelId : undefined}
              aria-label={gt`Context`}
              title={gt`Context`}
              onClick={() => setContextOpen((open) => !open)}
            >
              <PanelRightIcon aria-hidden />
              <span className={actionLabelClass}>
                <T>Context</T>
              </span>
            </Button>
            {archived ? (
              <>
                <Button
                  size="compact"
                  disabled={!canUnarchive}
                  aria-label={gt`Restore`}
                  title={gt`Restore`}
                  onClick={() =>
                    void run(() =>
                      unarchive({
                        environmentId: props.environmentId,
                        input: { roomId: props.roomId },
                      }),
                    )
                  }
                >
                  <ArchiveRestoreIcon aria-hidden />
                  <span className={actionLabelClass}>
                    <T context="verb, bring an archived room back">Restore</T>
                  </span>
                </Button>
                <Button
                  size="compact"
                  variant="destructive-outline"
                  disabled={!canDeleteRoom}
                  aria-label={gt`Delete`}
                  title={gt`Delete`}
                  onClick={() => void deleteNow()}
                >
                  <Trash2Icon aria-hidden />
                  <span className={actionLabelClass}>
                    <T>Delete</T>
                  </span>
                </Button>
              </>
            ) : (
              <>
                {!legacyRoom ? (
                  <Button
                    size="compact"
                    variant="outline"
                    disabled={!canInstantiate}
                    aria-label={gt`Add member`}
                    title={gt`Add member`}
                    onClick={props.onAddMember}
                  >
                    <PlusIcon aria-hidden />
                    <span className={actionLabelClass}>
                      <T>Add member</T>
                    </span>
                  </Button>
                ) : null}
                {state.paused ? (
                  <Button
                    size="compact"
                    disabled={!canOperate || legacyRoom}
                    aria-label={gt`Resume`}
                    title={gt`Resume`}
                    onClick={() =>
                      void run(() =>
                        resume({
                          environmentId: props.environmentId,
                          input: { roomId: props.roomId },
                        }),
                      )
                    }
                  >
                    <PlayIcon aria-hidden />
                    <span className={actionLabelClass}>
                      <T>Resume</T>
                    </span>
                  </Button>
                ) : (
                  <Button
                    size="compact"
                    variant="outline"
                    disabled={!canOperate || stopPending}
                    aria-label={gt`Stop`}
                    title={gt`Stop`}
                    onClick={() => armAction({ kind: "stop", roomId: props.roomId })}
                  >
                    <SquareIcon aria-hidden />
                    <span className={actionLabelClass}>
                      <T>Stop</T>
                    </span>
                  </Button>
                )}
                <Menu>
                  <MenuTrigger
                    render={
                      <Button
                        size="compact"
                        variant="outline"
                        aria-label={gt`More room actions`}
                        title={gt`More room actions`}
                        disabled={!canArchive && !canDeleteRoom}
                      />
                    }
                  >
                    <MoreHorizontalIcon aria-hidden />
                    <span className="sr-only">
                      <T>More room actions</T>
                    </span>
                  </MenuTrigger>
                  <MenuPopup align="end">
                    <MenuItem disabled={!canArchive} onClick={archiveNow}>
                      <ArchiveIcon aria-hidden />
                      <T>Archive</T>
                    </MenuItem>
                    <MenuItem
                      variant="destructive"
                      disabled={!canDeleteRoom}
                      onClick={() => void deleteNow()}
                    >
                      <Trash2Icon aria-hidden />
                      <T>Delete permanently</T>
                    </MenuItem>
                  </MenuPopup>
                </Menu>
              </>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {orchestration.mode === "router" ? (
            <span>
              <T>Router</T> ·{" "}
              {orchestration.replyPolicy === "mentions" ? (
                <T>Only @-mentioned bots reply</T>
              ) : (
                <T>Every bot member replies</T>
              )}
            </span>
          ) : (
            <>
              <span>
                <T>Group engine</T> · {groupEngineModeLabel(orchestration.engineMode, m)}
              </span>
              <span>
                {orchestration.moderatorInstanceId === null
                  ? m(msg("No moderator"))
                  : m(
                      msg`Moderator: ${{ name: members.find((member) => member.instanceId === orchestration.moderatorInstanceId)?.name ?? orchestration.moderatorInstanceId }}`,
                    )}
              </span>
              <span>
                {m(msg`Max turns per round: ${{ count: orchestration.maxTurnsPerRound }}`)}
              </span>
            </>
          )}
          <span>
            {m(msg`Handoffs ${{ count: state.handoffCount }} of ${{ limit: state.handoffLimit }}`)}
          </span>
          <span>
            {archived ? (
              <T>Archived</T>
            ) : stopPending ? (
              <T>Stopping…</T>
            ) : state.paused ? (
              <T>Stopped</T>
            ) : (
              <T>Active</T>
            )}
          </span>
          {projectBinding === "project" ? (
            <span
              data-room-project={room.projectId}
              className={
                boundProjectArchived
                  ? "rounded-full bg-warning/15 px-1.5 py-0.5 text-warning-foreground"
                  : undefined
              }
            >
              {boundProject?.title ?? m(msg("Unavailable project"))}
              {boundProjectArchived ? (
                <>
                  {" · "}
                  <T>Project archived</T>
                </>
              ) : null}
            </span>
          ) : (
            <button
              type="button"
              data-room-legacy
              className="cursor-pointer rounded-full bg-muted px-1.5 py-0.5 text-muted-foreground hover:text-foreground"
              onClick={() => setContextOpen(true)}
            >
              <T>Legacy room · bind to a project</T>
            </button>
          )}
        </div>
        {showMemberRoster ? (
          <ul
            aria-label={gt`Room members`}
            className={
              props.compact
                ? "flex min-w-0 flex-nowrap gap-1 overflow-x-auto pb-0.5"
                : "flex min-w-0 flex-nowrap gap-1.5 overflow-x-auto pb-0.5"
            }
          >
            {visibleMembers.map((member) => {
              const folderThreads = member.threads
                .filter((thread) => threadCanOpen(thread.threadId))
                .map((thread) => ({
                  threadId: thread.threadId,
                  folder: folderName(thread.projectId),
                }));
              const primaryThreadId = threadCanOpen(member.threadId)
                ? member.threadId
                : (folderThreads[0]?.threadId ?? null);
              const instanceId = member.instanceId;
              return (
                <li key={member.memberId} className="shrink-0">
                  <MemberChip
                    member={member}
                    pinnedVersion={member.pinnedVersion}
                    updateAvailable={
                      (member.sourceBotId ?? null) === null &&
                      member.templateId !== undefined &&
                      member.pinnedVersion !== undefined &&
                      (templateHeadById.get(member.templateId) ?? 0) > member.pinnedVersion
                    }
                    currentFolder={
                      folderCount > 1 && member.kind === "bot"
                        ? folderName(roomMemberCurrentFolder(member, room))
                        : null
                    }
                    folderThreads={folderThreads}
                    onOpenFolderThread={openThread}
                    threadTitle={primaryThreadId === null ? null : threadTitle(primaryThreadId)}
                    threadState={roomMemberThreadState(snapshot, member)}
                    currentHost={
                      props.compact === true &&
                      props.hostPanelRef !== undefined &&
                      member.threadId === props.hostPanelRef.threadId
                    }
                    onOpenThread={
                      primaryThreadId === null ? null : () => openThread(primaryThreadId)
                    }
                    onRemove={
                      member.kind === "bot" &&
                      canRemoveMember &&
                      !archived &&
                      !legacyRoom &&
                      instanceId !== undefined
                        ? () =>
                            armAction({
                              kind: "removeMember",
                              roomId: props.roomId,
                              memberId: member.memberId,
                              instanceId,
                              name: member.name,
                            })
                        : null
                    }
                  />
                </li>
              );
            })}
          </ul>
        ) : null}
        {pendingAction === null ? null : (
          <CoyoteUndoBanner graceMs={COYOTE_UNDO_GRACE_MS} onUndo={() => coyote.undo()}>
            {pendingAction.kind === "stop" ? (
              <T>Stopping the room. Undo keeps it running.</T>
            ) : (
              m(msg`${{ name: pendingAction.name }} will leave the room.`)
            )}
          </CoyoteUndoBanner>
        )}
        {timelineQuery.error === null ? null : (
          <p role="alert" className="text-sm text-destructive">
            {timelineQuery.error}
          </p>
        )}
        {actionError === null ? null : (
          <p role="alert" className="text-sm text-destructive">
            {actionError}
          </p>
        )}
      </div>
      <div className="flex min-h-0 min-w-0 flex-1">
        <div
          inert={backgroundInert}
          className={
            compactLayout
              ? "flex min-h-0 min-w-0 flex-1 flex-col"
              : "flex min-h-0 min-w-80 flex-1 flex-col"
          }
        >
          <div
            ref={scrollRef}
            className={
              props.compact
                ? "flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-3 py-2"
                : "flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-4"
            }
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
                  key={timelineRowKey(item, highlight)}
                  item={item}
                  members={visibleMembers}
                  ignored={item.type === "proposal" && dismissed.has(item.delivery.deliveryId)}
                  highlighted={item.type === "message" && item.messageId === highlight.messageId}
                  impactNonce={
                    item.type === "message" && item.messageId === highlight.messageId
                      ? highlight.nonce
                      : 0
                  }
                  memberName={memberName}
                  canAccept={
                    canChange && (item.type !== "proposal" || item.delivery.epoch === state.epoch)
                  }
                  canOpenThread={threadCanOpen}
                  onOpenThread={openThread}
                  onAccept={(deliveryId) => void accept(deliveryId)}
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
            members={visibleMembers}
            routingMode={orchestration.mode}
            replyPolicy={replyPolicy}
            paused={state.paused}
            archived={archived}
            legacy={legacyRoom}
            canPost={canChange}
            onPostStart={startPost}
            onPostFailed={failPost}
            onPostSettled={settlePost}
          />
        </div>
        {contextOpen ? (
          compactLayout ? (
            <div
              data-room-context-overlay=""
              role="presentation"
              className="absolute inset-0 z-20 flex justify-end bg-background/40"
              onClick={() => setContextOpen(false)}
            >
              <div
                className="flex h-full min-w-0 max-w-[92%] shadow-2xl"
                onClick={(event) => event.stopPropagation()}
              >
                <RoomContextPanel
                  id={contextPanelId}
                  environmentId={props.environmentId}
                  roomId={props.roomId}
                  room={room}
                  members={visibleMembers}
                  items={items}
                  canEdit={!archived}
                  discardPendingPinRemoval={discardPendingPinRemoval}
                  compact
                  fallbackFocusRef={roomHeadingRef}
                  onClose={() => setContextOpen(false)}
                  onJumpToTimeline={jumpToMessage}
                  onOpenThread={openThread}
                  onOpenMemberSession={(memberId) =>
                    void navigate({
                      to: "/rooms/$roomId",
                      params: { roomId: props.roomId },
                      search: { env: props.environmentId, member: memberId },
                    })
                  }
                  onRemoveMember={
                    canRemoveMember && !archived && !legacyRoom
                      ? (member: RoomInstanceMember) =>
                          armAction({
                            kind: "removeMember",
                            roomId: props.roomId,
                            memberId: member.memberId,
                            instanceId: member.instanceId,
                            name: member.name,
                          })
                      : undefined
                  }
                  focusMemberId={props.openContextForMemberId}
                />
              </div>
            </div>
          ) : (
            <RoomContextPanel
              id={contextPanelId}
              environmentId={props.environmentId}
              roomId={props.roomId}
              room={room}
              members={visibleMembers}
              items={items}
              canEdit={!archived}
              discardPendingPinRemoval={discardPendingPinRemoval}
              onClose={() => setContextOpen(false)}
              onJumpToTimeline={jumpToMessage}
              onOpenThread={openThread}
              onOpenMemberSession={(memberId) =>
                void navigate({
                  to: "/rooms/$roomId",
                  params: { roomId: props.roomId },
                  search: { env: props.environmentId, member: memberId },
                })
              }
              onRemoveMember={
                canRemoveMember && !archived && !legacyRoom
                  ? (member: RoomInstanceMember) =>
                      armAction({
                        kind: "removeMember",
                        roomId: props.roomId,
                        memberId: member.memberId,
                        instanceId: member.instanceId,
                        name: member.name,
                      })
                  : undefined
              }
              focusMemberId={props.openContextForMemberId}
            />
          )
        ) : null}
      </div>
    </div>
  );
}

function MemberChip(props: {
  readonly member: RoomMember;
  readonly pinnedVersion: number | undefined;
  readonly updateAvailable: boolean;
  /** The folder the bot works in now; null when the room has a single folder. */
  readonly currentFolder: string | null;
  readonly folderThreads: ReadonlyArray<{ readonly threadId: ThreadId; readonly folder: string }>;
  readonly onOpenFolderThread: (threadId: ThreadId) => void;
  readonly threadTitle: string | null;
  readonly threadState: RoomMemberThreadState | null;
  readonly currentHost?: boolean;
  readonly onOpenThread: (() => void) | null;
  readonly onRemove: (() => void) | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const lastActivity = useRelativeTimeState(props.member.lastActivityAt ?? null);
  const status = memberStatus(props.member, props.threadState);
  const statusLabel =
    status === "attention"
      ? gt`Needs attention`
      : status === "working"
        ? gt`Working now`
        : status === "stalled"
          ? gt`Stalled`
          : status === "crashed"
            ? gt`Crashed`
            : gt`Idle`;
  const statusDescription =
    lastActivity.status === "relative"
      ? m(msg`${{ status: statusLabel }} · last activity ${{ time: lastActivity.label }}`)
      : statusLabel;
  const nextHeartbeat =
    props.member.heartbeat?.enabled === true && props.member.nextHeartbeatAt !== undefined
      ? formatUpcomingTimestamp(props.member.nextHeartbeatAt, timestampFormat)
      : null;
  const label = (
    <>
      {props.member.kind === "bot" ? (
        <BotIcon className="size-3 shrink-0" aria-hidden />
      ) : (
        <UserIcon className="size-3 shrink-0" aria-hidden />
      )}
      <span className="truncate font-medium">{props.member.name}</span>
      {props.pinnedVersion === undefined ? null : (
        <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
          {`v${props.pinnedVersion}`}
        </span>
      )}
      {props.updateAvailable ? (
        <span className="shrink-0 rounded-full bg-info/10 px-1.5 py-0.5 text-3xs text-info-foreground">
          <T>Update available</T>
        </span>
      ) : null}
      {props.currentFolder === null ? null : (
        <span className="inline-flex max-w-32 shrink-0 items-center gap-0.5 text-muted-foreground">
          <FolderIcon className="size-3 shrink-0" aria-hidden />
          <span className="truncate" aria-hidden>
            {props.currentFolder}
          </span>
          <span className="sr-only">{m(msg`Works in ${{ folder: props.currentFolder }}`)}</span>
        </span>
      )}
      {status === null ? null : (
        <SharedTooltipTrigger
          label={statusDescription}
          render={
            <span
              role="img"
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                (status === "attention" || status === "stalled") && "bg-warning",
                status === "working" && "bg-info",
                status === "idle" && "bg-muted-foreground/40",
                status === "crashed" && "bg-destructive",
              )}
              aria-label={statusDescription}
            />
          }
        />
      )}
      {status === "stalled" || status === "crashed" ? (
        <span className={status === "crashed" ? "shrink-0 text-destructive" : "shrink-0"}>
          {statusLabel}
        </span>
      ) : null}
      {nextHeartbeat === null ? null : (
        <SharedTooltipTrigger
          label={m(msg`Next heartbeat ${{ time: nextHeartbeat }}`)}
          render={
            <span
              role="img"
              className="inline-flex shrink-0 items-center text-muted-foreground"
              aria-label={m(msg`Next heartbeat ${{ time: nextHeartbeat }}`)}
            />
          }
        >
          <HeartPulseIcon className="size-3 shrink-0" aria-hidden />
        </SharedTooltipTrigger>
      )}
      {props.threadTitle === null ? null : (
        <span className="max-w-40 truncate text-muted-foreground">{props.threadTitle}</span>
      )}
    </>
  );
  if (props.currentHost === true) {
    return (
      <span
        aria-current="true"
        className="inline-flex max-w-64 items-center gap-1 rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-xs"
      >
        <span className="inline-flex min-w-0 items-center gap-1">{label}</span>
        <span className="shrink-0 text-muted-foreground">
          <T>Current thread</T>
        </span>
      </span>
    );
  }
  return (
    <span className="inline-flex max-w-64 items-center gap-1 rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-xs">
      {props.onOpenThread === null ? (
        <span className="inline-flex min-w-0 items-center gap-1">{label}</span>
      ) : (
        <button
          type="button"
          className="inline-flex min-w-0 cursor-pointer items-center gap-1 text-start"
          aria-label={gt`Open member thread`}
          onClick={props.onOpenThread}
        >
          {label}
        </button>
      )}
      {props.folderThreads.length > 1 ? (
        <Menu>
          <MenuTrigger
            className="cursor-pointer rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
            aria-label={gt`Open member thread`}
          >
            <ArrowUpRightIcon className="size-3" aria-hidden />
          </MenuTrigger>
          <MenuPopup align="start" side="bottom">
            {props.folderThreads.map((thread) => (
              <MenuItem
                key={thread.threadId}
                onClick={() => props.onOpenFolderThread(thread.threadId)}
              >
                <FolderIcon className="size-3.5" aria-hidden />
                {m(msg`Open thread in ${{ folder: thread.folder }}`)}
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      ) : props.onOpenThread === null ? null : (
        <button
          type="button"
          className="cursor-pointer rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
          aria-label={gt`Open member thread`}
          onClick={props.onOpenThread}
        >
          <ArrowUpRightIcon className="size-3" aria-hidden />
        </button>
      )}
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
  readonly impactNonce: number;
  readonly canAccept: boolean;
  readonly memberName: (memberId: string) => string;
  readonly canOpenThread: (threadId: string, openable?: boolean | undefined) => boolean;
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
          : item.kind === "ask_expired"
            ? m(msg("A question expired without an answer."))
            : m(msg("The room is stopped. Reply to continue."))}
      </p>
    );
  }
  if (item.type === "post") {
    // A status post is information only: quieter than a message, with nothing to answer.
    return (
      <div className="flex flex-col gap-0.5 [content-visibility:auto]">
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <BotIcon className="size-3.5" aria-hidden />
          <span className="font-medium text-foreground">{item.author.name}</span>
          <span>{gt`posted a status`}</span>
          <RelativeTime timestamp={item.createdAt} />
        </div>
        <p className="max-w-prose whitespace-pre-wrap break-words text-xs text-muted-foreground">
          {item.text}
        </p>
      </div>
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
        {item.delivery.handoff === undefined ? null : (
          <div className="mt-1.5">
            <RoomHandoffCapsule handoff={item.delivery.handoff} />
          </div>
        )}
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
        "relative flex flex-col gap-1 rounded-md [content-visibility:auto]",
        props.highlighted
          ? "bg-accent/40 ring-1 ring-ring/40 motion-safe:animate-impact-hitstop"
          : "",
      ].join(" ")}
    >
      <ImpactFrame nonce={props.highlighted ? props.impactNonce : 0} />
      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        {bot ? (
          <BotIcon className="size-3.5" aria-hidden />
        ) : (
          <UserIcon className="size-3.5" aria-hidden />
        )}
        <span className="font-medium text-foreground">{item.author.name}</span>
        <RelativeTime timestamp={item.createdAt} />
        {props.canOpenThread(item.threadId, item.openable) ? (
          <button
            type="button"
            className="inline-flex cursor-pointer items-center gap-0.5 rounded-sm text-muted-foreground hover:text-foreground"
            onClick={() => props.onOpenThread(item.threadId)}
          >
            <T>Open thread</T>
            <ArrowUpRightIcon className="size-3" aria-hidden />
          </button>
        ) : null}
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
