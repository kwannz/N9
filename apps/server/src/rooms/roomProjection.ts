// 职责：把房间成员线程里带房间标记的消息与路由状态合流成房间时间线，按全局事件序排列并按发言编号去重人类发言。
// 边界：纯函数，不查库、不派发；输入是已解码的消息行和 RoomService 读出的路由状态。
// 不变量：同一条消息只出现一次；人类发言按 utteranceNumber 只保留一份；暂停与提议永远排在已有消息之后。
import * as DateTime from "effect/DateTime";
import {
  BotId,
  type Room,
  type MessageId,
  type RoomMember,
  type RoomMessageAuthor,
  type RoomTimelineItem,
  type RoomTimelineRunSummary,
  type OrchestrationV2ConversationMessage,
  type ThreadId,
} from "@n9tools/contracts";
import {
  roomEnvelopePayload,
  roomHandoffPausedNotice,
  roomMarkerOf,
  roomHasRealHostThread,
  isSyntheticRoomHostThreadId,
} from "@n9tools/contracts";

import { isNoReply } from "./roomHeartbeat.ts";
import { roomDeliveryId, roomDeliveryScope, type RoomRouteState } from "./roomRouter.ts";

export interface RoomTimelineRow {
  readonly message: OrchestrationV2ConversationMessage;
  /** The sequence of the first orchestration event that carried this message. */
  readonly eventSequence: number;
  /** Immutable author snapshot persisted in room_timeline_messages.author_json. */
  readonly storedAuthor?: RoomMessageAuthor;
}

/** A bot's status post, stored outside any thread; it woke nobody. */
export interface RoomPostRow {
  readonly messageId: MessageId;
  readonly author: RoomMessageAuthor;
  readonly text: string;
  readonly eventSequence: number;
  readonly createdAt: string;
}

/** Lightweight timing bounds for one run, used to summarize work without reading tool bodies. */
export interface RoomRunTimingInput {
  readonly runId: string;
  readonly startedAt?: string | null | undefined;
  readonly requestedAt?: string | null | undefined;
  readonly completedAt?: string | null | undefined;
}

/** Narrow turn-item metadata extracted for run summaries; never includes tool stdout or diffs. */
export interface RoomRunTurnItemMeta {
  readonly type: string;
  readonly startedAt?: string | null | undefined;
  readonly completedAt?: string | null | undefined;
  readonly fileName?: string | null | undefined;
  readonly changePaths?: ReadonlyArray<string> | undefined;
}

const TOOL_TURN_ITEM_TYPES: ReadonlySet<string> = new Set([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
  "subagent",
]);

const MAX_RUN_SUMMARY_MODIFIED_FILES = 50;

function parseIsoMillis(value: string | null | undefined): number | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Aggregates run timing, tool count, thinking duration and modified file paths without raw output. */
export function summarizeRunWork(
  run: RoomRunTimingInput,
  items: ReadonlyArray<RoomRunTurnItemMeta>,
): RoomTimelineRunSummary | null {
  const startMs = parseIsoMillis(run.startedAt) ?? parseIsoMillis(run.requestedAt);
  const endMs = parseIsoMillis(run.completedAt);
  const durationMs =
    startMs !== null && endMs !== null && endMs >= startMs
      ? Math.round(endMs - startMs)
      : undefined;

  let toolCallCount = 0;
  let thinkingDurationMs = 0;
  const modifiedFiles: string[] = [];
  const seenFiles = new Set<string>();

  const secretsFilePattern = /(?:^|[\\/])secrets[\\/]files[\\/][0-9a-f]{32}(?:$|[\\/])/iu;
  const isSecretFilePath = (rawPath: string): boolean => {
    if (secretsFilePattern.test(rawPath)) return true;
    const parts = rawPath.replaceAll("\\", "/").split("/");
    const stack: Array<string> = [];
    for (const part of parts) {
      if (part === "" || part === ".") continue;
      if (part === "..") {
        if (stack.length > 0) stack.pop();
        continue;
      }
      stack.push(part);
    }
    return secretsFilePattern.test(stack.join("/"));
  };

  const recordFile = (raw: string | null | undefined) => {
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || seenFiles.has(trimmed)) return;
    if (isSecretFilePath(trimmed)) return;
    if (modifiedFiles.length >= MAX_RUN_SUMMARY_MODIFIED_FILES) return;
    seenFiles.add(trimmed);
    modifiedFiles.push(trimmed);
  };

  for (const item of items) {
    if (item.type === "reasoning") {
      const itemStart = parseIsoMillis(item.startedAt);
      const itemEnd = parseIsoMillis(item.completedAt);
      if (itemStart !== null && itemEnd !== null && itemEnd > itemStart) {
        thinkingDurationMs += Math.round(itemEnd - itemStart);
      }
      continue;
    }
    if (TOOL_TURN_ITEM_TYPES.has(item.type)) {
      toolCallCount += 1;
      if (item.type === "file_change") {
        recordFile(item.fileName);
        for (const changePath of item.changePaths ?? []) recordFile(changePath);
      }
    }
  }

  if (
    toolCallCount === 0 &&
    thinkingDurationMs === 0 &&
    modifiedFiles.length === 0 &&
    durationMs === undefined
  ) {
    return null;
  }

  return {
    runId: run.runId,
    ...(durationMs === undefined ? {} : { durationMs }),
    toolCallCount,
    ...(thinkingDurationMs > 0 ? { thinkingDurationMs } : {}),
    ...(modifiedFiles.length > 0 ? { modifiedFiles } : {}),
  };
}

