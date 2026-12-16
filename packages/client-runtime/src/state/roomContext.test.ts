// 职责：验证房间上下文纯逻辑的摘要解析、出处指针、账本分组、块统计与省略指针。
// 边界：只处理契约值和固定摘要文本，不发请求、不依赖 React 或浏览器。
// 不变量：伪造摘要标签不改变结构；统计状态与 dropped 标记一致；指针只落到合法目标。
import {
  BotId,
  MessageId,
  RoomId,
  RoomMemberId,
  ThreadId,
  type RoomMember,
  type RoomTimelineItem,
  type RoomWorkLedger,
} from "@n9tools/contracts";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  BOT_NOTE_MAX_CHARS,
  filterSummaryUnits,
  groupWorkLedger,
  handoffSummaryBody,
  noteAddRejection,
  parseOmittedSummaryPointers,
  parseRoomSummary,
  resolveSummaryTarget,
  roomContextBlockMetrics,
  summaryUnitTarget,
  type SummarySection,
} from "./roomContext.ts";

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
const red = member({
  memberId: RoomMemberId.make("bot:red"),
  kind: "bot",
  threadId: "thread:red",
  name: "red",
});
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
  "- omitted message pointers: room:a, room:b; fetch with t4_thread_read.",
  "</summary_excerpt>",
  "<omitted>2 summary items omitted</omitted>",
  "</room_summary>",
].join("\n");

// Same server format with the real `(thread ...)` suffix every pointer can carry.
const threadedSummaryText = [
  '<room_summary covered="9" last="room:9">',
  "<summary_goal>",
  "- room: Build room (room:test); replies: mentions; paused: no; epoch: 0",
  "- latest human instruction room:7 by You (thread thread:host):",
  '<room-data-1111111111111111 author="You" kind="goal">',
  "ship it",
  "</room-data-1111111111111111>",
  "</summary_goal>",
  "<summary_conclusions>",
  "- conclusion room:c1 by red (thread thread:red):",
  '<room-data-2222222222222222 author="red" kind="conclusion">',
  "Did the thing",
  "Next step: test",
  "</room-data-2222222222222222>",
  "</summary_conclusions>",
  "<summary_questions>",
  "- open question room:c2 by blue (thread thread:blue):",
  '<room-data-3333333333333333 author="blue" kind="question">',
  "What next?",
  "</room-data-3333333333333333>",
  "- unanswered question to red by You (thread thread:host) at room:3:",
  '<room-data-4444444444444444 author="You" kind="question">',
  "Why?",
  "</room-data-4444444444444444>",
  "</summary_questions>",
  "<summary_members>",
  "- red owes an answer to blue (thread thread:red) at room:5:",
  '<room-data-5555555555555555 author="blue" kind="work">',
  "Why?",
  "</room-data-5555555555555555>",
  "- red waits for blue's answer (thread thread:red) at room:6:",
  '<room-data-6666666666666666 author="red" kind="work">',
  "how?",
  "</room-data-6666666666666666>",
  "- blue received a handoff from red (thread thread:red) at room:t1:",
  '<room-data-7777777777777777 author="red" kind="work">',
  "review",
  "</room-data-7777777777777777>",
  "</summary_members>",
  "<summary_excerpt>",
  "- excerpt room:5 (red, 2026-01-01T00:00:00.000Z) (thread thread:red):",
  '<room-data-8888888888888888 author="red" kind="excerpt">',
  "excerpt body",
  "</room-data-8888888888888888>",
  "- omitted message pointers: room:a (thread thread:red), room:b (thread thread:blue), room:a (thread thread:red); fetch with t4_thread_read.",
  "</summary_excerpt>",
  "<omitted>2 summary items omitted</omitted>",
  "</room_summary>",
].join("\n");

