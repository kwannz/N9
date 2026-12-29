// 职责：房间路由的纯状态机，决定人类发言与 bot 提问/移交/回答分别投递给哪些成员，并维护移交上限与待投队列。
// 边界：不访问数据库、不派发消息、不解析任何模型输出；所有输入由 RoomService 从库里读出后传入，输出是新的纯状态。
// 不变量：同一投递键至多入队/投递一次；每次人类发言后的 bot 移交数不超过上限；暂停或纪元过期后迟到事件不再触发。
import type {
  BotId,
  RoomDeliveryKind,
  MessageId,
  Room,
  ProjectId,
  RoomHumanUtterance,
  RoomMemberId,
  RoomMessageAuthor,
  RoomOpenAsk,
  RoomOpenTell,
  RoomPendingDelivery,
  RoomReplyPolicy,
  RoomStopReason,
  RoomTellHandoff,
  RuntimeMode,
  ThreadId,
} from "@n9tools/contracts";
import { isRuntimeModeAbove } from "@n9tools/contracts";
import { stripRoomMentionMarkdown } from "@n9tools/shared/roomMentions";

/** A member as routing sees it: identity, display name, thread and the thread's runtime mode. */
export interface RoomRouteMember {
  readonly memberId: RoomMemberId;
  readonly botId: BotId | null;
  readonly name: string;
  readonly threadId: ThreadId;
  readonly kind: "human" | "bot";
  readonly runtimeMode: RuntimeMode;
}

export interface RoomRouteState {
  readonly roomId: string;
  /** See `roomDeliveryScope`; absent means the room id itself. */
  readonly deliveryScope?: string;
  readonly epoch: number;
  readonly lastSequence: number;
  readonly humanUtteranceCount: number;
  readonly handoffCount: number;
  readonly handoffLimit: number;
  readonly paused: boolean;
  readonly stopReason: RoomStopReason | null;
  readonly watermarks: Readonly<Record<string, number>>;
  readonly pending: ReadonlyArray<RoomPendingDelivery>;
  readonly openAsks: ReadonlyArray<RoomOpenAsk>;
  /** Handoffs a target received but has not answered or passed on; the work ledger derives from it. */
  readonly openTells: ReadonlyArray<RoomOpenTell>;
  readonly humanUtterances: ReadonlyArray<RoomHumanUtterance>;
  /** Recent delivery ids, so a retried trigger cannot deliver a second copy. */
  readonly delivered: ReadonlyArray<string>;
  /** Recent human command ids and the utterance each produced, for idempotent retries. */
  readonly commandReceipts: Readonly<Record<string, number>>;
}

export type RoomRouteRefusal =
  | "paused"
  | "stale"
  | "limit"
  | "unknown_target"
  | "same_member"
  | "duplicate"
  | "member_missing"
  | "busy";

export interface RoomRouteResult {
  readonly state: RoomRouteState;
  readonly refusal: RoomRouteRefusal | null;
}

const ROOM_UTTERANCE_HISTORY = 200;
const ROOM_DELIVERY_HISTORY = 1_000;
const ROOM_COMMAND_RECEIPTS = 50;
/** 待投递条目（含未接受的提案）上限；超过就按移交上限暂停，避免路由状态无界增长。 */
/** Per member, so one that is paused or stuck cannot use up the room for everyone else. */
const ROOM_MEMBER_PENDING_LIMIT = 200;

export const emptyRoomRouteState = (roomId: string, handoffLimit: number): RoomRouteState => ({
  roomId,
  epoch: 0,
  lastSequence: 0,
  humanUtteranceCount: 0,
  handoffCount: 0,
  handoffLimit,
  paused: false,
  stopReason: null,
  watermarks: {},
  pending: [],
  openAsks: [],
  openTells: [],
  humanUtterances: [],
  delivered: [],
  commandReceipts: {},
});

/** Stable 64-bit FNV-1a over the delivery identity; ids only need uniqueness, not secrecy. */
export function fnv1aHex(value: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= BigInt(value.charCodeAt(index));
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
}

/**
 * What a room's delivery ids are derived from. A direct chat gets the same room id again after it is
 * deleted, and its first utterance would repeat the id of one already sent. The host thread, made
 * with a random id for each chat, tells the two apart whatever the clock says.
 */
export const roomDeliveryScope = (room: Pick<Room, "id" | "hostThreadId">): string =>
  room.id.startsWith("room:direct:") ? `${room.id}@${room.hostThreadId}` : room.id;

const memberQueueFull = (state: RoomRouteState, memberId: string): boolean => {
  let waiting = 0;
  for (const entry of state.pending) if (entry.targetMemberId === memberId) waiting += 1;
  return waiting >= ROOM_MEMBER_PENDING_LIMIT;
};

export const roomDeliveryId = (
  scope: string,
  sourceKey: string,
  targetMemberId: string,
): MessageId =>
  `room:${fnv1aHex(`${scope}\u0000${sourceKey}\u0000${targetMemberId}`)}` as MessageId;

