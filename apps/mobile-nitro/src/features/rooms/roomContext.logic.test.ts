/**
 * 职责：守护 Nitro 端上下文面板纯逻辑：摘要四节与出处指针、按成员/台账过滤、出处跳转目标与工作分组。
 * 边界：只处理契约值与 P64 生成的摘要文本；不发请求、不依赖 React 或渲染层。
 * 核心不变量：指针只解析到当前时间线条目或名字匹配的现存成员，否则 null；被移除成员的条目不出现在任何分组。
 */
import {
  BotId,
  MessageId,
  RoomId,
  ProjectId,
  RoomMemberId,
  ThreadId,
  type RoomMember,
  type RoomTimelineItem,
  type RoomWorkLedger,
} from "@n9tools/contracts";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  filterSummaryUnits,
  openableMemberThreads,
  primaryMemberThreadId,
  roomMetadataWritable,
  roomThreadOpenableFor,
  roomWriteState,
  summaryTargetOpenable,
  timelineAuthorOpenable,
  groupWorkLedger,
  parseRoomSummary,
  resolveSummaryTarget,
  summaryUnitTarget,
  type ParsedRoomSummary,
} from "./roomContext.logic.ts";

const roomId = RoomId.make("room:test");

const member = (input: {
  readonly memberId: string;
  readonly kind: "human" | "bot";
  readonly threadId: string;
  readonly name: string;
}): RoomMember => ({
  roomId,
  memberId: RoomMemberId.make(input.memberId),
  kind: input.kind,
  botId: input.kind === "bot" ? BotId.make(input.memberId) : null,
  threadId: ThreadId.make(input.threadId),
  name: input.name,
  threads: [],
  joinedAt: "2026-01-01T00:00:00.000Z",
});

const host = member({
  memberId: "human:host",
  kind: "human",
  threadId: "thread:host",
  name: "You",
});
const red = member({ memberId: "bot:red", kind: "bot", threadId: "thread:red", name: "red" });
const blue = member({ memberId: "bot:blue", kind: "bot", threadId: "thread:blue", name: "blue" });

const timelineMessage = (input: {
  readonly id: string;
  readonly order: number;
  readonly threadId: string;
  readonly authorName: string;
}): RoomTimelineItem => ({
  type: "message",
  order: input.order,
  eventSequence: input.order,
  messageId: MessageId.make(input.id),
  threadId: ThreadId.make(input.threadId),
  role: "assistant",
  author: { kind: "bot", botId: BotId.make(`bot:${input.authorName}`), name: input.authorName },
  text: "source text",
  createdAt: "2026-01-01T00:00:00.000Z",
});

// Verbatim shape produced by apps/server/src/rooms/roomSummary.ts.
const summaryText = [
  '<room_summary covered="7" last="room:7">',
  "<summary_goal>",
  "- room: Build room (room:test); replies: mentions; paused: no; epoch: 0",
  "- latest human instruction room:7 by You:",
  '<room-data-1111111111111111 author="You" kind="goal">',
  "ship it",
  "</room-data-1111111111111111>",
  "</summary_goal>",
  "<summary_conclusions>",
  "- conclusion room:c1 by red:",
  '<room-data-2222222222222222 author="red" kind="conclusion">',
  "Did the thing",
  "Next step: test",
  "</room-data-2222222222222222>",
  "</summary_conclusions>",
  "<summary_questions>",
  "- open question room:c2 by blue:",
  '<room-data-3333333333333333 author="blue" kind="question">',
  "What next?",
  "</room-data-3333333333333333>",
  "- unanswered question to red by You at room:3:",
  '<room-data-4444444444444444 author="You" kind="question">',
  "Why?",
  "</room-data-4444444444444444>",
  "</summary_questions>",
  "<summary_members>",
  "- red owes an answer to blue at room:5:",
  '<room-data-5555555555555555 author="red" kind="work">',
  "Why?",
  "</room-data-5555555555555555>",
  "</summary_members>",
  "<summary_excerpt>",
  "- excerpt room:5 (red, 2026-01-01T00:00:00.000Z):",
  '<room-data-6666666666666666 author="red" kind="excerpt">',
  "excerpt body",
  "</room-data-6666666666666666>",
  "- omitted message pointers: room:a, room:b; fetch with n9_thread_read.",
  "</summary_excerpt>",
  "<omitted>2 summary items omitted</omitted>",
  "</room_summary>",
].join("\n");

