import {
  EnvironmentId,
  RoomMemberId,
  type Bot,
  type EnvironmentId as EnvironmentIdType,
  type OrchestrationV2ShellSnapshot,
  type RoomId,
  type RoomMember,
  type RoomSummary,
  type RoomWorkLedger,
  type ThreadId,
} from "@n9tools/contracts";
import * as DateTime from "effect/DateTime";
import { activeBots } from "@n9tools/client-runtime/state/bots";
import { roomMemberThreadIds, roomMemberThreadState } from "@n9tools/client-runtime/state/rooms";
import { useAtomValue } from "@effect/atom-react";

import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { environmentSnapshotAtom } from "../../state/shell";
import { botEnvironment, roomEnvironment } from "../rooms/roomAtoms";
import { roomContextEnvironment } from "../rooms/roomContextAtoms";
import {
  botDescription,
  botMemberThreadIds,
  liveThreadSignature,
  parseLiveThreadSignature,
} from "../sidebar/sidebarBotCards.logic";
import {
  resolveBotEffectiveAvatar,
  resolveBotEffectivePersona,
  sortWorkbenchSidebarRows,
  type WorkbenchItem,
  type WorkbenchItemLink,
  type WorkbenchItemStatus,
  type WorkbenchNeedAsk,
  type WorkbenchSidebarMemberFace,
  type WorkbenchSidebarRowModel,
  type WorkbenchSidebarRowStatus,
} from "./types";

const NO_ROOMS: readonly RoomSummary[] = [];
const NO_BOTS: readonly Bot[] = [];

function parseTimestampMs(
  value: string | DateTime.Utc | null | undefined,
  fallback: number,
): number {
  if (typeof value === "string") {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : fallback;
  }
  if (value !== null && value !== undefined) {
    const ms = DateTime.toEpochMillis(value);
    return Number.isFinite(ms) ? ms : fallback;
  }
  return fallback;
}

export function useWorkbenchEnvironmentId(requestedEnv?: string): EnvironmentIdType | null {
  const connectedIds = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();

  const connected = environments.filter((environment) =>
    connectedIds.includes(environment.environmentId),
  );
  const asked =
    requestedEnv !== undefined && requestedEnv.trim().length > 0
      ? EnvironmentId.make(requestedEnv)
      : null;
  if (asked !== null) {
    return (
      connected.find((environment) => environment.environmentId === asked)?.environmentId ?? null
    );
  }
  return (
    connected.find((environment) => environment.environmentId === primaryEnvironmentId)
      ?.environmentId ??
    connected[0]?.environmentId ??
    null
  );
}

export function activeRoomBotMembers(members: readonly RoomMember[]): readonly RoomMember[] {
  return members.filter((member) => member.kind === "bot" && member.status !== "removed");
}