// 邮箱主文里的 @ 不是点名：只有行首、空白、标点或 Unicode 名称字符之后的 @ 才算。
const MENTION_TOKEN = /^[^\s@]+/u;
const MENTION_TRAILING = /[.,;:!?)\]}>'"，。；：！？）】》、”’…—～]+$/u;
const MENTION_TRAILING_CHAR = /^[.,;:!?)\]}>'"，。；：！？）】》、”’…—～]$/u;

const MENTION_PREFIX_BOUNDARY = /^[A-Za-z0-9._+-]$/u;

export interface RoomMentions {
  readonly everyone: boolean;
  /** Lowercase member names, in the order they first appear. */
  readonly names: ReadonlyArray<string>;
}

const isMentionWhitespace = (character: string | undefined): boolean =>
  character !== undefined && /\s/u.test(character);

/**
 * A known name may end before whitespace, an `@`, punctuation or CJK text, but never inside a
 * longer ASCII word. A trailing full stop is punctuation when it is the end of the token
 * (`@Ann.`), not when another word follows (`@Ann.Next`).
 */
const isValidMentionTail = (text: string, index: number): boolean => {
  if (index >= text.length) return true;
  const character = text[index]!;
  if (character === "@" || isMentionWhitespace(character)) return true;
  if (!MENTION_PREFIX_BOUNDARY.test(character)) return true;
  if (!MENTION_TRAILING_CHAR.test(character)) return false;
  let cursor = index;
  while (cursor < text.length && MENTION_TRAILING_CHAR.test(text[cursor]!)) cursor += 1;
  if (cursor >= text.length) return true;
  const next = text[cursor]!;
  return next === "@" || isMentionWhitespace(next) || !MENTION_PREFIX_BOUNDARY.test(next);
};

/** Matches the reserved `@everyone` word with the lexical token's trailing-punctuation rules. */
const matchesEveryoneMention = (text: string, index: number): boolean => {
  const word = "everyone";
  if (!text.startsWith(word, index)) return false;
  const afterWord = index + word.length;
  if (afterWord >= text.length) return true;
  const next = text[afterWord]!;
  if (next === "@" || isMentionWhitespace(next)) return true;
  const tokenMatch = MENTION_TOKEN.exec(text.slice(index));
  const token = tokenMatch?.[0]?.replace(MENTION_TRAILING, "");
  return token === word;
};

/** Parses human text only. Bot wakeups are typed tool calls; model output is never scanned for @. */
export function parseRoomMentions(
  text: string,
  members: ReadonlyArray<Pick<RoomRouteMember, "name">>,
): RoomMentions {
  const known = new Set(
    members
      .map((member) => member.name.normalize("NFC").toLowerCase())
      .filter((name) => name.length > 0),
  );
  const knownByLength = [...known].sort((left, right) => right.length - left.length);
  const names = new Set<string>();
  let everyone = false;
  const searchable = stripRoomMentionMarkdown(text);
  const haystack = searchable.toLowerCase();
  for (let index = 0; index < haystack.length; index += 1) {
    if (haystack[index] !== "@") continue;
    // 邮箱、路径或标识符里的 @ 不是点名：前导边界与词法兜底共用。
    if (index > 0 && MENTION_PREFIX_BOUNDARY.test(haystack[index - 1]!)) continue;
    const after = index + 1;
    if (after >= haystack.length) continue;
    if (matchesEveryoneMention(haystack, after)) {
      everyone = true;
      continue;
    }
    // Known names may contain spaces, punctuation and CJK; match the longest name at this @.
    let matched: string | null = null;
    let blockedByLongerName = false;
    for (const candidate of knownByLength) {
      if (!haystack.startsWith(candidate, after)) continue;
      if (!isValidMentionTail(haystack, after + candidate.length)) {
        blockedByLongerName = true;
        break;
      }
      matched = candidate;
      break;
    }
    if (matched !== null) {
      names.add(matched);
      continue;
    }
    if (blockedByLongerName) continue;
    // Preserve the original whitespace-token fallback (trailing punctuation, ASCII word boundary).
    const tokenMatch = MENTION_TOKEN.exec(haystack.slice(after));
    const token = tokenMatch?.[0]?.replace(MENTION_TRAILING, "");
    if (token === undefined || token.length === 0) continue;
    if (known.has(token)) {
      names.add(token);
      continue;
    }
    for (const candidate of knownByLength) {
      if (!token.startsWith(candidate)) continue;
      const nextChar = token[candidate.length];
      if (nextChar !== undefined && MENTION_PREFIX_BOUNDARY.test(nextChar)) continue;
      names.add(candidate);
      break;
    }
  }
  return { everyone, names: [...names] };
}

