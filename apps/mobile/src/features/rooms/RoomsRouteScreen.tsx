/**
 * 职责：移动端的房间页面：选环境与房间，零轮询展示合流时间线，发言、审批提议、停房与撤回。
 * 边界：写操作全走 client-runtime 的 rooms 命令并受 permissionAtom 门控；只读连接绝不发写 RPC。
 * 核心不变量：无变化不发请求（只有签名/聚焦触发）；乐观发言在真实条目到达后消失；4s 撤回前无副作用。
 */
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@n9tools/client-runtime/errors";
import {
  clearRoomEmptyMentionNotice,
  initialRoomEmptyMentionNoticeState,
  mergeRoomTimelineIncrement,
  partitionArchivedRooms,
  roomTimelineAfterSequence,
  roomTimelineItemIdentity,
  roomTimelineSignature,
  roomMountedFolders,
  roomEmptyMentionNoticeVisible,
  roomNoticeContextKey,
  roomOrchestration,
  roomPostWokeNobody,
  shouldRefreshRoomTimeline,
  showRoomEmptyMentionNotice,
  syncRoomEmptyMentionNoticeContext,
} from "@n9tools/client-runtime/state/rooms";
import {
  MessageId,
  type EnvironmentId,
  type RoomId,
  type RoomMember,
  type RoomSummary,
  type RoomTellHandoff,
  type RoomTimeline,
  type RoomTimelineItem,
} from "@n9tools/contracts";
import { useIsFocused, type StaticScreenProps } from "@react-navigation/native";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { msg, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { uuidv4 } from "../../lib/uuid";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { environmentSnapshotAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { NewRoomForm } from "./NewRoomForm";
import { RoomContextReadOnly } from "./RoomContextReadOnly";
import { RoomFolders } from "./RoomFolders";
import { roomContextEnvironment, roomEnvironment, roomTimelineIncrement } from "./roomAtoms";
import {
  memberCurrentFolder,
  openableMemberThreads,
  primaryMemberThreadId,
  roomFolderRows,
  roomMetadataWritable,
  roomThreadOpenableFor,
  roomWriteState,
  timelineAuthorOpenable,
} from "./roomContext.logic";
import {
  handoffFoldSummary,
  handoffLines,
  mergeRoomTimeline,
  parseHandoffText,
  restoreFailedRoomDraft,
  withOptimisticRoomMessages,
  type ParsedHandoff,
  type RoomOptimisticMessage,
} from "./roomTimeline.logic";
import { useRoomLifecycle } from "./useRoomLifecycle";
import { useRoomUndo } from "./useRoomUndo";

/** The room window plus the cursor pages merged onto it, and the room state the last page carried. */
interface RoomTimelineTail {
  readonly roomId: RoomId;
  readonly items: ReadonlyArray<RoomTimelineItem>;
  readonly room: RoomTimeline["room"];
  readonly members: RoomTimeline["members"];
  readonly state: RoomTimeline["state"];
  readonly fetchedAt: number;
}

/** What the next cursor page merges into: the newest committed window, and when it landed. */
interface RoomTimelineWindow {
  readonly roomId: RoomId;
  readonly items: ReadonlyArray<RoomTimelineItem>;
  readonly timelineUpdatedAt: number;
}

/** When this query last carried data: the success itself, or the one it kept through a failure. */
function queryUpdatedAt<E>(result: AsyncResult.AsyncResult<RoomTimeline, E>): number {
  if (result._tag === "Success") return result.timestamp;
  if (result._tag === "Failure") return Option.getOrNull(result.previousSuccess)?.timestamp ?? 0;
  return 0;
}

/** Opened plainly from Settings, or on one room after a thread summoned bots into it. */
export function RoomsRouteScreen({
  route,
}: StaticScreenProps<
  | {
      readonly environmentId?: EnvironmentId;
      readonly roomId?: RoomId;
      /** New per open request, so opening the same room again still reopens it. */
      readonly openId?: string;
    }
  | undefined
>) {
  const { environments, isReady } = useEnvironments();
  const connected = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" && environment.serverConfig !== null,
  );
  const insets = useSafeAreaInsets();
  const m = useMessages();
  const [askedEnvironmentId, setAskedEnvironmentId] = useState<EnvironmentId | null>(
    route.params?.environmentId ?? null,
  );
  const active =
    connected.find((environment) => environment.environmentId === askedEnvironmentId) ??
    connected[0] ??
    null;

  if (!isReady) return null;
  if (active === null) {
    return (
      <ScreenScrollView contentInsetAdjustmentBehavior="automatic">
        <Text className="px-5 py-6 text-sm text-foreground-muted">
          {m(msg("Connect an environment to use rooms."))}
        </Text>
      </ScreenScrollView>
    );
  }
  return (
    <RoomBrowser
      key={`${active.environmentId}:${route.params?.roomId ?? ""}:${route.params?.openId ?? ""}`}
      environmentId={active.environmentId}
      initialRoomId={
        route.params?.environmentId === active.environmentId ? (route.params.roomId ?? null) : null
      }
      environments={connected.map((environment) => ({
        environmentId: environment.environmentId,
        label: environment.label,
      }))}
      onPickEnvironment={setAskedEnvironmentId}
      bottomInset={insets.bottom}
    />
  );
}

function RoomBrowser(props: {
  readonly environmentId: EnvironmentId;
  readonly initialRoomId: RoomId | null;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly onPickEnvironment: (environmentId: EnvironmentId) => void;
  readonly bottomInset: number;
}) {
  const m = useMessages();
  const [roomId, setRoomId] = useState<RoomId | null>(props.initialRoomId);
  const [creating, setCreating] = useState(false);
  const [createdNotice, setCreatedNotice] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const canCreate = useAtomValue(roomEnvironment.create.permissionAtom(props.environmentId));
  const lifecycle = useRoomLifecycle({
    environmentId: props.environmentId,
    onError: setListError,
  });
  const listAtom = roomEnvironment.list({ environmentId: props.environmentId, input: {} });
  const listResult = useAtomValue(listAtom);
  const rooms = AsyncResult.getOrElse(listResult, () => null)?.rooms ?? [];
  const { active: activeRooms, archived: archivedRooms } = partitionArchivedRooms(rooms);
  const selected =
    roomId === null ? null : (rooms.find((summary) => summary.room.id === roomId) ?? null);
  const refreshList = useAtomRefresh(listAtom);
  const focused = useIsFocused();

  // 只在进入列表页或从房间返回时读一次；没有计时器，也就没有盲轮询。
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- 列表在聚焦时与服务端对齐，离开房间返回也算一次
  useEffect(() => {
    if (!focused) return;
    refreshList();
  }, [focused, refreshList]);

  if (selected !== null) {
    return (
      <RoomTimelineScreen
        environmentId={props.environmentId}
        summary={selected}
        initialError={createdNotice}
        onBack={() => {
          setRoomId(null);
          setCreatedNotice(null);
          refreshList();
        }}
        bottomInset={props.bottomInset}
      />
    );
  }

  return (
    <ScreenScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: props.bottomInset + 24 }}
    >
      {props.environments.length > 1 ? (
        <View className="flex-row flex-wrap gap-2 px-5 py-3">
          {props.environments.map((environment) => {
            const selectedEnvironment = environment.environmentId === props.environmentId;
            return (
              <Pressable
                key={environment.environmentId}
                onPress={() => props.onPickEnvironment(environment.environmentId)}
                className={cn(
                  "rounded-full px-3 py-1.5",
                  selectedEnvironment ? "bg-primary" : "bg-subtle",
                )}
              >
                <Text
                  className={cn(
                    "font-n9-medium text-xs",
                    selectedEnvironment ? "text-primary-foreground" : "text-foreground-secondary",
                  )}
                >
                  {environment.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
      {creating ? (
        <NewRoomForm
          environmentId={props.environmentId}
          onCancel={() => setCreating(false)}
          onCreated={(createdRoomId, failedBots) => {
            setCreating(false);
            setCreatedNotice(
              failedBots.length === 0
                ? null
                : m(msg`Could not add ${{ name: failedBots.join(", ") }}`),
            );
            setRoomId(createdRoomId);
          }}
        />
      ) : canCreate ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => setCreating(true)}
          className="mx-5 my-3 self-start rounded-full bg-primary px-4 py-2 active:opacity-80"
        >
          <Text className="font-n9-medium text-sm text-primary-foreground">
            {m(msg("New room"))}
          </Text>
        </Pressable>
      ) : null}
      {activeRooms.length === 0 ? (
        <Text className="px-5 py-6 text-center text-sm text-foreground-muted">
          {listResult.waiting && rooms.length === 0
            ? m(msg("Loading rooms…"))
            : m(msg("No rooms yet."))}
        </Text>
      ) : (
        activeRooms.map((summary) => (
          <RoomRow
            key={summary.room.id}
            summary={summary}
            onPress={() => setRoomId(summary.room.id)}
          />
        ))
      )}
      {archivedRooms.length === 0 ? null : (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: showArchived }}
          onPress={() => setShowArchived((current) => !current)}
          className="flex-row items-center gap-2 px-5 pb-2 pt-6 active:opacity-60"
        >
          <Text className="min-w-0 flex-1 font-n9-medium text-sm text-foreground-secondary">
            {m(msg`Archived (${{ count: archivedRooms.length }})`)}
          </Text>
          <Text className="text-xs text-primary">
            {showArchived ? m(msg("Hide")) : m(msg("Show"))}
          </Text>
        </Pressable>
      )}
      {showArchived
        ? archivedRooms.map((summary) => (
            <RoomRow
              key={summary.room.id}
              summary={summary}
              onPress={() => setRoomId(summary.room.id)}
              actions={
                lifecycle.canManage ? (
                  <View className="flex-row items-center gap-4 pt-1">
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => void lifecycle.restore(summary.room.id)}
                      className="active:opacity-60"
                    >
                      <Text className="font-n9-medium text-xs text-primary">
                        {m(msg("Restore"))}
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => lifecycle.confirmDelete(summary.room)}
                      className="active:opacity-60"
                    >
                      <Text className="font-n9-medium text-xs text-danger-foreground">
                        {m(msg("Delete"))}
                      </Text>
                    </Pressable>
                  </View>
                ) : null
              }
            />
          ))
        : null}
      {listError === null ? null : (
        <Text className="px-5 py-3 text-sm text-danger-foreground">{listError}</Text>
      )}
    </ScreenScrollView>
  );
}

