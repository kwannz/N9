import {
  roomProjectBinding,
  type EnvironmentId,
  type OrchestrationV2ShellSnapshot,
  type Room,
  type RoomId,
  type RoomMember,
  type RoomMessageAuthor,
  type RoomSummary,
  type RoomTimeline,
  type RoomTimelineItem,
  type ScopedThreadRef,
  type ThreadId,
} from "@n9tools/contracts";
import { scopeThreadRef } from "@n9tools/client-runtime/environment";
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
} from "@n9tools/client-runtime/state/rooms";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { part, plural, T, useGT } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpRightIcon,
  CheckIcon,
  CopyIcon,
  ReplyIcon,
  RotateCcwIcon,
  ShieldIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import type { MarkdownExtensions } from "../../markdown/wordsHast";
import { useRoomSnapshotRefresh } from "../../hooks/useRoomSnapshotRefresh";
import { useStableCallback } from "../../hooks/useStableCallback";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { environmentSnapshotAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { RelativeTime } from "../RelativeTime";
import { RoomComposer, type RoomComposerHandle } from "../rooms/RoomComposer";
import { roomMemberCurrentFolder } from "../rooms/roomContext.logic";
import { RoomHandoffCapsule } from "../rooms/RoomHandoffCapsule";
import { fetchTimelineIncrement, roomEnvironment } from "../rooms/roomAtoms";
import { roomCommandFailure } from "../rooms/roomCommandResult";
import { useDismissedRoomProposals } from "../rooms/roomDismissedProposals";
import {
  failOptimisticRoomMessage,
  mergeRoomOptimisticMessages,
  mergeRoomTimeline,
  reclaimDeliveredOptimisticMessages,
  roomTimelineTailKey,
  settleOptimisticRoomMessage,
  type OptimisticRoomMessage,
} from "../rooms/roomTimeline.logic";
import { Button } from "../ui/button";
import { resolveAuthorMember } from "./roomWorkspaceContext.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { botAvatarRailClass, OrcaBotAvatar } from "./OrcaBotAvatar";

const ALWAYS_ALLOWED = Atom.make(true);
const USER_MESSAGE_MARKDOWN: MarkdownExtensions = { userMessage: true, leadingWhitespace: true };
const SAME_MEMBER_GROUP_WINDOW_MS = 10 * 60_000;

type RoomTranscriptMessageItem = Extract<RoomTimelineItem, { readonly type: "message" }>;
type RoomTranscriptPostItem = Extract<RoomTimelineItem, { readonly type: "post" }>;
type RoomTranscriptNoticeItem = Extract<RoomTimelineItem, { readonly type: "notice" }>;

type GroupTranscriptEntry =
  | { readonly kind: "notice"; readonly key: string; readonly item: RoomTranscriptNoticeItem }
  | { readonly kind: "post"; readonly key: string; readonly item: RoomTranscriptPostItem }
  | { readonly kind: "human"; readonly key: string; readonly item: RoomTranscriptMessageItem }
  | {
      readonly kind: "bot-turn";
      readonly key: string;
      readonly authorKey: string;
      readonly items: readonly [RoomTranscriptMessageItem, ...RoomTranscriptMessageItem[]];
    };

function resolveRoomWorkspaceRoots(
  room: Room,
  members: readonly RoomMember[],
  snapshot: OrchestrationV2ShellSnapshot | null,
  preferredRoot?: string | undefined,
): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  const add = (dir: string | null | undefined) => {
    if (!dir || seen.has(dir)) return;
    seen.add(dir);
    roots.push(dir);
  };
  add(preferredRoot);
  const projectRootById = new Map(
    (snapshot?.projects ?? []).map((project) => [project.id, project.workspaceRoot]),
  );
  const threadById = new Map((snapshot?.threads ?? []).map((thread) => [thread.id, thread]));
  add(projectRootById.get(room.projectId));
  for (const folder of roomMountedFolders(room)) {
    add(projectRootById.get(folder.projectId));
  }
  for (const member of members) {
    for (const threadId of roomMemberThreadIds(member)) {
      const thread = threadById.get(threadId);
      if (thread === undefined) continue;
      add(thread.worktreePath);
      add(projectRootById.get(thread.projectId));
    }
  }
  return roots;
}

