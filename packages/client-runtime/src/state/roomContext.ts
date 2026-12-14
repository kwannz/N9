// 职责：房间上下文面板纯逻辑：解析确定性摘要与出处指针、工作账本分组、记事去重及上下文块字节/省略统计。
// 边界：只处理契约值、字符串与非负统计；不发请求、不读时钟、不依赖 React 或浏览器环境。
// 不变量：指针命中时间线、源线程或现存成员否则为 null；数据信封内伪造标签不改变结构；移除成员条目不显示。
import type {
  RoomMember,
  RoomTimelineItem,
  RoomWorkItem,
  RoomWorkLedger,
} from "@t4tools/contracts";

/** 与服务端 botNotes.ts 的 BOT_NOTE_MAX_CHARS 保持一致；超出由服务端截断，界面先提示。 */
export const BOT_NOTE_MAX_CHARS = 2_000;

export type SummarySection = "goal" | "conclusions" | "questions" | "members" | "excerpt";

export interface SummaryUnit {
  readonly id: string;
  readonly section: SummarySection;
  readonly label: string;
  readonly body: string;
  readonly author: string | null;
  readonly pointer: string | null;
  /** The source thread the pointer carries; survives a member rename or leaving the room. */
  readonly threadId: string | null;
}

export interface ParsedRoomSummary {
  readonly covered: number | null;
  readonly lastMessageId: string | null;
  readonly units: Readonly<Record<SummarySection, ReadonlyArray<SummaryUnit>>>;
  readonly omitted: number;
}

const SECTION_OPEN = /^<summary_(goal|conclusions|questions|members|excerpt)>$/u;
const SECTION_CLOSE = /^<\/summary_(goal|conclusions|questions|members|excerpt)>$/u;
const SUMMARY_OPEN = /^<room_summary covered="(\d+)"(?: last="([^"]*)")?>$/u;
const OMITTED = /^<omitted>(\d+) summary items omitted<\/omitted>$/u;
const ENVELOPE_OPEN = /^<room-data-([a-f0-9]{16,64})\b([^>]*)>$/u;
const ENVELOPE_AUTHOR = /\bauthor="([^"]*)"/u;
const THREAD_SUFFIX_OPEN = " (thread ";
const THREAD_SUFFIX_DELIMITER = /[\s:,;]/u;
const UNIT_START = "- ";
/** The server escapes only these openers, so only these are restored for display. */
const ESCAPED_ROOM_TAG =
  /&lt;(?=\/?(?:room-(?:data|context)|room_(?:identity|roster|state|summary)))/giu;
