// 职责：房间上下文面板的纯逻辑：解析 P64 生成的确定性摘要（四节加节选）、把出处指针解析到时间线或成员线程、按成员分组未完成事项、校验 bot 记事去重。
// 边界：只处理契约值和字符串；不发请求、不读时钟、不依赖 React。摘要面板因此始终只解析服务端预算内的定长文本。
// 不变量：指针要么命中当前时间线、要么落到名字匹配的现存成员，否则返回 null；被移除成员的未完成事项不显示；相同正文至多一条记事。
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
const ENVELOPE =
  /^<room-data-[a-f0-9]{16,64}\b([^>]*)>\n([\s\S]*)\n<\/room-data-[a-f0-9]{16,64}>$/u;
const ENVELOPE_OPEN = /^<room-data-([a-f0-9]{16,64})\b[^>]*>$/u;
const ENVELOPE_AUTHOR = /\bauthor="([^"]*)"/u;
const UNIT_START = "- ";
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

function parseUnit(
  section: SummarySection,
  sectionIndex: number,
): (lines: string[]) => SummaryUnit {
  return (lines) => {
    const header = lines[0]!.slice(UNIT_START.length).replace(/:$/u, "");
    const rawBody = lines.slice(1).join("\n");
    const envelope = ENVELOPE.exec(rawBody);
    const envelopeAuthor = envelope === null ? null : ENVELOPE_AUTHOR.exec(envelope[1]!);
    return {
      id: `${section}:${sectionIndex}`,
      section,
      label: header,
      body: envelope === null ? rawBody : envelope[2]!,
      author:
        envelopeAuthor === null ? authorFromLabel(header) : unescapeAttribute(envelopeAuthor[1]!),
      pointer: pointerFromLabel(header),
    };
  };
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
  let envelopeClose: string | null = null;

  const flush = () => {
    if (current === null || section === null) return;
    units[section].push(parseUnit(section, units[section].length)(current));
    current = null;
  };

  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (envelopeClose !== null) {
      if (current !== null) current.push(line);
      if (line === envelopeClose) envelopeClose = null;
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
      const close = `</room-data-${envelopeOpen[1]}>`;
      if (lines.indexOf(close, index + 1) !== -1) {
        current.push(line);
        envelopeClose = close;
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

/** Jumps inside the room when the message is loaded; otherwise opens the author's member thread. */
export function resolveSummaryTarget(input: {
  readonly pointer: string;
  readonly author: string | null;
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
  readonly members: ReadonlyArray<Pick<RoomMember, "memberId" | "name">>;
  readonly ledger: RoomWorkLedger;
}): ParsedRoomSummary {
  const memberNames = new Set(input.members.map((member) => member.name));
  const liveWorkIds = new Set(input.ledger.items.map((item) => item.workId));
  const keep = (section: SummarySection, unit: SummaryUnit): boolean => {
    if (section !== "questions" && section !== "members") return true;
    if (unit.author !== null && !memberNames.has(unit.author)) return false;
    if (section === "members") {
      // A handoff to a current member from someone who left names a member who cannot answer.
      const counterpart = WORK_COUNTERPART.exec(unit.label)?.[1]?.trim();
      if (counterpart !== undefined && !memberNames.has(counterpart)) return false;
    } else {
      const target = QUESTION_TARGET.exec(unit.label)?.[1]?.trim();
      if (target !== undefined && !memberNames.has(target)) return false;
    }
    if (unit.pointer !== null && !liveWorkIds.has(unit.pointer)) return false;
    return true;
  };
  const units = { ...input.parsed.units };
  for (const section of Object.keys(units) as SummarySection[]) {
    units[section] = units[section].filter((unit) => keep(section, unit));
  }
  return { ...input.parsed, units };
}

/** The jump a summary unit can perform, or null when the source is no longer reachable. */
export function summaryUnitTarget(
  unit: Pick<SummaryUnit, "author" | "pointer">,
  input: {
    readonly members: ReadonlyArray<Pick<RoomMember, "memberId" | "name" | "threadId">>;
    readonly items: ReadonlyArray<RoomTimelineItem>;
  },
): SummaryTarget | null {
  if (unit.pointer === null) return null;
  return resolveSummaryTarget({
    pointer: unit.pointer,
    author: unit.author,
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
