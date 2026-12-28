// 职责：确定性地汇编房间滚动摘要（目标与现状、已定结论、未决问题、各成员在做什么，加预算内原文节选），并读写 room_summaries。
// 边界：默认不调用模型；纯渲染只读已落库的消息、移交单字段、提问状态、工作账本与置顶，存储层只碰 room_summaries 表。
// 不变量：同一批输入两次生成逐字节相同；水位覆盖当前时间线的最新消息，且覆盖集的首条、末条与 id 指纹仍在时线里，
// 滑动窗口平移或成员离开即强制重建；所有指针都带源线程并指向房间时间线；摘要不超预算；生成失败可退回旧摘要。
import {
  ThreadId,
  TurnItemId,
  type RoomMessageAuthor,
  type RoomOpenAsk,
  type RoomOpenTell,
  type RoomPin,
  type RoomStopReason,
  type RoomTellHandoff,
  type RoomWorkLedger,
  type OrchestrationV2HistoricalMessage,
} from "@n9tools/contracts";
import { selectHistory } from "@n9tools/provider-core/server/handoffBudget";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import budget from "../provider/agentContextBudget.json" with { type: "json" };
import {
  compareText,
  containsSecretFilePath,
  escapeContextText,
  roomDataEnvelope,
  shortenContextText,
  utf8Bytes,
} from "./roomContextBlock.ts";

/** 摘要文本本身也进模型上下文，预算与上下文块分开登记；原文节选最多占一半。 */
export const ROOM_SUMMARY_MAX_BYTES = budget.roomSummaryBytes;
export const ROOM_SUMMARY_TRIGGER_MESSAGES = 12;
export const ROOM_SUMMARY_TRIGGER_BYTES = 6 * 1024;
const ROOM_SUMMARY_MAX_RAW_MESSAGES = 200;
const ROOM_SUMMARY_MAX_CONCLUSIONS = 12;
const ROOM_SUMMARY_MAX_QUESTIONS = 12;
const ROOM_SUMMARY_MAX_WORK_ITEMS = 16;
const ROOM_SUMMARY_MAX_GOALS = 4;
const ROOM_SUMMARY_MAX_LISTED_OMISSIONS = 20;
const ROOM_SUMMARY_EXCERPT_SHARE = 0.5;
const ROOM_SUMMARY_SHORT_GOAL_BYTES = 800;
const ROOM_SUMMARY_SHORT_ITEM_BYTES = 300;

/** A room timeline message reduced to what the summary reads; handoff fields never come from prose. */
export interface RoomSummaryMessage {
  readonly messageId: string;
  readonly author: RoomMessageAuthor;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: string;
  /** 源线程：指针带上它才能被 n9_thread_read 解析（I41）。 */
  readonly threadId?: ThreadId;
  /** Present on a delivered tell; conclusions and open questions read these fields directly. */
  readonly handoff?: RoomTellHandoff;
}

export interface RoomSummaryWatermark {
  readonly messageCount: number;
  readonly lastMessageId: string | null;
}

/** Cheap, index-derived revision of the room timeline; equal values mean no rebuild is needed. */
export interface RoomTimelineFingerprint {
  readonly messageCount: number;
  readonly maxSequence: number;
  readonly humanCount: number;
  readonly lastHumanMessageId: string | null;
}

export interface RoomSummaryCoverage {
  readonly messageCount: number;
  readonly messageBytes: number;
}

export interface RoomSummaryStatus {
  readonly epoch: number;
  readonly paused: boolean;
  readonly stopReason: RoomStopReason | null;
}

export interface RoomSummaryInput {
  readonly room: {
    readonly roomId: string;
    readonly roomName: string;
    readonly replyPolicy: string;
    readonly handoffLimit: number;
  };
  readonly members: ReadonlyArray<{
    readonly memberId: string;
    readonly name: string;
    readonly kind: "human" | "bot";
  }>;
  readonly status: RoomSummaryStatus;
  readonly ledger: RoomWorkLedger;
  readonly openAsks: ReadonlyArray<RoomOpenAsk>;
  readonly openTells: ReadonlyArray<RoomOpenTell>;
  readonly messages: ReadonlyArray<RoomSummaryMessage>;
  readonly pins: ReadonlyArray<RoomPin>;
  /** Optional because pure rebuilds do not have a database; omitted means "unknown". */
  readonly timelineFingerprint?: RoomTimelineFingerprint;
  readonly maxBytes?: number;
}