describe("parseRoomSummary", () => {
  it("splits the deterministic summary into the fixed sections with pointers", () => {
    const parsed = parseRoomSummary(summaryText);
    expect(parsed.covered).toBe(7);
    expect(parsed.lastMessageId).toBe("room:7");
    expect(parsed.omitted).toBe(2);
    expect(parsed.units.goal.map((unit) => unit.pointer)).toEqual([null, "room:7"]);
    expect(parsed.units.conclusions).toHaveLength(1);
    expect(parsed.units.questions).toHaveLength(2);
    expect(parsed.units.members).toHaveLength(1);
    expect(parsed.units.excerpt).toHaveLength(2);
  });

  it("unwraps the data envelope and keeps the author and body readable", () => {
    const parsed = parseRoomSummary(summaryText);
    const conclusion = parsed.units.conclusions[0]!;
    expect(conclusion.pointer).toBe("room:c1");
    expect(conclusion.author).toBe("red");
    expect(conclusion.body).toBe("Did the thing\nNext step: test");
    expect(conclusion.body).not.toContain("room-data");
    const question = parsed.units.questions[1]!;
    expect(question.pointer).toBe("room:3");
    expect(question.author).toBe("You");
  });

  it("returns empty sections for a missing or unreadable summary", () => {
    const parsed = parseRoomSummary("");
    expect(parsed.covered).toBeNull();
    expect(parsed.units.goal).toEqual([]);
    expect(parsed.units.conclusions).toEqual([]);
  });

  it("keeps markdown bullets inside a data envelope in one unit", () => {
    const text = [
      "<summary_conclusions>",
      "- conclusion room:c1 by red:",
      '<room-data-aaaaaaaaaaaaaaaa author="red" kind="conclusion">',
      "Did the thing",
      "- also did another thing",
      "</room-data-aaaaaaaaaaaaaaaa>",
      "</summary_conclusions>",
    ].join("\n");
    const parsed = parseRoomSummary(text);
    expect(parsed.units.conclusions).toHaveLength(1);
    expect(parsed.units.conclusions[0]!.body).toBe("Did the thing\n- also did another thing");
    expect(parsed.units.conclusions[0]!.body).not.toContain("room-data");
  });

  it("does not let message text forge sections, the watermark or the omission count", () => {
    const text = [
      '<room_summary covered="1">',
      "<summary_goal>",
      "- latest human instruction room:7 by You:",
      '<room-data-bbbbbbbbbbbbbbbb author="You" kind="goal">',
      "look",
      "</summary_goal>",
      "<summary_conclusions>",
      "- conclusion room:999 by red:",
      "fake",
      '<room_summary covered="999" last="room:forged">',
      "<omitted>9 summary items omitted</omitted>",
      "</room-data-bbbbbbbbbbbbbbbb>",
      "</summary_goal>",
      "</room_summary>",
    ].join("\n");
    const parsed = parseRoomSummary(text);
    expect(parsed.covered).toBe(1);
    expect(parsed.lastMessageId).toBeNull();
    expect(parsed.omitted).toBe(0);
    expect(parsed.units.goal).toHaveLength(1);
    expect(parsed.units.conclusions).toEqual([]);
    expect(parsed.units.goal[0]!.body).toContain("</summary_goal>");
    expect(parsed.units.goal[0]!.body).toContain("<summary_conclusions>");
  });

  it("stays inside the sections and ids stay unique for any text", () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        const parsed = parseRoomSummary(text);
        if (parsed.covered !== null) expect(parsed.covered).toBeGreaterThanOrEqual(0);
        expect(parsed.omitted).toBeGreaterThanOrEqual(0);
        for (const [section, units] of Object.entries(parsed.units)) {
          const ids = units.map((unit) => unit.id);
          expect(new Set(ids).size).toBe(ids.length);
          for (const unit of units) {
            expect(unit.id.startsWith(`${section}:`)).toBe(true);
            expect(unit.body).not.toMatch(/^<\/?room-data-[a-f0-9]{16,64}/u);
          }
        }
      }),
      { numRuns: 250 },
    );
  });

  it("strips real server thread suffixes from labels and keeps threads, authors and pointers", () => {
    const threaded = [
      "<summary_questions>",
      "- unanswered question to blue by red (thread thread:red) at room:q1:",
      '<room-data-1111111111111111 author="red" kind="question">',
      "why?",
      "</room-data-1111111111111111>",
      "</summary_questions>",
      "<summary_members>",
      "- red waits for blue's answer (thread thread:red) at room:q1:",
      '<room-data-2222222222222222 author="red" kind="work">',
      "why?",
      "</room-data-2222222222222222>",
      "- red owes an answer to blue (thread thread:red) at room:q2:",
      '<room-data-3333333333333333 author="blue" kind="work">',
      "how?",
      "</room-data-3333333333333333>",
      "- blue received a handoff from red (thread thread:red) at room:t1:",
      '<room-data-4444444444444444 author="red" kind="work">',
      "review",
      "</room-data-4444444444444444>",
      "</summary_members>",
    ].join("\n");
    const parsed = parseRoomSummary(threaded);
    expect(parsed.units.questions[0]).toMatchObject({
      label: "unanswered question to blue by red at room:q1",
      threadId: "thread:red",
      pointer: "room:q1",
      author: "red",
    });
    expect(parsed.units.members.map((unit) => unit.label)).toEqual([
      "red waits for blue's answer at room:q1",
      "red owes an answer to blue at room:q2",
      "blue received a handoff from red at room:t1",
    ]);
    expect(parsed.units.members.map((unit) => unit.threadId)).toEqual([
      "thread:red",
      "thread:red",
      "thread:red",
    ]);
    expect(parsed.units.members.map((unit) => unit.pointer)).toEqual([
      "room:q1",
      "room:q2",
      "room:t1",
    ]);
  });
});

