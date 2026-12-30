import {
  roomProjectBinding,
  type EnvironmentId,
  type OrchestrationV2ShellSnapshot,
  type RoomId,
  type RoomMember,
  type RoomMessageAuthor,
  type RoomSummary,
  type RoomTimeline,
  type RoomTimelineItem,
  type ThreadId,
} from "@n9tools/contracts";
import {
  mergeRoomTimelineIncrement,
  roomMemberThreadState,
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
  ArrowUpRightIcon,
  CheckIcon,
  PlayIcon,
  PlusIcon,
  RotateCcwIcon,
  ShieldIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { useRoomSnapshotRefresh } from "../../hooks/useRoomSnapshotRefresh";
import { useEnvironmentQuery } from "../../state/query";
import { environmentSnapshotAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { RelativeTime } from "../RelativeTime";
import { RoomComposer } from "../rooms/RoomComposer";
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
import { OrcaBotAvatar } from "./OrcaBotAvatar";
import { activeRoomBotMembers } from "./useOrcaWorkbenchData";

const ALWAYS_ALLOWED = Atom.make(true);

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

function resolveAuthorMember(
  author: RoomMessageAuthor,
  members: readonly RoomMember[],
): RoomMember | undefined {
  if (author.kind !== "bot") return undefined;
  if ("instanceId" in author && author.instanceId !== undefined) {
    const byInstance = members.find((member) => member.instanceId === author.instanceId);
    if (byInstance !== undefined) return byInstance;
  }
  if (author.botId !== undefined) {
    const byBotId = members.find(
      (member) => member.sourceBotId === author.botId || member.botId === author.botId,
    );
    if (byBotId !== undefined) return byBotId;
  }
  return members.find((member) => member.name === author.name);
}

export function OrcaGroupChatPane(props: {
  readonly environmentId: EnvironmentId;
  readonly roomId: RoomId;
  readonly summary: RoomSummary | null;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onAddMember: () => void;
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
  const resumeRoom = useAtomCommand(roomEnvironment.resume, { reportFailure: false });

  const canOperate = useAtomValue(
    roomEnvironment.postMessage.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canAcceptPending = useAtomValue(
    roomEnvironment.acceptPending.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );
  const canInstantiate = useAtomValue(
    roomEnvironment.instantiateMember.permissionAtom?.(props.environmentId) ?? ALWAYS_ALLOWED,
  );

  const { dismissed, dismiss, restore } = useDismissedRoomProposals();
  const [optimisticPosts, setOptimisticPosts] = useState<readonly OptimisticRoomMessage[]>([]);
  const [acceptedProposals, setAcceptedProposals] = useState<ReadonlySet<string>>(() => new Set());
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [tail, setTail] = useState<RoomTimelineTail | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedToBottom = useRef(true);
  const incrementInFlight = useRef(false);
  const pendingIncrement = useRef(false);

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

  const botMembers = activeRoomBotMembers(members);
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
  const transcriptItems = displayItems.filter((item) => item.type !== "proposal");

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

  const handleTogglePause = async () => {
    if (!canOperate || archived || actionBusy) return;
    setActionBusy(true);
    setActionError(null);
    const result = state.paused
      ? await resumeRoom({ environmentId: props.environmentId, input: { roomId: props.roomId } })
      : await stopRoom({ environmentId: props.environmentId, input: { roomId: props.roomId } });
    setActionBusy(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) setActionError(failure);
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

  const workingMembers = botMembers.filter((member) => {
    const status = memberLiveStatus(member, snapshot);
    return status === "working" || status === "attention";
  });

  return (
    <div data-testid="orca-group-chat-pane" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-4 py-1.5">
        <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          {archived ? (
            <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-3xs font-medium text-muted-foreground">
              <T>Archived</T>
            </span>
          ) : state.paused ? (
            <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-3xs font-medium text-muted-foreground">
              <T>Stopped</T>
            </span>
          ) : workingMembers.length > 0 ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-foreground/[0.05] px-2 py-0.5 text-3xs font-medium text-foreground">
              <span className="size-1.5 rounded-full bg-agent-working" aria-hidden="true" />
              {gt`${{ count: workingMembers.length }} working`}
            </span>
          ) : (
            <span className="truncate">
              {gt`${plural(
                { count: botMembers.length },
                {
                  one: part`${{ count: botMembers.length }} member`,
                  other: part`${{ count: botMembers.length }} members`,
                },
              )}`}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {!archived && !legacyRoom ? (
            <Button
              size="compact"
              variant="ghost"
              disabled={!canInstantiate}
              onClick={props.onAddMember}
            >
              <PlusIcon aria-hidden="true" />
              <T>Add member</T>
            </Button>
          ) : null}
          {!archived ? (
            <Button
              size="compact"
              variant="ghost"
              disabled={!canOperate || actionBusy || (state.paused && legacyRoom)}
              onClick={() => void handleTogglePause()}
            >
              {state.paused ? (
                <>
                  <PlayIcon aria-hidden="true" />
                  <T>Resume</T>
                </>
              ) : (
                <>
                  <SquareIcon aria-hidden="true" />
                  <T>Stop</T>
                </>
              )}
            </Button>
          ) : null}
        </div>
      </div>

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
          pinnedToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
        }}
      >
        <div className="mx-auto flex w-full max-w-[var(--chat-content-max-width)] flex-1 flex-col space-y-5 py-6">
          {transcriptItems.length === 0 ? (
            <div className="my-auto flex flex-col items-center gap-2 py-12 text-center">
              <p className="font-medium text-sm text-foreground">{room.name}</p>
              <p className="max-w-sm text-xs text-muted-foreground">
                <T>No messages yet. Mention a bot with @name or @everyone to start the group.</T>
              </p>
            </div>
          ) : (
            transcriptItems.map((item) => {
              if (item.type === "notice") {
                return (
                  <div
                    key={roomTimelineItemIdentity(item)}
                    className="flex items-center justify-center py-1"
                  >
                    <span className="rounded-full bg-foreground/[0.04] px-3 py-1 text-xs text-muted-foreground">
                      {item.text}
                    </span>
                  </div>
                );
              }

              if (item.type === "post") {
                return (
                  <div
                    key={roomTimelineItemIdentity(item)}
                    className="flex items-start gap-2.5 rounded-xl bg-foreground/[0.03] px-3.5 py-2.5"
                  >
                    <OrcaBotAvatar
                      id={authorMemberId(item.author)}
                      name={item.author.name}
                      className="mt-0.5 size-6 rounded-md text-3xs"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-xs text-foreground">
                          {item.author.name}
                        </span>
                        <span className="text-3xs text-muted-foreground">
                          <RelativeTime timestamp={item.createdAt} />
                        </span>
                      </div>
                      <p className="mt-1 whitespace-pre-wrap break-words text-sm leading-5 text-muted-foreground">
                        {item.text}
                      </p>
                    </div>
                  </div>
                );
              }

              if (item.type === "message" && item.author.kind === "human") {
                return (
                  <div
                    key={`msg:${item.messageId}`}
                    data-testid="orca-group-owner-message"
                    className="flex flex-col items-end gap-1"
                  >
                    <div className="max-w-[85%] rounded-2xl bg-message px-4 py-2.5 text-message-foreground">
                      <p className="whitespace-pre-wrap break-words text-sm leading-6">
                        {item.text}
                      </p>
                    </div>
                    <span className="px-1 text-3xs text-muted-foreground">
                      {item.author.name} · <RelativeTime timestamp={item.createdAt} />
                    </span>
                  </div>
                );
              }

              if (item.type === "message") {
                const member = resolveAuthorMember(item.author, members);
                const liveStatus =
                  member === undefined ? "idle" : memberLiveStatus(member, snapshot);
                const openable = item.openable !== false && roomThreadOpenable(item.threadId, room);

                return (
                  <div
                    key={`msg:${item.messageId}`}
                    data-testid="orca-group-bot-turn"
                    className="flex flex-col gap-2"
                  >
                    <div className="flex items-center gap-2">
                      <OrcaBotAvatar
                        id={authorMemberId(item.author)}
                        name={item.author.name}
                        className="size-6 rounded-md text-3xs"
                      />
                      <span className="font-semibold text-sm text-foreground">
                        {item.author.name}
                      </span>
                      {liveStatus === "working" ? (
                        <span className="inline-flex items-center gap-1 text-xs text-agent-working-text">
                          <span
                            className="size-1.5 rounded-full bg-agent-working"
                            aria-hidden="true"
                          />
                          <T>Working</T>
                        </span>
                      ) : liveStatus === "attention" ? (
                        <span className="inline-flex items-center gap-1 text-xs text-agent-question-text">
                          <span
                            className="size-1.5 rounded-full bg-agent-question"
                            aria-hidden="true"
                          />
                          <T>Needs you</T>
                        </span>
                      ) : null}
                      <span className="text-3xs text-muted-foreground">
                        <RelativeTime timestamp={item.createdAt} />
                      </span>
                      {openable ? (
                        <Button
                          size="micro"
                          variant="ghost"
                          className="ml-auto"
                          onClick={() => props.onOpenThread(item.threadId)}
                        >
                          <ArrowUpRightIcon aria-hidden="true" />
                          <T>Thread</T>
                        </Button>
                      ) : null}
                    </div>
                    <div className="rounded-xl bg-foreground/[0.035] px-4 py-3 inset-ring inset-ring-border/70 dark:bg-muted/60">
                      <p className="whitespace-pre-wrap break-words text-sm leading-6 text-foreground">
                        {item.text}
                      </p>
                    </div>
                  </div>
                );
              }

              return null;
            })
          )}
        </div>
      </div>

      {visibleProposals.length > 0 || dismissedProposals.length > 0 ? (
        <div
          data-testid="orca-group-approval-dock"
          className="mx-auto mb-1 flex w-full max-w-[var(--chat-content-max-width)] shrink-0 flex-col gap-1.5 px-4"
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