export interface BuiltRoomSummary {
  readonly roomId: string;
  readonly text: string;
  readonly bytes: number;
  readonly watermark: RoomSummaryWatermark;
  /** Coverage of the store the summary was built from; lets delivery skip a rebuild. */
  readonly timelineFingerprint: RoomTimelineFingerprint;
  /** UTF-8 bytes of every covered message; the trigger compares the next batch against it. */
  readonly coveredMessageBytes: number;
  /** 覆盖窗口的首条消息 id；它消失就说明窗口已平移，必须重建（I40）。 */
  readonly coveredFirstMessageId: string | null;
  /** 覆盖窗口全量 id 的有序指纹；同条数但集合不同时据此重建（I40/I41）。 */
  readonly coveredMessageIdsHash: string;
  /** Message ids the summary text names; each one is in the room timeline. */
  readonly pointers: ReadonlyArray<string>;
  /** 生成时仍开放的提问 id；提问关闭后即使没有新消息也要重建。 */
  readonly openAskIds: ReadonlyArray<string>;
  /** 生成时仍未回应的移交 id；移交关闭后同样要重建。 */
  readonly openTellIds: ReadonlyArray<string>;
  /** 生成时存在的置顶 id；置顶增删后同样要重建。 */
  readonly pinIds: ReadonlyArray<string>;
  /** 影响摘要的非消息输入的全字段规范哈希（M1）。 */
  readonly summaryInputsHash: string;
}

export interface RoomSummaryRefreshInput extends RoomSummaryInput {
  readonly generatedAt: string;
  /** Skip the batching/state triggers; a forced caller knows the stored text is stale. */
  readonly force?: boolean;
  /** Precomputed aggregate + recent window; omitted pure callers digest `messages` directly. */
  readonly digest?: RoomSummaryDigest;
}

export interface StoredRoomSummary extends BuiltRoomSummary {
  readonly generatedAt: string;
}

/** 结构化摘要输入：全量计数/指纹/首尾与少量手选消息，最近 200 条原文单独窗口提供。 */
export interface RoomSummaryDigest {
  readonly messageCount: number;
  readonly firstMessageId: string | null;
  readonly lastMessageId: string | null;
  readonly messageIdsOrdered: ReadonlyArray<string>;
  readonly coveredMessageBytes: number;
  readonly coveredMessageIdsHash: string;
  readonly latestHuman: RoomSummaryMessage | null;
  readonly handoffMessages: ReadonlyArray<
    RoomSummaryMessage & { readonly handoff: RoomTellHandoff }
  >;
  readonly excerptMessages: ReadonlyArray<RoomSummaryMessage>;
  readonly messageIds: ReadonlySet<string>;
  readonly visibleMessageIds: ReadonlySet<string>;
  readonly threadByMessageId: ReadonlyMap<string, string>;
}

export interface RoomSummaryMatchInput {
  readonly timelineFingerprint: RoomTimelineFingerprint;
  readonly room?: RoomSummaryInput["room"];
  readonly members?: RoomSummaryInput["members"];
  readonly status?: RoomSummaryStatus;
  readonly ledger?: RoomWorkLedger;
  readonly openAsks?: ReadonlyArray<RoomOpenAsk>;
  readonly openTells?: ReadonlyArray<RoomOpenTell>;
  readonly pins?: ReadonlyArray<RoomPin>;
  readonly openAskIds?: ReadonlyArray<string>;
  readonly openTellIds?: ReadonlyArray<string>;
  readonly pinIds?: ReadonlyArray<string>;
  readonly maxBytes?: number;
}

export const summaryMessageBytes = (text: string): number => utf8Bytes(text);

const roomSummaryMessageBytes = (messages: ReadonlyArray<RoomSummaryMessage>): number =>
  messages.reduce((sum, message) => sum + utf8Bytes(message.text), 0);

function fnv1aText(value: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= BigInt(value.charCodeAt(index));
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
}

/** 有序 id 集合的 64 位 FNV-1a；同一指纹等价于同一覆盖窗口，无需落库整份 id 列表。 */
function messageIdsFingerprintFromIds(ids: ReadonlyArray<string>): string {
  return fnv1aText(ids.join("\u0000"));
}

export const roomSummaryMessageIdsHash = messageIdsFingerprintFromIds;

const sortedBy = <T>(items: ReadonlyArray<T>, key: (item: T) => string): ReadonlyArray<T> =>
  [...items].sort((left, right) => compareText(key(left), key(right)));