describe("filterSummaryUnits", () => {
  const liveLedger: RoomWorkLedger = {
    items: [
      {
        kind: "await_answer",
        memberId: RoomMemberId.make("bot:red"),
        counterpartMemberId: RoomMemberId.make("bot:blue"),
        workId: "room:q2",
        summary: "how?",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        kind: "received_handoff",
        memberId: RoomMemberId.make("bot:blue"),
        counterpartMemberId: RoomMemberId.make("bot:red"),
        workId: "room:t1",
        summary: "Review the diff.",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  };

  const text = [
    "<summary_questions>",
    "- open question room:q1 by red:",
    '<room-data-1111111111111111 author="red" kind="question">',
    "why?",
    "</room-data-1111111111111111>",
    "- unanswered question to blue by red at room:q2:",
    '<room-data-2222222222222222 author="red" kind="question">',
    "how?",
    "</room-data-2222222222222222>",
    "- unanswered question to ghost by red:",
    '<room-data-6666666666666666 author="red" kind="question">',
    "to whom?",
    "</room-data-6666666666666666>",
    "</summary_questions>",
    "<summary_members>",
    "- blue received a handoff from red at room:t1:",
    '<room-data-3333333333333333 author="blue" kind="work">',
    "review",
    "</room-data-3333333333333333>",
    "- blue received a handoff from red at room:t2:",
    '<room-data-4444444444444444 author="blue" kind="work">',
    "old",
    "</room-data-4444444444444444>",
    "- ghost received a handoff from red at room:t3:",
    '<room-data-5555555555555555 author="ghost" kind="work">',
    "gone",
    "</room-data-5555555555555555>",
    "- blue received a handoff from ghost:",
    '<room-data-7777777777777777 author="blue" kind="work">',
    "phantom",
    "</room-data-7777777777777777>",
    "</summary_members>",
  ].join("\n");

  it("drops units from removed members and work the live ledger no longer has", () => {
    const filtered = filterSummaryUnits({
      parsed: parseRoomSummary(text),
      members: [host, red, blue],
      ledger: liveLedger,
    });
    expect(filtered.units.questions.map((unit) => unit.pointer)).toEqual(["room:q2"]);
    expect(filtered.units.members.map((unit) => unit.pointer)).toEqual(["room:t1"]);
  });

  it("drops a question whose author or target left the room", () => {
    const filtered = filterSummaryUnits({
      parsed: parseRoomSummary(text),
      members: [host, blue],
      ledger: liveLedger,
    });
    expect(filtered.units.questions).toEqual([]);
    // red was also the counterpart of blue's only handoff, so that unit names work it can no
    // longer resolve and must go too.
    expect(filtered.units.members).toEqual([]);
  });

  it("leaves conclusions and excerpts untouched because they are history", () => {
    const parsed = parseRoomSummary(summaryText);
    const filtered = filterSummaryUnits({ parsed, members: [host], ledger: { items: [] } });
    expect(filtered.units.conclusions).toEqual(parsed.units.conclusions);
    expect(filtered.units.excerpt).toEqual(parsed.units.excerpt);
  });

  it("only ever keeps work units that name a current member and live ledger id", () => {
    fc.assert(
      fc.property(
        fc.array(fc.stringMatching(/^[a-z]{1,5}$/u), { maxLength: 4 }),
        fc.array(fc.stringMatching(/^[a-z]{1,5}$/u), { maxLength: 4 }),
        fc.array(fc.stringMatching(/^room:[a-z0-9]{1,5}$/u), { maxLength: 3 }),
        fc.array(fc.stringMatching(/^room:[a-z0-9]{1,5}$/u), { maxLength: 3 }),
        (authorNames, targetNames, pointers, liveIds) => {
          const lines = ["<summary_questions>"];
          for (const name of authorNames) {
            for (const target of targetNames) {
              const pointer = pointers[0] ?? "room:none";
              lines.push(
                `- unanswered question to ${target || "nobody"} by ${name || "nobody"} at ${pointer}:`,
                '<room-data-aaaaaaaaaaaaaaaa author="' + (name || "nobody") + '" kind="question">',
                "q",
                "</room-data-aaaaaaaaaaaaaaaa>",
              );
            }
          }
          lines.push("</summary_questions>");
          const parsed: ParsedRoomSummary = parseRoomSummary(lines.join("\n"));
          const members = [host, red].map((candidate) => ({
            memberId: candidate.memberId,
            name: candidate.name,
            threadId: candidate.threadId,
          }));
          const ledger: RoomWorkLedger = {
            items: liveIds.map((workId) => ({
              kind: "owe_answer" as const,
              memberId: RoomMemberId.make("bot:red"),
              counterpartMemberId: RoomMemberId.make("bot:blue"),
              workId,
              summary: "x",
              createdAt: "2026-01-01T00:00:00.000Z",
            })),
          };
          const filtered = filterSummaryUnits({ parsed, members, ledger });
          for (const unit of filtered.units.questions) {
            expect(["You", "red"]).toContain(unit.author);
            expect(liveIds).toContain(unit.pointer);
          }
        },
      ),
      { numRuns: 250 },
    );
  });

  it("keeps a threaded question whose renamed author thread remains in the room", () => {
    const text = [
      "<summary_questions>",
      "- unanswered question to blue by red (thread thread:red-rotated) at room:q1:",
      '<room-data-1111111111111111 author="red" kind="question">',
      "why?",
      "</room-data-1111111111111111>",
      "</summary_questions>",
    ].join("\n");
    const renamed = { ...red, name: "crimson", threadId: ThreadId.make("thread:red-rotated") };
    const ledger: RoomWorkLedger = {
      items: [
        {
          kind: "owe_answer",
          memberId: RoomMemberId.make("bot:blue"),
          counterpartMemberId: RoomMemberId.make("bot:red"),
          workId: "room:q1",
          summary: "why?",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    };
    const parsed = parseRoomSummary(text);
    expect(parsed.units.questions[0]).toMatchObject({
      label: "unanswered question to blue by red at room:q1",
      threadId: "thread:red-rotated",
      pointer: "room:q1",
    });
    const filtered = filterSummaryUnits({ parsed, members: [host, renamed, blue], ledger });
    expect(filtered.units.questions).toHaveLength(1);
    expect(filtered.units.questions[0]!.label).toBe(
      "unanswered question to blue by red at room:q1",
    );
  });

  it("∀ threaded work units: parse strips suffixes and filtering keeps only live members", () => {
    fc.assert(
      fc.property(
        fc.uuid(),
        fc.constantFrom("owe_answer", "await_answer", "received_handoff"),
        fc.boolean(),
        (suffix, kind, counterpartPresent) => {
          const workId = `room:${suffix}`;
          const threadId = `thread:${suffix}`;
          const ownerId = kind === "received_handoff" ? "bot:blue" : "bot:red";
          const counterpartId = kind === "received_handoff" ? "bot:red" : "bot:blue";
          const title =
            kind === "owe_answer"
              ? "red owes an answer to blue"
              : kind === "await_answer"
                ? "red waits for blue's answer"
                : "blue received a handoff from red";
          const envelopeAuthor =
            kind === "owe_answer" ? "blue" : kind === "await_answer" ? "red" : "red";
          const parsed = parseRoomSummary(
            [
              "<summary_members>",
              `- ${title} (thread ${threadId}) at ${workId}:`,
              `<room-data-aaaaaaaaaaaaaaaa author="${envelopeAuthor}" kind="work">`,
              "body",
              "</room-data-aaaaaaaaaaaaaaaa>",
              "</summary_members>",
            ].join("\n"),
          );
          expect(parsed.units.members[0]).toMatchObject({
            label: `${title} at ${workId}`,
            threadId,
            pointer: workId,
          });
          const renamedRed = { ...red, name: "crimson" };
          const renamedBlue = { ...blue, name: "azure" };
          const members = [host, renamedRed, renamedBlue].filter(
            (candidate) => counterpartPresent || candidate.memberId !== counterpartId,
          );
          const ledger: RoomWorkLedger = {
            items: [
              {
                kind,
                memberId: RoomMemberId.make(ownerId),
                counterpartMemberId: RoomMemberId.make(counterpartId),
                workId,
                summary: "body",
                createdAt: "2026-01-01T00:00:00.000Z",
              },
            ],
          };
          const filtered = filterSummaryUnits({ parsed, members, ledger });
          expect(filtered.units.members).toHaveLength(counterpartPresent ? 1 : 0);
        },
      ),
      { numRuns: 250 },
    );
  });
});

describe("summaryUnitTarget", () => {
  it("returns no jump for a pointer outside the loaded window whose author left", () => {
    expect(
      summaryUnitTarget(
        { pointer: "room:old", author: "ghost" },
        { members: [host, red, blue], items: [] },
      ),
    ).toBeNull();
    expect(
      summaryUnitTarget({ pointer: null, author: "red" }, { members: [host], items: [] }),
    ).toBeNull();
  });

  it("returns a target for a loaded pointer or a current author", () => {
    const items = [
      timelineMessage({ id: "room:c1", order: 4, threadId: "thread:red", authorName: "red" }),
    ];
    expect(
      summaryUnitTarget(
        { pointer: "room:c1", author: "red" },
        { members: [host, red, blue], items },
      ),
    ).toMatchObject({ kind: "timeline", messageId: "room:c1", threadId: "thread:red" });
    expect(
      summaryUnitTarget(
        { pointer: "room:old", author: "blue" },
        { members: [host, red, blue], items },
      ),
    ).toMatchObject({ kind: "thread", threadId: "thread:blue" });
  });

  it("resolves any pointer already in the window to its own thread", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^room:[a-z0-9]{1,6}$/u), (id) => {
        const items = [
          timelineMessage({ id, order: 1, threadId: "thread:blue", authorName: "blue" }),
        ];
        expect(
          summaryUnitTarget({ pointer: id, author: "whoever" }, { members: [], items }),
        ).toEqual({
          kind: "timeline",
          messageId: id,
          threadId: "thread:blue",
          order: 1,
        });
      }),
      { numRuns: 250 },
    );
  });
});