export function humanRecipients(
  policy: RoomReplyPolicy,
  mentions: RoomMentions,
  members: ReadonlyArray<RoomRouteMember>,
): ReadonlyArray<RoomMemberId> {
  const bots = members.filter((member) => member.kind === "bot");
  if (policy === "all" || mentions.everyone) return bots.map((member) => member.memberId);
  const named = new Set(mentions.names);
  return bots
    .filter((member) => named.has(member.name.normalize("NFC").toLowerCase()))
    .map((member) => member.memberId);
}

export function resolveMemberByName(
  members: ReadonlyArray<RoomRouteMember>,
  name: string,
): RoomRouteMember | null {
  const wanted = name.replace(/^@/u, "").normalize("NFC").trim().toLowerCase();
  return (
    members.find(
      (member) => member.kind === "bot" && member.name.normalize("NFC").toLowerCase() === wanted,
    ) ?? null
  );
}

/** Only bot-to-bot traffic spends the per-utterance budget; human and server-authored kinds do not. */
const countsAsHandoff = (kind: RoomDeliveryKind): boolean =>
  kind === "ask" || kind === "tell" || kind === "answer";

const boundedPush = <A>(items: ReadonlyArray<A>, item: A, limit: number): ReadonlyArray<A> =>
  [...items, item].slice(-limit);

/**
 * A member's response or new handoff closes its oldest delivered open handoff, once (I38). A
 * handoff still queued behind a busy run was never received, so the member cannot answer it.
 */
function closeOldestOpenTell(state: RoomRouteState, memberId: RoomMemberId): RoomRouteState {
  const queued = new Set<string>(state.pending.map((entry) => entry.deliveryId));
  const open = state.openTells.find(
    (tell) => tell.targetMemberId === memberId && !queued.has(tell.tellId),
  );
  return open === undefined
    ? state
    : { ...state, openTells: state.openTells.filter((tell) => tell.tellId !== open.tellId) };
}

function withoutPending(
  state: RoomRouteState,
  deliveryId: MessageId,
): ReadonlyArray<RoomPendingDelivery> {
  return state.pending.filter((entry) => entry.deliveryId !== deliveryId);
}