/** M1：覆盖所有会改变摘要文本的非消息输入；排序消除存储顺序漂移。 */
export function roomSummaryMetadataHash(input: RoomSummaryMatchInput): string {
  const room = input.room;
  const status = input.status;
  const members = sortedBy(input.members ?? [], (member) => member.memberId).map((member) => [
    member.memberId,
    member.name,
    member.kind,
  ]);
  const ledger = sortedBy(
    input.ledger?.items ?? [],
    (item) =>
      `${item.createdAt}\u0000${item.workId}\u0000${item.kind}\u0000${item.memberId}\u0000${item.counterpartMemberId}\u0000${item.summary}`,
  ).map((item) => [
    item.kind,
    item.memberId,
    item.counterpartMemberId,
    item.workId,
    item.summary,
    item.createdAt,
  ]);
  const openAsks =
    input.openAsks === undefined
      ? [...(input.openAskIds ?? [])].sort()
      : sortedBy(input.openAsks, (ask) => ask.askId).map((ask) => [
          ask.askId,
          ask.askerMemberId,
          ask.targetMemberId,
          ask.epoch,
          ask.sourceMessageId,
          ask.question,
          ask.createdAt,
        ]);
  const openTells =
    input.openTells === undefined
      ? [...(input.openTellIds ?? [])].sort()
      : sortedBy(input.openTells, (tell) => tell.tellId).map((tell) => [
          tell.tellId,
          tell.senderMemberId,
          tell.targetMemberId,
          tell.epoch,
          tell.sourceMessageId,
          tell.summary,
          tell.createdAt,
        ]);
  const pins =
    input.pins === undefined
      ? [...(input.pinIds ?? [])].sort()
      : sortedBy(input.pins, (pin) => pin.pinId).map((pin) => [
          pin.pinId,
          pin.roomId,
          pin.text,
          pin.author.kind,
          pin.author.name,
          pin.author.kind === "bot" ? pin.author.botId : null,
          pin.createdAt,
        ]);
  return fnv1aText(
    JSON.stringify([
      room === undefined ? null : [room.roomId, room.roomName, room.replyPolicy, room.handoffLimit],
      status === undefined ? null : [status.epoch, status.paused ? 1 : 0, status.stopReason],
      members,
      ledger,
      openAsks,
      openTells,
      pins,
      input.maxBytes ?? ROOM_SUMMARY_MAX_BYTES,
    ]),
  );
}

/** 从完整消息集提取结构化摘要输入；纯构建与属性测试走这条路径。 */
function digestRoomMessages(messages: ReadonlyArray<RoomSummaryMessage>): RoomSummaryDigest {
  const messageIdsOrdered = messages.map((message) => message.messageId);
  const visible = messages.filter((message) => !containsSecretFilePath(message.text));
  const visibleMessageIds = new Set(visible.map((message) => message.messageId));
  const threadByMessageId = new Map<string, string>();
  for (const message of visible) {
    if (message.threadId !== undefined) {
      threadByMessageId.set(message.messageId, message.threadId);
    }
  }
  return {
    messageCount: messages.length,
    firstMessageId: messages[0]?.messageId ?? null,
    lastMessageId: messages.at(-1)?.messageId ?? null,
    messageIdsOrdered,
    coveredMessageBytes: roomSummaryMessageBytes(messages),
    coveredMessageIdsHash: messageIdsFingerprintFromIds(messageIdsOrdered),
    latestHuman: visible.findLast((message) => message.author.kind === "human") ?? null,
    handoffMessages: visible.filter(
      (message): message is RoomSummaryMessage & { readonly handoff: RoomTellHandoff } =>
        message.handoff !== undefined,
    ),
    excerptMessages: visible.slice(-ROOM_SUMMARY_MAX_RAW_MESSAGES),
    messageIds: new Set(messageIdsOrdered),
    visibleMessageIds,
    threadByMessageId,
  };
}

/** Pure trigger: only new messages or new bytes since the stored watermark count; time is not an input. */
export function roomSummaryTrigger(input: {
  readonly previous: RoomSummaryCoverage | null;
  readonly messageCount: number;
  readonly messageBytes: number;
  readonly limits?: {
    readonly messages?: number;
    readonly bytes?: number;
  };
}): { readonly needed: boolean; readonly newMessages: number; readonly newBytes: number } {
  const newMessages = Math.max(0, input.messageCount - (input.previous?.messageCount ?? 0));
  const newBytes = Math.max(0, input.messageBytes - (input.previous?.messageBytes ?? 0));
  const limitMessages = input.limits?.messages ?? ROOM_SUMMARY_TRIGGER_MESSAGES;
  const limitBytes = input.limits?.bytes ?? ROOM_SUMMARY_TRIGGER_BYTES;
  return {
    needed: newMessages >= limitMessages || newBytes >= limitBytes,
    newMessages,
    newBytes,
  };
}

// A delivered `request_secret` file is never room context: its path pattern is dropped from the
// summary even if a member quoted it. The store itself keeps values out of transcripts, too.
// `containsSecretFilePath` is shared with the context block, which redacts the same paths.

type SummarySection = "goal" | "conclusions" | "questions" | "members" | "excerpt";

const SECTION_ORDER: ReadonlyArray<SummarySection> = [
  "goal",
  "conclusions",
  "questions",
  "members",
  "excerpt",
];

interface SummaryUnit {
  readonly section: SummarySection;
  /** Lower wins when the byte budget is tight; the excerpt is the first thing to go. */
  readonly priority: number;
  readonly text: string;
  /** Used when the whole text does not fit. */
  readonly short?: string;
  readonly pointer?: string;
  /** Server-generated pointers this unit lists in bulk (omitted excerpt ids). */
  readonly pointers?: ReadonlyArray<string>;
}

