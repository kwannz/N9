// 职责：一个房间的完整视图：顶部实时成员状态条、微信群聊风格合流时间线、流式工作态气泡、右侧成员会话抽屉、上下文面板、停止/恢复与归档/还原/删除。
// 边界：只消费 rooms 的读模型与 stop/resume/archive/unarchive/delete/acceptPending/removeMemberInstance 命令；上下文面板自带读写命令。
// 不变量：时间线按 mergeRoomTimeline 排序去重；顶部成员状态条在主视图始终展示；点击成员明细在当前房间右侧抽屉展示不跳页；已归档房间只读。
import {
  roomProjectBinding,
  type EnvironmentId,
  type MessageId,
  type ProjectId,
  type RoomGroupEngineMode,
  type RoomId,
  type RoomMember,
  type RoomMemberInstanceId,
  type RoomOrchestrationPolicy,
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
  roomMountedFolders,
  roomOrchestration,
  roomThreadOpenable,
  roomTimelineAfterSequence,
  roomTimelineItemIdentity,
  roomTimelineSignature,
  type RoomInstanceMember,
} from "@n9tools/client-runtime/state/rooms";
import type { AsyncResult } from "effect/reactivity";
import { useNavigate } from "@tanstack/react-router";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ChevronDownIcon,
  FolderIcon,
  MoreHorizontalIcon,
  PanelRightIcon,
  PlayIcon,
  PlusIcon,
  SquareIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { registerDefaultHarnessExtensions } from "../../harness";
import {
  buildRoomTaskLedgerExtensionTarget,
  ROOM_TASK_LEDGER_EXTENSION_ID,
  roomTaskLedgerSurfaceId,
} from "../../harness/inspector/RoomTaskLedgerPanel";
import { RoomLiveTaskStrip } from "../../harness/tasks/RoomLiveTaskStrip";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { COYOTE_UNDO_GRACE_MS, useCoyoteUndo } from "../../hooks/useCoyoteUndo";
import { ROOM_COMPACT_MAX_WIDTH, useObservedWidth } from "../../hooks/useObservedWidth";
import { useRoomSnapshotRefresh } from "../../hooks/useRoomSnapshotRefresh";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentSnapshotAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { CoyoteUndoBanner } from "../CoyoteUndoBanner";
import { botTemplateEnvironment, fetchTimelineIncrement, roomEnvironment } from "./roomAtoms";
import { buildTimelineRenderRows } from "./roomBubble.logic";
import { roomCommandFailure } from "./roomCommandResult";
import { useDismissedRoomProposals } from "./roomDismissedProposals";
import { RoomActiveRosterStrip } from "./RoomActiveRosterStrip";
import { RoomComposer, type RoomComposerHandle } from "./RoomComposer";
import { type RoomFilePreviewTarget } from "./RoomFilePreviewPane";
import { RoomLiveMemberBubbles } from "./RoomLiveMemberBubbles";
import { RoomMemberSessionDrawer } from "./RoomMemberSessionDrawer";
import { RoomMessageBubble } from "./RoomMessageBubble";
import { RoomRightDrawer, type RoomRightDrawerTab } from "./RoomRightDrawer";
import type { RoomFileQuoteSelection } from "./roomFilePath.logic";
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

interface MemberSessionDrawerState {
  readonly memberId: string;
  readonly threadId: ThreadId | null;
}

const timelineRowKey = (item: RoomTimelineItem, highlight: { messageId: string; nonce: number }) =>
  item.type === "message"
    ? `message:${item.messageId}:${item.messageId === highlight.messageId ? highlight.nonce : 0}`
    : item.type === "proposal"
      ? `proposal:${item.delivery.deliveryId}`
      : roomTimelineItemIdentity(item);