/** Applies a typed bot delivery; the caller has already resolved the target member. */
export function applyBotDelivery(
  state: RoomRouteState,
  input: {
    readonly tool: "ask" | "tell";
    readonly sourceKey: string;
    readonly sourceMessageId: MessageId;
    readonly target: RoomRouteMember;
    readonly author: RoomMessageAuthor;
    readonly authorMemberId: RoomMemberId;
    readonly authorRuntimeMode: RuntimeMode;
    readonly text: string;
    readonly envelopeText: string;
    /** 结构化移交单（仅 tell）；随待投条目落库，摘要与置顶直接读字段。 */
    readonly handoff?: RoomTellHandoff | undefined;
    readonly createdAt: string;
    readonly epoch: number;
    /** The folder the target works in for this delivery; absent means its current thread. */
    readonly projectId?: ProjectId | undefined;
    /** A bot handing work to itself in another folder; the caller decides when that is allowed. */
    readonly allowSelf?: boolean;
    /** When true, handoffs within `roomRuntimeModeCeiling` do not downgrade to a proposal. */
    readonly allowHandoffWithinCeiling?: boolean;
    /** Room-wide runtime mode ceiling evaluated when `allowHandoffWithinCeiling` is true. */
    readonly roomRuntimeModeCeiling?: RuntimeMode;
    /** When an ask expires unanswered. */
    readonly deadlineAt?: string | undefined;
  },
): RoomRouteResult {
  if (state.paused) return { state, refusal: "paused" };
  if (input.epoch !== state.epoch) return { state, refusal: "stale" };
  if (input.target.memberId === input.authorMemberId && input.allowSelf !== true) {
    return { state, refusal: "same_member" };
  }
  if (state.handoffCount >= state.handoffLimit) {
    return { state: pauseAtHandoffLimit(state), refusal: "limit" };
  }

  const sourceKey = `${input.tool}:${input.sourceKey}`;
  const deliveryId = roomDeliveryId(
    state.deliveryScope ?? state.roomId,
    sourceKey,
    input.target.memberId,
  );
  if (
    state.delivered.includes(deliveryId) ||
    state.pending.some((entry) => entry.deliveryId === deliveryId)
  ) {
    return { state, refusal: "duplicate" };
  }
  // I7 boundary: an `approval-required` member can never silently elevate to a broader target
  // without human approval, even when `allowHandoffWithinCeiling` is enabled.
  const canElevateWithinCeiling =
    input.allowHandoffWithinCeiling === true &&
    input.roomRuntimeModeCeiling !== undefined &&
    input.authorRuntimeMode !== "approval-required";
  const effectiveCeiling = canElevateWithinCeiling
    ? input.roomRuntimeModeCeiling
    : input.authorRuntimeMode;
  const proposal =
    isRuntimeModeAbove(input.target.runtimeMode, effectiveCeiling) ||
    (input.roomRuntimeModeCeiling !== undefined &&
      isRuntimeModeAbove(input.target.runtimeMode, input.roomRuntimeModeCeiling));
  // 提案也是待办事项；无界堆积会把路由状态撑爆。只拒绝这一条，房间里其他成员照常工作。
  if (memberQueueFull(state, input.target.memberId)) return { state, refusal: "busy" };
  // 未完成集合是活的账本；不能像发言历史那样静默丢弃最老项（I38）。到上限就暂停。
  if (!proposal) {
    const closedTells =
      input.tool === "tell" &&
      state.openTells.some((tell) => tell.targetMemberId === input.authorMemberId)
        ? 1
        : 0;
    const openWork =
      input.tool === "ask" ? state.openAsks.length : state.openTells.length - closedTells;
    if (openWork >= ROOM_UTTERANCE_HISTORY) {
      return { state: pauseAtHandoffLimit(state), refusal: "limit" };
    }
  }
  const entry: RoomPendingDelivery = {
    deliveryId,
    sequence: state.lastSequence + 1,
    sourceKey,
    sourceMessageId: input.sourceMessageId,
    targetMemberId: input.target.memberId,
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    kind: input.tool,
    text: input.envelopeText,
    ...(input.handoff === undefined ? {} : { handoff: input.handoff }),
    author: input.author,
    senderMemberId: input.authorMemberId,
    runtimeModeCeiling: effectiveCeiling,
    status: proposal ? "proposal" : "pending",
    epoch: state.epoch,
    createdAt: input.createdAt,
  };
  // 只有真正会投递的提问才登记 open ask；提案未被接受时目标的任何输出都不是答案（I7）。
  const openAsks: ReadonlyArray<RoomOpenAsk> =
    input.tool === "ask" && !proposal
      ? boundedPush(
          state.openAsks,
          {
            askId: deliveryId,
            askerMemberId: input.authorMemberId,
            targetMemberId: input.target.memberId,
            epoch: state.epoch,
            sourceMessageId: input.sourceMessageId,
            question: input.text,
            createdAt: input.createdAt,
            ...(input.deadlineAt === undefined ? {} : { deadlineAt: input.deadlineAt }),
          },
          ROOM_UTTERANCE_HISTORY,
        )
      : state.openAsks;
  // 再移交也是一次回应：先关掉作者自己最老的一项收到移交，再登记新的（I38）。
  const afterResponse =
    input.tool === "tell" ? closeOldestOpenTell(state, input.authorMemberId) : state;
  const openTells: ReadonlyArray<RoomOpenTell> =
    input.tool === "tell" && !proposal
      ? boundedPush(
          afterResponse.openTells,
          {
            tellId: deliveryId,
            senderMemberId: input.authorMemberId,
            targetMemberId: input.target.memberId,
            epoch: state.epoch,
            sourceMessageId: input.sourceMessageId,
            summary: input.text,
            createdAt: input.createdAt,
          },
          ROOM_UTTERANCE_HISTORY,
        )
      : afterResponse.openTells;
  return {
    state: {
      ...state,
      lastSequence: entry.sequence,
      pending: [...state.pending, entry],
      openAsks,
      openTells,
    },
    refusal: null,
  };
}

/**
 * Wakes the asker with a target member's answer. The answer counts as a bot turn; a room already
 * at its cap stays stopped and the ask is dropped, so a late answer does not restart it.
 */