function renderUnits(
  watermark: RoomSummaryWatermark,
  units: ReadonlyArray<SummaryUnit>,
  dropped: number,
): string {
  const parts: Array<string> = [
    `<room_summary covered="${watermark.messageCount}"${watermark.lastMessageId === null ? "" : ` last="${watermark.lastMessageId}"`}>`,
  ];
  for (const section of SECTION_ORDER) {
    const own = units.filter((unit) => unit.section === section);
    if (own.length === 0) continue;
    parts.push(`<summary_${section}>`, ...own.map((unit) => unit.text), `</summary_${section}>`);
  }
  if (dropped > 0) parts.push(`<omitted>${dropped} summary items omitted</omitted>`);
  parts.push("</room_summary>");
  return parts.join("\n");
}

/**
 * Keeps whole units in priority order until the budget is full. Unit count is bounded by the
 * per-section caps, so the exact re-render per candidate stays cheap and the result is deterministic.
 */
function fitUnits(
  watermark: RoomSummaryWatermark,
  units: ReadonlyArray<SummaryUnit>,
  maxBytes: number,
): { readonly text: string; readonly units: ReadonlyArray<SummaryUnit>; readonly dropped: number } {
  const full = renderUnits(watermark, units, 0);
  if (utf8Bytes(full) <= maxBytes) return { text: full, units, dropped: 0 };
  const ordered = units
    .map((unit, index) => ({ unit, index }))
    .toSorted((left, right) => left.unit.priority - right.unit.priority || left.index - right.index)
    .map((entry) => entry.unit);
  const selected: Array<SummaryUnit> = [];
  let dropped = 0;
  for (const unit of ordered) {
    const fitting = [
      unit,
      ...(unit.short === undefined ? [] : [{ ...unit, text: unit.short }]),
    ].find(
      (candidate) =>
        utf8Bytes(renderUnits(watermark, [...selected, candidate], dropped)) <= maxBytes,
    );
    if (fitting !== undefined) selected.push(fitting);
    else dropped += 1;
  }
  let text = renderUnits(watermark, selected, dropped);
  while (utf8Bytes(text) > maxBytes && selected.length > 0) {
    // The omission marker costs bytes too; drop the lowest-priority kept unit until it fits.
    let worst = 0;
    for (let index = 1; index < selected.length; index += 1) {
      if (selected[index]!.priority >= selected[worst]!.priority) worst = index;
    }
    selected.splice(worst, 1);
    dropped += 1;
    text = renderUnits(watermark, selected, dropped);
  }
  return { text, units: selected, dropped };
}

