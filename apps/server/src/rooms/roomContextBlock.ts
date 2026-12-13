// 职责：由落库状态确定性生成房间上下文块（身份、房间、未完成事项、记事、最近结论与指针），并做字节预算裁剪。
// 边界：纯函数，不读时钟、随机数、数据库或模型输出；调用方传入已落库的房间、成员、账本、记事与指针。
// 不变量：同一输入两次生成逐字节相同；固定与增量两部分各不超预算；数据信封整块保留或整块丢弃，正文里的伪信封被转义（I37、I41）。
import type { RoomBotNote, RoomWorkItem, RoomWorkLedger } from "@t4tools/contracts";

import budget from "../provider/agentContextBudget.json" with { type: "json" };

export const ROOM_CONTEXT_FIXED_BYTES = budget.roomContextBlockFixedBytes;
export const ROOM_CONTEXT_INCREMENTAL_BYTES = budget.roomContextBlockIncrementalBytes;

export interface RoomContextMember {
  readonly memberId: string;
  readonly name: string;
  /** Bot persona; human members have none. */
  readonly persona?: string;
  readonly kind: "human" | "bot";
  readonly runtimeModeLimit?: string;
}

export interface RoomContextIdentity {
  readonly roomId: string;
  readonly roomName: string;
  readonly replyPolicy: string;
  readonly handoffLimit: number;
  readonly epoch: number;
  readonly paused: boolean;
  readonly botId: string;
  readonly botName: string;
  readonly persona: string;
  readonly runtimeModeLimit: string;
  readonly members: ReadonlyArray<RoomContextMember>;
}

/** A server-generated pointer; it must name a message in this room's timeline (I41). */
export interface RoomContextPointer {
  readonly messageId: string;
  readonly author: string;
  readonly kind: string;
  readonly text: string;
}

export interface RoomContextConclusion {
  readonly messageId: string;
  readonly text: string;
}

export interface RoomContextBudget {
  readonly fixedBytes: number;
  readonly incrementalBytes: number;
}

export interface RoomContextBlockInput {
  readonly identity: RoomContextIdentity;
  readonly ledger: RoomWorkLedger;
  readonly notes: ReadonlyArray<RoomBotNote>;
  readonly conclusions: ReadonlyArray<RoomContextConclusion>;
  readonly pointers: ReadonlyArray<RoomContextPointer>;
  /** Every message id in the room timeline; pointers or conclusions outside it are dropped. */
  readonly roomMessageIds: ReadonlySet<string>;
  readonly budget?: RoomContextBudget;
}

export interface RoomContextBlock {
  readonly text: string;
  readonly bytes: number;
  readonly fixedText: string;
  readonly fixedBytes: number;
  readonly incrementalText: string;
  readonly incrementalBytes: number;
  /** The identity section alone; T4 Harness freezes it into the static system prefix. */
  readonly identityText: string;
  /** FNV-1a of `text`; the appContext entry resends only when this changes. */
  readonly blockHash: string;
  /** Items the incremental budget forced out; they stay in stored state, never in the block. */
  readonly droppedItems: number;
}

const textEncoder = new TextEncoder();

export const utf8Bytes = (text: string): number => textEncoder.encode(text).length;

const FNV_OFFSET_BASIS = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const UINT64_MASK = 0xffffffffffffffffn;

export function fnv1a64(text: string): string {
  let hash = FNV_OFFSET_BASIS;
  for (const byte of textEncoder.encode(text)) {
    hash ^= BigInt(byte);
    hash = (hash * FNV_PRIME) & UINT64_MASK;
  }
  return hash.toString(16).padStart(16, "0");
}

/** Code-unit order, not locale order, so the same state renders the same bytes everywhere. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Escapes anything that could open or close a data envelope. The deterministic tag is derived from
 * the text, so an injected closer must be made inert instead of relying on unpredictability.
 */
export function escapeEnvelopeBody(text: string): string {
  return text.replace(/<(\/?)(room-(?:data|context)[^>]*>)/gu, "&lt;$1$2");
}

function envelope(input: {
  readonly kind: string;
  readonly author: string;
  readonly text: string;
}): string {
  const tag = fnv1a64(`${input.kind}\u0000${input.author}\u0000${input.text}`).slice(0, 16);
  return `<room-data-${tag} author="${escapeEnvelopeBody(input.author)}" kind="${input.kind}">\n${escapeEnvelopeBody(input.text)}\n</room-data-${tag}>`;
}

const memberName = (identity: RoomContextIdentity, memberId: string): string =>
  identity.members.find((member) => member.memberId === memberId)?.name ?? memberId;