export function applyAnswer(
  state: RoomRouteState,
  input: {
    readonly askId: string;
    readonly targetMemberId: RoomMemberId;
    readonly asker: RoomRouteMember;
    readonly author: RoomMessageAuthor;
    readonly authorRuntimeMode: RuntimeMode;
    readonly answerText: string;
    readonly envelopeText: string;
    readonly createdAt: string;
    readonly allowHandoffWithinCeiling?: boolean;
    readonly roomRuntimeModeCeiling?: RuntimeMode;
  },
): RoomRouteResult {
  const ask = state.openAsks.find(
    (candidate) =>
      candidate.askId === input.askId && candidate.targetMemberId === input.targetMemberId,
  );
  if (ask === undefined) return { state, refusal: "stale" };
  // 回答既关闭提问，也关闭回答者自己最老的一项收到移交；两者各只关闭一次（I38）。
  const withoutAsk = closeOldestOpenTell(
    {
      ...state,
      openAsks: state.openAsks.filter((candidate) => candidate.askId !== input.askId),
      pending: state.pending.filter((entry) => entry.sourceKey !== `nudge:${input.askId}`),
    },
    input.targetMemberId,
  );
  if (state.paused) return { state: withoutAsk, refusal: "paused" };
  if (ask.epoch !== state.epoch) return { state: withoutAsk, refusal: "stale" };
  if (state.handoffCount >= state.handoffLimit) {
    return { state: pauseAtHandoffLimit(withoutAsk), refusal: "limit" };
  }
  const deliveryId = roomDeliveryId(
    state.deliveryScope ?? state.roomId,
    `answer:${ask.askId}`,
    input.asker.memberId,
  );
  if (
    state.delivered.includes(deliveryId) ||
    state.pending.some((entry) => entry.deliveryId === deliveryId)
  ) {
    return { state: withoutAsk, refusal: "duplicate" };
  }
  const canElevateWithinCeiling =
    input.allowHandoffWithinCeiling === true &&
    input.roomRuntimeModeCeiling !== undefined &&
    input.authorRuntimeMode !== "approval-required";
  const effectiveCeiling = canElevateWithinCeiling
    ? input.roomRuntimeModeCeiling
    : input.authorRuntimeMode;
  const proposal =
    isRuntimeModeAbove(input.asker.runtimeMode, effectiveCeiling) ||
    (input.roomRuntimeModeCeiling !== undefined &&
      isRuntimeModeAbove(input.asker.runtimeMode, input.roomRuntimeModeCeiling));
  const entry: RoomPendingDelivery = {
    deliveryId,
    sequence: state.lastSequence + 1,
    sourceKey: `answer:${ask.askId}`,
    // 答案用自己的投递 id，不能复用提问的 sourceMessageId，否则时间线去重会丢掉一条。
    sourceMessageId: deliveryId,
    targetMemberId: input.asker.memberId,
    kind: "answer",
    text: input.envelopeText,
    author: input.author,
    // 回答者是这条投递的作者：排队期间它被降级时，派发复核必须能查到作者现权（I7）。
    senderMemberId: input.targetMemberId,
    runtimeModeCeiling: effectiveCeiling,
    status: proposal ? "proposal" : "pending",
    epoch: state.epoch,
    createdAt: input.createdAt,
  };
  return {
    state: {
      ...withoutAsk,
      lastSequence: entry.sequence,
      pending: [...withoutAsk.pending, entry],
    },
    refusal: null,
  };
}

/**
 * A human utterance starts a new routing round: it resets the handoff count, resumes a paused
 * room in a new epoch, and enqueues one copy per selected bot. Copies share `sourceKey`, so the
 * timeline shows the utterance once however many member threads carry it.
 */
export function applyHumanUtterance(
  state: RoomRouteState,
  input: {
    readonly roomName: string;
    readonly text: string;
    readonly authorName: string;
    readonly messageId: MessageId;
    readonly threadId?: ThreadId | undefined;
    readonly recipients: ReadonlyArray<RoomRouteMember>;
    /** Orchestration event sequence current when the human spoke. */
    readonly eventSequence: number;
    readonly createdAt: string;
    readonly commandId?: string;
  },
): RoomRouteResult {
  // 只认自有键：`constructor` / `__proto__` 之类的命令 id 不能命中原型链。
  if (input.commandId !== undefined && Object.hasOwn(state.commandReceipts, input.commandId)) {
    return { state, refusal: "duplicate" };
  }
  if (state.humanUtterances.some((utterance) => utterance.messageId === input.messageId)) {
    return { state, refusal: "duplicate" };
  }
  const resumed = state.paused ? resumeRoom(state) : state;
  const utteranceNumber = resumed.humanUtteranceCount + 1;
  const sourceKey = `human:${utteranceNumber}`;
  const delivered = new Set(resumed.delivered);
  // A member whose queue is full is passed over; the others still get the utterance. When nobody
  // could take it, it is refused and not recorded, so the human can retry once the room catches up.
  let passedOver = false;
  const freshRecipients: Array<RoomRouteMember> = [];
  const planned = new Set<string>();
  for (const recipient of input.recipients) {
    const deliveryId = roomDeliveryId(
      resumed.deliveryScope ?? resumed.roomId,
      sourceKey,
      recipient.memberId,
    );
    if (
      delivered.has(deliveryId) ||
      planned.has(deliveryId) ||
      resumed.pending.some((entry) => entry.deliveryId === deliveryId)
    ) {
      continue;
    }
    if (memberQueueFull(resumed, recipient.memberId)) {
      passedOver = true;
      continue;
    }
    planned.add(deliveryId);
    freshRecipients.push(recipient);
  }
  if (passedOver && freshRecipients.length === 0) return { state, refusal: "limit" };
  let sequence = resumed.lastSequence;
  const pending: Array<RoomPendingDelivery> = [...resumed.pending];
  for (const recipient of freshRecipients) {
    const deliveryId = roomDeliveryId(
      resumed.deliveryScope ?? resumed.roomId,
      sourceKey,
      recipient.memberId,
    );
    sequence += 1;
    pending.push({
      deliveryId,
      sequence,
      sourceKey,
      sourceMessageId: input.messageId,
      targetMemberId: recipient.memberId,
      kind: "human",
      text: `[Room ${input.roomName}] ${input.authorName}: ${input.text}`,
      author: { kind: "human", name: input.authorName },
      runtimeModeCeiling: null,
      status: "pending",
      epoch: resumed.epoch,
      createdAt: input.createdAt,
    });
  }
  const receipts =
    input.commandId === undefined
      ? resumed.commandReceipts
      : boundedCommandReceipts(resumed.commandReceipts, input.commandId, utteranceNumber);
  return {
    state: {
      ...resumed,
      lastSequence: sequence,
      humanUtteranceCount: utteranceNumber,
      handoffCount: 0,
      pending,
      humanUtterances: boundedPush(
        resumed.humanUtterances,
        {
          utteranceNumber,
          messageId: input.messageId,
          authorName: input.authorName,
          text: input.text,
          eventSequence: input.eventSequence,
          createdAt: input.createdAt,
          ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
        },
        ROOM_UTTERANCE_HISTORY,
      ),
      commandReceipts: receipts,
    },
    refusal: null,
  };
}