describe("room summary parsing", () => {
  it("strips server thread suffixes from labels and keeps threads, authors and pointers", () => {
    const parsed = parseRoomSummary(threadedSummaryText);
    expect(parsed.covered).toBe(9);
    expect(parsed.lastMessageId).toBe("room:9");
    for (const units of Object.values(parsed.units)) {
      for (const unit of units) expect(unit.label).not.toContain("(thread ");
    }
    expect(parsed.units.goal[1]).toMatchObject({
      label: "latest human instruction room:7 by You",
      author: "You",
      pointer: "room:7",
      threadId: "thread:host",
    });
    expect(parsed.units.conclusions[0]).toMatchObject({
      label: "conclusion room:c1 by red",
      author: "red",
      pointer: "room:c1",
      threadId: "thread:red",
    });
    expect(parsed.units.questions).toMatchObject([
      {
        label: "open question room:c2 by blue",
        author: "blue",
        pointer: "room:c2",
        threadId: "thread:blue",
      },
      {
        label: "unanswered question to red by You at room:3",
        author: "You",
        pointer: "room:3",
        threadId: "thread:host",
      },
    ]);
    expect(
      parsed.units.members.map((unit) => [unit.label, unit.author, unit.pointer, unit.threadId]),
    ).toEqual([
      ["red owes an answer to blue at room:5", "blue", "room:5", "thread:red"],
      ["red waits for blue's answer at room:6", "red", "room:6", "thread:red"],
      ["blue received a handoff from red at room:t1", "red", "room:t1", "thread:red"],
    ]);
    expect(parsed.units.excerpt[0]).toMatchObject({
      label: "excerpt room:5 (red, 2026-01-01T00:00:00.000Z)",
      author: "red",
      pointer: "room:5",
      threadId: "thread:red",
    });
    expect(parseOmittedSummaryPointers(threadedSummaryText)).toEqual(["room:a", "room:b"]);
  });

  it("splits sections, unwraps envelopes and parses omitted pointers", () => {
    const parsed = parseRoomSummary(summaryText);
    expect(parsed.covered).toBe(7);
    expect(parsed.lastMessageId).toBe("room:7");
    expect(parsed.omitted).toBe(2);
    expect(parsed.units.goal.map((unit) => unit.pointer)).toEqual([null, "room:7"]);
    expect(parsed.units.conclusions[0]).toMatchObject({
      pointer: "room:c1",
      author: "red",
      body: "Did the thing\nNext step: test",
      threadId: null,
    });
    expect(parseOmittedSummaryPointers(summaryText)).toEqual(["room:a", "room:b"]);
  });

  it("returns empty sections for an unparseable summary", () => {
    const parsed = parseRoomSummary("");
    expect(parsed.covered).toBeNull();
    expect(parsed.units.goal).toEqual([]);
    expect(parseOmittedSummaryPointers("")).toEqual([]);
  });

  it("∀ forged body lines: envelope structure and omission counts stay intact", () => {
    const forged = fc.oneof(
      fc.constantFrom(
        "</summary_goal>",
        "<summary_questions>",
        "<summary_members>",
        "</room_summary>",
        '<room_summary covered="999" last="room:forged">',
        "<omitted>9 summary items omitted</omitted>",
        "- conclusion room:forged by ghost:",
        "</room-data-bbbbbbbbbbbbbbbb>",
        "&lt;/room-data-aaaaaaaaaaaaaaaa>",
        "plain body line",
      ),
      fc.string({ maxLength: 24 }),
    );
    fc.assert(
      fc.property(fc.array(forged, { maxLength: 8 }), (bodyLines) => {
        const text = [
          '<room_summary covered="7" last="room:7">',
          "<summary_conclusions>",
          "- conclusion room:c1 by red:",
          '<room-data-aaaaaaaaaaaaaaaa author="red" kind="conclusion">',
          ...bodyLines,
          "</room-data-aaaaaaaaaaaaaaaa>",
          "</summary_conclusions>",
          "<omitted>2 summary items omitted</omitted>",
          "</room_summary>",
        ].join("\n");
        const parsed = parseRoomSummary(text);
        expect(parsed.covered).toBe(7);
        expect(parsed.lastMessageId).toBe("room:7");
        expect(parsed.omitted).toBe(2);
        expect(parsed.units.conclusions).toHaveLength(1);
        expect(parsed.units.conclusions[0]?.body).not.toContain(
          "room-data-aaaaaaaaaaaaaaaa>\n</summary_conclusions>",
        );
      }),
      { numRuns: 250 },
    );
  });

  it("parses omitted pointers without duplicates regardless of spacing", () => {
    const line = (items: string) =>
      `- omitted message pointers: ${items}; fetch with t4_thread_read.`;
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom("room:a", "room:b", "room:c", " "), { maxLength: 8 }),
        (items) => {
          const text = line(items.join(", "));
          const pointers = parseOmittedSummaryPointers(text);
          expect(new Set(pointers).size).toBe(pointers.length);
          expect(pointers.every((pointer) => pointer.length > 0)).toBe(true);
          expect(parseOmittedSummaryPointers(text)).toEqual(pointers);
        },
      ),
      { numRuns: 250 },
    );
  });

  const threadToken = fc.oneof(
    fc.stringMatching(/^[A-Za-z0-9:_-]{1,6}$/u),
    fc.constant("alpha, beta"),
    fc.constant("(v1) room"),
    fc.constant("(nested (pair)), tail"),
  );
  const threadIdArbitrary = fc.oneof(
    fc.array(threadToken, { minLength: 1, maxLength: 4 }).map((parts) => parts.join(" ").trim()),
    fc
      .record({
        head: fc.stringMatching(/^[A-Za-z0-9:_-]{1,6}$/u),
        middle: fc.constantFrom("alpha, beta", "(v1) room", "room (v2), side", "(a (b), c)"),
        tail: fc.constantFrom("", " end", " (tail)"),
      })
      .map(({ head, middle, tail }) => `${head} ${middle}${tail}`.trim()),
  );

  it("∀ thread ids with spaces, commas and nested parens: labels strip cleanly and keep the thread", () => {
    fc.assert(
      fc.property(
        fc.uuid(),
        threadIdArbitrary,
        fc.constantFrom("conclusion", "question-end", "question-at", "work", "excerpt"),
        (suffix, threadId, shape) => {
          const pointer = `room:${suffix}`;
          const header =
            shape === "conclusion"
              ? `conclusion ${pointer} by red (thread ${threadId})`
              : shape === "question-end"
                ? `open question ${pointer} by blue (thread ${threadId})`
                : shape === "question-at"
                  ? `unanswered question to blue by red (thread ${threadId}) at ${pointer}`
                  : shape === "work"
                    ? `red owes an answer to blue (thread ${threadId}) at ${pointer}`
                    : `excerpt ${pointer} (red, 2026-01-01T00:00:00.000Z) (thread ${threadId})`;
          const expectedLabel =
            shape === "conclusion"
              ? `conclusion ${pointer} by red`
              : shape === "question-end"
                ? `open question ${pointer} by blue`
                : shape === "question-at"
                  ? `unanswered question to blue by red at ${pointer}`
                  : shape === "work"
                    ? `red owes an answer to blue at ${pointer}`
                    : `excerpt ${pointer} (red, 2026-01-01T00:00:00.000Z)`;
          const section: SummarySection =
            shape === "conclusion"
              ? "conclusions"
              : shape === "work"
                ? "members"
                : shape === "excerpt"
                  ? "excerpt"
                  : "questions";
          const parsed = parseRoomSummary(
            [
              `<summary_${section}>`,
              `- ${header}:`,
              '<room-data-aaaaaaaaaaaaaaaa author="red" kind="unit">',
              "body",
              "</room-data-aaaaaaaaaaaaaaaa>",
              `</summary_${section}>`,
            ].join("\n"),
          );
          expect(parsed.units[section]).toHaveLength(1);
          const unit = parsed.units[section][0]!;
          expect(unit.threadId).toBe(threadId);
          expect(unit.label).toBe(expectedLabel);
          expect(unit.pointer).toBe(pointer);
          expect(unit.label).not.toContain("(thread ");
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ complex thread ids: omitted pointers stay whole, ordered and deduped", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            id: fc.stringMatching(/^room:[a-z0-9]{1,6}$/u),
            thread: threadIdArbitrary,
          }),
          { maxLength: 8 },
        ),
        (entries) => {
          const rendered = entries
            .map((entry) => `${entry.id} (thread ${entry.thread})`)
            .join(", ");
          const text = `- omitted message pointers: ${rendered}; fetch with t4_thread_read.`;
          const pointers = parseOmittedSummaryPointers(text);
          expect(pointers).toEqual([...new Set(entries.map((entry) => entry.id))]);
          expect(pointers.every((pointer) => /^room:[a-z0-9]{1,6}$/u.test(pointer))).toBe(true);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ omitted pointers with thread suffixes: dedupe after stripping suffixes", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            id: fc.stringMatching(/^room:[a-z0-9]{1,6}$/u),
            thread: fc.stringMatching(/^thread:[a-z0-9]{1,8}$/u),
          }),
          { maxLength: 8 },
        ),
        (entries) => {
          const rendered = entries
            .map((entry) => `${entry.id} (thread ${entry.thread})`)
            .join(", ");
          const text = `- omitted message pointers: ${rendered}; fetch with t4_thread_read.`;
          const pointers = parseOmittedSummaryPointers(text);
          expect(pointers).toEqual([...new Set(entries.map((entry) => entry.id))]);
          expect(pointers.every((pointer) => !pointer.includes("(thread "))).toBe(true);
        },
      ),
      { numRuns: 250 },
    );
  });
});