export interface RoomProjectionInput {
  readonly room: Room;
  readonly members: ReadonlyArray<RoomMember>;
  readonly state: RoomRouteState;
  readonly rows: ReadonlyArray<RoomTimelineRow>;
  /** Runs already owned by this room; a cursor window may not carry their dispatch rows. */
  readonly runIds?: ReadonlySet<string>;
  /** Every utterance still in the 200-item ring, including ones below the window cursor. */
  readonly ringUtteranceNumbers?: ReadonlySet<number>;
  /** Bot delivery sources already emitted at or below the window cursor. */
  readonly seenBotSourceIds?: ReadonlySet<string>;
  readonly posts?: ReadonlyArray<RoomPostRow>;
  /** Pre-aggregated per-run work summaries keyed by runId (no tool stdout). */
  readonly runSummaries?: ReadonlyMap<string, RoomTimelineRunSummary>;
}

function roomStoppedNotice(handoffCount: number): string {
  return `房间已停止，回复以继续（已移交 ${handoffCount} 次）`;
}

function roomAskExpiredNotice(askeeName: string, askerName: string): string {
  return `${askeeName} 未在期限内回答 ${askerName} 的提问，提问已过期`;
}

/** Every thread a member owns: its current thread plus one per folder it has worked in. */
export function memberThreadIds(
  member: Pick<RoomMember, "threadId" | "threads">,
): ReadonlyArray<ThreadId> {
  return [...new Set([member.threadId, ...member.threads.map((thread) => thread.threadId)])];
}