describe("resolveSummaryTarget", () => {
  const items = [
    timelineMessage({ id: "room:c1", order: 4, threadId: "thread:red", authorName: "red" }),
  ];

  it("opens the author's member thread when the pointer is older than the loaded window", () => {
    expect(
      resolveSummaryTarget({
        pointer: "room:old",
        author: "blue",
        members: [host, red, blue],
        items,
      }),
    ).toEqual({ kind: "thread", messageId: "room:old", threadId: "thread:blue" });
  });

  it("refuses to guess for an author who is no longer a member", () => {
    expect(
      resolveSummaryTarget({
        pointer: "room:old",
        author: "ghost",
        members: [host, red, blue],
        items,
      }),
    ).toBeNull();
    expect(
      resolveSummaryTarget({
        pointer: "room:old",
        author: null,
        members: [host, red, blue],
        items,
      }),
    ).toBeNull();
  });
});

describe("groupWorkLedger", () => {
  const ledger: RoomWorkLedger = {
    items: [
      {
        kind: "owe_answer",
        memberId: RoomMemberId.make("bot:red"),
        counterpartMemberId: RoomMemberId.make("bot:blue"),
        workId: "room:ask1",
        summary: "Why?",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        kind: "received_handoff",
        memberId: RoomMemberId.make("bot:blue"),
        counterpartMemberId: RoomMemberId.make("bot:red"),
        workId: "room:tell1",
        summary: "Review the diff.",
        createdAt: "2026-01-01T00:01:00.000Z",
      },
      {
        kind: "owe_answer",
        memberId: RoomMemberId.make("bot:ghost"),
        counterpartMemberId: RoomMemberId.make("bot:red"),
        workId: "room:ask2",
        summary: "Stale item.",
        createdAt: "2026-01-01T00:02:00.000Z",
      },
    ],
  };

  it("groups unfinished items per current member in member order", () => {
    const groups = groupWorkLedger(ledger, [host, red, blue]);
    expect(groups.map((group) => group.memberId)).toEqual(["bot:red", "bot:blue"]);
    expect(groups[0]!.items.map((item) => item.workId)).toEqual(["room:ask1"]);
    expect(groups[1]!.items.map((item) => item.workId)).toEqual(["room:tell1"]);
  });

  it("never names a member who has left the room", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(
          fc
            .stringMatching(/^bot:[a-z]{1,5}$/u)
            .filter((id) => id !== "bot:red" && id !== "bot:blue"),
          { minLength: 1, maxLength: 5 },
        ),
        fc.constantFrom("owe_answer", "await_answer", "received_handoff"),
        (departedIds, kind) => {
          const departedItems: RoomWorkLedger["items"] = departedIds.flatMap((id, index) => {
            const memberId = RoomMemberId.make(id);
            const workId = `room:ghost${index}`;
            return [
              {
                kind,
                memberId,
                counterpartMemberId: RoomMemberId.make("bot:red"),
                workId,
                summary: "ghost to red",
                createdAt: "2026-01-01T00:00:00.000Z",
              },
              {
                kind,
                memberId: RoomMemberId.make("bot:blue"),
                counterpartMemberId: memberId,
                workId: `${workId}:counterpart`,
                summary: "blue to ghost",
                createdAt: "2026-01-01T00:00:01.000Z",
              },
              {
                kind,
                memberId,
                counterpartMemberId: memberId,
                workId: `${workId}:self`,
                summary: "ghost to ghost",
                createdAt: "2026-01-01T00:00:02.000Z",
              },
            ];
          });
          const liveLedger: RoomWorkLedger = { items: [...ledger.items, ...departedItems] };
          const currentMembers = [host, red, blue];
          const groups = groupWorkLedger(liveLedger, currentMembers);
          const currentIds = new Set<string>([
            host.memberId as string,
            red.memberId,
            blue.memberId,
          ]);
          const departedSet = new Set<string>(departedIds);
          for (const group of groups) {
            expect(currentIds.has(group.memberId)).toBe(true);
            for (const item of group.items) {
              expect(currentIds.has(item.memberId)).toBe(true);
              expect(departedSet.has(item.memberId)).toBe(false);
            }
          }
          const expected = currentMembers.flatMap((entry) => {
            const owned = liveLedger.items.filter((item) => item.memberId === entry.memberId);
            const items = [
              ...owned.filter((item) => item.kind === "owe_answer"),
              ...owned.filter((item) => item.kind === "await_answer"),
              ...owned.filter((item) => item.kind === "received_handoff"),
            ];
            return items.length === 0
              ? []
              : [{ memberId: entry.memberId, name: entry.name, items }];
          });
          expect(groups).toEqual(expected);
          expect(departedIds.every((id) => !groups.some((group) => group.memberId === id))).toBe(
            true,
          );
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ member order and ledger mix: groups stay ordered and merge all kinds into flat items", () => {
    const pool = [
      host,
      red,
      blue,
      member({ memberId: "bot:ghost", kind: "bot", threadId: "thread:ghost", name: "ghost" }),
    ];
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.constantFrom("human:host", "bot:red", "bot:blue"), { maxLength: 3 }),
        fc.array(
          fc.record({
            kind: fc.constantFrom("owe_answer", "await_answer", "received_handoff"),
            memberId: fc.constantFrom("human:host", "bot:red", "bot:blue", "bot:ghost"),
            counterpartMemberId: fc.constantFrom("human:host", "bot:red", "bot:blue", "bot:ghost"),
            workId: fc.stringMatching(/^room:[a-z0-9]{1,6}$/u),
            summary: fc.string({ maxLength: 20 }),
            createdAt: fc.constantFrom("2026-01-01T00:00:00.000Z", "2026-01-01T00:00:01.000Z"),
          }),
          { maxLength: 10 },
        ),
        (currentMemberIds, rawItems) => {
          const members = currentMemberIds.map((id) =>
            pool.find((candidate) => candidate.memberId === id)!,
          );
          const ledger: RoomWorkLedger = {
            items: rawItems.map((item) => ({
              ...item,
              memberId: RoomMemberId.make(item.memberId),
              counterpartMemberId: RoomMemberId.make(item.counterpartMemberId),
            })),
          };
          const groups = groupWorkLedger(ledger, members);
          const expected = members.flatMap((entry) => {
            const owned = ledger.items.filter((item) => item.memberId === entry.memberId);
            const items = [
              ...owned.filter((item) => item.kind === "owe_answer"),
              ...owned.filter((item) => item.kind === "await_answer"),
              ...owned.filter((item) => item.kind === "received_handoff"),
            ];
            return items.length === 0
              ? []
              : [{ memberId: entry.memberId, name: entry.name, items }];
          });
          expect(groups).toEqual(expected);
        },
      ),
      { numRuns: 250 },
    );
  });
});