/** Server-generated work labels: the counterpart (or ask target) must still be a member. */
const WORK_COUNTERPART =
  / (?:owes an answer to|waits for|received a handoff from) (.+?)(?:'s answer)?(?: at \S+)?$/u;
const QUESTION_TARGET = /^unanswered question to (.+?) by /u;

const POINTER_PATTERNS: ReadonlyArray<RegExp> = [
  /^(?:conclusion|open question|excerpt) (\S+) /u,
  /^latest human instruction (\S+) by /u,
  /^unanswered question to .+ by .+ at (\S+)$/u,
  // Work-ledger rows carry the source message after " at ", e.g. "red owes an answer to blue at room:5".
  /^.+ at (\S+)$/u,
];

function unescapeAttribute(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

/** Reverses the server's `<` escaping of room tags; `&amp;lt;` stays a literal `&lt;`. */
const unescapeEnvelopeBody = (value: string): string => value.replace(ESCAPED_ROOM_TAG, "<");

const unescapeContextText = (value: string): string =>
  value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");

function authorFromLabel(label: string): string | null {
  const match =
    /^latest human instruction \S+ by (.+)$/u.exec(label) ??
    /^(?:conclusion|open question) \S+ by (.+)$/u.exec(label) ??
    /^unanswered question to .+ by (.+?)(?: at \S+)?$/u.exec(label) ??
    /^excerpt \S+ \((.+?), /u.exec(label);
  return match?.[1]?.trim() ?? null;
}

function pointerFromLabel(label: string): string | null {
  for (const pattern of POINTER_PATTERNS) {
    const match = pattern.exec(label);
    if (match?.[1] !== undefined) return match[1];
  }
  return null;
}

interface ThreadSuffixMatch {
  readonly start: number;
  readonly end: number;
  readonly threadId: string;
}

/** Parses one balanced ` (thread <id>)` suffix beginning at `start`; delimiters follow the close. */
function threadSuffixAt(label: string, start: number): ThreadSuffixMatch | null {
  if (!label.startsWith(THREAD_SUFFIX_OPEN, start)) return null;
  const contentStart = start + THREAD_SUFFIX_OPEN.length;
  let depth = 1;
  for (let index = contentStart; index < label.length; index += 1) {
    const char = label[index];
    if (char === "\n" || char === "\r") return null;
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) {
        const next = label[index + 1];
        if (next !== undefined && !THREAD_SUFFIX_DELIMITER.test(next)) return null;
        const threadId = label.slice(contentStart, index);
        return threadId.length === 0 ? null : { start, end: index + 1, threadId };
      }
    }
  }
  return null;
}

function findThreadSuffixes(label: string): ThreadSuffixMatch[] {
  const matches: ThreadSuffixMatch[] = [];
  let index = label.indexOf(THREAD_SUFFIX_OPEN);
  while (index !== -1) {
    const match = threadSuffixAt(label, index);
    if (match === null) {
      index = label.indexOf(THREAD_SUFFIX_OPEN, index + 1);
      continue;
    }
    matches.push(match);
    index = label.indexOf(THREAD_SUFFIX_OPEN, match.end);
  }
  return matches;
}

function threadFromLabel(label: string): string | null {
  return findThreadSuffixes(label)[0]?.threadId ?? null;
}

function stripThreadSuffixes(label: string): string {
  let result = "";
  let cursor = 0;
  for (const match of findThreadSuffixes(label)) {
    result += label.slice(cursor, match.start);
    cursor = match.end;
  }
  result += label.slice(cursor);
  return result.trim();
}

/**
 * Unwraps one data envelope: the first line names the tag and the last must close the same tag.
 * Anything else is ordinary body text, so a forged opener cannot swallow the rest of a section.
 */
function readEnvelope(lines: ReadonlyArray<string>): {
  readonly body: string;
  readonly author: string | null;
} | null {
  const first = lines[0];
  const last = lines[lines.length - 1];
  if (first === undefined || last === undefined) return null;
  const open = ENVELOPE_OPEN.exec(first);
  if (open === null || last !== `</room-data-${open[1]!}>`) return null;
  const author = ENVELOPE_AUTHOR.exec(open[2]!);
  return {
    body: unescapeEnvelopeBody(lines.slice(1, -1).join("\n")),
    author: author === null ? null : unescapeAttribute(author[1]!),
  };
}

function parseUnit(
  section: SummarySection,
  sectionIndex: number,
): (lines: string[]) => SummaryUnit {
  return (lines) => {
    const header = unescapeContextText(lines[0]!.slice(UNIT_START.length).replace(/:$/u, ""));
    const envelope = readEnvelope(lines.slice(1));
    const threadId = threadFromLabel(header);
    const label = stripThreadSuffixes(header);
    return {
      id: `${section}:${sectionIndex}`,
      section,
      label,
      body: envelope === null ? unescapeEnvelopeBody(lines.slice(1).join("\n")) : envelope.body,
      author: envelope?.author ?? authorFromLabel(label),
      pointer: pointerFromLabel(label),
      threadId,
    };
  };
}

/** A line that only the summary format itself emits, never a message body. */
const isStructureLine = (line: string): boolean =>
  SUMMARY_OPEN.test(line) ||
  SECTION_OPEN.test(line) ||
  SECTION_CLOSE.test(line) ||
  OMITTED.test(line) ||
  line.startsWith(UNIT_START);

/**
 * Where the envelope really ends: the first close that a structural line follows. A forged close
 * inside message text is followed by more text, so it stays part of the body. When nothing looks
 * structural the first close wins, which is how a summary that ends abruptly still unwraps.
 */
function envelopeCloseIndex(lines: ReadonlyArray<string>, from: number, close: string): number {
  let first = -1;
  for (let index = from; index < lines.length; index += 1) {
    if (lines[index] !== close) continue;
    if (first === -1) first = index;
    const next = lines[index + 1];
    if (next === undefined || isStructureLine(next)) return index;
  }
  return first;
}

/** Splits the stored summary text without trusting anything beyond the format roomSummary.ts emits. */
export function parseRoomSummary(text: string): ParsedRoomSummary {
  const units: Record<SummarySection, SummaryUnit[]> = {
    goal: [],
    conclusions: [],
    questions: [],
    members: [],
    excerpt: [],
  };
  let covered: number | null = null;
  let lastMessageId: string | null = null;
  let omitted = 0;
  let section: SummarySection | null = null;
  let current: string[] | null = null;
  // While inside a data envelope every line is message text, even one shaped like a section
  // header or a "- " bullet: the server escapes envelope tags but not Markdown structure.
  let envelopeCloseAt: number | null = null;

  const flush = () => {
    if (current === null || section === null) return;
    units[section].push(parseUnit(section, units[section].length)(current));
    current = null;
    envelopeCloseAt = null;
  };

  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (envelopeCloseAt !== null) {
      if (current !== null) current.push(line);
      if (index === envelopeCloseAt) envelopeCloseAt = null;
      continue;
    }
    const header = SUMMARY_OPEN.exec(line);
    if (header !== null) {
      covered = Number(header[1]);
      lastMessageId = header[2] ?? null;
      continue;
    }
    const open = SECTION_OPEN.exec(line);
    if (open !== null) {
      flush();
      section = open[1] as SummarySection;
      continue;
    }
    if (SECTION_CLOSE.test(line)) {
      flush();
      section = null;
      continue;
    }
    const omittedMatch = OMITTED.exec(line);
    if (omittedMatch !== null) {
      omitted = Number(omittedMatch[1]);
      continue;
    }
    if (section === null) continue;
    if (line.startsWith(UNIT_START)) {
      flush();
      current = [line];
      continue;
    }
    if (current === null) continue;
    // Only a complete envelope counts as one: an unmatched forgery stays ordinary body text.
    const envelopeOpen = ENVELOPE_OPEN.exec(line);
    if (envelopeOpen !== null) {
      const closeAt = envelopeCloseIndex(lines, index + 1, `</room-data-${envelopeOpen[1]!}>`);
      if (closeAt !== -1) {
        current.push(line);
        envelopeCloseAt = closeAt;
        continue;
      }
    }
    current.push(line);
  }
  flush();
  return { covered, lastMessageId, units, omitted };
}