function buildRoomSummaryFromDigest(
  input: RoomSummaryInput,
  digest: RoomSummaryDigest,
): BuiltRoomSummary {
  const maxBytes = input.maxBytes ?? ROOM_SUMMARY_MAX_BYTES;
  const watermark: RoomSummaryWatermark = {
    messageCount: digest.messageCount,
    lastMessageId: digest.lastMessageId,
  };
  const coveredMessageBytes = digest.coveredMessageBytes;
  const coveredFirstMessageId = digest.firstMessageId;
  const coveredMessageIdsHash = digest.coveredMessageIdsHash;
  const nameOf = (memberId: string): string =>
    input.members.find((member) => member.memberId === memberId)?.name ?? memberId;
  const messageIds = digest.visibleMessageIds;
  const threadOf = digest.threadByMessageId;
  const timelineFingerprint = input.timelineFingerprint ?? {
    messageCount: digest.messageCount,
    maxSequence: 0,
    humanCount: 0,
    lastHumanMessageId: null,
  };
  // 指针必须能直接交给 n9_thread_read：只给消息 id 不够，调用方还需要源线程。后缀放在行首
  // 指针 id 与 `at <id>` 之外，客户端既有的标签解析规则才能继续解析出同一个指针。
  const threadSuffix = (messageId: string): string => {
    const threadId = threadOf.get(messageId);
    return threadId === undefined ? "" : ` (thread ${escapeContextText(threadId)})`;
  };
  const units: Array<SummaryUnit> = [];

  // 目标与现状：房间设置、最近的人类指示、置顶记事。
  units.push({
    section: "goal",
    priority: 0,
    text: `- room: ${escapeContextText(input.room.roomName)} (${input.room.roomId}); replies: ${input.room.replyPolicy}; paused: ${input.status.paused ? `yes (${input.status.stopReason ?? "stopped"})` : "no"}; epoch: ${input.status.epoch}`,
  });
  const latestHuman = digest.latestHuman ?? undefined;
  if (latestHuman !== undefined) {
    const render = (text: string) =>
      [
        `- latest human instruction ${latestHuman.messageId} by ${escapeContextText(latestHuman.author.name)}${threadSuffix(latestHuman.messageId)}:`,
        roomDataEnvelope({
          kind: "goal",
          author: latestHuman.author.name,
          text,
        }),
      ].join("\n");
    units.push({
      section: "goal",
      priority: 0,
      text: render(latestHuman.text),
      short: render(shortenContextText(latestHuman.text, ROOM_SUMMARY_SHORT_GOAL_BYTES)),
      pointer: latestHuman.messageId,
    });
  }
  const pins = [...input.pins]
    .toSorted(
      (left, right) =>
        compareText(left.createdAt, right.createdAt) ||
        compareText(left.author.name, right.author.name) ||
        compareText(left.text, right.text),
    )
    .slice(-ROOM_SUMMARY_MAX_GOALS);
  for (const pin of pins) {
    units.push({
      section: "goal",
      priority: 0,
      text: [
        `- pinned goal by ${escapeContextText(pin.author.name)}:`,
        roomDataEnvelope({ kind: "pin", author: pin.author.name, text: pin.text }),
      ].join("\n"),
    });
  }

  // 已定结论：每条送达移交单的 done 与 nextStep 字段，不解析正文。
  const handoffMessages = digest.handoffMessages;
  for (const message of handoffMessages.slice(-ROOM_SUMMARY_MAX_CONCLUSIONS)) {
    const conclusion = `${message.handoff.done}\nNext step: ${message.handoff.nextStep}`;
    const render = (text: string) =>
      [
        `- conclusion ${message.messageId} by ${escapeContextText(message.author.name)}${threadSuffix(message.messageId)}:`,
        roomDataEnvelope({
          kind: "conclusion",
          author: message.author.name,
          text,
        }),
      ].join("\n");
    units.push({
      section: "conclusions",
      priority: 1,
      text: render(conclusion),
      short: render(shortenContextText(conclusion, ROOM_SUMMARY_SHORT_ITEM_BYTES)),
      pointer: message.messageId,
    });
  }

  // 未决问题：仍未回应的移交单 openQuestions，加上未回答的提问。
  const openTellIds = new Set(input.openTells.map((tell) => tell.tellId));
  const questionSources: Array<{ createdAt: string; id: string; unit: SummaryUnit }> = [];
  for (const message of handoffMessages) {
    if (!openTellIds.has(message.messageId)) continue;
    for (const question of message.handoff.openQuestions) {
      questionSources.push({
        createdAt: message.createdAt,
        id: message.messageId,
        unit: {
          section: "questions",
          priority: 2,
          text: [
            `- open question ${message.messageId} by ${escapeContextText(message.author.name)}${threadSuffix(message.messageId)}:`,
            roomDataEnvelope({
              kind: "question",
              author: message.author.name,
              text: question,
            }),
          ].join("\n"),
          pointer: message.messageId,
        },
      });
    }
  }
  for (const ask of input.openAsks) {
    const asker = nameOf(ask.askerMemberId);
    const render = (text: string) =>
      [
        `- unanswered question to ${escapeContextText(nameOf(ask.targetMemberId))} by ${escapeContextText(asker)}${threadSuffix(ask.askId)}${messageIds.has(ask.askId) ? ` at ${ask.askId}` : ""}:`,
        roomDataEnvelope({ kind: "question", author: asker, text }),
      ].join("\n");
    questionSources.push({
      createdAt: ask.createdAt,
      id: ask.askId,
      unit: {
        section: "questions",
        priority: 2,
        text: render(ask.question),
        short: render(shortenContextText(ask.question, ROOM_SUMMARY_SHORT_ITEM_BYTES)),
        ...(messageIds.has(ask.askId) ? { pointer: ask.askId } : {}),
      },
    });
  }
  questionSources.sort(
    (left, right) => compareText(left.createdAt, right.createdAt) || compareText(left.id, right.id),
  );
  for (const source of questionSources.slice(-ROOM_SUMMARY_MAX_QUESTIONS)) units.push(source.unit);

  // 各成员在做什么：工作账本的派生项。
  const ledgerItems = [...input.ledger.items]
    .toSorted(
      (left, right) =>
        compareText(left.createdAt, right.createdAt) ||
        compareText(left.workId, right.workId) ||
        compareText(left.kind, right.kind),
    )
    .slice(-ROOM_SUMMARY_MAX_WORK_ITEMS);
  for (const item of ledgerItems) {
    const owner = nameOf(item.memberId);
    const counterpart = nameOf(item.counterpartMemberId);
    const counterpartName = escapeContextText(counterpart);
    const label =
      item.kind === "owe_answer"
        ? `owes an answer to ${counterpartName}`
        : item.kind === "await_answer"
          ? `waits for ${counterpartName}'s answer`
          : `received a handoff from ${counterpartName}`;
    const render = (text: string) =>
      [
        `- ${escapeContextText(owner)} ${label}${threadSuffix(item.workId)}${messageIds.has(item.workId) ? ` at ${item.workId}` : ""}:`,
        roomDataEnvelope({
          kind: "work",
          // The summary text is the counterpart's words except for a question the owner awaits.
          author: item.kind === "await_answer" ? owner : counterpart,
          text,
        }),
      ].join("\n");
    units.push({
      section: "members",
      priority: 3,
      text: render(item.summary),
      short: render(shortenContextText(item.summary, ROOM_SUMMARY_SHORT_ITEM_BYTES)),
      ...(messageIds.has(item.workId) ? { pointer: item.workId } : {}),
    });
  }

  // 原文节选：复用可移植交接的选择算法，原文按预算挑最近的消息，并留下可解析的省略指针。
  const excerptCandidates = digest.excerptMessages;
  const excerptBudget = Math.max(
    0,
    Math.floor(Math.min(maxBytes * ROOM_SUMMARY_EXCERPT_SHARE, maxBytes)),
  );
  if (excerptCandidates.length > 0 && excerptBudget > 0) {
    const historical: ReadonlyArray<OrchestrationV2HistoricalMessage> = excerptCandidates.map(
      (message) => ({
        role: message.role,
        text: message.text,
        threadId: ThreadId.make("room:summary"),
        runId: null,
        itemId: TurnItemId.make(message.messageId),
        providerThreadId: null,
        status: "completed",
        kind: message.role === "user" ? "user_message" : "assistant_message",
      }),
    );
    const selected = selectHistory({
      messages: historical,
      coverage: `Room timeline excerpt through ${watermark.lastMessageId ?? "no messages"}.`,
      budget: excerptBudget,
    });
    const byId = new Map(excerptCandidates.map((message) => [message.messageId, message]));
    const selectedIds = new Set<string>();
    for (const message of selected.messages) {
      const source = byId.get(message.itemId);
      if (source === undefined) continue;
      selectedIds.add(source.messageId);
      units.push({
        section: "excerpt",
        priority: 4,
        text: [
          `- excerpt ${source.messageId} (${escapeContextText(source.author.name)}, ${source.createdAt})${threadSuffix(source.messageId)}:`,
          roomDataEnvelope({ kind: "excerpt", author: source.author.name, text: source.text }),
        ].join("\n"),
        pointer: source.messageId,
      });
    }
    const omitted = selected.omittedItemIds
      .filter((itemId) => !selectedIds.has(itemId))
      .slice(-ROOM_SUMMARY_MAX_LISTED_OMISSIONS);
    if (omitted.length > 0) {
      units.push({
        section: "excerpt",
        priority: 4,
        text: `- omitted message pointers: ${omitted.map((itemId) => `${itemId}${threadSuffix(itemId)}`).join(", ")}; fetch with n9_thread_read.`,
        pointers: omitted,
      });
    }
  }

  const fitted = fitUnits(watermark, units, maxBytes);
  const pointers = [
    ...new Set(
      fitted.units.flatMap((unit) => [
        ...(unit.pointer === undefined ? [] : [unit.pointer]),
        ...(unit.pointers ?? []),
      ]),
    ),
  ];
  return {
    roomId: input.room.roomId,
    text: fitted.text,
    bytes: utf8Bytes(fitted.text),
    watermark,
    timelineFingerprint,
    coveredMessageBytes,
    coveredFirstMessageId,
    coveredMessageIdsHash,
    pointers,
    openAskIds: input.openAsks.map((ask) => ask.askId).sort(),
    openTellIds: input.openTells.map((tell) => tell.tellId).sort(),
    pinIds: input.pins.map((pin) => pin.pinId).sort(),
    summaryInputsHash: roomSummaryMetadataHash({ ...input, timelineFingerprint }),
  };
}