export const stopRoom = (state: RoomRouteState): RoomRouteState => ({
  ...state,
  paused: true,
  stopReason: "user",
  epoch: state.epoch + 1,
  openAsks: [],
  openTells: [],
});

/** A human reply continues the room: stale bot deliveries are dropped, human copies are kept. */
export const resumeRoom = (state: RoomRouteState): RoomRouteState => {
  if (!state.paused) return { ...state, stopReason: null };
  const epoch = state.epoch + 1;
  return {
    ...state,
    epoch,
    paused: false,
    stopReason: null,
    // Only a human utterance resets the per-utterance bot-turn budget (I20); a bare Resume does not.
    openAsks: [],
    openTells: [],
    pending: state.pending
      .filter((entry) => entry.kind === "human" || entry.epoch >= epoch)
      .map((entry) => (entry.kind === "human" ? { ...entry, epoch } : entry)),
  };
};

const pauseAtHandoffLimit = (state: RoomRouteState): RoomRouteState => ({
  ...state,
  paused: true,
  stopReason: "handoff_limit",
  epoch: state.epoch + 1,
  openAsks: [],
  openTells: [],
});

/** The next delivery this member may receive, oldest first; proposals never drain on their own. */
export function nextPendingForMember(
  state: RoomRouteState,
  memberId: RoomMemberId,
): RoomPendingDelivery | null {
  if (state.paused) return null;
  for (const entry of state.pending) {
    if (
      entry.targetMemberId !== memberId ||
      entry.status !== "pending" ||
      entry.epoch !== state.epoch
    ) {
      continue;
    }
    if ((state.watermarks[memberId] ?? 0) >= entry.sequence) continue;
    if (countsAsHandoff(entry.kind) && state.handoffCount >= state.handoffLimit) return null;
    return entry;
  }
  return null;
}

/**
 * A queued delivery must wait for a human click when its target's current mode is above the
 * author's authority (I7). The stored ceiling is the author's mode at routing time; a later
 * downgrade of the author lowers it too, so a queued delivery never gains authority.
 */
export function requiresProposal(
  entry: RoomPendingDelivery,
  targetMode: RuntimeMode,
  authorMode: RuntimeMode | null,
  options?: {
    readonly allowHandoffWithinCeiling?: boolean;
    readonly roomRuntimeModeCeiling?: RuntimeMode;
  },
): boolean {
  if (entry.kind === "human" || entry.runtimeModeCeiling === null) return false;
  if (
    options?.roomRuntimeModeCeiling !== undefined &&
    isRuntimeModeAbove(targetMode, options.roomRuntimeModeCeiling)
  ) {
    return true;
  }
  if (authorMode === "approval-required" && isRuntimeModeAbove(targetMode, "approval-required")) {
    return true;
  }
  if (options?.allowHandoffWithinCeiling === true && options.roomRuntimeModeCeiling !== undefined) {
    const ceiling = isRuntimeModeAbove(entry.runtimeModeCeiling, options.roomRuntimeModeCeiling)
      ? options.roomRuntimeModeCeiling
      : entry.runtimeModeCeiling;
    return isRuntimeModeAbove(targetMode, ceiling);
  }
  const ceiling =
    authorMode !== null && isRuntimeModeAbove(entry.runtimeModeCeiling, authorMode)
      ? authorMode
      : entry.runtimeModeCeiling;
  return isRuntimeModeAbove(targetMode, ceiling);
}

/** Turns a queued delivery into a proposal and drops the work item it opened before delivery (I7). */
export function demoteToProposal(state: RoomRouteState, deliveryId: MessageId): RoomRouteState {
  return {
    ...state,
    pending: state.pending.map((entry) =>
      entry.deliveryId === deliveryId ? { ...entry, status: "proposal" } : entry,
    ),
    openAsks: state.openAsks.filter((ask) => ask.askId !== deliveryId),
    openTells: state.openTells.filter((tell) => tell.tellId !== deliveryId),
  };
}