describe("room thread guards", () => {
  const synthetic = "room-host:room:test";
  const real = "thread:host";
  const project = ProjectId.make("project:one");
  const zeroFolderRoom = { hostThreadId: synthetic, hasHostThread: false };
  const hostedRoom = { hostThreadId: real, hasHostThread: true };
  const staleHostRoom = { hostThreadId: real, hasHostThread: false };

  const messageItem = (threadId: string, openable?: boolean) => {
    const item = timelineMessage({
      id: "room:source",
      order: 1,
      threadId,
      authorName: "red",
    });
    if (item.type !== "message") throw new Error("expected message item");
    return { ...item, ...(openable === undefined ? {} : { openable }) };
  };

  it("hides synthetic and pending member threads from room chips", () => {
    const human = {
      ...host,
      threadId: ThreadId.make(synthetic),
      threads: [
        { projectId: project, threadId: ThreadId.make(synthetic) },
        { projectId: project, threadId: ThreadId.make("pending:one") },
      ],
    };
    expect(openableMemberThreads(human, zeroFolderRoom)).toEqual([]);
    expect(primaryMemberThreadId(human, zeroFolderRoom)).toBeNull();
  });

  it("falls back to the first openable folder thread for member chips", () => {
    const human = {
      ...host,
      threadId: ThreadId.make(synthetic),
      threads: [
        { projectId: project, threadId: ThreadId.make(synthetic) },
        { projectId: project, threadId: ThreadId.make("thread:red") },
      ],
    };
    expect(openableMemberThreads(human, hostedRoom).map((thread) => thread.threadId)).toEqual([
      "thread:red",
    ]);
    expect(primaryMemberThreadId(human, hostedRoom)).toBe("thread:red");
  });

  it("guards timeline author entries by openable and synthetic thread ids", () => {
    const opened = messageItem("thread:red");
    expect(timelineAuthorOpenable(opened, hostedRoom)).toBe(true);
    expect(timelineAuthorOpenable(messageItem(synthetic, false), hostedRoom)).toBe(false);
    expect(timelineAuthorOpenable(messageItem("pending:one"), hostedRoom)).toBe(false);
    expect(timelineAuthorOpenable(messageItem(synthetic, false), zeroFolderRoom)).toBe(false);
    expect(roomThreadOpenableFor("room-host:room:test", hostedRoom)).toBe(false);
  });

  it("guards summary sources to synthetic host threads in 0-folder rooms", () => {
    expect(summaryTargetOpenable(null, hostedRoom)).toBe(false);
    expect(
      summaryTargetOpenable(
        { kind: "thread", messageId: "room:old", threadId: synthetic },
        hostedRoom,
      ),
    ).toBe(false);
    expect(
      summaryTargetOpenable(
        { kind: "thread", messageId: "room:old", threadId: real },
        staleHostRoom,
      ),
    ).toBe(false);
    expect(
      summaryTargetOpenable(
        { kind: "thread", messageId: "room:old", threadId: "thread:red" },
        zeroFolderRoom,
      ),
    ).toBe(true);
  });

  it("disables composer and member writes for legacy and archived rooms", () => {
    const bound = { projectBinding: "project" as const, archivedAt: null } as never;
    const legacy = { projectBinding: "legacy" as const, archivedAt: null } as never;
    const archived = {
      projectBinding: "project" as const,
      archivedAt: "2026-01-01T00:00:00.000Z",
    } as never;
    expect(roomWriteState(bound, true)).toEqual({ legacy: false, canChange: true });
    expect(roomWriteState(bound, false)).toEqual({ legacy: false, canChange: false });
    expect(roomWriteState(legacy, true)).toEqual({ legacy: true, canChange: false });
    expect(roomWriteState(archived, true)).toEqual({ legacy: false, canChange: false });
    expect(roomMetadataWritable(legacy, true)).toBe(true);
    expect(roomMetadataWritable(archived, true)).toBe(false);
    expect(roomMetadataWritable(legacy, false)).toBe(false);
  });
});
