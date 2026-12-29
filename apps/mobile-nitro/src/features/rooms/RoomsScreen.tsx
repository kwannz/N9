/**
 * 职责：Nitro 端房间页面：选环境与房间，零轮询展示合流时间线，发言、审批提议、停房与撤回。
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
import { runAtomCommand } from "@n9tools/client-runtime/state/runtime";
import {
  MessageId,
  type EnvironmentId,
  type RoomId,
  type RoomSummary,
  type RoomTellHandoff,
  type RoomTimeline,
  type RoomTimelineItem,
} from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { randomUUID } from "../../platform/native.ts";
import type { DetailRoutes, SettingsRoutes } from "../../routes.ts";
import { environmentPresentations, environmentSnapshotAtom } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { NewRoomForm } from "./NewRoomForm.tsx";
import { RoomContextReadOnly } from "./RoomContextReadOnly.tsx";
import { RoomFolders } from "./RoomFolders.tsx";
import { roomContextEnvironment, roomEnvironment, roomTimelineIncrement } from "./roomAtoms.ts";
import {
  memberCurrentFolder,
  openableMemberThreads,
  primaryMemberThreadId,
  roomFolderRows,
  roomMetadataWritable,
  roomThreadOpenableFor,
  roomWriteState,
  timelineAuthorOpenable,
} from "./roomContext.logic.ts";
import {
  handoffFoldSummary,
  handoffLines,
  mergeRoomTimeline,
  parseHandoffText,
  restoreFailedRoomDraft,
  withOptimisticRoomMessages,
  type ParsedHandoff,
  type RoomOptimisticMessage,
} from "./roomTimeline.logic.ts";
import { useRoomLifecycle } from "./useRoomLifecycle.ts";
import { useRoomUndo } from "./useRoomUndo.ts";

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

interface RoomsEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/** The room list across this device's connected environments; picking one opens its timeline. */
export function RoomsScreen() {
  // Settings opens the list; a thread that summoned bots opens their room.
  const params = useRoute().params as SettingsRoutes["Rooms"];
  const m = useMessages();
  const theme = useTheme();
  const presentations = [...useAtomValue(environmentPresentations.presentationsAtom).values()];
  const connected: ReadonlyArray<RoomsEnvironment> = presentations
    .filter(
      (presentation) =>
        presentation.connection.phase === "connected" && presentation.serverConfig !== null,
    )
    .map((presentation) => ({
      environmentId: presentation.entry.target.environmentId,
      label: presentation.entry.target.label,
    }));
  const [askedEnvironmentId, setAskedEnvironmentId] = useState<EnvironmentId | null>(
    params?.environmentId ?? null,
  );
  const active =
    connected.find((environment) => environment.environmentId === askedEnvironmentId) ??
    connected[0] ??
    null;

  if (active === null) {
    return (
      <ScrollPage gap={12} paddingHorizontal={20} paddingTop={24} background={theme.screen}>
        <Text fontSize={15} color={theme.secondary} numberOfLines={0}>
          {m(msg("Connect an environment to use rooms."))}
        </Text>
      </ScrollPage>
    );
  }

  return (
    <RoomBrowser
      key={`${active.environmentId}:${params?.roomId ?? ""}:${params?.openId ?? ""}`}
      environmentId={active.environmentId}
      initialRoomId={
        params?.environmentId === active.environmentId ? (params.roomId ?? null) : null
      }
      environments={connected}
      onPickEnvironment={setAskedEnvironmentId}
    />
  );
}