function renderLedgerItem(
  identity: RoomContextIdentity,
  item: RoomWorkItem,
  roomMessageIds: ReadonlySet<string>,
): string {
  const author = memberName(identity, item.memberId);
  const counterpart = memberName(identity, item.counterpartMemberId);
  const label =
    item.kind === "owe_answer"
      ? `owe answer to ${counterpart}`
      : item.kind === "await_answer"
        ? `waiting for ${counterpart}`
        : `received handoff from ${counterpart}`;
  return [
    `- ${label}:`,
    envelope({ kind: item.kind, author, text: item.summary }),
    // A pending delivery's message is not in the timeline yet, so it carries no pointer.
    ...(roomMessageIds.has(item.workId) ? [`  pointer message ${item.workId}`] : []),
  ].join("\n");
}

function renderNote(identity: RoomContextIdentity, note: RoomBotNote): string {
  return [
    `- note (${note.source}) at ${note.createdAt}:`,
    envelope({ kind: "note", author: identity.botName, text: note.text }),
  ].join("\n");
}

function renderConclusion(
  identity: RoomContextIdentity,
  conclusion: RoomContextConclusion,
): string {
  return [
    `- conclusion at pointer ${conclusion.messageId}:`,
    envelope({ kind: "conclusion", author: identity.botName, text: conclusion.text }),
  ].join("\n");
}

function renderPointer(pointer: RoomContextPointer): string {
  return [
    `- pointer ${pointer.messageId} (${pointer.kind}) by ${pointer.author}:`,
    envelope({ kind: "pointer", author: pointer.author, text: pointer.text }),
  ].join("\n");
}

function renderFixed(identity: RoomContextIdentity): string {
  const roster = identity.members
    .toSorted(
      (left, right) =>
        compareText(left.name, right.name) || compareText(left.memberId, right.memberId),
    )
    .map((member) => {
      const limit =
        member.kind === "bot" && member.runtimeModeLimit !== undefined
          ? `, mode limit ${member.runtimeModeLimit}`
          : "";
      return `- ${member.name} (${member.memberId}, ${member.kind}${limit})`;
    });
  return [
    "<room_context>",
    "<room_identity>",
    `room: ${identity.roomName} (${identity.roomId})`,
    `reply policy: ${identity.replyPolicy}; handoff limit: ${identity.handoffLimit}; epoch: ${identity.epoch}; paused: ${identity.paused}`,
    `you: ${identity.botName} (${identity.botId}); mode limit: ${identity.runtimeModeLimit}`,
    "persona:",
    envelope({ kind: "persona", author: identity.botName, text: identity.persona }),
    "</room_identity>",
    "<room_roster>",
    ...roster,
    "</room_roster>",
    "</room_context>",
  ].join("\n");
}

interface IncrementalUnit {
  readonly priority: number;
  readonly text: string;
}

function incrementalUnits(input: RoomContextBlockInput): ReadonlyArray<IncrementalUnit> {
  const { identity, ledger } = input;
  const unfinished = ledger.items
    .filter((item) => item.kind !== "await_answer")
    .toSorted(
      (left, right) =>
        compareText(left.createdAt, right.createdAt) ||
        compareText(left.workId, right.workId) ||
        compareText(left.kind, right.kind),
    )
    .map((item) => ({
      priority: 0,
      text: renderLedgerItem(identity, item, input.roomMessageIds),
    }));
  const notes = input.notes
    .toSorted(
      (left, right) =>
        compareText(left.createdAt, right.createdAt) || compareText(left.noteId, right.noteId),
    )
    .map((note) => ({ priority: 1, text: renderNote(identity, note) }));
  const conclusions = input.conclusions
    .filter((conclusion) => input.roomMessageIds.has(conclusion.messageId))
    .toSorted((left, right) => compareText(left.messageId, right.messageId))
    .map((conclusion) => ({ priority: 2, text: renderConclusion(identity, conclusion) }));
  const pointers = input.pointers
    .filter((pointer) => input.roomMessageIds.has(pointer.messageId))
    .toSorted((left, right) => compareText(left.messageId, right.messageId))
    .map((pointer) => ({ priority: 3, text: renderPointer(pointer) }));
  return [...unfinished, ...notes, ...conclusions, ...pointers];
}

function renderIncremental(units: ReadonlyArray<IncrementalUnit>, droppedItems: number): string {
  if (units.length === 0) return "";
  return [
    "<room_state>",
    "<unfinished_work>",
    ...units.filter((unit) => unit.priority === 0).map((unit) => unit.text),
    "</unfinished_work>",
    "<bot_notes>",
    ...units.filter((unit) => unit.priority === 1).map((unit) => unit.text),
    "</bot_notes>",
    "<recent_conclusions>",
    ...units.filter((unit) => unit.priority === 2).map((unit) => unit.text),
    "</recent_conclusions>",
    "<pointers>",
    ...units.filter((unit) => unit.priority === 3).map((unit) => unit.text),
    "</pointers>",
    ...(droppedItems === 0 ? [] : [`<omitted>${droppedItems} earlier items omitted</omitted>`]),
    "</room_state>",
  ].join("\n");
}