export function buildRoomSummary(input: RoomSummaryInput): BuiltRoomSummary {
  return buildRoomSummaryFromDigest(input, digestRoomMessages(input.messages));
}

interface SummaryRow {
  readonly room_id: string;
  readonly text: string;
  readonly watermark_message_count: number;
  readonly watermark_message_id: string | null;
  readonly covered_message_bytes: number;
  readonly summary_bytes: number;
  readonly pointers_json: string;
  readonly open_ask_ids_json: string;
  readonly generated_at: string;
}

const decodePointersJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const encodePointersJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

const pointersOfJson = (raw: string): ReadonlyArray<string> =>
  Option.getOrElse(decodePointersJson(raw), () => []);

/** The stored state key lists open items, pins, the covered window and timeline revision. */
const stateKeysOfJson = (raw: string) => {
  const askIds: Array<string> = [];
  const openTellIds: Array<string> = [];
  const pinIds: Array<string> = [];
  let coveredFirstMessageId: string | null = null;
  let coveredMessageIdsHash = "";
  let summaryInputsHash = "";
  let timelineCount = 0;
  let timelineSequence = 0;
  let humanCount = 0;
  let lastHumanMessageId: string | null = null;
  for (const token of pointersOfJson(raw)) {
    if (token.startsWith("window-first:")) {
      coveredFirstMessageId = token.slice("window-first:".length) || null;
    } else if (token.startsWith("window-ids:")) {
      coveredMessageIdsHash = token.slice("window-ids:".length);
    } else if (token.startsWith("inputs-hash:")) {
      summaryInputsHash = token.slice("inputs-hash:".length);
    } else if (token.startsWith("timeline-count:")) {
      timelineCount = Number(token.slice("timeline-count:".length)) || 0;
    } else if (token.startsWith("timeline-seq:")) {
      timelineSequence = Number(token.slice("timeline-seq:".length)) || 0;
    } else if (token.startsWith("human-count:")) {
      humanCount = Number(token.slice("human-count:".length)) || 0;
    } else if (token.startsWith("human-last:")) {
      lastHumanMessageId = decodeURIComponent(token.slice("human-last:".length)) || null;
    } else if (token.startsWith("tell:")) openTellIds.push(token.slice("tell:".length));
    else if (token.startsWith("pin:")) pinIds.push(token.slice("pin:".length));
    else if (token.startsWith("ask:")) askIds.push(token.slice("ask:".length));
    else askIds.push(token);
  }
  return {
    openAskIds: askIds,
    openTellIds,
    pinIds,
    coveredFirstMessageId,
    coveredMessageIdsHash,
    summaryInputsHash,
    timelineFingerprint: {
      messageCount: timelineCount,
      maxSequence: timelineSequence,
      humanCount,
      lastHumanMessageId,
    },
  };
};