export type SummaryTarget =
  | {
      readonly kind: "timeline";
      readonly messageId: string;
      readonly threadId: string;
      readonly order: number;
    }
  | { readonly kind: "thread"; readonly messageId: string; readonly threadId: string };

/**
 * Jumps inside the room when the message is loaded; otherwise opens the source thread the pointer
 * carries (P65-a05/P64-b09) and only then falls back to a member whose name still matches.
 */
export function resolveSummaryTarget(input: {
  readonly pointer: string;
  readonly author: string | null;
  /** The source thread the pointer names; the server puts it in the summary label. */
  readonly threadId?: string | null;
  readonly members: ReadonlyArray<Pick<RoomMember, "memberId" | "name" | "threadId">>;
  readonly items: ReadonlyArray<RoomTimelineItem>;
}): SummaryTarget | null {
  for (const item of input.items) {
    if (item.type === "message" && item.messageId === input.pointer) {
      return {
        kind: "timeline",
        messageId: input.pointer,
        threadId: item.threadId,
        order: item.order,
      };
    }
  }
  const sourceThread = input.threadId ?? null;
  if (sourceThread !== null && sourceThread.length > 0) {
    return { kind: "thread", messageId: input.pointer, threadId: sourceThread };
  }
  if (input.author === null) return null;
  const member = input.members.find((candidate) => candidate.name === input.author);
  return member === undefined
    ? null
    : { kind: "thread", messageId: input.pointer, threadId: member.threadId };
}

/**
 * Drops summary units that name work the live room no longer has: a unit authored by a member who
 * left, or one whose work pointer is absent from the current ledger. The stored summary is rebuilt
 * lazily, so the panel filters it against the live view instead of showing stale unfinished work.
 */