function RoomRow(props: {
  readonly summary: RoomSummary;
  readonly onPress: () => void;
  /** Restore and delete, under an archived room. */
  readonly actions?: ReactNode;
}) {
  const m = useMessages();
  const status =
    props.summary.room.archivedAt !== null
      ? m(msg("Archived"))
      : props.summary.state.paused
        ? m(msg("Stopped"))
        : m(msg("Active"));
  const policy =
    props.summary.room.replyPolicy === "mentions"
      ? m(msg("Only @-mentioned bots reply"))
      : m(msg("Every bot member replies"));
  return (
    <Pressable
      onPress={props.onPress}
      className="gap-1 border-b border-border-subtle px-5 py-3 active:bg-subtle"
    >
      <View className="flex-row items-center gap-2">
        <Text className="min-w-0 flex-1 text-base font-n9-medium text-foreground" numberOfLines={1}>
          {props.summary.room.name}
        </Text>
        <Text className="text-xs text-foreground-muted">{status}</Text>
      </View>
      <Text className="text-xs text-foreground-muted" numberOfLines={1}>
        {`${props.summary.members.length} ${m(msg("members"))} · ${policy}`}
      </Text>
      {props.actions}
    </Pressable>
  );
}

function RoomTimelineScreen(props: {
  readonly environmentId: EnvironmentId;
  readonly summary: RoomSummary;
  /** Shown on arrival, e.g. bots that failed to join a room just created. */
  readonly initialError: string | null;
  readonly onBack: () => void;
  readonly bottomInset: number;
}) {
  const m = useMessages();
  const gt = useGT();
  const roomId = props.summary.room.id;
  const openDetail = useSelectWorkspaceDetail();
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [pendingMessages, setPendingMessages] = useState<ReadonlyArray<RoomOptimisticMessage>>([]);
  const [tail, setTail] = useState<RoomTimelineTail | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(props.initialError);
  const [emptyMentionNotice, setEmptyMentionNotice] = useState(() =>
    initialRoomEmptyMentionNoticeState(""),
  );

  const timelineAtom = roomEnvironment.timeline({
    environmentId: props.environmentId,
    input: { roomId },
  });
  const timelineResult = useAtomValue(timelineAtom);
  const timeline = AsyncResult.getOrElse(timelineResult, () => null);
  const timelineUpdatedAt = queryUpdatedAt(timelineResult);
  const refreshTimeline = useAtomRefresh(timelineAtom);
  const contextQuery = useEnvironmentQuery(
    roomContextEnvironment.context({ environmentId: props.environmentId, input: { roomId } }),
  );
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  const postMessage = useAtomCommand(roomEnvironment.postMessage, { reportFailure: false });
  const acceptPending = useAtomCommand(roomEnvironment.acceptPending, { reportFailure: false });
  const resume = useAtomCommand(roomEnvironment.resume, { reportFailure: false });
  const fetchIncrement = useAtomCommand(roomTimelineIncrement, { reportFailure: false });
  // 操作类与成员管理类写操作分别按各自命令的 permissionAtom 门控。
  const canOperate = useAtomValue(roomEnvironment.postMessage.permissionAtom(props.environmentId));
  const canRemoveMember = useAtomValue(
    roomEnvironment.removeMember.permissionAtom(props.environmentId),
  );
  const canEditPins = useAtomValue(
    roomContextEnvironment.removePin.permissionAtom(props.environmentId),
  );
  const undo = useRoomUndo({ environmentId: props.environmentId, roomId });
  const lifecycle = useRoomLifecycle({
    environmentId: props.environmentId,
    onError: setError,
    pending: undo,
  });
  const focused = useIsFocused();

  const tailCurrent = tail !== null && tail.roomId === roomId;
  // 完整 timeline 刷新更晚时以它为准：旧增量不得盖住新窗口。
  const tailIsNewer = tailCurrent && tail.fetchedAt >= timelineUpdatedAt;
  const room = (tailIsNewer ? tail.room : null) ?? timeline?.room ?? props.summary.room;
  const members = (tailIsNewer ? tail.members : null) ?? timeline?.members ?? props.summary.members;
  const state = (tailIsNewer ? tail.state : null) ?? timeline?.state ?? props.summary.state;
  const committed = tailIsNewer ? tail.items : (timeline?.items ?? []);
  const items = withOptimisticRoomMessages(
    mergeRoomTimeline({ members, items: committed, epoch: state.epoch }),
    pendingMessages,
  );
  const unconfirmed = new Set(
    pendingMessages
      .filter((entry) => entry.utteranceNumber === undefined)
      .map((entry) => `room:optimistic:${entry.commandId}`),
  );
  const signature = roomTimelineSignature(snapshot, members);
  // 归档的房间只读：服务端拒绝发言、恢复、提议与改动，界面只留还原与删除。
  const archived = room.archivedAt !== null;
  const { legacy, canChange } = roomWriteState(room, canOperate);
  const orchestration = roomOrchestration(room);
  const noticeReplyPolicy =
    orchestration.mode === "router" ? orchestration.replyPolicy : room.replyPolicy;
  const botMemberCount = members.filter((member) => member.kind === "bot").length;
  const noticeContextKey = roomNoticeContextKey({
    roomId,
    routingMode: orchestration.mode,
    replyPolicy: noticeReplyPolicy,
    botMemberCount,
  });
  const currentNoticeState = syncRoomEmptyMentionNoticeContext(
    emptyMentionNotice,
    noticeContextKey,
  );
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- clears the stale notice and advances the context generation when policy changes
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- clears the stale notice and advances the context generation when policy changes
    setEmptyMentionNotice((current) =>
      syncRoomEmptyMentionNoticeContext(current, noticeContextKey),
    );
  }, [noticeContextKey]);

  const refreshContext = contextQuery.refresh;

  const incrementInFlight = useRef(false);
  const pendingIncrement = useRef(false);
  const latestCommittedRef = useRef<RoomTimelineWindow>({
    roomId,
    items: committed,
    timelineUpdatedAt,
  });

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- 增量要合到最新的完整窗口上，而不是本次渲染捕获的那一份
  useEffect(() => {
    latestCommittedRef.current = { roomId, items: committed, timelineUpdatedAt };
  }, [committed, roomId, timelineUpdatedAt]);

  // 只在成员线程活动签名变化、首次加载或重新聚焦时读取；签名没动就一次 RPC 都不发。
  const loadedSignature = useRef<string | null>(null);
  const wasFocused = useRef(false);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- 把房间时间线与摘要保持在成员线程最新状态，替代旧的 4s 盲轮询
  useEffect(() => {
    if (!focused) {
      wasFocused.current = false;
      return;
    }
    const refocused = !wasFocused.current;
    wasFocused.current = true;
    if (!refocused && !shouldRefreshRoomTimeline(loadedSignature.current, signature)) return;
    loadedSignature.current = signature;
    void (async () => {
      if (incrementInFlight.current) {
        // 已经在读：只记一笔尾随补拉，不再发一个读同一游标的请求。
        pendingIncrement.current = true;
        return;
      }
      incrementInFlight.current = true;
      // 每一轮都以 return 收口，所以进行标志本身就是循环条件。
      while (incrementInFlight.current) {
        pendingIncrement.current = false;
        const latest = latestCommittedRef.current;
        const requestRoomId = latest.roomId;
        const baseTimelineUpdatedAt = latest.timelineUpdatedAt;
        const cursor = roomTimelineAfterSequence(latest.items);
        if (cursor === undefined) {
          incrementInFlight.current = false;
          refreshTimeline();
          refreshContext();
          return;
        }
        const result = await fetchIncrement({
          environmentId: props.environmentId,
          input: { roomId: requestRoomId, afterSequence: cursor },
        });
        if (result._tag === "Failure") {
          // 增量失败就退回一次完整读，界面不会停在半截时间线上。
          pendingIncrement.current = false;
          incrementInFlight.current = false;
          setTail(null);
          refreshTimeline();
          refreshContext();
          return;
        }
        if (latestCommittedRef.current.roomId !== requestRoomId) {
          // 窗口已经换成另一个房间：这一页属于用户已经离开的那间。
          pendingIncrement.current = false;
          incrementInFlight.current = false;
          return;
        }
        if (latestCommittedRef.current.timelineUpdatedAt !== baseTimelineUpdatedAt) {
          // 期间完整 timeline 已落地：旧增量不覆盖新窗口，排队的请求改为补拉最新窗口。
          if (pendingIncrement.current) continue;
          setTail(null);
          incrementInFlight.current = false;
          return;
        }
        const delta = result.value;
        const nextItems = mergeRoomTimelineIncrement(latestCommittedRef.current.items, delta.items);
        // 尾随补拉的下一轮读这个游标与基线，所以 ref 先于渲染前进。
        latestCommittedRef.current = {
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
        refreshContext();
        if (!pendingIncrement.current) {
          incrementInFlight.current = false;
          return;
        }
      }
    })();
  }, [fetchIncrement, focused, props.environmentId, refreshContext, refreshTimeline, signature]);

  const report = (result: AsyncResult.AsyncResult<unknown, unknown>) => {
    if (result._tag !== "Failure") return;
    setError(
      errorDisplayMessage(Cause.squash(result.cause), m) ?? m(msg("The room request failed.")),
    );
  };

  const send = async () => {
    const text = draft.trim();
    if (text.length === 0 || sending || !canChange) return;
    const commandId = uuidv4();
    const human = members.find((member) => member.kind === "human");
    setSending(true);
    setError(null);
    const sentNoticeState = currentNoticeState;
    setEmptyMentionNotice((current) => clearRoomEmptyMentionNotice(current));
    // 立即清空输入框并上屏：失败会把它放回草稿，成功则由真实条目接管。
    setDraft("");
    setPendingMessages((current) => [
      ...current,
      {
        commandId,
        text,
        authorName: human?.name ?? room.name,
        threadId: human?.threadId ?? room.hostThreadId,
        createdAt: new Date().toISOString(),
      },
    ]);
    const result = await postMessage({
      environmentId: props.environmentId,
      input: { roomId, text, commandId },
    });
    setSending(false);
    if (result._tag === "Failure") {
      setPendingMessages((current) => current.filter((entry) => entry.commandId !== commandId));
      setDraft((current) => restoreFailedRoomDraft(current, text));
      report(result);
      return;
    }
    setPendingMessages((current) =>
      current.map((entry) =>
        entry.commandId === commandId
          ? { ...entry, utteranceNumber: result.value.utteranceNumber }
          : entry,
      ),
    );
    const wokeNobody = roomPostWokeNobody({
      routingMode: orchestration.mode,
      replyPolicy: noticeReplyPolicy,
      botMemberCount,
      text,
      recipients: result.value.recipients,
      queued: result.value.queued,
    });
    setEmptyMentionNotice((current) =>
      showRoomEmptyMentionNotice(current, {
        wokeNobody,
        sentContextKey: sentNoticeState.contextKey,
        sentGeneration: sentNoticeState.generation,
      }),
    );
    refreshTimeline();
    refreshContext();
  };

  const accept = async (deliveryId: MessageId) => {
    if (!canChange) return;
    setError(null);
    const result = await acceptPending({
      environmentId: props.environmentId,
      input: { roomId, deliveryId },
    });
    report(result);
  };

  const resumeRoom = async () => {
    if (!canChange) return;
    setError(null);
    const result = await resume({ environmentId: props.environmentId, input: { roomId } });
    report(result);
  };

  const openThread = (threadId: string) => {
    if (!roomThreadOpenableFor(threadId, room)) return;
    openDetail({
      name: "Thread",
      params: {
        environmentId: String(props.environmentId),
        threadId,
      },
    });
  };

  const folderRows = roomFolderRows(room, snapshot?.projects ?? []);
  const multiFolder = roomMountedFolders(room).length > 1;
  const folderTitle = (projectId: string) =>
    folderRows.find((row) => row.projectId === projectId)?.title ??
    snapshot?.projects.find((project) => project.id === projectId)?.title ??
    m(msg("Unavailable folder"));

  const pendingRemoveMemberId = undo.action?.kind === "removeMember" ? undo.action.id : null;
  const pendingRemovePinIds =
    undo.action?.kind === "removePin" ? new Set([undo.action.id]) : new Set<string>();
  const stopping = undo.action?.kind === "stop";
  const paused = state.paused || stopping;
  const status = archived ? m(msg("Archived")) : paused ? m(msg("Stopped")) : m(msg("Active"));
  const meta = `${status} · ${members.length} ${m(msg("members"))} · ${m(msg("Handoffs"))} ${state.handoffCount}/${state.handoffLimit}`;
  const canSend = canChange && !sending && draft.trim().length > 0;
  const toggle = (key: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  return (
    <View className="flex-1">
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-3 px-4 py-4"
      >
        <Pressable onPress={props.onBack} className="self-start">
          <Text className="text-sm text-primary">{m(msg("All rooms"))}</Text>
        </Pressable>
        <View className="gap-1">
          <Text className="text-xl font-n9-semibold text-foreground">{room.name}</Text>
          <Text className="text-xs text-foreground-muted">{meta}</Text>
          <View className="flex-row flex-wrap items-center gap-1.5">
            {members.map((member) => {
              const openableThreads = openableMemberThreads(member, room);
              const primaryThreadId = primaryMemberThreadId(member, room);
              return (
                <View
                  key={member.memberId}
                  className={cn(
                    "flex-row items-center gap-1.5 rounded-full border border-border-subtle bg-subtle/60 px-2 py-0.5",
                    member.memberId === pendingRemoveMemberId && "opacity-40",
                  )}
                >
                  {openableThreads.length > 1 ? (
                    <Menu
                      accessible
                      accessibilityRole="button"
                      accessibilityLabel={gt`Open ${{ name: member.name }}'s thread`}
                      actions={openableThreads.map((thread) => ({
                        id: thread.threadId,
                        title: m(msg`Open thread in ${{ folder: folderTitle(thread.projectId) }}`),
                        state: thread.threadId === member.threadId ? "on" : "off",
                      }))}
                      onPressAction={({ nativeEvent }) => openThread(nativeEvent.event)}
                    >
                      <Text className="text-xs font-n9-medium text-foreground">{member.name}</Text>
                    </Menu>
                  ) : primaryThreadId === null ? (
                    <Text className="text-xs font-n9-medium text-foreground">{member.name}</Text>
                  ) : (
                    <Pressable
                      accessibilityRole="link"
                      accessibilityLabel={gt`Open ${{ name: member.name }}'s thread`}
                      onPress={() => openThread(primaryThreadId)}
                      className="active:opacity-60"
                    >
                      <Text className="text-xs font-n9-medium text-foreground">{member.name}</Text>
                    </Pressable>
                  )}
                  {multiFolder && member.kind === "bot" ? (
                    <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                      {m(
                        msg`Works in ${{ folder: folderTitle(memberCurrentFolder(member, room)) }}`,
                      )}
                    </Text>
                  ) : null}
                  {member.kind === "bot" ? <MemberHealth member={member} /> : null}
                  {member.kind === "bot" && canRemoveMember && !archived && !legacy ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={gt`Remove ${{ name: member.name }}`}
                      onPress={() => undo.arm({ kind: "removeMember", id: member.memberId })}
                      className="active:opacity-60"
                    >
                      <Text className="text-xs text-danger-foreground">×</Text>
                    </Pressable>
                  ) : null}
                </View>
              );
            })}
          </View>
          {archived ? (
            <View className="flex-row items-center gap-3 pt-1">
              <Pressable
                accessibilityRole="button"
                disabled={!lifecycle.canManage}
                onPress={() => void lifecycle.restore(roomId)}
                className={cn(
                  "rounded-full bg-primary px-3 py-1.5",
                  !lifecycle.canManage && "opacity-50",
                )}
              >
                <Text className="text-xs font-n9-medium text-primary-foreground">
                  {m(msg("Restore"))}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={!lifecycle.canManage}
                onPress={() => lifecycle.confirmDelete(room, props.onBack)}
                className={cn(
                  "rounded-full bg-subtle px-3 py-1.5",
                  !lifecycle.canManage && "opacity-50",
                )}
              >
                <Text className="text-xs font-n9-medium text-danger-foreground">
                  {m(msg("Delete"))}
                </Text>
              </Pressable>
            </View>
          ) : (
            <View className="flex-row items-center gap-3 pt-1">
              {paused ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={!canChange || stopping}
                  onPress={() => void resumeRoom()}
                  className={cn("rounded-full bg-primary px-3 py-1.5", !canOperate && "opacity-50")}
                >
                  <Text className="text-xs font-n9-medium text-primary-foreground">
                    {m(msg("Resume"))}
                  </Text>
                </Pressable>
              ) : (
                <Pressable
                  accessibilityRole="button"
                  disabled={!canOperate}
                  onPress={() => undo.arm({ kind: "stop", id: String(roomId) })}
                  className={cn("rounded-full bg-subtle px-3 py-1.5", !canOperate && "opacity-50")}
                >
                  <Text className="text-xs font-n9-medium text-foreground">{m(msg("Stop"))}</Text>
                </Pressable>
              )}
              {lifecycle.canManage ? (
                <Menu
                  accessible
                  accessibilityRole="button"
                  accessibilityLabel={m(msg("Room actions"))}
                  actions={[
                    { id: "archive", title: m(msg("Archive")) },
                    { id: "delete", title: m(msg("Delete")), attributes: { destructive: true } },
                  ]}
                  onPressAction={({ nativeEvent }) => {
                    if (nativeEvent.event === "archive") void lifecycle.archive(roomId);
                    else if (nativeEvent.event === "delete")
                      lifecycle.confirmDelete(room, props.onBack);
                  }}
                >
                  <View className="rounded-full bg-subtle px-3 py-1.5">
                    <Text className="text-xs font-n9-medium text-foreground">{m(msg("More"))}</Text>
                  </View>
                </Menu>
              ) : null}
            </View>
          )}
          {archived ? (
            <Text className="text-xs text-foreground-muted">
              {m(msg("This room is archived and read-only. Restore it to continue."))}
            </Text>
          ) : null}
          {legacy && !archived ? (
            <Text className="text-xs text-foreground-muted">
              {m(
                msg(
                  "This is a legacy room from the multi-folder era. Its history stays readable; bind it to one project in the desktop app to start new work.",
                ),
              )}
            </Text>
          ) : null}
          {canOperate || lifecycle.canManage ? null : (
            <Text className="text-xs text-foreground-muted">
              {m(msg("Read-only connection: this room cannot be changed from here."))}
            </Text>
          )}
        </View>
        {undo.action === null ? null : (
          <View className="flex-row items-center gap-3 rounded-2xl bg-subtle px-3 py-2">
            <Text className="min-w-0 flex-1 text-xs text-foreground-secondary">
              {undo.action.kind === "removeMember"
                ? gt`Member removed. It stays until the 4s undo window closes.`
                : undo.action.kind === "removePin"
                  ? gt`Pin removed. It stays until the 4s undo window closes.`
                  : gt`Room stopping. It stops when the 4s undo window closes.`}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={m(msg("Undo"))}
              onPress={undo.undo}
              className="active:opacity-60"
            >
              <Text className="text-xs font-n9-medium text-primary-text">{m(msg("Undo"))}</Text>
            </Pressable>
          </View>
        )}
        <RoomFolders environmentId={props.environmentId} room={room} onResult={report} />
        <RoomContextReadOnly
          overview={contextQuery.data}
          members={members}
          items={items}
          onOpenThread={openThread}
          canEdit={roomMetadataWritable(room, canOperate) && canEditPins}
          onRemovePin={(pinId) => undo.arm({ kind: "removePin", id: pinId })}
          pendingRemovedPinIds={pendingRemovePinIds}
          room={room}
        />
        {items.length === 0 ? (
          <Text className="py-6 text-center text-sm text-foreground-muted">
            {m(msg("No messages yet. Type @ to wake a member."))}
          </Text>
        ) : (
          items.map((item) => {
            if (item.type === "notice") {
              // 归档房间不能“回复以继续”，标题下已有归档说明；过期提问是历史记录，照常显示。
              if (archived && item.kind !== "ask_expired") return null;
              return (
                <Text
                  key={roomTimelineItemIdentity(item)}
                  className="self-center text-xs text-foreground-muted"
                >
                  {item.kind === "handoff_limit"
                    ? m(msg`Handed off ${{ count: item.handoffCount }} times. Reply to continue.`)
                    : item.kind === "ask_expired"
                      ? m(msg("A question expired without an answer."))
                      : m(msg("The room is stopped. Reply to continue."))}
                </Text>
              );
            }
            if (item.type === "post") {
              // A status post is information only: quieter than a message, nothing to answer.
              return (
                <View key={roomTimelineItemIdentity(item)} className="gap-0.5">
                  <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                    {`@${item.author.name} · ${m(msg("posted a status"))}`}
                  </Text>
                  <Text className="text-xs text-foreground-muted" selectable>
                    {item.text}
                  </Text>
                </View>
              );
            }
            if (item.type === "proposal") {
              const key = `proposal:${item.delivery.deliveryId}`;
              const handoff = item.delivery.handoff ?? parseHandoffText(item.delivery.text);
              const fresh = item.delivery.epoch === state.epoch;
              return (
                <View
                  key={key}
                  className="gap-1.5 rounded-2xl border border-warning-border bg-warning p-3"
                >
                  <Text className="font-n9-medium text-xs text-warning-foreground">
                    {m(msg("Pending proposal"))}
                  </Text>
                  {handoff === null ? (
                    <Text className="text-sm text-foreground" selectable>
                      {item.delivery.text}
                    </Text>
                  ) : (
                    <HandoffBody
                      handoff={handoff}
                      expanded={expanded.has(key)}
                      onToggle={() => toggle(key)}
                    />
                  )}
                  <View className="flex-row items-center gap-3">
                    <Pressable
                      accessibilityRole="button"
                      disabled={!canChange || !fresh}
                      onPress={() => void accept(item.delivery.deliveryId)}
                      className={cn(
                        "rounded-full bg-primary px-3 py-1.5",
                        (!canChange || !fresh) && "opacity-50",
                      )}
                    >
                      <Text className="text-xs font-n9-medium text-primary-foreground">
                        {m(msg("Accept"))}
                      </Text>
                    </Pressable>
                    {fresh ? null : (
                      <Text className="text-xs text-warning-foreground">
                        {m(msg("This proposal expired when the room restarted."))}
                      </Text>
                    )}
                  </View>
                </View>
              );
            }
            const key = `message:${item.messageId}`;
            const handoff = parseHandoffText(item.text);
            return (
              <View key={key} className="gap-0.5">
                <View className="flex-row items-center gap-2">
                  {!timelineAuthorOpenable(item, room) ? (
                    <Text
                      className="font-n9-medium text-xs text-foreground-muted"
                      numberOfLines={1}
                    >
                      {item.author.kind === "bot" ? `@${item.author.name}` : item.author.name}
                    </Text>
                  ) : (
                    <Pressable
                      accessibilityRole="link"
                      accessibilityLabel={gt`Open ${{ name: item.author.name }}'s thread`}
                      onPress={() => openThread(item.threadId)}
                      className="active:opacity-60"
                    >
                      <Text
                        className="font-n9-medium text-xs text-foreground-muted"
                        numberOfLines={1}
                      >
                        {item.author.kind === "bot" ? `@${item.author.name}` : item.author.name}
                      </Text>
                    </Pressable>
                  )}
                  {unconfirmed.has(item.messageId) ? (
                    <Text className="text-xs text-foreground-muted">{m(msg("Sending…"))}</Text>
                  ) : null}
                </View>
                {handoff === null ? (
                  <Text className="text-sm text-foreground" selectable>
                    {item.text}
                  </Text>
                ) : (
                  <HandoffBody
                    handoff={handoff}
                    expanded={expanded.has(key)}
                    onToggle={() => toggle(key)}
                  />
                )}
              </View>
            );
          })
        )}
        {error === null ? null : <Text className="text-sm text-danger-foreground">{error}</Text>}
      </ScreenScrollView>
      <View
        className="gap-2 border-t border-border-subtle bg-screen px-4 pt-3"
        style={{ paddingBottom: props.bottomInset + 12 }}
      >
        <TextInput
          className="min-h-20"
          value={draft}
          onChangeText={(value) => {
            setDraft(value);
            setEmptyMentionNotice((current) => clearRoomEmptyMentionNotice(current));
          }}
          editable={canChange}
          placeholder={
            !canOperate
              ? m(msg("Read-only connection: sending is disabled."))
              : archived
                ? m(msg("This room is archived. Restore it to send messages."))
                : legacy
                  ? m(
                      msg(
                        "This is a legacy room from the multi-folder era. Its history stays readable; bind it to one project in the desktop app to start new work.",
                      ),
                    )
                  : m(msg("Message the room. @ a member to wake it."))
          }
          multiline
        />
        {roomEmptyMentionNoticeVisible(currentNoticeState, noticeContextKey) ? (
          <Text
            className="text-xs text-foreground-muted"
            accessibilityLiveRegion="polite"
            role="status"
          >
            {m(msg("No member was mentioned. Add @member or @everyone to wake a bot."))}
          </Text>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: !canSend }}
          onPress={() => void send()}
          disabled={!canSend}
          className={cn(
            "self-end rounded-full bg-primary px-4 py-2",
            canSend ? "active:opacity-80" : "opacity-50",
          )}
        >
          <Text className="font-n9-medium text-sm text-primary-foreground">{m(msg("Send"))}</Text>
        </Pressable>
      </View>
    </View>
  );
}