function resolveAuthorWorkspaceCwd(input: {
  readonly threadId?: ThreadId | undefined;
  readonly member: RoomMember | undefined;
  readonly room: Room;
  readonly snapshot: OrchestrationV2ShellSnapshot | null;
  readonly fallbackCwd: string | undefined;
}): string | undefined {
  const projects = input.snapshot?.projects ?? [];
  const rootForProject = (projectId: string) =>
    projects.find((project) => project.id === projectId)?.workspaceRoot;
  if (input.threadId !== undefined) {
    const thread = input.snapshot?.threads.find((candidate) => candidate.id === input.threadId);
    if (thread !== undefined) {
      if (thread.worktreePath) return thread.worktreePath;
      const projectRoot = rootForProject(thread.projectId);
      if (projectRoot) return projectRoot;
    }
  }
  if (input.member !== undefined) {
    const folderId = roomMemberCurrentFolder(input.member, input.room);
    const folderRoot = rootForProject(folderId);
    if (folderRoot) return folderRoot;
  }
  return input.fallbackCwd;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

interface RoomTimelineTail {
  readonly roomId: RoomId;
  readonly items: readonly RoomTimelineItem[];
  readonly room: RoomTimeline["room"];
  readonly members: RoomTimeline["members"];
  readonly state: RoomTimeline["state"];
  readonly fetchedAt: number;
}

interface RoomTimelineWindow {
  readonly roomId: RoomId;
  readonly items: readonly RoomTimelineItem[];
  readonly timelineUpdatedAt: number;
}

function memberLiveStatus(
  member: RoomMember,
  snapshot: OrchestrationV2ShellSnapshot | null,
): "attention" | "working" | "stalled" | "crashed" | "idle" {
  if (member.health === "stalled" || member.health === "crashed") return member.health;
  if (member.health === "waiting") return "attention";
  const threadState = roomMemberThreadState(snapshot, member);
  if (threadState !== null) {
    return threadState.needsAttention ? "attention" : threadState.active ? "working" : "idle";
  }
  if (member.health === "working") return "working";
  return "idle";
}

function authorMemberId(author: RoomMessageAuthor): string {
  if (author.kind === "bot") {
    if ("instanceId" in author && author.instanceId !== undefined) return author.instanceId;
    if (author.botId !== undefined) return author.botId;
  }
  return author.name;
}

function canGroupConsecutiveBotMessages(
  previous: RoomTranscriptMessageItem,
  next: RoomTranscriptMessageItem,
): boolean {
  if (authorMemberId(previous.author) !== authorMemberId(next.author)) return false;
  const prevMs = Date.parse(previous.createdAt);
  const nextMs = Date.parse(next.createdAt);
  if (Number.isFinite(prevMs) && Number.isFinite(nextMs)) {
    return Math.abs(nextMs - prevMs) <= SAME_MEMBER_GROUP_WINDOW_MS;
  }
  return true;
}

function groupRoomTranscriptItems(
  items: readonly RoomTimelineItem[],
): readonly GroupTranscriptEntry[] {
  const entries: GroupTranscriptEntry[] = [];
  for (const item of items) {
    if (item.type === "proposal") continue;
    if (item.type === "notice") {
      entries.push({ kind: "notice", key: roomTimelineItemIdentity(item), item });
      continue;
    }
    if (item.type === "post") {
      entries.push({ kind: "post", key: roomTimelineItemIdentity(item), item });
      continue;
    }
    if (item.author.kind === "human") {
      entries.push({ kind: "human", key: `msg:${item.messageId}`, item });
      continue;
    }
    const previous = entries.at(-1);
    if (
      previous !== undefined &&
      previous.kind === "bot-turn" &&
      canGroupConsecutiveBotMessages(previous.items[previous.items.length - 1]!, item)
    ) {
      entries[entries.length - 1] = {
        ...previous,
        items: [...previous.items, item],
      };
      continue;
    }
    entries.push({
      kind: "bot-turn",
      key: `turn:${item.messageId}`,
      authorKey: authorMemberId(item.author),
      items: [item],
    });
  }
  return entries;
}

function transcriptEntrySpacingClass(
  previous: GroupTranscriptEntry | undefined,
  current: GroupTranscriptEntry,
): string {
  if (previous === undefined) return "";
  switch (current.kind) {
    case "human":
      if (previous.kind === "human") return "mt-2.5";
      if (previous.kind === "bot-turn") return "mt-9";
      return "mt-7";
    case "bot-turn":
      if (previous.kind === "bot-turn") return "mt-8";
      return "mt-5";
    case "post":
      if (previous.kind === "post") return "mt-1.5";
      if (previous.kind === "human") return "mt-2.5";
      if (previous.kind === "notice") return "mt-3";
      return "mt-3.5";
    case "notice":
      if (previous.kind === "notice") return "mt-2";
      if (previous.kind === "post") return "mt-3";
      return "mt-5";
  }
}

export function OrcaGroupChatPane(props: {
  readonly environmentId: EnvironmentId;
  readonly roomId: RoomId;
  readonly summary: RoomSummary | null;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly panelRef?: ScopedThreadRef | undefined;
  readonly activeWorkspaceRoot?: string | undefined;
  readonly onRegisterComposer?: ((handle: RoomComposerHandle | null) => void) | undefined;
}) {
  const gt = useGT();
  const timelineQuery = useEnvironmentQuery(
    roomEnvironment.timeline({
      environmentId: props.environmentId,
      input: { roomId: props.roomId },
    }),
  );
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  const fetchIncrement = useAtomCommand(fetchTimelineIncrement, { reportFailure: false });
  const acceptPending = useAtomCommand(roomEnvironment.acceptPending, { reportFailure: false });
  const stopRoom = useAtomCommand(roomEnvironment.stop, { reportFailure: false });

  const canOperate = useAtomValue(
    roomEnvironment.postMessage.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canAcceptPending = useAtomValue(
    roomEnvironment.acceptPending.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );

  const { dismissed, dismiss, restore } = useDismissedRoomProposals();
  const [optimisticPosts, setOptimisticPosts] = useState<readonly OptimisticRoomMessage[]>([]);
  const [acceptedProposals, setAcceptedProposals] = useState<ReadonlySet<string>>(() => new Set());
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [tail, setTail] = useState<RoomTimelineTail | null>(null);
  const [scrolledAway, setScrolledAway] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<RoomComposerHandle | null>(null);
  const pinnedToBottom = useRef(true);
  const incrementInFlight = useRef(false);
  const pendingIncrement = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const setComposerHandle = useStableCallback((handle: RoomComposerHandle | null) => {
    composerRef.current = handle;
    props.onRegisterComposer?.(handle);
  });

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- clears pending clipboard feedback timer on unmount
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const timeline = timelineQuery.data ?? null;
  const tailCurrent = tail !== null && tail.roomId === props.roomId;
  const tailIsNewer = tailCurrent && tail.fetchedAt >= timelineQuery.dataUpdatedAt;
  const room = (tailIsNewer ? tail.room : null) ?? timeline?.room ?? props.summary?.room ?? null;
  const members =
    (tailIsNewer ? tail.members : null) ?? timeline?.members ?? props.summary?.members ?? [];
  const state =
    (tailIsNewer ? tail.state : null) ?? timeline?.state ?? props.summary?.state ?? null;
  const windowItems = timeline?.items ?? [];
  const serverItems = tailIsNewer ? tail.items : windowItems;

  const latestItemsRef = useRef<RoomTimelineWindow>({
    roomId: props.roomId,
    items: serverItems,
    timelineUpdatedAt: timelineQuery.dataUpdatedAt,
  });
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- keeps incremental cursor merges aligned with the latest rendered room window
  useLayoutEffect(() => {
    latestItemsRef.current = {
      roomId: props.roomId,
      items: serverItems,
      timelineUpdatedAt: timelineQuery.dataUpdatedAt,
    };
  }, [props.roomId, serverItems, timelineQuery.dataUpdatedAt]);

  const activitySignature = roomTimelineSignature(snapshot, members);

  const loadIncrement = async (): Promise<boolean> => {
    if (incrementInFlight.current) {
      pendingIncrement.current = true;
      return true;
    }
    const baseWindow = latestItemsRef.current;
    if (baseWindow.roomId !== props.roomId) return false;
    const afterSequence = roomTimelineAfterSequence(baseWindow.items);
    if (afterSequence === null) return false;
    incrementInFlight.current = true;
    const result = await fetchIncrement({
      environmentId: props.environmentId,
      input: { roomId: props.roomId, afterSequence },
    });
    incrementInFlight.current = false;
    if (result._tag !== "Success" || latestItemsRef.current.roomId !== props.roomId) {
      if (pendingIncrement.current) {
        pendingIncrement.current = false;
        void loadIncrement();
      }
      return false;
    }
    const merged = mergeRoomTimelineIncrement(latestItemsRef.current.items, result.value.items);
    const fetchedAt = Math.max(Date.now(), latestItemsRef.current.timelineUpdatedAt + 1);
    latestItemsRef.current = {
      roomId: props.roomId,
      items: merged,
      timelineUpdatedAt: latestItemsRef.current.timelineUpdatedAt,
    };
    setTail({
      roomId: props.roomId,
      items: merged,
      room: result.value.room,
      members: result.value.members,
      state: result.value.state,
      fetchedAt,
    });
    setOptimisticPosts((current) =>
      reclaimDeliveredOptimisticMessages(current, merged, props.roomId),
    );
    if (pendingIncrement.current) {
      pendingIncrement.current = false;
      void loadIncrement();
    }
    return true;
  };

  useRoomSnapshotRefresh({
    signature: activitySignature,
    enabled: room !== null && members.length > 0,
    refresh: () => {
      void loadIncrement().then((incremented) => {
        if (!incremented) timelineQuery.refresh();
      });
    },
  });

  const mergedItems = mergeRoomTimeline({
    members,
    items: serverItems,
    epoch: room?.epoch,
  });
  const displayItems = mergeRoomOptimisticMessages(mergedItems, optimisticPosts, props.roomId);
  const tailKey = roomTimelineTailKey(displayItems);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- auto-scrolls the transcript to the latest message while pinned to the bottom
  useEffect(() => {
    const node = scrollRef.current;
    if (node === null || !pinnedToBottom.current || tailKey === "empty") return;
    node.scrollTop = node.scrollHeight;
  }, [tailKey]);

  if (timelineQuery.error !== null && room === null) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
        <p role="alert" className="max-w-sm text-destructive text-sm">
          {timelineQuery.error}
        </p>
        <Button size="compact" variant="outline" onClick={() => timelineQuery.refresh()}>
          <T>Retry</T>
        </Button>
      </div>
    );
  }

  if (room === null || state === null) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
        <T>Loading group conversation…</T>
      </div>
    );
  }

  const archived = room.archivedAt !== null;
  const legacyRoom = roomProjectBinding(room) !== "project";
  const orchestration = roomOrchestration(room);
  const replyPolicy =
    orchestration.mode === "router" ? orchestration.replyPolicy : room.replyPolicy;
  const roomPanelRef = props.panelRef ?? scopeThreadRef(props.environmentId, room.hostThreadId);
  const roomAllWorkspaceRoots = resolveRoomWorkspaceRoots(
    room,
    members,
    snapshot,
    props.activeWorkspaceRoot,
  );
  const roomActiveWorkspaceRoot = props.activeWorkspaceRoot ?? roomAllWorkspaceRoots[0];
  const getAgentDirectories = () => roomAllWorkspaceRoots;

  const activeProposalItems = displayItems.filter(
    (item): item is RoomTimelineItem & { readonly type: "proposal" } =>
      item.type === "proposal" && !acceptedProposals.has(item.delivery.deliveryId),
  );
  const visibleProposals = activeProposalItems.filter(
    (item) => !dismissed.has(item.delivery.deliveryId),
  );
  const dismissedProposals = activeProposalItems.filter((item) =>
    dismissed.has(item.delivery.deliveryId),
  );
  const transcriptEntries = groupRoomTranscriptItems(displayItems);

  const handleCopyMessage = (id: string, text: string) => {
    void copyTextToClipboard(text).then((ok) => {
      if (!ok) return;
      setCopiedId(id);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopiedId((current) => (current === id ? null : current));
      }, 1500);
    });
  };

  const handleApproveProposal = async (deliveryId: RoomTimelineItem & { type: "proposal" }) => {
    if (!canAcceptPending || actionBusy) return;
    setActionBusy(true);
    setActionError(null);
    const result = await acceptPending({
      environmentId: props.environmentId,
      input: { roomId: props.roomId, deliveryId: deliveryId.delivery.deliveryId },
    });
    setActionBusy(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      setActionError(failure);
      return;
    }
    setAcceptedProposals((current) => new Set([...current, deliveryId.delivery.deliveryId]));
    timelineQuery.refresh();
  };

  const handleStopRun = async () => {
    if (!canOperate || archived || actionBusy) return;
    setActionBusy(true);
    setActionError(null);
    const result = await stopRoom({
      environmentId: props.environmentId,
      input: { roomId: props.roomId },
    });
    setActionBusy(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) setActionError(failure);
  };

  const handleJumpToLatest = () => {
    const node = scrollRef.current;
    if (node !== null) {
      node.scrollTop = node.scrollHeight;
    }
    pinnedToBottom.current = true;
    setScrolledAway(false);
  };

  const handlePostStart = (text: string): string => {
    const host = members.find((member) => member.kind === "human");
    const localId = `local:${Date.now()}:${optimisticPosts.length}`;
    let afterOrder = -Infinity;
    let afterUtteranceNumber = -Infinity;
    for (const item of serverItems) {
      if (item.type !== "message") continue;
      afterOrder = Math.max(afterOrder, item.order);
      if (item.utteranceNumber !== undefined) {
        afterUtteranceNumber = Math.max(afterUtteranceNumber, item.utteranceNumber);
      }
    }
    setOptimisticPosts((current) => [
      ...reclaimDeliveredOptimisticMessages(current, serverItems, props.roomId),
      {
        localId,
        roomId: props.roomId,
        threadId: host?.threadId ?? "",
        author: { kind: "human", name: host?.name ?? "" },
        text,
        createdAt: new Date().toISOString(),
        afterOrder,
        afterUtteranceNumber,
      },
    ]);
    pinnedToBottom.current = true;
    setScrolledAway(false);
    return localId;
  };

  const handlePostFailed = (localId: string) => {
    setOptimisticPosts((current) =>
      failOptimisticRoomMessage(current, localId, latestItemsRef.current.items, props.roomId),
    );
  };

  const handlePostSettled = async (localId: string, utteranceNumber?: number) => {
    setOptimisticPosts((current) =>
      settleOptimisticRoomMessage(
        current,
        localId,
        latestItemsRef.current.items,
        props.roomId,
        utteranceNumber,
      ),
    );
    const incremented = await loadIncrement();
    if (!incremented) {
      timelineQuery.refresh();
    }
    setOptimisticPosts((current) =>
      reclaimDeliveredOptimisticMessages(current, latestItemsRef.current.items, props.roomId),
    );
  };

  return (
    <div
      data-testid="orca-group-chat-pane"
      className="relative flex min-h-0 min-w-0 flex-1 flex-col"
    >
      {actionError === null ? null : (
        <div className="border-b border-destructive/30 bg-destructive/5 px-4 py-1.5 text-xs text-destructive">
          <p role="alert">{actionError}</p>
        </div>
      )}

      <div
        ref={scrollRef}
        className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col overflow-y-auto px-4"
        onScroll={(event) => {
          const el = event.currentTarget;
          const pinned = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
          pinnedToBottom.current = pinned;
          setScrolledAway((current) => (current === !pinned ? current : !pinned));
        }}
      >
        <div className="mx-auto flex w-full max-w-[var(--chat-content-max-width)] flex-1 flex-col py-6">
          {transcriptEntries.length === 0 ? (
            <div className="my-auto flex flex-col items-center gap-2 py-12 text-center">
              <p className="font-medium text-sm text-foreground">{room.name}</p>
              <p className="max-w-sm text-xs text-muted-foreground">
                <T>No messages yet. Mention a bot with @name or @everyone to start the group.</T>
              </p>
            </div>
          ) : (
            transcriptEntries.map((entry, entryIndex) => {
              const topSpacing = transcriptEntrySpacingClass(
                entryIndex > 0 ? transcriptEntries[entryIndex - 1] : undefined,
                entry,
              );

              if (entry.kind === "notice") {
                return (
                  <div
                    key={entry.key}
                    className={cn("flex items-center justify-center py-0.5", topSpacing)}
                  >
                    <span className="text-center text-xs text-muted-foreground">
                      {entry.item.text}
                    </span>
                  </div>
                );
              }

              if (entry.kind === "post") {
                const postMember = resolveAuthorMember(entry.item.author, members);
                const postCwd = resolveAuthorWorkspaceCwd({
                  member: postMember,
                  room,
                  snapshot,
                  fallbackCwd: roomActiveWorkspaceRoot,
                });
                return (
                  <div
                    key={entry.key}
                    data-testid="orca-group-status-post"
                    className={cn(
                      "flex min-w-0 items-center gap-2 px-3 py-0.5 text-xs text-muted-foreground/85",
                      topSpacing,
                    )}
                  >
                    <OrcaBotAvatar
                      id={authorMemberId(entry.item.author)}
                      name={entry.item.author.name}
                      className="size-4 shrink-0 rounded-full text-4xs"
                    />
                    <span className="shrink-0 font-medium text-foreground/80">
                      {entry.item.author.name}
                    </span>
                    <ChatMarkdown
                      inline
                      text={entry.item.text}
                      cwd={postCwd}
                      panelRoot={roomActiveWorkspaceRoot}
                      agentDirectories={getAgentDirectories}
                      threadRef={roomPanelRef}
                      environmentId={props.environmentId}
                      className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
                    />
                    <span className="shrink-0 text-3xs tabular-nums">
                      <RelativeTime timestamp={entry.item.createdAt} />
                    </span>
                  </div>
                );
              }

              if (entry.kind === "human") {
                const copied = copiedId === entry.key;
                return (
                  <div
                    key={entry.key}
                    data-testid="orca-group-owner-message"
                    className={cn("group/owner-msg flex flex-col items-end gap-1", topSpacing)}
                  >
                    <div className="max-w-[80%] rounded-2xl bg-message px-3.5 py-2.5 text-message-foreground [&_[data-slot=context-chip]]:[--context-chip-message-ink:var(--context-chip-message)]">
                      <ChatMarkdown
                        text={entry.item.text}
                        extensions={USER_MESSAGE_MARKDOWN}
                        lineBreaks
                        parseRawHtml={false}
                        cwd={roomActiveWorkspaceRoot}
                        panelRoot={roomActiveWorkspaceRoot}
                        agentDirectories={getAgentDirectories}
                        threadRef={roomPanelRef}
                        environmentId={props.environmentId}
                      />
                    </div>
                    <div className="flex items-center gap-1 px-1 text-3xs text-muted-foreground opacity-0 transition-opacity group-hover/owner-msg:opacity-100 group-focus-within/owner-msg:opacity-100">
                      <span>
                        {entry.item.author.name} · <RelativeTime timestamp={entry.item.createdAt} />
                      </span>
                      <SharedTooltipTrigger
                        label={copied ? gt`Copied` : gt`Copy message`}
                        side="bottom"
                        render={
                          <Button
                            size="icon-micro"
                            variant="ghost"
                            aria-label={gt`Copy message`}
                            onClick={() => handleCopyMessage(entry.key, entry.item.text)}
                          />
                        }
                      >
                        {copied ? (
                          <CheckIcon aria-hidden="true" />
                        ) : (
                          <CopyIcon aria-hidden="true" />
                        )}
                      </SharedTooltipTrigger>
                    </div>
                  </div>
                );
              }

              const firstItem = entry.items[0];
              const firstMsgKey = `msg:${firstItem.messageId}`;
              const firstCopied = copiedId === firstMsgKey;
              const member = resolveAuthorMember(firstItem.author, members);
              const liveStatus = member === undefined ? "idle" : memberLiveStatus(member, snapshot);
              const firstOpenable =
                firstItem.openable !== false && roomThreadOpenable(firstItem.threadId, room);

              return (
                <section
                  key={entry.key}
                  data-testid="orca-group-bot-turn"
                  data-turn-author={entry.authorKey}
                  data-turn-message-count={entry.items.length}
                  className={cn("group/bot-turn flex flex-col", topSpacing)}
                >
                  <header
                    data-testid="orca-group-bot-turn-header"
                    className="flex min-h-9 items-center gap-2 rounded-b-lg border-t border-border bg-foreground/[0.03] px-3 py-1.5 dark:border-foreground/12 dark:bg-foreground/[0.045]"
                  >
                    <OrcaBotAvatar
                      id={entry.authorKey}
                      name={firstItem.author.name}
                      className="size-6 shrink-0 rounded-md text-3xs"
                    />
                    <span className="truncate font-semibold text-sm text-foreground">
                      {firstItem.author.name}
                    </span>
                    {liveStatus === "working" ? (
                      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-agent-working/10 px-1.5 py-0.5 font-medium text-2xs text-agent-working-text">
                        <span
                          className="size-1.5 rounded-full bg-agent-working"
                          aria-hidden="true"
                        />
                        <T>Working</T>
                      </span>
                    ) : liveStatus === "attention" ? (
                      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-agent-question/12 px-1.5 py-0.5 font-medium text-2xs text-agent-question-text">
                        <span
                          className="size-1.5 rounded-full bg-agent-question"
                          aria-hidden="true"
                        />
                        <T>Needs you</T>
                      </span>
                    ) : null}
                    <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                      <RelativeTime timestamp={firstItem.createdAt} />
                    </span>
                    <div className="ml-auto flex shrink-0 items-center gap-0.5">
                      {liveStatus === "working" && canOperate && !archived ? (
                        <SharedTooltipTrigger
                          label={gt`Stop ${{ name: firstItem.author.name }}`}
                          side="bottom"
                          render={
                            <Button
                              size="icon-micro"
                              variant="ghost"
                              disabled={actionBusy}
                              aria-label={gt`Stop ${{ name: firstItem.author.name }}`}
                              onClick={() => void handleStopRun()}
                            />
                          }
                        >
                          <SquareIcon aria-hidden="true" />
                        </SharedTooltipTrigger>
                      ) : null}
                      <div
                        className={cn(
                          "flex shrink-0 items-center gap-0.5 transition-opacity",
                          firstCopied
                            ? "opacity-100"
                            : "pointer-fine:opacity-0 group-hover/bot-turn:opacity-100 group-focus-within/bot-turn:opacity-100",
                        )}
                      >
                        <SharedTooltipTrigger
                          label={gt`Reply to ${{ name: firstItem.author.name }}`}
                          side="bottom"
                          render={
                            <Button
                              size="micro"
                              variant="ghost"
                              disabled={!canOperate || archived || legacyRoom}
                              onClick={() =>
                                composerRef.current?.insertMention(firstItem.author.name)
                              }
                            />
                          }
                        >
                          <ReplyIcon aria-hidden="true" />
                          <T>Reply</T>
                        </SharedTooltipTrigger>
                        {firstOpenable ? (
                          <Button
                            size="micro"
                            variant="ghost"
                            onClick={() => props.onOpenThread(firstItem.threadId)}
                          >
                            <ArrowUpRightIcon aria-hidden="true" />
                            <T>Thread</T>
                          </Button>
                        ) : null}
                        <SharedTooltipTrigger
                          label={firstCopied ? gt`Copied` : gt`Copy message`}
                          side="bottom"
                          render={
                            <Button
                              size="icon-micro"
                              variant="ghost"
                              aria-label={gt`Copy message`}
                              onClick={() => handleCopyMessage(firstMsgKey, firstItem.text)}
                            />
                          }
                        >
                          {firstCopied ? (
                            <CheckIcon aria-hidden="true" />
                          ) : (
                            <CopyIcon aria-hidden="true" />
                          )}
                        </SharedTooltipTrigger>
                      </div>
                    </div>
                  </header>

                  <div
                    data-testid="orca-group-bot-turn-body"
                    className="relative min-w-0 pt-2.5 pr-2 pb-1.5 pl-11"
                  >
                    <span
                      aria-hidden="true"
                      data-testid="orca-group-bot-turn-rail"
                      className={cn(
                        "pointer-events-none absolute top-2 bottom-1.5 left-6 w-0.5 -translate-x-1/2 rounded-full opacity-70 transition-opacity group-hover/bot-turn:opacity-100",
                        botAvatarRailClass(entry.authorKey),
                      )}
                    />
                    {entry.items.map((msg, msgIndex) => {
                      const msgKey = `msg:${msg.messageId}`;
                      const isContinuation = msgIndex > 0;
                      const msgCopied = copiedId === msgKey;
                      const msgOpenable =
                        isContinuation &&
                        msg.threadId !== firstItem.threadId &&
                        msg.openable !== false &&
                        roomThreadOpenable(msg.threadId, room);
                      const authorCwd = resolveAuthorWorkspaceCwd({
                        threadId: msg.threadId,
                        member,
                        room,
                        snapshot,
                        fallbackCwd: roomActiveWorkspaceRoot,
                      });
                      return (
                        <div
                          key={msgKey}
                          data-testid="orca-group-bot-message"
                          data-group-continuation={isContinuation ? "true" : undefined}
                          className={cn(
                            "group/bot-msg relative min-w-0 text-sm leading-relaxed text-foreground",
                            isContinuation &&
                              "mt-3 border-t border-border/60 pt-3 dark:border-foreground/8",
                          )}
                        >
                          {isContinuation ? (
                            <div
                              className={cn(
                                "absolute top-2 right-0 z-10 flex items-center gap-0.5 rounded-md border border-border/60 bg-background/95 px-1.5 py-0.5 text-2xs text-muted-foreground shadow-2xs transition-opacity",
                                msgCopied
                                  ? "opacity-100"
                                  : "pointer-fine:opacity-0 group-hover/bot-msg:opacity-100 group-focus-within/bot-msg:opacity-100",
                              )}
                            >
                              <span className="tabular-nums">
                                <RelativeTime timestamp={msg.createdAt} />
                              </span>
                              {msgOpenable ? (
                                <Button
                                  size="micro"
                                  variant="ghost"
                                  onClick={() => props.onOpenThread(msg.threadId)}
                                >
                                  <ArrowUpRightIcon aria-hidden="true" />
                                  <T>Thread</T>
                                </Button>
                              ) : null}
                              <SharedTooltipTrigger
                                label={msgCopied ? gt`Copied` : gt`Copy message`}
                                side="bottom"
                                render={
                                  <Button
                                    size="icon-micro"
                                    variant="ghost"
                                    aria-label={gt`Copy message`}
                                    onClick={() => handleCopyMessage(msgKey, msg.text)}
                                  />
                                }
                              >
                                {msgCopied ? (
                                  <CheckIcon aria-hidden="true" />
                                ) : (
                                  <CopyIcon aria-hidden="true" />
                                )}
                              </SharedTooltipTrigger>
                            </div>
                          ) : null}
                          <ChatMarkdown
                            text={msg.text}
                            cwd={authorCwd}
                            panelRoot={roomActiveWorkspaceRoot}
                            agentDirectories={getAgentDirectories}
                            threadRef={roomPanelRef}
                            environmentId={props.environmentId}
                          />
                        </div>
                      );
                    })}
                  </div>
                </section>
              );
            })
          )}
        </div>
      </div>

      {scrolledAway && transcriptEntries.length > 0 ? (
        <div className="pointer-events-none mx-auto -mt-9 mb-2 flex w-full max-w-[var(--chat-content-max-width)] justify-center px-4">
          <span className="pointer-events-auto inline-flex rounded-lg shadow-sm">
            <Button size="compact" variant="secondary" onClick={handleJumpToLatest}>
              <ArrowDownIcon aria-hidden="true" />
              <T>Jump to latest</T>
            </Button>
          </span>
        </div>
      ) : null}

      {visibleProposals.length > 0 || dismissedProposals.length > 0 ? (
        <div
          tabIndex={-1}
          data-testid="orca-group-approval-dock"
          data-room-approval-dock={props.roomId}
          className="mx-auto mb-1 flex w-full max-w-[var(--chat-content-max-width)] shrink-0 flex-col gap-1.5 px-4 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {visibleProposals.map((item) => {
            const targetName =
              members.find((m) => m.memberId === item.delivery.targetMemberId)?.name ??
              item.delivery.targetMemberId;
            return (
              <div
                key={item.delivery.deliveryId}
                className="flex flex-col gap-2 rounded-lg border border-question-option-border bg-foreground/[0.035] px-3 py-2.5"
              >
                <div className="flex items-center gap-2">
                  <ShieldIcon
                    className="size-3.5 shrink-0 text-agent-question"
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1 truncate font-medium text-xs text-foreground">
                    {item.delivery.author.name} → {targetName}
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      size="micro"
                      disabled={!canAcceptPending || actionBusy}
                      onClick={() => void handleApproveProposal(item)}
                    >
                      <CheckIcon aria-hidden="true" />
                      <T>Approve</T>
                    </Button>
                    <Button
                      size="icon-micro"
                      variant="ghost"
                      aria-label={gt`Dismiss proposal`}
                      onClick={() => dismiss(item.delivery.deliveryId)}
                    >
                      <XIcon aria-hidden="true" />
                    </Button>
                  </div>
                </div>
                {item.delivery.handoff !== undefined ? (
                  <RoomHandoffCapsule handoff={item.delivery.handoff} />
                ) : (
                  <p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">
                    {item.delivery.text}
                  </p>
                )}
              </div>
            );
          })}
          {dismissedProposals.length > 0 ? (
            <div
              data-testid="orca-dismissed-proposals-bar"
              className="flex items-center justify-between gap-2 rounded-lg bg-foreground/[0.03] px-3 py-1.5 text-xs text-muted-foreground"
            >
              <span>
                {gt`${plural(
                  { count: dismissedProposals.length },
                  {
                    one: part`${{ count: dismissedProposals.length }} dismissed proposal`,
                    other: part`${{ count: dismissedProposals.length }} dismissed proposals`,
                  },
                )}`}
              </span>
              <Button
                size="micro"
                variant="ghost"
                onClick={() => {
                  for (const item of dismissedProposals) {
                    restore(item.delivery.deliveryId);
                  }
                }}
              >
                <RotateCcwIcon aria-hidden="true" />
                <T>Restore dismissed</T>
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="mx-auto w-full max-w-[var(--chat-content-max-width)] shrink-0">
        <RoomComposer
          composerRef={setComposerHandle}
          environmentId={props.environmentId}
          roomId={props.roomId}
          members={members}
          routingMode={orchestration.mode}
          replyPolicy={replyPolicy}
          paused={state.paused}
          archived={archived}
          legacy={legacyRoom}
          canPost={canOperate && !archived && !legacyRoom}
          onPostStart={handlePostStart}
          onPostFailed={handlePostFailed}
          onPostSettled={handlePostSettled}
        />
      </div>
    </div>
  );
}