/** Records a successful delivery and enforces the per-utterance bot-turn cap. */
export function commitDelivery(state: RoomRouteState, entry: RoomPendingDelivery): RoomRouteState {
  const committed: RoomRouteState = {
    ...state,
    pending: withoutPending(state, entry.deliveryId),
    watermarks: {
      ...state.watermarks,
      [entry.targetMemberId]: Math.max(state.watermarks[entry.targetMemberId] ?? 0, entry.sequence),
    },
    delivered: boundedPush(state.delivered, entry.deliveryId, ROOM_DELIVERY_HISTORY),
    handoffCount: countsAsHandoff(entry.kind) ? state.handoffCount + 1 : state.handoffCount,
  };
  return countsAsHandoff(entry.kind) && committed.handoffCount >= committed.handoffLimit
    ? pauseAtHandoffLimit(committed)
    : committed;
}

/** A human clicks a proposal: it becomes an ordinary pending delivery for that member. */
export function acceptProposal(
  state: RoomRouteState,
  deliveryId: MessageId,
  askDeadlineAt?: string,
): RoomRouteResult {
  const entry = state.pending.find(
    (candidate) => candidate.deliveryId === deliveryId && candidate.status === "proposal",
  );
  if (entry === undefined) return { state, refusal: "unknown_target" };
  if (entry.epoch !== state.epoch) return { state, refusal: "stale" };
  // Accepting is a new routing event: a later delivery may already have raised the target's
  // watermark above the proposal's original sequence, which would otherwise starve it forever.
  const acceptedSequence = state.lastSequence + 1;
  const registersWork =
    entry.senderMemberId !== undefined &&
    ((entry.kind === "ask" && !state.openAsks.some((ask) => ask.askId === entry.deliveryId)) ||
      (entry.kind === "tell" && !state.openTells.some((tell) => tell.tellId === entry.deliveryId)));
  if (
    registersWork &&
    (entry.kind === "ask" ? state.openAsks.length : state.openTells.length) >=
      ROOM_UTTERANCE_HISTORY
  ) {
    return { state, refusal: "limit" };
  }
  // A proposal was not a live ask or handoff; accepting it makes the ledger item real (I38).
  const openAsks: ReadonlyArray<RoomOpenAsk> =
    entry.kind === "ask" &&
    entry.senderMemberId !== undefined &&
    !state.openAsks.some((ask) => ask.askId === entry.deliveryId)
      ? boundedPush(
          state.openAsks,
          {
            askId: entry.deliveryId,
            askerMemberId: entry.senderMemberId,
            targetMemberId: entry.targetMemberId,
            epoch: state.epoch,
            sourceMessageId: entry.sourceMessageId,
            question: entry.text,
            createdAt: entry.createdAt,
            ...(askDeadlineAt === undefined ? {} : { deadlineAt: askDeadlineAt }),
          },
          ROOM_UTTERANCE_HISTORY,
        )
      : state.openAsks;
  const openTells: ReadonlyArray<RoomOpenTell> =
    entry.kind === "tell" &&
    entry.senderMemberId !== undefined &&
    !state.openTells.some((tell) => tell.tellId === entry.deliveryId)
      ? boundedPush(
          state.openTells,
          {
            tellId: entry.deliveryId,
            senderMemberId: entry.senderMemberId,
            targetMemberId: entry.targetMemberId,
            epoch: state.epoch,
            sourceMessageId: entry.sourceMessageId,
            summary: entry.text,
            createdAt: entry.createdAt,
          },
          ROOM_UTTERANCE_HISTORY,
        )
      : state.openTells;
  const acceptedEntry: RoomPendingDelivery = {
    ...entry,
    status: "pending",
    sequence: acceptedSequence,
    // A human click carries the room's full authority; delivery-time ceiling checks
    // must not demote it back into a proposal.
    runtimeModeCeiling: null,
  };
  return {
    state: {
      ...state,
      lastSequence: acceptedSequence,
      // 新序号最大，必须排到队尾才能维持 pending 按 sequence 严格递增；原地抬高序号会让
      // 后续旧序号的项永远低于成员水位而被 nextPendingForMember 跳过。
      pending: [...withoutPending(state, deliveryId), acceptedEntry],
      openAsks,
      openTells,
    },
    refusal: null,
  };
}

/**
 * Wakes one bot for a heartbeat slot. A member with anything still queued is not stacked a second
 * wake-up, and the slot key makes the same slot deliver at most once.
 */
export function applyHeartbeat(
  state: RoomRouteState,
  input: {
    readonly memberId: RoomMemberId;
    readonly slotKey: string;
    readonly text: string;
    readonly author: RoomMessageAuthor;
    readonly createdAt: string;
  },
): RoomRouteResult {
  if (state.paused) return { state, refusal: "paused" };
  const sourceKey = `heartbeat:${input.slotKey}`;
  const deliveryId = roomDeliveryId(state.deliveryScope ?? state.roomId, sourceKey, input.memberId);
  if (state.delivered.includes(deliveryId)) return { state, refusal: "duplicate" };
  if (state.pending.some((entry) => entry.targetMemberId === input.memberId)) {
    return { state, refusal: "busy" };
  }
  const entry: RoomPendingDelivery = {
    deliveryId,
    sequence: state.lastSequence + 1,
    sourceKey,
    sourceMessageId: deliveryId,
    targetMemberId: input.memberId,
    kind: "heartbeat",
    text: input.text,
    author: input.author,
    runtimeModeCeiling: null,
    status: "pending",
    epoch: state.epoch,
    createdAt: input.createdAt,
  };
  return {
    state: { ...state, lastSequence: entry.sequence, pending: [...state.pending, entry] },
    refusal: null,
  };
}