export function buildOrcaSidebarRows(input: {
  readonly bots: readonly Bot[];
  readonly rooms: readonly RoomSummary[];
  readonly live: ReadonlyMap<string, "attention" | "working">;
  readonly fallbackNow?: number;
}): WorkbenchSidebarRowModel[] {
  const now = input.fallbackNow ?? Date.now();
  const visibleBots = activeBots(input.bots);
  const openRooms = input.rooms.filter((summary) => summary.room.archivedAt === null);
  const botById = new Map(visibleBots.map((bot) => [bot.botId, bot]));

  const botRows: WorkbenchSidebarRowModel[] = visibleBots.map((bot) => {
    let attentionCount = 0;
    let workingCount = 0;
    for (const summary of openRooms) {
      for (const member of summary.members) {
        if (member.kind !== "bot" || member.status === "removed") continue;
        if (member.sourceBotId !== bot.botId && member.botId !== bot.botId) continue;
        for (const threadId of roomMemberThreadIds(member)) {
          const state = input.live.get(threadId);
          if (state === "attention") attentionCount += 1;
          else if (state === "working") workingCount += 1;
        }
      }
      for (const pending of summary.state.pending) {
        if (pending.status !== "proposal" || pending.epoch !== summary.room.epoch) continue;
        const target = summary.members.find((m) => m.memberId === pending.targetMemberId);
        if (
          target !== undefined &&
          (target.sourceBotId === bot.botId || target.botId === bot.botId)
        ) {
          attentionCount += 1;
        }
      }
    }
    if (bot.standaloneThreadId !== null) {
      const standalone = input.live.get(bot.standaloneThreadId);
      if (standalone === "attention") attentionCount += 1;
      else if (standalone === "working") workingCount += 1;
    }
    const status: WorkbenchSidebarRowStatus =
      attentionCount > 0 ? "attention" : workingCount > 0 ? "working" : "idle";
    const preview = botDescription(resolveBotEffectivePersona(bot));
    const ageAt = parseTimestampMs(bot.updatedAt, now);

    return {
      key: `bot:${bot.botId}`,
      kind: "bot",
      id: bot.botId,
      name: bot.name,
      avatar: resolveBotEffectiveAvatar(bot),
      status,
      needsYouCount: attentionCount,
      unread: attentionCount > 0,
      previewLine: preview,
      ageAt,
    };
  });

  const groupRows: WorkbenchSidebarRowModel[] = openRooms.map((summary) => {
    const members = activeRoomBotMembers(summary.members);
    let attentionCount = 0;
    let workingCount = 0;
    for (const threadId of botMemberThreadIds([summary])) {
      const state = input.live.get(threadId);
      if (state === "attention") attentionCount += 1;
      else if (state === "working") workingCount += 1;
    }
    const activeProposals = summary.state.pending.filter(
      (pending) => pending.status === "proposal" && pending.epoch === summary.room.epoch,
    ).length;
    attentionCount += activeProposals;

    const status: WorkbenchSidebarRowStatus =
      attentionCount > 0
        ? "attention"
        : workingCount > 0
          ? "working"
          : summary.state.paused
            ? "paused"
            : "idle";

    const memberAvatars: WorkbenchSidebarMemberFace[] = members.map((member) => {
      const linkedBot =
        member.sourceBotId != null
          ? botById.get(member.sourceBotId)
          : member.botId != null
            ? botById.get(member.botId)
            : undefined;
      return {
        id: member.sourceBotId ?? member.botId ?? member.memberId,
        name: member.name,
        avatar: linkedBot === undefined ? null : resolveBotEffectiveAvatar(linkedBot),
      };
    });

    const latestUtterance = summary.state.humanUtterances.at(-1);
    const previewLine =
      latestUtterance !== undefined
        ? `${latestUtterance.authorName}: ${latestUtterance.text}`
        : members.map((member) => member.name).join(", ");

    const ageAt = parseTimestampMs(latestUtterance?.createdAt ?? summary.room.updatedAt, now);

    return {
      key: `group:${summary.room.id}`,
      kind: "group",
      id: summary.room.id,
      name: summary.room.name,
      avatar: null,
      memberAvatars,
      status,
      needsYouCount: attentionCount,
      unread: attentionCount > 0,
      previewLine,
      ageAt,
    };
  });

  return sortWorkbenchSidebarRows([...botRows, ...groupRows]);
}

export function useOrcaSidebarData(environmentId: EnvironmentIdType) {
  const botsQuery = useEnvironmentQuery(botEnvironment.list({ environmentId, input: {} }));
  const roomsQuery = useEnvironmentQuery(roomEnvironment.list({ environmentId, input: {} }));
  const bots = botsQuery.data?.bots ?? NO_BOTS;
  const rooms = roomsQuery.data?.rooms ?? NO_ROOMS;
  const watched = botMemberThreadIds(rooms, bots);
  const signature = useAtomValue(environmentSnapshotAtom(environmentId), (snapshot) =>
    liveThreadSignature(snapshot, watched),
  );
  const live = parseLiveThreadSignature(signature);
  const settled =
    (botsQuery.data !== null || botsQuery.error !== null) &&
    (roomsQuery.data !== null || roomsQuery.error !== null);

  const rows = settled ? buildOrcaSidebarRows({ bots, rooms, live }) : [];

  return {
    bots,
    rooms,
    rows,
    settled,
    botsFailed: botsQuery.error !== null,
    roomsFailed: roomsQuery.error !== null,
    refreshRooms: roomsQuery.refresh,
    refreshBots: botsQuery.refresh,
  };
}

function workItemToWorkbenchStatus(
  kind: "owe_answer" | "await_answer" | "received_handoff",
): WorkbenchItemStatus {
  if (kind === "owe_answer") return "needs_you";
  if (kind === "await_answer") return "waiting";
  return "working";
}

function memberMatchesBot(member: RoomMember, botId: string): boolean {
  return (
    member.kind === "bot" &&
    member.status !== "removed" &&
    (member.sourceBotId === botId || member.botId === botId)
  );
}