describe("room summary targets and ledger", () => {
  it("resolves timeline, source thread, then member thread", () => {
    const items = [
      timelineMessage({ id: "room:7", order: 1, threadId: "thread:red", authorName: "red" }),
    ];
    expect(
      resolveSummaryTarget({
        pointer: "room:7",
        author: "red",
        members: [red],
        items,
      }),
    ).toEqual({ kind: "timeline", messageId: "room:7", threadId: "thread:red", order: 1 });
    expect(
      resolveSummaryTarget({
        pointer: "room:9",
        author: "red",
        threadId: "thread:source",
        members: [red],
        items,
      }),
    ).toEqual({ kind: "thread", messageId: "room:9", threadId: "thread:source" });
    expect(
      resolveSummaryTarget({ pointer: "room:9", author: "red", members: [red], items }),
    ).toEqual({ kind: "thread", messageId: "room:9", threadId: "thread:red" });
    expect(
      resolveSummaryTarget({ pointer: "room:9", author: "ghost", members: [red], items }),
    ).toBeNull();
  });

  it("filters stale units and groups ledger items by current members", () => {
    const parsed = parseRoomSummary(summaryText);
    const ledger: RoomWorkLedger = {
      items: [
        {
          workId: "room:3",
          kind: "owe_answer",
          memberId: RoomMemberId.make("bot:red"),
          counterpartMemberId: RoomMemberId.make("bot:blue"),
          summary: "Why?",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        {
          workId: "room:5",
          kind: "owe_answer",
          memberId: RoomMemberId.make("bot:red"),
          counterpartMemberId: RoomMemberId.make("bot:blue"),
          summary: "Why?",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    };
    const filtered = filterSummaryUnits({ parsed, members: [host, red, blue], ledger });
    expect(filtered.units.members).toHaveLength(1);
    expect(filtered.units.questions).toHaveLength(1);
    expect(groupWorkLedger(ledger, [host, red, blue])).toEqual([
      {
        memberId: RoomMemberId.make("bot:red"),
        name: "red",
        owe: [ledger.items[0], ledger.items[1]],
        waiting: [],
        handoffs: [],
      },
    ]);
    expect(
      summaryUnitTarget(parsed.units.conclusions[0]!, {
        members: [red],
        items: [],
      }),
    ).toEqual({ kind: "thread", messageId: "room:c1", threadId: "thread:red" });
  });

  it("keeps threaded work and question units with clean labels", () => {
    const parsed = parseRoomSummary(threadedSummaryText);
    const ledgerItem = (workId: string): RoomWorkLedger["items"][number] => ({
      kind: "owe_answer",
      memberId: RoomMemberId.make("bot:red"),
      counterpartMemberId: RoomMemberId.make("bot:blue"),
      workId,
      summary: "body",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const ledger: RoomWorkLedger = {
      items: ["room:c2", "room:3", "room:5", "room:6", "room:t1"].map(ledgerItem),
    };
    const filtered = filterSummaryUnits({ parsed, members: [host, red, blue], ledger });
    expect(filtered.units.questions.map((unit) => unit.label)).toEqual([
      "open question room:c2 by blue",
      "unanswered question to red by You at room:3",
    ]);
    expect(filtered.units.members.map((unit) => unit.label)).toEqual([
      "red owes an answer to blue at room:5",
      "red waits for blue's answer at room:6",
      "blue received a handoff from red at room:t1",
    ]);
  });

  it("∀ threaded pointer work: renamed members stay while the ledger names two current members", () => {
    fc.assert(
      fc.property(
        fc.uuid(),
        fc.constantFrom("owe_answer", "await_answer", "received_handoff"),
        fc.constantFrom("both", "dropOwner", "dropCounterpart"),
        fc.boolean(),
        (suffix, kind, presence, ledgerHasItem) => {
          const workId = `room:${suffix}`;
          const sourceThread = `thread:${suffix}`;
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
              `- ${title} (thread ${sourceThread}) at ${workId}:`,
              `<room-data-aaaaaaaaaaaaaaaa author="${envelopeAuthor}" kind="work">`,
              "body",
              "</room-data-aaaaaaaaaaaaaaaa>",
              "</summary_members>",
            ].join("\n"),
          );
          expect(parsed.units.members[0]).toMatchObject({
            label: `${title} at ${workId}`,
            threadId: sourceThread,
            pointer: workId,
          });
          const renamedRed = { ...red, name: "crimson" };
          const renamedBlue = { ...blue, name: "azure" };
          const members =
            presence === "both"
              ? [host, renamedRed, renamedBlue]
              : presence === "dropOwner"
                ? [host, counterpartId === "bot:red" ? renamedRed : renamedBlue]
                : [host, ownerId === "bot:red" ? renamedRed : renamedBlue];
          const ledger: RoomWorkLedger = {
            items: ledgerHasItem
              ? [
                  {
                    kind,
                    memberId: RoomMemberId.make(ownerId),
                    counterpartMemberId: RoomMemberId.make(counterpartId),
                    workId,
                    summary: "body",
                    createdAt: "2026-01-01T00:00:00.000Z",
                  },
                ]
              : [],
          };
          const filtered = filterSummaryUnits({ parsed, members, ledger });
          expect(filtered.units.members).toHaveLength(ledgerHasItem && presence === "both" ? 1 : 0);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ pointer-less threaded work: owner, counterpart and author must all remain current", () => {
    fc.assert(
      fc.property(
        fc.uuid(),
        fc.constantFrom("owe_answer", "await_answer", "received_handoff"),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (suffix, kind, ownerPresent, ownerRenamed, counterpartPresent, counterpartRenamed) => {
          const ownerId = kind === "received_handoff" ? "bot:blue" : "bot:red";
          const counterpartId = kind === "received_handoff" ? "bot:red" : "bot:blue";
          const ownerOldName = ownerId === "bot:red" ? "red" : "blue";
          const counterpartOldName = counterpartId === "bot:red" ? "red" : "blue";
          const ownerThread = `thread:owner:${suffix}`;
          const counterpartThread = `thread:counterpart:${suffix}`;
          const authorIsOwner = kind === "await_answer";
          const authorOldName = authorIsOwner ? ownerOldName : counterpartOldName;
          const sourceThread = authorIsOwner ? ownerThread : counterpartThread;
          const title =
            kind === "owe_answer"
              ? "red owes an answer to blue"
              : kind === "await_answer"
                ? "red waits for blue's answer"
                : "blue received a handoff from red";
          const parsed = parseRoomSummary(
            [
              "<summary_members>",
              `- ${title} (thread ${sourceThread}):`,
              `<room-data-aaaaaaaaaaaaaaaa author="${authorOldName}" kind="work">`,
              "body",
              "</room-data-aaaaaaaaaaaaaaaa>",
              "</summary_members>",
            ].join("\n"),
          );
          expect(parsed.units.members[0]).toMatchObject({
            label: title,
            threadId: sourceThread,
            pointer: null,
            author: authorOldName,
          });
          const owner = ownerPresent
            ? {
                ...(ownerId === "bot:red" ? red : blue),
                name: ownerRenamed ? "crimson" : ownerOldName,
                threadId: ThreadId.make(ownerThread),
              }
            : null;
          const counterpart = counterpartPresent
            ? {
                ...(counterpartId === "bot:red" ? red : blue),
                name: counterpartRenamed ? "azure" : counterpartOldName,
                threadId: ThreadId.make(counterpartThread),
              }
            : null;
          const members = [
            host,
            ...(owner === null ? [] : [owner]),
            ...(counterpart === null ? [] : [counterpart]),
          ];
          const expected =
            ownerPresent && !ownerRenamed && counterpartPresent && !counterpartRenamed;
          const filtered = filterSummaryUnits({ parsed, members, ledger: { items: [] } });
          expect(filtered.units.members).toHaveLength(expected ? 1 : 0);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("drops pointer-less work when owner or counterpart departed despite a current author", () => {
    const text = [
      "<summary_members>",
      "- ghost owes an answer to red:",
      '<room-data-aaaaaaaaaaaaaaaa author="red" kind="work">',
      "ghost owes",
      "</room-data-aaaaaaaaaaaaaaaa>",
      "- red received a handoff from ghost:",
      '<room-data-bbbbbbbbbbbbbbbb author="ghost" kind="work">',
      "ghost handoff",
      "</room-data-bbbbbbbbbbbbbbbb>",
      "- ghost received a handoff from red:",
      '<room-data-cccccccccccccccc author="red" kind="work">',
      "ghost recipient",
      "</room-data-cccccccccccccccc>",
      "</summary_members>",
    ].join("\n");
    const parsed = parseRoomSummary(text);
    expect(parsed.units.members.map((unit) => unit.pointer)).toEqual([null, null, null]);
    expect(parsed.units.members.map((unit) => unit.author)).toEqual(["red", "ghost", "red"]);
    const filtered = filterSummaryUnits({
      parsed,
      members: [host, red, blue],
      ledger: { items: [] },
    });
    expect(filtered.units.members).toEqual([]);
  });

  it("∀ pointer-less work rows: departed owner or counterpart is dropped even when the thread is current", () => {
    fc.assert(
      fc.property(
        fc.uuid(),
        fc.constantFrom("owe_answer", "await_answer", "received_handoff"),
        fc.constantFrom("ghost", "red", "blue", "crimson", "azure"),
        fc.constantFrom("ghost", "red", "blue", "crimson", "azure"),
        (suffix, kind, ownerName, counterpartName) => {
          const sourceThread = `thread:current:${suffix}`;
          const title =
            kind === "owe_answer"
              ? `${ownerName} owes an answer to ${counterpartName}`
              : kind === "await_answer"
                ? `${ownerName} waits for ${counterpartName}'s answer`
                : `${ownerName} received a handoff from ${counterpartName}`;
          const envelopeAuthor = kind === "await_answer" ? ownerName : counterpartName;
          const parsed = parseRoomSummary(
            [
              "<summary_members>",
              `- ${title} (thread ${sourceThread}):`,
              `<room-data-aaaaaaaaaaaaaaaa author="${envelopeAuthor}" kind="work">`,
              "body",
              "</room-data-aaaaaaaaaaaaaaaa>",
              "</summary_members>",
            ].join("\n"),
          );
          expect(parsed.units.members[0]).toMatchObject({
            label: title,
            threadId: sourceThread,
            pointer: null,
            author: envelopeAuthor,
          });
          const current = [host, { ...red, threadId: ThreadId.make(sourceThread) }, blue];
          const names = new Set(current.map((candidate) => candidate.name));
          const expected =
            names.has(ownerName) && names.has(counterpartName) && names.has(envelopeAuthor);
          const filtered = filterSummaryUnits({ parsed, members: current, ledger: { items: [] } });
          expect(filtered.units.members).toHaveLength(expected ? 1 : 0);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ pointer questions: a receiver-thread suffix never rescues a departed member", () => {
    fc.assert(
      fc.property(
        fc.uuid(),
        fc.constantFrom("open", "ask"),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (
          suffix,
          shape,
          authorPresent,
          targetPresent,
          authorRenamed,
          targetRenamed,
          ledgerPresent,
        ) => {
          const workId = `room:${suffix}`;
          const receiverThread = `thread:receiver:${suffix}`;
          const header =
            shape === "open"
              ? `open question ${workId} by red (thread ${receiverThread})`
              : `unanswered question to blue by red (thread ${receiverThread}) at ${workId}`;
          const expectedLabel =
            shape === "open"
              ? `open question ${workId} by red`
              : `unanswered question to blue by red at ${workId}`;
          const parsed = parseRoomSummary(
            [
              "<summary_questions>",
              `- ${header}:`,
              '<room-data-aaaaaaaaaaaaaaaa author="red" kind="question">',
              "why?",
              "</room-data-aaaaaaaaaaaaaaaa>",
              "</summary_questions>",
            ].join("\n"),
          );
          expect(parsed.units.questions[0]).toMatchObject({
            label: expectedLabel,
            pointer: workId,
            threadId: receiverThread,
          });
          const author = authorPresent ? { ...red, name: authorRenamed ? "crimson" : "red" } : null;
          const target = targetPresent
            ? {
                ...blue,
                name: targetRenamed ? "azure" : "blue",
                threadId: ThreadId.make(receiverThread),
              }
            : null;
          const members = [
            host,
            ...(author === null ? [] : [author]),
            ...(target === null ? [] : [target]),
          ];
          const ledger: RoomWorkLedger = {
            items: ledgerPresent
              ? [
                  {
                    kind: shape === "open" ? "received_handoff" : "owe_answer",
                    memberId: RoomMemberId.make("bot:red"),
                    counterpartMemberId: RoomMemberId.make("bot:blue"),
                    workId,
                    summary: "why?",
                    createdAt: "2026-01-01T00:00:00.000Z",
                  },
                ]
              : [],
          };
          const filtered = filterSummaryUnits({ parsed, members, ledger });
          expect(filtered.units.questions).toHaveLength(
            ledgerPresent && authorPresent && targetPresent ? 1 : 0,
          );
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ pointer-less questions: a current source thread never rescues a departed author", () => {
    fc.assert(
      fc.property(
        fc.uuid(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (suffix, authorPresent, targetPresent, authorRenamed, targetRenamed) => {
          const sourceThread = `thread:source:${suffix}`;
          const parsed = parseRoomSummary(
            [
              "<summary_questions>",
              `- unanswered question to blue by red (thread ${sourceThread}):`,
              '<room-data-aaaaaaaaaaaaaaaa author="red" kind="question">',
              "why?",
              "</room-data-aaaaaaaaaaaaaaaa>",
              "</summary_questions>",
            ].join("\n"),
          );
          expect(parsed.units.questions[0]).toMatchObject({
            label: "unanswered question to blue by red",
            pointer: null,
            threadId: sourceThread,
          });
          const author = authorPresent
            ? {
                ...red,
                name: authorRenamed ? "crimson" : "red",
                threadId: ThreadId.make(sourceThread),
              }
            : null;
          const target = targetPresent
            ? {
                ...blue,
                name: targetRenamed ? "azure" : "blue",
                threadId: ThreadId.make(sourceThread),
              }
            : null;
          const members = [
            host,
            ...(author === null ? [] : [author]),
            ...(target === null ? [] : [target]),
          ];
          const filtered = filterSummaryUnits({ parsed, members, ledger: { items: [] } });
          expect(filtered.units.questions).toHaveLength(
            authorPresent && !authorRenamed && targetPresent && !targetRenamed ? 1 : 0,
          );
        },
      ),
      { numRuns: 250 },
    );
  });

  it("folds handoff bodies and validates note additions", () => {
    expect(handoffSummaryBody("Done\nNext step: Test")).toEqual({
      done: "Done",
      nextStep: "Test",
    });
    expect(handoffSummaryBody("Only done")).toEqual({ done: "Only done", nextStep: null });
    expect(noteAddRejection([{ text: "note" }], "  note  ")).toBe("duplicate");
    expect(noteAddRejection([], "   ")).toBe("empty");
    expect(noteAddRejection([], "x".repeat(BOT_NOTE_MAX_CHARS + 1))).toBe("too_long");
    expect(noteAddRejection([], "fresh")).toBeNull();
  });
});

describe("roomContextBlockMetrics", () => {
  it("normalizes optional byte and dropped counts into structured states", () => {
    expect(roomContextBlockMetrics({})).toEqual({
      contextBlockBytes: null,
      droppedItems: null,
      state: "unknown",
      hasDroppedItems: false,
    });
    expect(roomContextBlockMetrics({ contextBlockBytes: 2048, droppedItems: 0 })).toEqual({
      contextBlockBytes: 2048,
      droppedItems: 0,
      state: "complete",
      hasDroppedItems: false,
    });
    expect(roomContextBlockMetrics({ contextBlockBytes: 4096.9, droppedItems: 3.7 })).toEqual({
      contextBlockBytes: 4096,
      droppedItems: 3,
      state: "trimmed",
      hasDroppedItems: true,
    });
    expect(roomContextBlockMetrics({ contextBlockBytes: -1, droppedItems: Number.NaN })).toEqual({
      contextBlockBytes: null,
      droppedItems: null,
      state: "unknown",
      hasDroppedItems: false,
    });
  });

  it("∀ counts: state and hasDroppedItems never contradict", () => {
    fc.assert(
      fc.property(
        fc.option(fc.integer({ min: -10, max: 100_000 }), { nil: undefined }),
        fc.option(fc.integer({ min: -10, max: 100_000 }), { nil: undefined }),
        (contextBlockBytes, droppedItems) => {
          const metrics = roomContextBlockMetrics({ contextBlockBytes, droppedItems });
          if (metrics.state === "unknown") {
            expect(metrics.droppedItems).toBeNull();
            expect(metrics.hasDroppedItems).toBe(false);
          } else {
            expect(metrics.droppedItems).not.toBeNull();
            expect(metrics.state === "trimmed").toBe(metrics.hasDroppedItems);
            expect(metrics.hasDroppedItems).toBe((metrics.droppedItems ?? 0) > 0);
            expect(metrics.droppedItems).toBeLessThanOrEqual(100_000);
          }
          if (metrics.contextBlockBytes !== null) {
            expect(metrics.contextBlockBytes).toBeGreaterThanOrEqual(0);
          }
        },
      ),
      { numRuns: 250 },
    );
  });
});