export const readRoomSummary = Effect.fn("roomSummary.read")(function* (input: {
  readonly roomId: string;
}): Effect.fn.Return<StoredRoomSummary | null, SqlError.SqlError, SqlClient.SqlClient> {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<SummaryRow>`
    SELECT room_id, text, watermark_message_count, watermark_message_id, covered_message_bytes,
           summary_bytes, pointers_json, open_ask_ids_json, generated_at
    FROM room_summaries WHERE room_id = ${input.roomId} LIMIT 1
  `;
  const row = rows[0];
  if (row === undefined) return null;
  const stateKeys = stateKeysOfJson(row.open_ask_ids_json);
  return {
    roomId: row.room_id,
    text: row.text,
    bytes: row.summary_bytes,
    watermark: {
      messageCount: row.watermark_message_count,
      lastMessageId: row.watermark_message_id,
    },
    coveredMessageBytes: row.covered_message_bytes,
    pointers: pointersOfJson(row.pointers_json),
    ...stateKeys,
    generatedAt: row.generated_at,
  };
});

/** Single-flight gate for detached rebuilds; the owner deletes the key when its fiber settles. */
export function claimSummaryRebuild(inFlight: Set<string>, roomId: string): boolean {
  if (inFlight.has(roomId)) return false;
  inFlight.add(roomId);
  return true;
}

/**
 * True when a stored summary already covers exactly this timeline revision and every input
 * field that shapes its metadata (M1); callers pay only one row read before skipping payloads.
 */
export function summaryMatchesInputs(
  previous: StoredRoomSummary,
  input: RoomSummaryMatchInput,
): boolean {
  return (
    previous.timelineFingerprint.messageCount === input.timelineFingerprint.messageCount &&
    previous.timelineFingerprint.maxSequence === input.timelineFingerprint.maxSequence &&
    previous.timelineFingerprint.humanCount === input.timelineFingerprint.humanCount &&
    previous.timelineFingerprint.lastHumanMessageId ===
      input.timelineFingerprint.lastHumanMessageId &&
    previous.summaryInputsHash !== "" &&
    previous.summaryInputsHash === roomSummaryMetadataHash(input)
  );
}

/**
 * The upsert refuses to move the watermark backwards, so an older rebuild cannot overwrite a
 * newer one; a rebuild for a timeline that shrank (ring rotation, member removal) passes `force`.
 */
export const saveRoomSummary = Effect.fn("roomSummary.save")(function* (input: {
  readonly summary: BuiltRoomSummary;
  readonly generatedAt: string;
  /** A rebuilt summary may cover fewer messages than the stored one (ring rotation, removal). */
  readonly force?: boolean;
}): Effect.fn.Return<void, SqlError.SqlError, SqlClient.SqlClient> {
  const sql = yield* SqlClient.SqlClient;
  const { summary } = input;
  // Pointers are strings by construction; encoding them to JSON cannot fail.
  const pointersJson = yield* encodePointersJson(summary.pointers).pipe(Effect.orDie);
  const stateKeysJson = yield* encodePointersJson([
    ...summary.openAskIds.map((askId) => `ask:${askId}`),
    ...summary.openTellIds.map((tellId) => `tell:${tellId}`),
    ...summary.pinIds.map((pinId) => `pin:${pinId}`),
    ...(summary.coveredFirstMessageId === null
      ? []
      : [`window-first:${summary.coveredFirstMessageId}`]),
    `window-ids:${summary.coveredMessageIdsHash}`,
    `inputs-hash:${summary.summaryInputsHash}`,
    `timeline-count:${summary.timelineFingerprint.messageCount}`,
    `timeline-seq:${summary.timelineFingerprint.maxSequence}`,
    `human-count:${summary.timelineFingerprint.humanCount}`,
    ...(summary.timelineFingerprint.lastHumanMessageId === null
      ? []
      : [`human-last:${encodeURIComponent(summary.timelineFingerprint.lastHumanMessageId)}`]),
  ]).pipe(Effect.orDie);
  const force = input.force === true ? 1 : 0;
  yield* sql`
    INSERT INTO room_summaries (
      room_id, text, watermark_message_count, watermark_message_id, covered_message_bytes,
      summary_bytes, pointers_json, open_ask_ids_json, generated_at
    ) VALUES (
      ${summary.roomId}, ${summary.text}, ${summary.watermark.messageCount},
      ${summary.watermark.lastMessageId}, ${summary.coveredMessageBytes}, ${summary.bytes},
      ${pointersJson}, ${stateKeysJson}, ${input.generatedAt}
    )
    ON CONFLICT(room_id) DO UPDATE SET
      text = excluded.text,
      watermark_message_count = excluded.watermark_message_count,
      watermark_message_id = excluded.watermark_message_id,
      covered_message_bytes = excluded.covered_message_bytes,
      summary_bytes = excluded.summary_bytes,
      pointers_json = excluded.pointers_json,
      open_ask_ids_json = excluded.open_ask_ids_json,
      generated_at = excluded.generated_at
    WHERE excluded.watermark_message_count >= room_summaries.watermark_message_count
       OR ${force} = 1
  `;
});