export function projectBotWorkbenchData(input: {
  readonly bot: Bot;
  readonly rooms: readonly RoomSummary[];
  readonly snapshot: OrchestrationV2ShellSnapshot | null;
  readonly dismissedProposals?: ReadonlySet<string>;
  readonly onOpenThread?: (threadId: ThreadId) => void;
  readonly onOpenRoom?: (roomId: RoomId) => void;
  readonly onApproveProposal?: (roomId: RoomId, deliveryId: string) => void | Promise<void>;
  readonly now?: number;
}): {
  readonly asks: WorkbenchNeedAsk[];
  readonly items: WorkbenchItem[];
  readonly workingCount: number;
} {
  const now = input.now ?? Date.now();
  const asks: WorkbenchNeedAsk[] = [];
  const items: WorkbenchItem[] = [];
  let workingCount = 0;
  let itemNumber = 1;
  const seenThreads = new Set<string>();

  const inspectThread = (
    threadId: ThreadId | null | undefined,
    chatTitle: string,
    chatKind: "home" | "room",
    roomId: RoomId | null,
  ) => {
    if (threadId == null || seenThreads.has(threadId)) return;
    seenThreads.add(threadId);
    const thread = input.snapshot?.threads.find((candidate) => candidate.id === threadId);
    if (thread === undefined) return;
    if (thread.pendingRuntimeRequest != null) {
      const request = thread.pendingRuntimeRequest;
      asks.push({
        key: `thread-req:${thread.id}`,
        kind: request.kind === "user_input" ? "question" : "approval",
        botId: input.bot.botId,
        roomId,
        title: thread.title,
        detail: chatTitle,
        ...(input.onOpenThread === undefined
          ? {}
          : {
              onInspect: () => input.onOpenThread?.(thread.id),
              primaryAction: {
                actionKind: "open",
                onRun: () => input.onOpenThread?.(thread.id),
              },
            }),
      });
      return;
    }

    const links: WorkbenchItemLink[] = [
      {
        kind: "thread",
        ref: thread.id,
        label: thread.title,
        state: "working",
      },
    ];
    const threadState = roomMemberThreadState(
      { threads: [thread], archivedThreads: [] },
      { memberId: RoomMemberId.make(input.bot.botId), threadId: thread.id },
    );
    if (threadState?.active) {
      workingCount += 1;
      const updatedAt = parseTimestampMs(thread.updatedAt, now);
      items.push({
        uid: `thread:${thread.id}`,
        number: itemNumber++,
        ownerBotId: input.bot.botId,
        ownerName: input.bot.name,
        roomId,
        title: thread.title,
        description: null,
        doneMeans: null,
        status: threadState.needsAttention ? "needs_you" : "working",
        chatTitle,
        chatKind,
        question: threadState.needsAttention
          ? {
              eventId: `ev:${thread.id}`,
              text: thread.title,
            }
          : null,
        wait: null,
        closeNote: null,
        snoozedUntil: null,
        links,
        lastEventId: `ev:${updatedAt}`,
        othersLastEventId: `ev:${updatedAt}`,
        lastActivityAt: updatedAt,
        createdAt: parseTimestampMs(thread.createdAt, updatedAt),
        updatedAt,
        closedAt: null,
        source: "work_ledger",
      });
    }
  };

  inspectThread(input.bot.standaloneThreadId, input.bot.name, "home", null);

  for (const summary of input.rooms) {
    if (summary.room.archivedAt !== null) continue;
    const matchedMembers = summary.members.filter((member) =>
      memberMatchesBot(member, input.bot.botId),
    );
    if (matchedMembers.length === 0) continue;
    const matchedMemberIds = new Set(matchedMembers.map((member) => member.memberId));

    for (const member of matchedMembers) {
      for (const threadId of roomMemberThreadIds(member)) {
        inspectThread(threadId, summary.room.name, "room", summary.room.id);
      }
    }

    for (const pending of summary.state.pending) {
      if (pending.status !== "proposal" || pending.epoch !== summary.room.epoch) continue;
      if (!matchedMemberIds.has(pending.targetMemberId)) continue;
      if (input.dismissedProposals?.has(pending.deliveryId) === true) continue;
      asks.push({
        key: `proposal:${summary.room.id}:${pending.deliveryId}`,
        kind: "proposal",
        botId: input.bot.botId,
        roomId: summary.room.id,
        title: `${pending.author.name} → ${input.bot.name}`,
        detail: pending.text,
        ...(input.onOpenRoom === undefined
          ? {}
          : { onInspect: () => input.onOpenRoom?.(summary.room.id) }),
        ...(input.onApproveProposal === undefined
          ? {}
          : {
              primaryAction: {
                actionKind: "approve",
                onRun: () => input.onApproveProposal?.(summary.room.id, pending.deliveryId),
              },
            }),
      });
    }

    for (const ask of summary.state.openAsks) {
      if (ask.epoch !== summary.room.epoch) continue;
      const isTarget = matchedMemberIds.has(ask.targetMemberId);
      const isAsker = matchedMemberIds.has(ask.askerMemberId);
      if (!isTarget && !isAsker) continue;
      const createdAt = parseTimestampMs(ask.createdAt, now);
      const counterpartId = isTarget ? ask.askerMemberId : ask.targetMemberId;
      const counterpartName =
        summary.members.find((m) => m.memberId === counterpartId)?.name ?? counterpartId;
      items.push({
        uid: `ask:${summary.room.id}:${ask.askId}:${isTarget ? "owe" : "wait"}`,
        number: itemNumber++,
        ownerBotId: input.bot.botId,
        ownerName: input.bot.name,
        roomId: summary.room.id,
        title: ask.question,
        description: ask.question,
        doneMeans: null,
        status: isTarget ? "needs_you" : "waiting",
        chatTitle: summary.room.name,
        chatKind: "room",
        question: isTarget
          ? {
              eventId: ask.askId,
              text: ask.question,
              gist: counterpartName,
            }
          : null,
        wait: isTarget ? null : { text: counterpartName, at: createdAt },
        closeNote: null,
        snoozedUntil: null,
        links: [],
        lastEventId: ask.askId,
        othersLastEventId: ask.askId,
        lastActivityAt: createdAt,
        createdAt,
        updatedAt: createdAt,
        closedAt: null,
        source: "work_ledger",
      });
    }
  }

  return { asks, items, workingCount };
}