export function projectRoomTimeline(input: RoomProjectionInput): ReadonlyArray<RoomTimelineItem> {
  const memberByThread = new Map(
    input.members.flatMap((member) =>
      memberThreadIds(member).map((threadId) => [threadId, member] as const),
    ),
  );
  const items: Array<RoomTimelineItem> = [];
  const ringUtterances = new Set(input.ringUtteranceNumbers ?? []);
  for (const utterance of input.state.humanUtterances) {
    ringUtterances.add(utterance.utteranceNumber);
  }
  const renderedHumanCopies = new Set<number>();
  const seenBotSources = new Set<string>(input.seenBotSourceIds ?? []);
  const seenAssistantMessages = new Set<string>();

  // The routing state holds the canonical copy of each human utterance, so it appears once even
  // before any member thread commits its copy.
  const hostThreadOpenable = roomHasRealHostThread(input.room);
  for (const utterance of input.state.humanUtterances) {
    const utteranceThreadId = utterance.threadId ?? input.room.hostThreadId;
    const utteranceOpenable =
      !isSyntheticRoomHostThreadId(utteranceThreadId) &&
      (utteranceThreadId !== input.room.hostThreadId || hostThreadOpenable);
    items.push({
      type: "message",
      order: utterance.eventSequence,
      eventSequence: utterance.eventSequence,
      messageId: utterance.messageId,
      threadId: utteranceThreadId,
      role: "user",
      author: { kind: "human", name: utterance.authorName },
      text: utterance.text,
      createdAt: utterance.createdAt,
      utteranceNumber: utterance.utteranceNumber,
      ...(utteranceOpenable ? {} : { openable: false }),
    });
  }

  const roomRunIds = new Set<string>(input.runIds ?? []);
  for (const { message } of input.rows) {
    const marker = roomMarkerOf(message.context);
    if (marker === null || marker.roomId !== input.room.id) continue;
    if (message.role !== "assistant" && message.runId !== null) roomRunIds.add(message.runId);
  }

  for (const { message, eventSequence, storedAuthor } of input.rows) {
    if (message.role === "assistant") {
      if (message.streaming) continue;
      if (
        storedAuthor === undefined &&
        (message.runId === null || !roomRunIds.has(message.runId))
      ) {
        continue;
      }
      if (seenAssistantMessages.has(message.id)) continue;
      if (isNoReply(message.text)) continue;
      const member = memberByThread.get(message.threadId);
      if (member === undefined && storedAuthor === undefined) continue;
      seenAssistantMessages.add(message.id);
      const author: RoomMessageAuthor =
        storedAuthor ??
        (member!.kind === "bot" && member!.botId !== null
          ? { kind: "bot", botId: member!.botId, name: member!.name }
          : { kind: "human", name: member!.name });
      const runSummary =
        message.runId === null ? undefined : input.runSummaries?.get(message.runId);
      items.push({
        type: "message",
        order: eventSequence,
        eventSequence,
        messageId: message.id,
        threadId: message.threadId,
        role: "assistant",
        author,
        text: message.text,
        createdAt: DateTime.formatIso(message.createdAt),
        ...(runSummary === undefined ? {} : { runSummary }),
      });
      continue;
    }

    const marker = roomMarkerOf(message.context);
    if (marker === null || marker.roomId !== input.room.id) continue;
    // 人类发言的权威副本在路由状态里；只有当 200 条发言窗口已把它挤出时，才用成员线程里的
    // 投递副本补齐（同一发言只补一次）。副本还必须满足服务端派发的确定性投递 id，避免伪造
    // 标记冒充人类；正常房间里这些副本一律跳过，行为与之前一致。
    if (marker.kind === "human") {
      const utteranceNumber = marker.utteranceNumber;
      const target = memberByThread.get(message.threadId);
      if (
        utteranceNumber === undefined ||
        marker.author.kind !== "human" ||
        target === undefined ||
        target.kind !== "bot" ||
        ringUtterances.has(utteranceNumber) ||
        renderedHumanCopies.has(utteranceNumber) ||
        message.id !==
          roomDeliveryId(roomDeliveryScope(input.room), `human:${utteranceNumber}`, target.memberId)
      ) {
        continue;
      }
      renderedHumanCopies.add(utteranceNumber);
      const prefix = `[Room ${input.room.name}] ${marker.author.name}: `;
      items.push({
        type: "message",
        order: eventSequence,
        eventSequence,
        messageId: message.id,
        threadId: message.threadId,
        role: "user",
        author: { kind: "human", name: marker.author.name },
        text: message.text.startsWith(prefix) ? message.text.slice(prefix.length) : message.text,
        createdAt: DateTime.formatIso(message.createdAt),
        utteranceNumber,
      });
      continue;
    }
    // 心跳、直接唤醒与提醒是服务端写给单个 bot 的，不进时间线；过期只留一条通知。
    if (marker.kind === "heartbeat" || marker.kind === "nudge" || marker.kind === "wake") continue;
    if (marker.kind === "ask_expired") {
      const asker = memberByThread.get(message.threadId);
      if (asker === undefined || asker.kind !== "bot" || marker.author.kind !== "bot") continue;
      items.push({
        type: "notice",
        order: eventSequence,
        kind: "ask_expired",
        handoffCount: input.state.handoffCount,
        text: roomAskExpiredNotice(marker.author.name, asker.name),
      });
      continue;
    }
    // 投递副本来自源 bot；优先信任 F017 落盘的不可变 storedAuthor（保证墓碑/改名后历史不丢失且作者名不变），
    // 无 storedAuthor 的旧行再回退按 botId / 名称校验并保留历史 markerAuthor.name。
    const target = memberByThread.get(message.threadId);
    const markerAuthor = marker.author.kind === "bot" ? marker.author : null;
    let resolvedAuthor: RoomMessageAuthor | undefined;
    if (storedAuthor !== undefined && storedAuthor.kind === "bot") {
      resolvedAuthor = storedAuthor;
    } else {
      const author =
        markerAuthor === null
          ? undefined
          : (input.members.find(
              (candidate) =>
                candidate.kind === "bot" &&
                candidate.botId !== null &&
                candidate.botId === markerAuthor.botId,
            ) ??
            input.members.find(
              (candidate) => candidate.kind === "bot" && candidate.name === markerAuthor.name,
            ));
      if (target === undefined || target.kind !== "bot" || author === undefined) continue;
      if (author.memberId === target.memberId) continue;
      resolvedAuthor = {
        kind: "bot",
        botId: author.botId ?? BotId.make(author.memberId),
        name: markerAuthor?.name ?? author.name,
      };
    }
    const sourceKey = marker.sourceMessageId ?? message.id;
    if (seenBotSources.has(sourceKey)) continue;
    seenBotSources.add(sourceKey);
    items.push({
      type: "message",
      order: eventSequence,
      eventSequence,
      messageId: message.id,
      threadId: message.threadId,
      role: "user",
      author: resolvedAuthor,
      text: roomEnvelopePayload(message.text),
      createdAt: DateTime.formatIso(message.createdAt),
    });
  }

  for (const post of input.posts ?? []) {
    items.push({
      type: "post",
      order: post.eventSequence,
      eventSequence: post.eventSequence,
      messageId: post.messageId,
      author: post.author,
      text: post.text,
      createdAt: post.createdAt,
    });
  }

  // 事件序号缺失会退化成 0；同序消息先按发言编号升序，再用稳定的条目 id 兜底，
  // 避免连续人类发言共享 eventSequence 时随 messageId 排序颠倒或随实现漂移。
  const utteranceRank = (item: RoomTimelineItem): number =>
    item.type === "message" && item.utteranceNumber !== undefined
      ? item.utteranceNumber
      : Number.MAX_SAFE_INTEGER;
  const tiebreak = (item: RoomTimelineItem): string =>
    item.type === "message" || item.type === "post"
      ? item.messageId
      : item.type === "proposal"
        ? item.delivery.deliveryId
        : `${item.type}:${item.kind}`;
  items.sort(
    (left, right) =>
      left.order - right.order ||
      left.type.localeCompare(right.type) ||
      utteranceRank(left) - utteranceRank(right) ||
      tiebreak(left).localeCompare(tiebreak(right)),
  );
  const maxOrder = items.reduce((max, item) => Math.max(max, item.order), 0);
  let order = maxOrder;
  if (input.state.paused) {
    order += 1;
    items.push({
      type: "notice",
      order,
      kind: input.state.stopReason === "handoff_limit" ? "handoff_limit" : "stopped",
      handoffCount: input.state.handoffCount,
      text:
        input.state.stopReason === "handoff_limit"
          ? roomHandoffPausedNotice(input.state.handoffCount)
          : roomStoppedNotice(input.state.handoffCount),
    });
  }
  for (const delivery of input.state.pending) {
    if (delivery.status !== "proposal") continue;
    order += 1;
    items.push({
      type: "proposal",
      order,
      delivery: { ...delivery, text: roomEnvelopePayload(delivery.text) },
    });
  }
  return items;
}

/** Newest `limit` items, still in ascending order; the default keeps a whole room in reason. */
export function tailRoomTimeline(
  items: ReadonlyArray<RoomTimelineItem>,
  limit = 200,
): ReadonlyArray<RoomTimelineItem> {
  return items.length <= limit ? items : items.slice(items.length - limit);
}