function RoomBrowser(props: {
  readonly environmentId: EnvironmentId;
  readonly initialRoomId: RoomId | null;
  readonly environments: ReadonlyArray<RoomsEnvironment>;
  readonly onPickEnvironment: (environmentId: EnvironmentId) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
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
      />
    );
  }

  return (
    <ScrollPage gap={0} paddingTop={8} paddingBottom={24} background={theme.screen}>
      {props.environments.length > 1 ? (
        <View layout={{ flexDirection: "row", gap: 8, paddingHorizontal: 20, paddingBottom: 12 }}>
          {props.environments.map((environment) => (
            <Pressable
              key={environment.environmentId}
              onPress={() => props.onPickEnvironment(environment.environmentId)}
              layout={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6 }}
              style={{
                background:
                  environment.environmentId === props.environmentId ? theme.primary : theme.subtle,
                cornerRadius: 14,
              }}
            >
              <Text
                fontSize={13}
                fontWeight="medium"
                color={
                  environment.environmentId === props.environmentId
                    ? theme.primaryForeground
                    : theme.secondary
                }
              >
                {environment.label}
              </Text>
            </Pressable>
          ))}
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
        <View layout={{ flexDirection: "row", paddingHorizontal: 20, paddingBottom: 12 }}>
          <Button
            compact
            tone="primary"
            icon="plus"
            label={m(msg("New room"))}
            onPress={() => setCreating(true)}
          />
        </View>
      ) : null}
      {activeRooms.length === 0 ? (
        <Text
          fontSize={15}
          color={theme.secondary}
          numberOfLines={0}
          layout={{ paddingHorizontal: 20, paddingTop: 12 }}
        >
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
          onPress={() => setShowArchived((current) => !current)}
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 20,
            paddingRight: 20,
            paddingTop: 24,
            paddingBottom: 8,
          }}
        >
          <Text
            fontSize={14}
            fontWeight="medium"
            color={theme.secondary}
            numberOfLines={1}
            layout={{ flex: 1 }}
          >
            {m(msg`Archived (${{ count: archivedRooms.length }})`)}
          </Text>
          <Text fontSize={13} color={theme.primary}>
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
                  <View layout={{ flexDirection: "row", gap: 8 }}>
                    <Button
                      compact
                      label={m(msg("Restore"))}
                      onPress={() => void lifecycle.restore(summary.room.id)}
                    />
                    <Button
                      compact
                      tone="danger"
                      label={m(msg("Delete"))}
                      onPress={() => void lifecycle.confirmDelete(summary.room)}
                    />
                  </View>
                ) : null
              }
            />
          ))
        : null}
      {listError === null ? null : (
        <Text
          fontSize={13}
          color={theme.danger}
          numberOfLines={0}
          layout={{ paddingHorizontal: 20, paddingTop: 12 }}
        >
          {listError}
        </Text>
      )}
    </ScrollPage>
  );
}

function RoomRow(props: {
  readonly summary: RoomSummary;
  readonly onPress: () => void;
  /** Restore and delete, under an archived room. */
  readonly actions?: ReactNode;
}) {
  const m = useMessages();
  const theme = useTheme();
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
    <View layout={{ marginBottom: 1 }} style={{ background: theme.groupedCard }}>
      <Pressable
        onPress={props.onPress}
        layout={{
          gap: 2,
          paddingLeft: 20,
          paddingRight: 20,
          paddingTop: 12,
          paddingBottom: 12,
        }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text
            fontSize={16}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={1}
            layout={{ flex: 1 }}
          >
            {props.summary.room.name}
          </Text>
          <Text fontSize={12} color={theme.muted}>
            {status}
          </Text>
        </View>
        <Text fontSize={12} color={theme.muted} numberOfLines={1}>
          {`${props.summary.members.length} ${m(msg("members"))} · ${policy}`}
        </Text>
      </Pressable>
      {props.actions === undefined || props.actions === null ? null : (
        <View layout={{ paddingLeft: 20, paddingRight: 20, paddingBottom: 12 }}>
          {props.actions}
        </View>
      )}
    </View>
  );
}