export function filterSummaryUnits(input: {
  readonly parsed: ParsedRoomSummary;
  readonly members: ReadonlyArray<Pick<RoomMember, "memberId" | "name" | "threadId">>;
  readonly ledger: RoomWorkLedger;
}): ParsedRoomSummary {
  const memberNames = new Set(input.members.map((member) => member.name));
  const memberIds = new Set<string>(input.members.map((member) => member.memberId));
  const memberThreads = new Set<string>(input.members.map((member) => member.threadId));
  const ledgerItemsByWorkId = new Map<string, RoomWorkItem[]>();
  for (const item of input.ledger.items) {
    const existing = ledgerItemsByWorkId.get(item.workId);
    if (existing === undefined) ledgerItemsByWorkId.set(item.workId, [item]);
    else existing.push(item);
  }
  const keep = (section: SummarySection, unit: SummaryUnit): boolean => {
    if (section !== "questions" && section !== "members") return true;
    // P65-a05: live work only survives while the ledger names two current members; the pointer
    // thread can belong to the receiver, so it never stands in for the author being in the room.
    if (unit.pointer !== null) {
      const items = ledgerItemsByWorkId.get(unit.pointer);
      return (
        items !== undefined &&
        items.some(
          (item) => memberIds.has(item.memberId) && memberIds.has(item.counterpartMemberId),
        )
      );
    }
    if (section === "members") {
      const authorByThread = unit.threadId !== null && memberThreads.has(unit.threadId);
      if (unit.author !== null && !memberNames.has(unit.author) && !authorByThread) return false;
      // A handoff to a current member from someone who left names a member who cannot answer.
      const counterpart = WORK_COUNTERPART.exec(unit.label)?.[1]?.trim();
      if (
        counterpart !== undefined &&
        !memberNames.has(counterpart) &&
        !(unit.author === counterpart && authorByThread)
      ) {
        return false;
      }
      return true;
    }
    if (unit.author !== null && !memberNames.has(unit.author)) return false;
    const target = QUESTION_TARGET.exec(unit.label)?.[1]?.trim();
    return target === undefined || memberNames.has(target);
  };
  const units = { ...input.parsed.units };
  for (const section of Object.keys(units) as SummarySection[]) {
    units[section] = units[section].filter((unit) => keep(section, unit));
  }
  return { ...input.parsed, units };
}

/** What a conclusion unit says, folded into a one-line capsule. */
export interface HandoffSummaryBody {
  readonly done: string;
  readonly nextStep: string | null;
}

/**
 * The conclusion unit body is `<done>\nNext step: <nextStep>`; the panel folds it back into a
 * one-line capsule and keeps the whole body behind the disclosure.
 */
export function handoffSummaryBody(body: string): HandoffSummaryBody | null {
  const at = body.lastIndexOf("\nNext step: ");
  if (at <= 0) return body.trim().length === 0 ? null : { done: body.trim(), nextStep: null };
  const done = body.slice(0, at).trim();
  const nextStep = body.slice(at + "\nNext step: ".length).trim();
  if (done.length === 0) return null;
  return { done, nextStep: nextStep.length === 0 ? null : nextStep };
}

/** The jump a summary unit can perform, or null when the source is no longer reachable. */
export function summaryUnitTarget(
  unit: Pick<SummaryUnit, "author" | "pointer"> & { readonly threadId?: string | null },
  input: {
    readonly members: ReadonlyArray<Pick<RoomMember, "memberId" | "name" | "threadId">>;
    readonly items: ReadonlyArray<RoomTimelineItem>;
  },
): SummaryTarget | null {
  if (unit.pointer === null) return null;
  return resolveSummaryTarget({
    pointer: unit.pointer,
    author: unit.author,
    threadId: unit.threadId ?? null,
    members: input.members,
    items: input.items,
  });
}

export interface WorkLedgerGroup {
  readonly memberId: string;
  readonly name: string;
  readonly owe: ReadonlyArray<RoomWorkItem>;
  readonly waiting: ReadonlyArray<RoomWorkItem>;
  readonly handoffs: ReadonlyArray<RoomWorkItem>;
}