export function projectGroupWorkbenchData(input: {
  readonly summary: RoomSummary;
  readonly ledger: RoomWorkLedger | null;
  readonly snapshot: OrchestrationV2ShellSnapshot | null;
  readonly dismissedProposals?: ReadonlySet<string>;
  readonly onOpenThread?: (threadId: ThreadId) => void;
  readonly onApproveProposal?: (deliveryId: string) => void | Promise<void>;
  readonly onFocusProposal?: (deliveryId: string) => void;
  readonly now?: number;
}): {
  readonly asks: WorkbenchNeedAsk[];
  readonly items: WorkbenchItem[];
  readonly workingCount: number;
} {
  const now = input.now ?? Date.now();
  const asks: WorkbenchNeedAsk[] = [];
  const items: WorkbenchItem[] = [];
  let workingCount = 0;
  let itemNumber = 1;
  const members = activeRoomBotMembers(input.summary.members);
  const memberById = new Map(input.summary.members.map((member) => [member.memberId, member]));

  for (const pending of input.summary.state.pending) {
    if (pending.status !== "proposal" || pending.epoch !== input.summary.room.epoch) continue;
    if (input.dismissedProposals?.has(pending.deliveryId) === true) continue;
    const target = memberById.get(pending.targetMemberId);
    if (target === undefined) continue;
    asks.push({
      key: `proposal:${pending.deliveryId}`,
      kind: "proposal",
      botId: target.sourceBotId ?? target.botId ?? target.memberId,
      roomId: input.summary.room.id,
      title: `${pending.author.name} → ${target.name}`,
      detail: pending.text,
      ...(input.onFocusProposal === undefined
        ? {}
        : { onInspect: () => input.onFocusProposal?.(pending.deliveryId) }),
      ...(input.onApproveProposal === undefined
        ? {}
        : {
            primaryAction: {
              actionKind: "approve",
              onRun: () => input.onApproveProposal?.(pending.deliveryId),
            },
          }),
    });
  }

  const seenThreads = new Set<string>();
  for (const member of members) {
    const ownerBotId = member.sourceBotId ?? member.botId ?? member.memberId;
    for (const threadId of roomMemberThreadIds(member)) {
      if (seenThreads.has(threadId)) continue;
      seenThreads.add(threadId);
      const thread = input.snapshot?.threads.find((candidate) => candidate.id === threadId);
      if (thread === undefined) continue;
      if (thread.pendingRuntimeRequest != null) {
        const request = thread.pendingRuntimeRequest;
        asks.push({
          key: `thread-req:${thread.id}`,
          kind: request.kind === "user_input" ? "question" : "approval",
          botId: ownerBotId,
          roomId: input.summary.room.id,
          title: `${member.name} · ${thread.title}`,
          detail: input.summary.room.name,
          ...(input.onOpenThread === undefined
            ? {}
            : {
                onInspect: () => input.onOpenThread?.(thread.id),
                primaryAction: {
                  actionKind: "open",
                  onRun: () => input.onOpenThread?.(thread.id),
                },
              }),
        });
        continue;
      }

      const threadState = roomMemberThreadState(
        { threads: [thread], archivedThreads: [] },
        { memberId: member.memberId, threadId: thread.id },
      );
      if (threadState?.active) {
        workingCount += 1;
        const updatedAt = parseTimestampMs(thread.updatedAt, now);
        items.push({
          uid: `thread:${thread.id}`,
          number: itemNumber++,
          ownerBotId,
          ownerName: member.name,
          roomId: input.summary.room.id,
          title: thread.title,
          description: null,
          doneMeans: null,
          status: threadState.needsAttention ? "needs_you" : "working",
          chatTitle: input.summary.room.name,
          chatKind: "room",
          question: threadState.needsAttention
            ? { eventId: `ev:${thread.id}`, text: thread.title }
            : null,
          wait: null,
          closeNote: null,
          snoozedUntil: null,
          links: [
            {
              kind: "thread",
              ref: thread.id,
              label: thread.title,
              state: "working",
            },
          ],
          lastEventId: `ev:${updatedAt}`,
          othersLastEventId: `ev:${updatedAt}`,
          lastActivityAt: updatedAt,
          createdAt: parseTimestampMs(thread.createdAt, updatedAt),
          updatedAt,
          closedAt: null,
          source: "work_ledger",
        });
      }
    }
  }

  const ledgerItems = input.ledger?.items ?? [];
  if (ledgerItems.length > 0) {
    for (const work of ledgerItems) {
      const member = memberById.get(work.memberId);
      if (member === undefined || member.status === "removed") continue;
      const counterpart = memberById.get(work.counterpartMemberId);
      const createdAt = parseTimestampMs(work.createdAt, now);
      const status = workItemToWorkbenchStatus(work.kind);
      const ownerBotId = member.sourceBotId ?? member.botId ?? member.memberId;
      items.push({
        uid: `ledger:${work.kind}:${work.workId}`,
        number: itemNumber++,
        ownerBotId,
        ownerName: member.name,
        roomId: input.summary.room.id,
        title: work.summary,
        description: work.summary,
        doneMeans: null,
        status,
        chatTitle: input.summary.room.name,
        chatKind: "room",
        question:
          status === "needs_you"
            ? {
                eventId: work.workId,
                text: work.summary,
                ...(counterpart === undefined ? {} : { gist: counterpart.name }),
              }
            : null,
        wait:
          status === "waiting"
            ? { text: counterpart?.name ?? work.counterpartMemberId, at: createdAt }
            : null,
        closeNote: null,
        snoozedUntil: null,
        links: [],
        lastEventId: work.workId,
        othersLastEventId: work.workId,
        lastActivityAt: createdAt,
        createdAt,
        updatedAt: createdAt,
        closedAt: null,
        source: "work_ledger",
      });
    }
  } else {
    for (const ask of input.summary.state.openAsks) {
      if (ask.epoch !== input.summary.room.epoch) continue;
      const target = memberById.get(ask.targetMemberId);
      if (target === undefined || target.status === "removed") continue;
      const asker = memberById.get(ask.askerMemberId);
      const createdAt = parseTimestampMs(ask.createdAt, now);
      items.push({
        uid: `open-ask:${ask.askId}`,
        number: itemNumber++,
        ownerBotId: target.sourceBotId ?? target.botId ?? target.memberId,
        ownerName: target.name,
        roomId: input.summary.room.id,
        title: ask.question,
        description: ask.question,
        doneMeans: null,
        status: "needs_you",
        chatTitle: input.summary.room.name,
        chatKind: "room",
        question: {
          eventId: ask.askId,
          text: ask.question,
          ...(asker === undefined ? {} : { gist: asker.name }),
        },
        wait: null,
        closeNote: null,
        snoozedUntil: null,
        links: [],
        lastEventId: ask.askId,
        othersLastEventId: ask.askId,
        lastActivityAt: createdAt,
        createdAt,
        updatedAt: createdAt,
        closedAt: null,
        source: "work_ledger",
      });
    }
  }

  return { asks, items, workingCount };
}

export function useOrcaGroupContextLedger(
  environmentId: EnvironmentIdType,
  roomId: RoomId,
): RoomWorkLedger | null {
  const contextQuery = useEnvironmentQuery(
    roomContextEnvironment.context({ environmentId, input: { roomId } }),
  );
  return contextQuery.data?.ledger ?? null;
}