/**
 * Keeps whole units only, in priority order, until the incremental budget is full. Unit costs are
 * precomputed so selecting from many notes and work items stays linear, not a re-render per unit.
 */
function selectUnits(
  units: ReadonlyArray<IncrementalUnit>,
  maxBytes: number,
): { units: ReadonlyArray<IncrementalUnit>; dropped: number } {
  if (utf8Bytes(renderIncremental(units, 0)) <= maxBytes) {
    return { units, dropped: 0 };
  }
  const selected: Array<IncrementalUnit> = [];
  let used = utf8Bytes(renderIncremental([], 0));
  let dropped = 0;
  const ordered = units
    .map((unit, index) => ({ unit, index }))
    .toSorted((left, right) => left.unit.priority - right.unit.priority || left.index - right.index)
    .map((entry) => entry.unit);
  for (const unit of ordered) {
    const cost = utf8Bytes(unit.text) + 1;
    if (used + cost <= maxBytes) {
      selected.push(unit);
      used += cost;
    } else {
      dropped += 1;
    }
  }
  // The omission marker costs bytes; drop the lowest-priority kept units until it fits.
  let rendered = renderIncremental(selected, dropped);
  while (utf8Bytes(rendered) > maxBytes && selected.length > 0) {
    selected.pop();
    dropped += 1;
    rendered = renderIncremental(selected, dropped);
  }
  return { units: selected, dropped };
}

function renderFixedWithinBudget(identity: RoomContextIdentity, maxBytes: number): string {
  const full = renderFixed(identity);
  if (utf8Bytes(full) <= maxBytes) return full;
  // Persona is free text; cut it at a character boundary before wrapping so the envelope stays whole.
  const persona = identity.persona;
  let keep = persona.length;
  while (keep > 0) {
    const candidate = renderFixed({ ...identity, persona: persona.slice(0, keep) });
    if (utf8Bytes(candidate) <= maxBytes) return candidate;
    keep -= Math.max(1, Math.floor((utf8Bytes(candidate) - maxBytes) / 4));
  }
  const minimal = renderFixed({ ...identity, persona: "", members: [] });
  // An absurd budget below even the skeleton yields no block rather than a split envelope.
  return utf8Bytes(minimal) <= maxBytes ? minimal : "";
}

/** The frozen identity slice of the fixed part, inclusive of its wrapper tags. */
function identitySection(fixedText: string): string {
  const start = fixedText.indexOf("<room_identity>");
  const end = fixedText.indexOf("</room_identity>");
  return start < 0 || end < 0 ? "" : fixedText.slice(start, end + "</room_identity>".length);
}

export function renderRoomContextBlock(input: RoomContextBlockInput): RoomContextBlock {
  const limits = input.budget ?? {
    fixedBytes: ROOM_CONTEXT_FIXED_BYTES,
    incrementalBytes: ROOM_CONTEXT_INCREMENTAL_BYTES,
  };
  const fixedText = renderFixedWithinBudget(input.identity, limits.fixedBytes);
  const allUnits = incrementalUnits(input);
  const { units, dropped } = selectUnits(allUnits, limits.incrementalBytes);
  const candidateIncremental = renderIncremental(units, dropped);
  // Even the section skeleton can exceed an absurd budget; then no incremental part is sent.
  const incrementalText =
    utf8Bytes(candidateIncremental) <= limits.incrementalBytes ? candidateIncremental : "";
  const text = incrementalText === "" ? fixedText : `${fixedText}\n\n${incrementalText}`;
  return {
    text,
    bytes: utf8Bytes(text),
    fixedText,
    fixedBytes: utf8Bytes(fixedText),
    incrementalText,
    incrementalBytes: utf8Bytes(incrementalText),
    identityText: identitySection(fixedText),
    blockHash: fnv1a64(text),
    droppedItems: dropped,
  };
}

/** Drivers known to consume the thread-level appContext channel (Claude, Codex, ACP, T4 Harness). */
export const ROOM_CONTEXT_APPCONTEXT_DRIVERS: ReadonlySet<string> = new Set([
  "claudeAgent",
  "codex",
  "acp",
  "acpRegistry",
  "t4",
]);

export type RoomContextChannel = "appContext" | "inline";

export function roomContextChannel(driver: string): RoomContextChannel {
  return ROOM_CONTEXT_APPCONTEXT_DRIVERS.has(driver) ? "appContext" : "inline";
}

export interface RoomContextDelivery {
  readonly channel: RoomContextChannel;
  readonly key: string;
  readonly text: string;
}

/**
 * The two channels carry the same text; only the carrier differs. The inline carrier prepends the
 * block to the delivery, while appContext sends it as a keyed note.
 */
export function roomContextDelivery(
  channel: RoomContextChannel,
  block: Pick<RoomContextBlock, "text"> & { readonly roomId: string },
): RoomContextDelivery {
  return {
    channel,
    key: `room_context_${block.roomId.replace(/[^\w.-]/gu, "_")}`,
    text: block.text,
  };
}