/** A folded handoff: one headline plus counts, expanding to the full worth of the transfer. */
/** Read-only on the phone: health comes from the timeline read, heartbeat is edited on web or desktop. */
function MemberHealth(props: { readonly member: RoomMember }) {
  const m = useMessages();
  const { health, lastActivityAt, heartbeat, nextHeartbeatAt } = props.member;
  const nextHeartbeat =
    heartbeat?.enabled === true && nextHeartbeatAt !== undefined
      ? new Date(nextHeartbeatAt).toLocaleString([], {
          weekday: "short",
          hour: "numeric",
          minute: "2-digit",
        })
      : null;
  if (health === undefined && nextHeartbeat === null) return null;
  const trouble = health === "stalled" || health === "crashed";
  return (
    <>
      {health === undefined ? null : (
        <Text
          className={cn(
            "text-xs",
            health === "crashed"
              ? "text-danger-foreground"
              : health === "stalled" || health === "waiting"
                ? "text-warning-foreground"
                : "text-foreground-muted",
          )}
          numberOfLines={1}
        >
          {health === "working"
            ? m(msg("Working"))
            : health === "waiting"
              ? m(msg("Waiting for approval"))
              : health === "stalled"
                ? m(msg("Stalled"))
                : health === "crashed"
                  ? m(msg("Crashed"))
                  : m(msg("Idle"))}
          {trouble && lastActivityAt != null ? (
            <>
              {" · "}
              <RelativeTime timestamp={lastActivityAt} />
            </>
          ) : null}
        </Text>
      )}
      {nextHeartbeat === null ? null : (
        <Text className="text-xs text-foreground-muted" numberOfLines={1}>
          {m(msg`Next heartbeat ${{ time: nextHeartbeat }}`)}
        </Text>
      )}
    </>
  );
}

function HandoffBody(props: {
  readonly handoff: RoomTellHandoff | ParsedHandoff;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const summary = handoffFoldSummary(props.handoff);
  const lines = handoffLines(props.handoff);
  return (
    <View className="gap-1">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: props.expanded }}
        onPress={props.onToggle}
        className="gap-1 active:opacity-70"
      >
        <Text className="text-sm text-foreground" selectable>
          {summary.headline}
        </Text>
        <Text className="text-xs text-foreground-muted">
          {gt`${{ evidence: summary.evidenceCount }} evidence · ${{ questions: summary.openQuestionCount }} open questions`}
        </Text>
      </Pressable>
      {props.expanded ? (
        <View className="gap-0.5 border-t border-border-subtle pt-1">
          <Text className="text-xs text-foreground-secondary" selectable>
            {lines.join("\n")}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