function RoomTimelineScreen(props: {
  readonly environmentId: EnvironmentId;
  readonly summary: RoomSummary;
  /** Shown on arrival, e.g. bots that failed to join a room just created. */
  readonly initialError: string | null;
  readonly onBack: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const roomId = props.summary.room.id;
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const [draft, setDraft] = useState("");
  // 输入框是非受控的：改 key 才会用新的草稿重新挂载。
  const [composerKey, setComposerKey] = useState(0);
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
  const contextAtom = roomContextEnvironment.context({
    environmentId: props.environmentId,
    input: { roomId },
  });
  const context = AsyncResult.getOrElse(useAtomValue(contextAtom), () => null);
  const refreshTimeline = useAtomRefresh(timelineAtom);
  const refreshContext = useAtomRefresh(contextAtom);
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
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
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- clears the stale notice and advances the context generation when policy changes
    setEmptyMentionNotice((current) =>
      syncRoomEmptyMentionNoticeContext(current, noticeContextKey),
    );
  }, [noticeContextKey]);

  const incrementInFlight = useRef(false);
  const pendingIncrement = useRef(false);
  const latestCommittedRef = useRef<RoomTimelineWindow>({
    roomId,
    items: committed,
    timelineUpdatedAt,
  });

  useEffect(() => {
    latestCommittedRef.current = { roomId, items: committed, timelineUpdatedAt };
  }, [committed, roomId, timelineUpdatedAt]);

  // 只在成员线程活动签名变化、首次加载或重新聚焦时读取；签名没动就一次 RPC 都不发。
  const loadedSignature = useRef<string | null>(null);
  const wasFocused = useRef(false);
  // 只在签名变化、首次加载或重新聚焦时读取，替代旧的 4s 盲轮询。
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
        const result = await runAtomCommand(appAtomRegistry, roomTimelineIncrement, {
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
  }, [focused, props.environmentId, refreshContext, refreshTimeline, signature]);

  const report = (result: AsyncResult.AsyncResult<unknown, unknown>) => {
    if (result._tag !== "Failure") return;
    setError(
      errorDisplayMessage(Cause.squash(result.cause), m) ?? m(msg("The room request failed.")),
    );
  };

  const openThread = (threadId: string) => {
    if (!roomThreadOpenableFor(threadId, room)) return;
    navigation.push("Thread", {
      environmentId: props.environmentId,
      threadId: threadId as DetailRoutes["Thread"]["threadId"],
      title:
        members.find(
          (member) =>
            member.threadId === threadId ||
            member.threads.some((thread) => thread.threadId === threadId),
        )?.name ?? room.name,
      subtitle: "",
    });
  };

  const send = async () => {
    const text = draft.trim();
    if (text.length === 0 || sending || !canChange) return;
    const commandId = randomUUID();
    const human = members.find((member) => member.kind === "human");
    setSending(true);
    setError(null);
    const sentNoticeState = currentNoticeState;
    setEmptyMentionNotice((current) => clearRoomEmptyMentionNotice(current));
    // 立即清空输入框并上屏：失败会把它放回草稿，成功则由真实条目接管。
    setDraft("");
    setComposerKey((current) => current + 1);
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
    const result = await runAtomCommand(appAtomRegistry, roomEnvironment.postMessage, {
      environmentId: props.environmentId,
      input: { roomId, text, commandId },
    });
    setSending(false);
    if (result._tag === "Failure") {
      setPendingMessages((current) => current.filter((entry) => entry.commandId !== commandId));
      // 函数式回填：在游期间新敲的字接在后面，不拿发送前那一份草稿覆盖。
      setDraft((current) => restoreFailedRoomDraft(current, text));
      setComposerKey((current) => current + 1);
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
    const result = await runAtomCommand(appAtomRegistry, roomEnvironment.acceptPending, {
      environmentId: props.environmentId,
      input: { roomId, deliveryId },
    });
    report(result);
  };

  const resumeRoom = async () => {
    if (!canChange) return;
    setError(null);
    const result = await runAtomCommand(appAtomRegistry, roomEnvironment.resume, {
      environmentId: props.environmentId,
      input: { roomId },
    });
    report(result);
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
    <ScrollPage
      gap={12}
      paddingTop={12}
      paddingBottom={24}
      paddingHorizontal={16}
      background={theme.screen}
    >
      <Pressable onPress={props.onBack} layout={{ alignSelf: "flex-start" }}>
        <Text fontSize={14} color={theme.primary}>
          {m(msg("All rooms"))}
        </Text>
      </Pressable>
      <View layout={{ gap: 4 }}>
        <Text fontSize={22} fontWeight="semibold" color={theme.foreground} numberOfLines={0}>
          {room.name}
        </Text>
        <Text fontSize={13} color={theme.muted} numberOfLines={0}>
          {meta}
        </Text>
        <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {members.map((member) => {
            const openableThreads = openableMemberThreads(member, room);
            const primaryThreadId = primaryMemberThreadId(member, room);
            return (
              <View
                key={member.memberId}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingLeft: 8,
                  paddingRight: 8,
                  paddingTop: 2,
                  paddingBottom: 2,
                }}
                style={{
                  background: theme.subtle,
                  cornerRadius: 12,
                  opacity: member.memberId === pendingRemoveMemberId ? 0.4 : 1,
                }}
              >
                {openableThreads.length > 1 ? (
                  <View>
                    <Text
                      fontSize={12}
                      fontWeight="medium"
                      color={theme.foreground}
                      numberOfLines={1}
                    >
                      {member.name}
                    </Text>
                    <MenuOverlay
                      accessibilityTitle={member.name}
                      items={openableThreads.map((thread) => ({
                        id: thread.threadId,
                        title: m(msg`Open thread in ${{ folder: folderTitle(thread.projectId) }}`),
                        group: "member-threads",
                        on: thread.threadId === member.threadId,
                      }))}
                      onSelect={openThread}
                    />
                  </View>
                ) : primaryThreadId === null ? (
                  <Text
                    fontSize={12}
                    fontWeight="medium"
                    color={theme.foreground}
                    numberOfLines={1}
                  >
                    {member.name}
                  </Text>
                ) : (
                  <Pressable onPress={() => openThread(primaryThreadId)}>
                    <Text
                      fontSize={12}
                      fontWeight="medium"
                      color={theme.foreground}
                      numberOfLines={1}
                    >
                      {member.name}
                    </Text>
                  </Pressable>
                )}
                {multiFolder && member.kind === "bot" ? (
                  <Text fontSize={11} color={theme.muted} numberOfLines={1}>
                    {m(msg`Works in ${{ folder: folderTitle(memberCurrentFolder(member, room)) }}`)}
                  </Text>
                ) : null}
                {member.kind === "bot" && canRemoveMember && !archived && !legacy ? (
                  <Pressable
                    onPress={() => undo.arm({ kind: "removeMember", id: member.memberId })}
                  >
                    <Text fontSize={12} color={theme.danger}>
                      ×
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            );
          })}
        </View>
        {archived ? (
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 12, paddingTop: 4 }}>
            <Button
              compact
              tone="primary"
              label={m(msg("Restore"))}
              disabled={!lifecycle.canManage}
              onPress={() => void lifecycle.restore(roomId)}
            />
            <Button
              compact
              tone="danger"
              label={m(msg("Delete"))}
              disabled={!lifecycle.canManage}
              onPress={() => void lifecycle.confirmDelete(room, props.onBack)}
            />
          </View>
        ) : (
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 12, paddingTop: 4 }}>
            {paused ? (
              <Button
                compact
                label={m(msg("Resume"))}
                disabled={!canChange || stopping}
                onPress={() => void resumeRoom()}
              />
            ) : (
              <Button
                compact
                tone="secondary"
                label={m(msg("Stop"))}
                disabled={!canOperate}
                onPress={() => undo.arm({ kind: "stop", id: String(roomId) })}
              />
            )}
            {lifecycle.canManage ? (
              <View
                layout={{
                  minHeight: 40,
                  paddingLeft: 16,
                  paddingRight: 16,
                  justifyContent: "center",
                }}
                style={{ background: theme.subtle, cornerRadius: 20 }}
              >
                <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
                  {m(msg("More"))}
                </Text>
                <MenuOverlay
                  accessibilityTitle={m(msg("Room actions"))}
                  items={[
                    { id: "archive", title: m(msg("Archive")), group: "room", on: false },
                    {
                      id: "delete",
                      title: m(msg("Delete")),
                      group: "room",
                      on: false,
                      destructive: true,
                    },
                  ]}
                  onSelect={(id) => {
                    if (id === "archive") void lifecycle.archive(roomId);
                    else if (id === "delete") void lifecycle.confirmDelete(room, props.onBack);
                  }}
                />
              </View>
            ) : null}
          </View>
        )}
        {archived ? (
          <Text fontSize={12} color={theme.muted} numberOfLines={0}>
            {m(msg("This room is archived and read-only. Restore it to continue."))}
          </Text>
        ) : null}
        {legacy && !archived ? (
          <Text fontSize={12} color={theme.muted} numberOfLines={0}>
            {m(
              msg(
                "This is a legacy room from the multi-folder era. Its history stays readable; bind it to one project in the desktop app to start new work.",
              ),
            )}
          </Text>
        ) : null}
        {canOperate || lifecycle.canManage ? null : (
          <Text fontSize={12} color={theme.muted} numberOfLines={0}>
            {m(msg("Read-only connection: this room cannot be changed from here."))}
          </Text>
        )}
      </View>
      {undo.action === null ? null : (
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 12,
            paddingLeft: 12,
            paddingRight: 12,
            paddingTop: 8,
            paddingBottom: 8,
          }}
          style={{ background: theme.subtle, cornerRadius: 14 }}
        >
          <Text fontSize={12} color={theme.secondary} numberOfLines={0} layout={{ flex: 1 }}>
            {undo.action.kind === "removeMember"
              ? m(msg("Member removed. It stays until the 4s undo window closes."))
              : undo.action.kind === "removePin"
                ? m(msg("Pin removed. It stays until the 4s undo window closes."))
                : m(msg("Room stopping. It stops when the 4s undo window closes."))}
          </Text>
          <Pressable onPress={undo.undo} layout={{ paddingTop: 2, paddingBottom: 2 }}>
            <Text fontSize={12} fontWeight="medium" color={theme.primaryText}>
              {m(msg("Undo"))}
            </Text>
          </Pressable>
        </View>
      )}
      <RoomFolders environmentId={props.environmentId} room={room} onResult={report} />
      <RoomContextReadOnly
        overview={context}
        members={members}
        items={items}
        onOpenThread={openThread}
        canEdit={roomMetadataWritable(room, canOperate) && canEditPins}
        onRemovePin={(pinId) => undo.arm({ kind: "removePin", id: pinId })}
        pendingRemovedPinIds={pendingRemovePinIds}
        room={room}
      />
      {items.length === 0 ? (
        <Text fontSize={14} color={theme.muted} numberOfLines={0}>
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
                fontSize={13}
                color={theme.muted}
                numberOfLines={0}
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
              <View key={roomTimelineItemIdentity(item)} layout={{ gap: 2 }}>
                <Text fontSize={12} color={theme.muted} numberOfLines={1}>
                  {`@${item.author.name} · ${m(msg("posted a status"))}`}
                </Text>
                <Text fontSize={13} color={theme.muted} numberOfLines={0}>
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
                layout={{ gap: 6, padding: 12 }}
                style={{ background: theme.warningBackground, cornerRadius: 14 }}
              >
                <Text fontSize={13} fontWeight="medium" color={theme.warningForeground}>
                  {m(msg("Pending proposal"))}
                </Text>
                {handoff === null ? (
                  <Text fontSize={14} color={theme.foreground} numberOfLines={0}>
                    {item.delivery.text}
                  </Text>
                ) : (
                  <HandoffBody
                    handoff={handoff}
                    expanded={expanded.has(key)}
                    onToggle={() => toggle(key)}
                  />
                )}
                <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
                  <Button
                    compact
                    label={m(msg("Accept"))}
                    disabled={!canChange || !fresh}
                    onPress={() => void accept(item.delivery.deliveryId)}
                  />
                  {fresh ? null : (
                    <Text
                      fontSize={12}
                      color={theme.warningForeground}
                      numberOfLines={0}
                      layout={{ flexShrink: 1 }}
                    >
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
            <View key={key} layout={{ gap: 2 }}>
              <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                {!timelineAuthorOpenable(item, room) ? (
                  <Text fontSize={12} fontWeight="medium" color={theme.muted} numberOfLines={1}>
                    {item.author.kind === "bot" ? `@${item.author.name}` : item.author.name}
                  </Text>
                ) : (
                  <Pressable onPress={() => openThread(item.threadId)}>
                    <Text fontSize={12} fontWeight="medium" color={theme.muted} numberOfLines={1}>
                      {item.author.kind === "bot" ? `@${item.author.name}` : item.author.name}
                    </Text>
                  </Pressable>
                )}
                {unconfirmed.has(item.messageId) ? (
                  <Text fontSize={12} color={theme.muted}>
                    {m(msg("Sending…"))}
                  </Text>
                ) : null}
              </View>
              {handoff === null ? (
                <Text fontSize={15} color={theme.foreground} numberOfLines={0}>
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
      {error === null ? null : (
        <Text fontSize={13} color={theme.danger} numberOfLines={0}>
          {error}
        </Text>
      )}
      <View layout={{ gap: 8 }}>
        <TextInput
          key={composerKey}
          defaultValue={draft}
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
          onTextChanged={(change) => {
            setDraft(change.text);
            setEmptyMentionNotice((current) => clearRoomEmptyMentionNotice(current));
          }}
          onBeforeTextChange={(edit) => (canChange ? edit.proposedText : edit.text)}
          layout={{ minHeight: 72 }}
        />
        {roomEmptyMentionNoticeVisible(currentNoticeState, noticeContextKey) ? (
          <Text fontSize={12} color={theme.muted} numberOfLines={0}>
            {m(msg("No member was mentioned. Add @member or @everyone to wake a bot."))}
          </Text>
        ) : null}
        <Button label={m(msg("Send"))} onPress={() => void send()} disabled={!canSend} compact />
      </View>
    </ScrollPage>
  );
}

/** A folded handoff: one headline plus counts, expanding to the full worth of the transfer. */
function HandoffBody(props: {
  readonly handoff: RoomTellHandoff | ParsedHandoff;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const summary = handoffFoldSummary(props.handoff);
  const lines = handoffLines(props.handoff);
  return (
    <View layout={{ gap: 4 }}>
      <Pressable onPress={props.onToggle} layout={{ gap: 2 }}>
        <Text fontSize={15} color={theme.foreground} numberOfLines={0}>
          {summary.headline}
        </Text>
        <Text fontSize={12} color={theme.muted} numberOfLines={0}>
          {m(
            msg`${{ evidence: summary.evidenceCount }} evidence · ${{ questions: summary.openQuestionCount }} open questions`,
          )}
        </Text>
      </Pressable>
      {props.expanded ? (
        <View layout={{ gap: 4, paddingTop: 4 }}>
          <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
          <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
            {lines.join("\n")}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