/**
 * Rebuilds the summary from the current room state when enough new messages arrived. The stored row
 * is returned unchanged otherwise. Callers treat a failure as "no summary", never as a delivery error.
 */
export interface RoomSummaryRefreshOutcome {
  readonly reused: StoredRoomSummary | null;
  readonly built: BuiltRoomSummary | null;
  readonly forceSave: boolean;
}

/** Pure plan step so detached rebuilds can compute outside the room lock and save under a revision guard. */
export function planRoomSummaryRefresh(
  previous: StoredRoomSummary | null,
  input: RoomSummaryRefreshInput,
  digest: RoomSummaryDigest,
): RoomSummaryRefreshOutcome {
  const messageBytes = digest.coveredMessageBytes;
  const trigger = roomSummaryTrigger({
    previous:
      previous === null
        ? null
        : {
            messageCount: previous.watermark.messageCount,
            messageBytes: previous.coveredMessageBytes,
          },
    messageCount: digest.messageCount,
    messageBytes,
  });
  const timelineFingerprint = input.timelineFingerprint ?? {
    messageCount: digest.messageCount,
    maxSequence: 0,
    humanCount: 0,
    lastHumanMessageId: null,
  };
  const metadataHash = roomSummaryMetadataHash({ ...input, timelineFingerprint });
  // 提问/移交/置顶/房间名称/成员名称/暂停与纪元等任一输入变化都要重建；无哈希的旧行重建一次。
  const stateChanged =
    previous !== null &&
    (previous.summaryInputsHash === "" || previous.summaryInputsHash !== metadataHash);
  // The timeline is a sliding window (200-utterance ring) and shrinks when a member leaves.
  // A stored summary covers the whole timeline that existed when it was built, so the current
  // first N ids must still be that same window. Any removal or backfill inside it changes the
  // prefix fingerprint even when appends keep the total above the count/byte trigger.
  const messageIds = digest.messageIds;
  const coveredCount = previous?.watermark.messageCount ?? 0;
  const prefixMatches =
    previous !== null &&
    coveredCount <= digest.messageCount &&
    (previous.coveredMessageIdsHash === ""
      ? // 旧库行没有指纹：旧窗口的最后一条必须仍停在第 N 位，否则窗口内已有消息离开。
        (previous.watermark.lastMessageId === null
          ? -1
          : digest.messageIdsOrdered.indexOf(previous.watermark.lastMessageId)) +
          1 ===
        coveredCount
      : messageIdsFingerprintFromIds(digest.messageIdsOrdered.slice(0, coveredCount)) ===
        previous.coveredMessageIdsHash);
  const staleWindow =
    previous !== null &&
    (!prefixMatches ||
      (previous.watermark.lastMessageId !== null &&
        !messageIds.has(previous.watermark.lastMessageId)) ||
      (previous.coveredFirstMessageId !== null &&
        !messageIds.has(previous.coveredFirstMessageId)) ||
      previous.pointers.some((pointer) => !messageIds.has(pointer)));
  if (input.force !== true && !trigger.needed && !stateChanged && !staleWindow) {
    return { reused: previous, built: null, forceSave: false };
  }
  return {
    reused: null,
    built: buildRoomSummaryFromDigest(input, digest),
    forceSave: input.force === true || staleWindow,
  };
}

/**
 * Rebuilds the summary from the current room state when enough new messages arrived. The stored row
 * is returned unchanged otherwise. Callers treat a failure as "no summary", never as a delivery error.
 */
export const refreshRoomSummary = Effect.fn("roomSummary.refresh")(function* (
  input: RoomSummaryRefreshInput,
): Effect.fn.Return<StoredRoomSummary | null, SqlError.SqlError, SqlClient.SqlClient> {
  const previous = yield* readRoomSummary({ roomId: input.room.roomId });
  const digest = input.digest ?? digestRoomMessages(input.messages);
  const plan = planRoomSummaryRefresh(previous, input, digest);
  if (plan.built === null) return plan.reused;
  yield* saveRoomSummary({
    summary: plan.built,
    generatedAt: input.generatedAt,
    force: plan.forceSave,
  });
  return { ...plan.built, generatedAt: input.generatedAt };
});
