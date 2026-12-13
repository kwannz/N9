// 职责：Nitro 移动端上下文只读视图的纯逻辑：解析 P64 的确定性摘要四节，并按成员分组工作账本。
// 边界：只处理契约值和字符串；不发请求、不读时钟、不依赖 React。
// 不变量：四节顺序固定；没有未完成事项或被移除的成员不出现；解析只消费服务端预算内的文本。
import type { RoomMember, RoomWorkItem, RoomWorkLedger } from "@t4tools/contracts";

export type SummarySection = "goal" | "conclusions" | "questions" | "members" | "excerpt";

export interface SummaryUnit {
  readonly id: string;
  readonly section: SummarySection;
  readonly label: string;
  readonly body: string;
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
const ENVELOPE = /^<room-data-[a-f0-9]{16,64}\b[^>]*>\n([\s\S]*)\n<\/room-data-[a-f0-9]{16,64}>$/u;
const ENVELOPE_OPEN_LINE = /^<room-data-([a-f0-9]{16,64})\b[^>]*>$/u;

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
  let envelopeClose: string | null = null;

  const flush = () => {
    if (current === null || section === null) return;
    const header = current[0]!.slice(2).replace(/:$/u, "");
    const rawBody = current.slice(1).join("\n");
    const envelope = ENVELOPE.exec(rawBody);
    units[section].push({
      id: `${section}:${units[section].length}`,
      section,
      label: header,
      body: envelope === null ? rawBody : envelope[1]!,
    });
    current = null;
  };

  for (const line of text.split("\n")) {
    // 数据信封内的每一行都是消息正文：即使形如章节标签或 "- " 条目也不能改变结构。
    if (envelopeClose !== null) {
      if (current !== null) current.push(line);
      if (line === envelopeClose) envelopeClose = null;
      continue;
    }
    const envelopeOpen = ENVELOPE_OPEN_LINE.exec(line);
    if (envelopeOpen !== null) {
      if (current !== null) current.push(line);
      envelopeClose = `</room-data-${envelopeOpen[1]}>`;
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
    if (line.startsWith("- ")) {
      flush();
      current = [line];
      continue;
    }
    if (current !== null) current.push(line);
  }
  flush();
  return { covered, lastMessageId, units, omitted };
}

export interface WorkLedgerGroup {
  readonly memberId: string;
  readonly name: string;
  readonly items: ReadonlyArray<RoomWorkItem>;
}

/** One group per current member with unfinished work; order follows the room's member list. */
export function groupWorkLedger(
  ledger: RoomWorkLedger,
  members: ReadonlyArray<Pick<RoomMember, "memberId" | "name">>,
): ReadonlyArray<WorkLedgerGroup> {
  const known = new Set(members.map((member) => member.memberId));
  const byMember = new Map<string, RoomWorkItem[]>();
  for (const item of ledger.items) {
    if (!known.has(item.memberId)) continue;
    const list = byMember.get(item.memberId);
    if (list === undefined) byMember.set(item.memberId, [item]);
    else list.push(item);
  }
  return members.flatMap((member) => {
    const items = byMember.get(member.memberId);
    return items === undefined ? [] : [{ memberId: member.memberId, name: member.name, items }];
  });
}