function groupEngineModeLabel(
  mode: "free_form" | "moderated" | "round_robin",
  resolve: ReturnType<typeof useMessages>,
): string {
  if (mode === "moderated") return resolve(msg("Coordinator-led"));
  if (mode === "round_robin") return resolve(msg("Round robin"));
  return resolve(msg("Free form"));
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
  const updateOrchestration = useAtomCommand(roomEnvironment.updateOrchestration, {
    reportFailure: false,
  });
  const fetchIncrement = useAtomCommand(fetchTimelineIncrement, { reportFailure: false });
  // 操作类与成员管理类写操作分别按各自命令的 permissionAtom 门控。
  const canOperate = useAtomValue(roomEnvironment.postMessage.permissionAtom(props.environmentId));
  const canUpdateOrchestration = useAtomValue(
    permissionAtomFor(roomEnvironment.updateOrchestration, props.environmentId),
  );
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
  const [drawerOpen, setDrawerOpen] = useState(
    () => props.openContextForMemberId !== undefined && props.openContextForMemberId !== null,
  );
  const [drawerTab, setDrawerTab] = useState<RoomRightDrawerTab>("context");
  const [tasksFocus, setTasksFocus] = useState<"decisions" | "tasks">("tasks");
  const hostRightPanelState = useRightPanelStore((store) =>
    selectThreadRightPanelState(store.byThreadKey, props.hostPanelRef ?? null),
  );
  const [filePreviewTarget, setFilePreviewTarget] = useState<RoomFilePreviewTarget | null>(null);
  const filePreviewRequestIdRef = useRef(0);
  const [focusMemberId, setFocusMemberId] = useState<string | null>(
    () => props.openContextForMemberId ?? null,
  );
  const [drawerSession, setDrawerSession] = useState<MemberSessionDrawerState | null>(null);
  const contextPanelId = useId();
  const roomHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const composerRef = useRef<RoomComposerHandle | null>(null);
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
  const moderatorInstanceId =
    orchestration.mode === "group_engine" ? orchestration.moderatorInstanceId : null;
  const mentionNames = visibleMembers
    .filter((member) => member.kind === "bot")
    .map((member) => member.name);
  const persistedMessageIds = new Set(
    visibleItems.flatMap((item) => (item.type === "message" ? [item.messageId] : [])),
  );
  const renderedRows = buildTimelineRenderRows(visibleItems);
  const memberName = (memberId: string) =>
    members.find((member) => member.memberId === memberId)?.name ?? memberId;
  const threadCanOpen = (threadId: string, openable?: boolean | undefined) =>
    roomThreadOpenable(threadId, room, openable);
  const openMemberSessionDrawer = (memberId: string, threadId?: ThreadId | null) => {
    if (props.hostPanelRef !== undefined && threadId != null && threadCanOpen(threadId)) {
      useRightPanelStore.getState().openThread(props.hostPanelRef, threadId);
      return;
    }
    setDrawerOpen(false);
    setDrawerSession({ memberId, threadId: threadId ?? null });
  };
  const openFileInDrawer = (target: {
    readonly path: string;
    readonly line?: number | undefined;
    readonly endLine?: number | undefined;
  }) => {
    filePreviewRequestIdRef.current += 1;
    setFilePreviewTarget({
      path: target.path,
      ...(target.line === undefined ? {} : { line: target.line }),
      ...(target.endLine === undefined ? {} : { endLine: target.endLine }),
      requestId: filePreviewRequestIdRef.current,
    });
    setDrawerSession(null);
    setDrawerTab("file");
    setDrawerOpen(true);
  };
  const insertFileQuote = (quote: RoomFileQuoteSelection) => {
    composerRef.current?.insertQuote(quote);
  };
  const switchCollaborationMode = async (mode: RoomGroupEngineMode) => {
    if (!canUpdateOrchestration || archived || legacyRoom) return;
    const activeBotInstances = visibleMembers.filter(
      (member) => member.kind === "bot" && member.instanceId !== undefined,
    );
    const currentMod =
      orchestration.mode === "group_engine" &&
      orchestration.moderatorInstanceId !== null &&
      activeBotInstances.some((member) => member.instanceId === orchestration.moderatorInstanceId)
        ? orchestration.moderatorInstanceId
        : (activeBotInstances[0]?.instanceId ?? null);
    const nextOrchestration: RoomOrchestrationPolicy = {
      mode: "group_engine",
      engineMode: mode,
      moderatorInstanceId: mode === "moderated" ? currentMod : null,
      maxTurnsPerRound: orchestration.mode === "group_engine" ? orchestration.maxTurnsPerRound : 4,
    };
    await run(() =>
      updateOrchestration({
        environmentId: props.environmentId,
        input: {
          roomId: props.roomId,
          orchestration: nextOrchestration,
        },
      }),
    );
  };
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
      openMemberSessionDrawer(member.memberId, threadId as ThreadId);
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
  const insertMention = (name: string) => {
    composerRef.current?.insertMention(name);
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
  const backgroundInert = (compactLayout && drawerOpen) || drawerSession !== null;
  const currentSummary = { room, members, state };
  const tasksPanelTitle = m(msg("Tasks & Decisions"));
  const tasksSurfaceId = roomTaskLedgerSurfaceId(props.roomId);
  const tasksPanelOpen =
    props.hostPanelRef !== undefined
      ? hostRightPanelState.isOpen && hostRightPanelState.activeSurfaceId === tasksSurfaceId
      : drawerOpen && drawerTab === "tasks";
  const tasksDrawerSurface = {
    id: tasksSurfaceId,
    kind: "extension" as const,
    extensionId: ROOM_TASK_LEDGER_EXTENSION_ID,
    title: tasksPanelTitle,
    params: {
      environmentId: props.environmentId,
      roomId: props.roomId,
      focus: tasksFocus,
      ...(archived ? { archived: "true" } : {}),
    },
  };
  const openTasksPanel = (focus: "decisions" | "tasks" = "tasks") => {
    registerDefaultHarnessExtensions();
    if (props.hostPanelRef !== undefined) {
      useRightPanelStore.getState().openExtensionSurface(
        props.hostPanelRef,
        buildRoomTaskLedgerExtensionTarget({
          environmentId: props.environmentId,
          roomId: props.roomId,
          title: tasksPanelTitle,
          focus,
          archived,
        }),
      );
      return;
    }
    setDrawerSession(null);
    setTasksFocus(focus);
    setDrawerTab("tasks");
    setDrawerOpen(true);
  };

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
            {!archived && !legacyRoom ? (
              <Menu>
                <MenuTrigger
                  render={
                    <Button
                      size="compact"
                      variant="outline"
                      aria-label={gt`Collaboration mode`}
                      disabled={!canUpdateOrchestration}
                    />
                  }
                >
                  <span>
                    {orchestration.mode === "group_engine"
                      ? groupEngineModeLabel(orchestration.engineMode, m)
                      : m(msg("Free form"))}
                  </span>
                  <ChevronDownIcon className="size-3" aria-hidden />
                </MenuTrigger>
                <MenuPopup align="end">
                  <MenuItem onClick={() => void switchCollaborationMode("moderated")}>
                    <T>Coordinator-led</T>
                  </MenuItem>
                  <MenuItem onClick={() => void switchCollaborationMode("free_form")}>
                    <T>Free form</T>
                  </MenuItem>
                  <MenuItem onClick={() => void switchCollaborationMode("round_robin")}>
                    <T>Round robin</T>
                  </MenuItem>
                </MenuPopup>
              </Menu>
            ) : null}
            <Button
              size="compact"
              variant="outline"
              aria-expanded={drawerOpen && drawerTab === "context"}
              aria-controls={drawerOpen ? contextPanelId : undefined}
              aria-label={gt`Folders`}
              title={gt`Folders`}
              onClick={() => {
                setDrawerTab("context");
                setDrawerOpen(true);
              }}
            >
              <FolderIcon aria-hidden />
              <span className={actionLabelClass}>
                <T>Folders</T>
              </span>
              <span className="text-muted-foreground tabular-nums">{folderCount}</span>
            </Button>
            <Button
              size="compact"
              variant={drawerOpen ? "secondary" : "outline"}
              aria-expanded={drawerOpen}
              aria-controls={drawerOpen ? contextPanelId : undefined}
              aria-label={gt`Context`}
              title={gt`Context`}
              onClick={() => {
                if (drawerOpen && drawerTab === "context") {
                  setDrawerOpen(false);
                } else {
                  setDrawerTab("context");
                  setDrawerOpen(true);
                }
              }}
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
              onClick={() => {
                setDrawerTab("context");
                setDrawerOpen(true);
              }}
            >
              <T>Legacy room · bind to a project</T>
            </button>
          )}
        </div>
        <RoomLiveTaskStrip
          environmentId={props.environmentId}
          roomId={props.roomId}
          archived={archived}
          compact={props.compact}
          members={visibleMembers}
          refreshSignal={roomTimelineSignature(snapshot, members)}
          panelOpen={tasksPanelOpen}
          onOpenPanel={openTasksPanel}
        />
        <RoomActiveRosterStrip
          environmentId={props.environmentId}
          room={room}
          members={visibleMembers}
          snapshot={snapshot}
          pending={state.pending}
          templateHeadById={templateHeadById}
          folderCount={folderCount}
          folderName={folderName}
          threadCanOpen={threadCanOpen}
          compact={props.compact}
          hostThreadId={props.hostPanelRef?.threadId}
          canMention={canChange}
          canRemoveMember={canRemoveMember}
          archived={archived}
          legacyRoom={legacyRoom}
          onMention={insertMention}
          onOpenMemberSession={openMemberSessionDrawer}
          onOpenFolderThread={openThread}
          onOpenMemberSettings={(memberId) => {
            setFocusMemberId(memberId);
            setDrawerTab("context");
            setDrawerOpen(true);
          }}
          onRemoveMember={(member: RoomMember) => {
            if (member.instanceId === undefined) return;
            armAction({
              kind: "removeMember",
              roomId: props.roomId,
              memberId: member.memberId,
              instanceId: member.instanceId,
              name: member.name,
            });
          }}
        />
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
                ? "flex min-h-0 flex-1 flex-col overflow-y-auto px-3 py-2"
                : "flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-4"
            }
            onScroll={(event) => {
              const element = event.currentTarget;
              pinnedToBottom.current =
                element.scrollHeight - element.scrollTop - element.clientHeight < 120;
            }}
          >
            {visibleItems.length === 0 ? (
              <p className="py-10 text-center text-sm text-muted-foreground">
                <T>No messages yet. Type @ to mention a member.</T>
              </p>
            ) : (
              renderedRows.map(({ item, groupedWithPrevious, dateSeparatorIso }) => (
                <RoomMessageBubble
                  key={timelineRowKey(item, highlight)}
                  environmentId={props.environmentId}
                  cwd={boundProject?.workspaceRoot}
                  item={item}
                  members={visibleMembers}
                  mentionNames={mentionNames}
                  moderatorInstanceId={moderatorInstanceId}
                  groupedWithPrevious={groupedWithPrevious}
                  dateSeparatorIso={dateSeparatorIso}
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
                  onOpenMemberSession={openMemberSessionDrawer}
                  onOpenFileInPanel={boundProject?.workspaceRoot ? openFileInDrawer : undefined}
                  onMentionClick={canChange ? insertMention : undefined}
                  onAccept={(deliveryId) => void accept(deliveryId)}
                  onIgnore={(deliveryId) =>
                    dismissed.has(deliveryId) ? restore(deliveryId) : dismiss(deliveryId)
                  }
                />
              ))
            )}
            <RoomLiveMemberBubbles
              environmentId={props.environmentId}
              cwd={boundProject?.workspaceRoot}
              members={visibleMembers}
              snapshot={snapshot}
              moderatorInstanceId={moderatorInstanceId}
              canRespondApproval={canChange}
              mentionNames={mentionNames}
              persistedMessageIds={persistedMessageIds}
              onOpenMemberSession={openMemberSessionDrawer}
              onOpenFileInPanel={boundProject?.workspaceRoot ? openFileInDrawer : undefined}
            />
            {proposalCount > 0 ? (
              <div className="mt-2 self-center">
                <Button
                  size="compact"
                  variant="ghost"
                  onClick={() => setShowIgnored((shown) => !shown)}
                >
                  {showIgnored ? (
                    <T>Hide ignored proposals</T>
                  ) : (
                    m(msg`Show ${{ count: proposalCount }} ignored proposals`)
                  )}
                </Button>
              </div>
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
            composerRef={composerRef}
            onPostStart={startPost}
            onPostFailed={failPost}
            onPostSettled={settlePost}
          />
        </div>
        {drawerOpen && drawerSession === null ? (
          <RoomRightDrawer
            id={contextPanelId}
            environmentId={props.environmentId}
            roomId={props.roomId}
            room={room}
            cwd={boundProject?.workspaceRoot}
            members={visibleMembers}
            items={items}
            snapshot={snapshot}
            pending={state.pending}
            moderatorInstanceId={moderatorInstanceId}
            activeTab={drawerTab}
            onTabChange={(tab) => {
              if (tab === "tasks") registerDefaultHarnessExtensions();
              setDrawerTab(tab);
            }}
            tasksSurface={tasksDrawerSurface}
            fileTarget={filePreviewTarget}
            onOpenFileInPanel={openFileInDrawer}
            onQuoteFileSelection={canChange ? insertFileQuote : undefined}
            canEdit={!archived}
            canMention={canChange}
            compact={compactLayout}
            fallbackFocusRef={roomHeadingRef}
            discardPendingPinRemoval={discardPendingPinRemoval}
            focusMemberId={focusMemberId}
            onClose={() => setDrawerOpen(false)}
            onMention={insertMention}
            onOpenMemberSettings={(memberId) => {
              setFocusMemberId(memberId);
              setDrawerTab("context");
            }}
            onJumpToTimeline={jumpToMessage}
            onOpenThread={openThread}
            onOpenMemberSession={openMemberSessionDrawer}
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
          />
        ) : null}
      </div>
      {drawerSession === null ? null : (
        <RoomMemberSessionDrawer
          environmentId={props.environmentId}
          roomId={props.roomId}
          memberId={drawerSession.memberId}
          threadId={drawerSession.threadId}
          summary={currentSummary}
          members={visibleMembers}
          onSelectMember={(memberId, threadId) =>
            setDrawerSession({ memberId, threadId: threadId ?? null })
          }
          onSelectThread={(threadId) =>
            setDrawerSession((current) =>
              current === null ? null : { memberId: current.memberId, threadId },
            )
          }
          onClose={() => setDrawerSession(null)}
        />
      )}
    </div>
  );
}