/** Reminds an askee once about an ask it already received; a still-queued ask is not nudged. */
export function applyAskNudge(
  state: RoomRouteState,
  input: {
    readonly askId: string;
    readonly author: RoomMessageAuthor;
    readonly text: string;
    readonly createdAt: string;
  },
): RoomRouteResult {
  if (state.paused) return { state, refusal: "paused" };
  const ask = state.openAsks.find((candidate) => candidate.askId === input.askId);
  if (ask === undefined || ask.epoch !== state.epoch) return { state, refusal: "stale" };
  if (ask.nudged === true) return { state, refusal: "duplicate" };
  if (state.pending.some((entry) => entry.deliveryId === ask.askId)) {
    return { state, refusal: "busy" };
  }
  if (memberQueueFull(state, ask.targetMemberId)) return { state, refusal: "limit" };
  const sourceKey = `nudge:${ask.askId}`;
  const deliveryId = roomDeliveryId(
    state.deliveryScope ?? state.roomId,
    sourceKey,
    ask.targetMemberId,
  );
  const entry: RoomPendingDelivery = {
    deliveryId,
    sequence: state.lastSequence + 1,
    sourceKey,
    sourceMessageId: deliveryId,
    targetMemberId: ask.targetMemberId,
    kind: "nudge",
    text: input.text,
    author: input.author,
    senderMemberId: ask.askerMemberId,
    // Server-authored text with no bot words in it, so no author authority applies (I7).
    runtimeModeCeiling: null,
    status: "pending",
    epoch: state.epoch,
    createdAt: input.createdAt,
  };
  return {
    state: {
      ...state,
      lastSequence: entry.sequence,
      pending: [...state.pending, entry],
      openAsks: state.openAsks.map((candidate) =>
        candidate.askId === ask.askId ? { ...candidate, nudged: true } : candidate,
      ),
    },
    refusal: null,
  };
}

/**
 * Closes an unanswered ask: its queued copy and nudge are dropped and the asker, when still a
 * member, is told the ask expired. A late answer then finds no open ask and is not routed.
 */
export function applyAskExpiry(
  state: RoomRouteState,
  input: {
    readonly askId: string;
    readonly askerPresent: boolean;
    readonly author: RoomMessageAuthor;
    readonly text: string;
    readonly createdAt: string;
  },
): RoomRouteResult {
  const ask = state.openAsks.find((candidate) => candidate.askId === input.askId);
  if (ask === undefined) return { state, refusal: "stale" };
  const closed: RoomRouteState = {
    ...state,
    openAsks: state.openAsks.filter((candidate) => candidate.askId !== ask.askId),
    pending: state.pending.filter(
      (entry) => entry.deliveryId !== ask.askId && entry.sourceKey !== `nudge:${ask.askId}`,
    ),
  };
  if (state.paused) return { state: closed, refusal: "paused" };
  if (ask.epoch !== state.epoch) return { state: closed, refusal: "stale" };
  if (!input.askerPresent) return { state: closed, refusal: "member_missing" };
  const sourceKey = `ask_expired:${ask.askId}`;
  const deliveryId = roomDeliveryId(
    state.deliveryScope ?? state.roomId,
    sourceKey,
    ask.askerMemberId,
  );
  if (state.delivered.includes(deliveryId)) return { state: closed, refusal: "duplicate" };
  const entry: RoomPendingDelivery = {
    deliveryId,
    sequence: closed.lastSequence + 1,
    sourceKey,
    sourceMessageId: deliveryId,
    targetMemberId: ask.askerMemberId,
    kind: "ask_expired",
    text: input.text,
    author: input.author,
    senderMemberId: ask.targetMemberId,
    runtimeModeCeiling: null,
    status: "pending",
    epoch: closed.epoch,
    createdAt: input.createdAt,
  };
  return {
    state: { ...closed, lastSequence: entry.sequence, pending: [...closed.pending, entry] },
    refusal: null,
  };
}

function boundedCommandReceipts(
  receipts: Readonly<Record<string, number>>,
  commandId: string,
  utteranceNumber: number,
): Readonly<Record<string, number>> {
  const entries = Object.entries(receipts);
  return Object.fromEntries(
    [...entries, [commandId, utteranceNumber] as const].slice(-ROOM_COMMAND_RECEIPTS),
  );
}