/** One group per current member with unfinished work; order follows the room's member list. */
export function groupWorkLedger(
  ledger: RoomWorkLedger,
  members: ReadonlyArray<Pick<RoomMember, "memberId" | "name">>,
): ReadonlyArray<WorkLedgerGroup> {
  const groups = new Map<
    string,
    { owe: RoomWorkItem[]; waiting: RoomWorkItem[]; handoffs: RoomWorkItem[] }
  >();
  for (const member of members) {
    groups.set(member.memberId, { owe: [], waiting: [], handoffs: [] });
  }
  for (const item of ledger.items) {
    const group = groups.get(item.memberId);
    if (group === undefined) continue;
    if (item.kind === "owe_answer") group.owe.push(item);
    else if (item.kind === "await_answer") group.waiting.push(item);
    else group.handoffs.push(item);
  }
  const result: WorkLedgerGroup[] = [];
  for (const member of members) {
    const group = groups.get(member.memberId);
    if (group === undefined) continue;
    if (group.owe.length + group.waiting.length + group.handoffs.length === 0) continue;
    result.push({
      memberId: member.memberId,
      name: member.name,
      owe: group.owe,
      waiting: group.waiting,
      handoffs: group.handoffs,
    });
  }
  return result;
}

export type NoteAddRejection = "empty" | "duplicate" | "too_long";

/** Mirrors the server's normalization so the editor can explain a no-op before sending it. */
export function noteAddRejection(
  notes: ReadonlyArray<{ readonly text: string }>,
  text: string,
): NoteAddRejection | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return "empty";
  if (trimmed.length > BOT_NOTE_MAX_CHARS) return "too_long";
  return notes.some((note) => note.text.trim() === trimmed) ? "duplicate" : null;
}
const OMITTED_POINTERS_LINE = /^- omitted message pointers: (.+)$/u;
const OPTIONAL_FETCH_SUFFIX = /;\s*fetch with .*$/iu;

function splitPointerEntries(raw: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  for (let index = 0; index < raw.length; index += 1) {
    if (depth === 0) {
      const suffix = threadSuffixAt(raw, index);
      if (suffix !== null) {
        index = suffix.end - 1;
        continue;
      }
    }
    const char = raw[index];
    if (char === "(") depth += 1;
    else if (char === ")" && depth > 0) depth -= 1;
    else if (char === "," && depth === 0) {
      parts.push(raw.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(raw.slice(start));
  return parts;
}

/** Message pointers omitted from the summary excerpt, in deterministic server order. */
export function parseOmittedSummaryPointers(text: string): ReadonlyArray<string> {
  const pointers: string[] = [];
  const seen = new Set<string>();
  for (const line of text.split("\n")) {
    const match = OMITTED_POINTERS_LINE.exec(line);
    if (match === null) continue;
    const raw = match[1]!.replace(OPTIONAL_FETCH_SUFFIX, "");
    for (const part of splitPointerEntries(raw)) {
      const pointer = stripThreadSuffixes(unescapeContextText(part));
      if (pointer.length > 0 && !seen.has(pointer)) {
        seen.add(pointer);
        pointers.push(pointer);
      }
    }
  }
  return pointers;
}

export type RoomContextBlockState = "unknown" | "complete" | "trimmed";

export interface RoomContextBlockMetrics {
  readonly contextBlockBytes: number | null;
  readonly droppedItems: number | null;
  readonly state: RoomContextBlockState;
  readonly hasDroppedItems: boolean;
}

const normalizeRoomContextCount = (value: number | undefined): number | null => {
  if (value === undefined || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
};

/** Normalizes the optional room context block stats reported by the overview endpoint. */
export function roomContextBlockMetrics(input: {
  readonly contextBlockBytes?: number | undefined;
  readonly droppedItems?: number | undefined;
}): RoomContextBlockMetrics {
  const contextBlockBytes = normalizeRoomContextCount(input.contextBlockBytes);
  const droppedItems = normalizeRoomContextCount(input.droppedItems);
  return {
    contextBlockBytes,
    droppedItems,
    state: droppedItems === null ? "unknown" : droppedItems > 0 ? "trimmed" : "complete",
    hasDroppedItems: droppedItems !== null && droppedItems > 0,
  };
}
