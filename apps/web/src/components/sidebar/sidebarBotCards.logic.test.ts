// 职责：侧栏 Bot 卡片纯逻辑的属性测试与见证用例。
// 边界：只测 sidebarBotCards.logic.ts，不渲染组件。
// 不变量：签名往返无损且与线程顺序无关；排序 attention > working > idle 且同级保持输入顺序；归档房间不计数。
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_SIDEBAR_SECTIONS } from "./sidebarSections.logic";
import {
  arrangeSidebarBots,
  botDescription,
  liveThreadSignature,
  parseLiveThreadSignature,
  sidebarBotCards,
} from "./sidebarBotCards.logic";

type Thread = Parameters<typeof liveThreadSignature>[0] extends infer S
  ? S extends { threads: ReadonlyArray<infer T> }
    ? T
    : never
  : never;

const thread = (id: string, status: string, attention = false): Thread =>
  ({
    id,
    status,
    activeRunId: null,
    pendingRuntimeRequest: attention ? {} : null,
    hasActionableProposedPlan: false,
  }) as unknown as Thread;

const member = (botId: string, threadId: string) =>
  ({ kind: "bot", botId, threadId, threads: [] }) as never;
const room = (id: string, members: ReadonlyArray<never>, archivedAt: string | null = null) =>
  ({ room: { id, archivedAt }, members }) as never;
const bot = (id: string) => ({ id, name: id, persona: "" }) as never;

describe("liveThreadSignature", () => {
  it("round-trips and ignores thread order (property)", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(
          fc.record({
            id: fc.stringMatching(/^[a-z0-9-]{1,8}$/),
            status: fc.constantFrom("idle", "running", "queued", "completed", "waiting"),
            attention: fc.boolean(),
          }),
          { selector: (entry) => entry.id },
        ),
        (entries) => {
          const threads = entries.map((entry) => thread(entry.id, entry.status, entry.attention));
          const watched = new Set(entries.map((entry) => entry.id));
          const forward = liveThreadSignature({ threads }, watched);
          const reversed = liveThreadSignature({ threads: [...threads].reverse() }, watched);
          expect(reversed).toBe(forward);
          const parsed = parseLiveThreadSignature(forward);
          for (const entry of entries) {
            const expected = entry.attention
              ? "attention"
              : ["running", "queued", "waiting"].includes(entry.status)
                ? "working"
                : undefined;
            expect(parsed.get(entry.id)).toBe(expected);
          }
        },
      ),
    );
  });

  it("is empty for unwatched threads and marks a running one (witness)", () => {
    const threads = [thread("t1", "running"), thread("t2", "running")];
    expect(liveThreadSignature({ threads }, new Set(["t1"]))).toBe("t1=working");
    expect(liveThreadSignature({ threads }, new Set())).toBe("");
  });
});

describe("sidebarBotCards", () => {
  it("orders attention, working, idle and keeps input order within a status (property)", () => {
    const rank = { attention: 0, working: 1, idle: 2 } as const;
    fc.assert(
      fc.property(
        fc.array(
          fc.constantFrom<"attention" | "working" | "idle">("attention", "working", "idle"),
          {
            maxLength: 12,
          },
        ),
        (statuses) => {
          const bots = statuses.map((_, index) => bot(`b${index}`));
          const rooms = [
            room(
              "r",
              statuses.map((_, index) => member(`b${index}`, `t${index}`)),
            ),
          ];
          const live = new Map(
            statuses.flatMap((status, index) =>
              status === "idle" ? [] : [[`t${index}`, status] as const],
            ),
          );
          const cards = sidebarBotCards({ bots, rooms, live });
          expect(cards.map((card) => card.status)).toEqual(
            [...statuses].sort((left, right) => rank[left] - rank[right]),
          );
          for (let index = 1; index < cards.length; index += 1) {
            const previous = cards[index - 1]!;
            const current = cards[index]!;
            if (previous.status === current.status) {
              expect(Number(previous.botId.slice(1))).toBeLessThan(Number(current.botId.slice(1)));
            }
          }
        },
      ),
    );
  });

  it("counts live threads, opens the working room and skips archived rooms (witness)", () => {
    const cards = sidebarBotCards({
      bots: [bot("a"), bot("b")],
      rooms: [
        room("old", [member("a", "t-old")], "2026-01-01T00:00:00.000Z"),
        room("quiet", [member("a", "t-quiet")]),
        room("busy", [member("a", "t-busy")]),
      ],
      live: new Map([
        ["t-busy", "working"],
        ["t-old", "working"],
      ]),
    });
    expect(cards[0]).toMatchObject({
      botId: "a",
      status: "working",
      activeCount: 1,
      roomId: "busy",
    });
    expect(cards[1]).toMatchObject({ botId: "b", status: "idle", activeCount: 0, roomId: null });
  });
});

describe("arrangeSidebarBots", () => {
  const cards = sidebarBotCards({
    bots: ["a", "b", "c", "d", "e"].map(bot),
    rooms: [room("r", [member("b", "t")])],
    live: new Map(),
  });
  const group = { id: "g", name: "G", members: ["b", "gone"], collapsed: false };
  const arrange = (sections: Partial<typeof DEFAULT_SIDEBAR_SECTIONS>, bots = cards) =>
    arrangeSidebarBots({
      cards: bots,
      sections: { ...DEFAULT_SIDEBAR_SECTIONS, ...sections },
      openRoomId: "r",
    });
  const ids = (list: ReturnType<typeof arrange>) => [
    ...list.groups.flatMap(({ shown }) => shown.map((card) => card.botId)),
    ...list.rest.map((card) => card.botId),
  ];

  it("names the first drawn row and loses no bot (property)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: cards.length }),
        fc.boolean(),
        fc.boolean(),
        fc.subarray(["a", "b", "c", "d", "e", "gone"]),
        (count, botShowAll, collapsed, members) => {
          const list = arrange(
            {
              botShowAll,
              collapsed: collapsed ? ["bots"] : [],
              botGroups: members.length > 0 ? [{ ...group, members }] : [],
            },
            cards.slice(0, count),
          );
          const drawn = list.groups.length > 0 ? "group" : list.rest.length > 0 ? "bot" : "empty";
          expect(list.first).toBe(collapsed ? "header" : drawn);
          if (!collapsed)
            expect([...ids(list), ...list.hidden.map((card) => card.botId)].toSorted()).toEqual(
              cards
                .slice(0, count)
                .map((card) => card.botId)
                .toSorted(),
            );
          if (botShowAll) expect(list.hidden).toEqual([]);
        },
      ),
    );
  });

  it("limits ungrouped bots, ignores gone members and keeps the open room's bot (witness)", () => {
    const grouped = arrange({ botGroups: [group] });
    expect([grouped.first, ids(grouped), grouped.hidden.map((card) => card.botId)]).toEqual([
      "group",
      ["b", "a", "c", "d"],
      ["e"],
    ]);
    expect(arrange({ botGroups: [{ ...group, members: ["gone"] }] }).first).toBe("bot");
    expect(
      ids(arrange({ botGroups: [{ ...group, members: ["a", "b"], collapsed: true }] })),
    ).toEqual(["b", "c", "d", "e"]);
    expect(ids(arrange({ collapsed: ["bots"] }))).toEqual(["b"]);
  });
});

describe("botDescription", () => {
  it("takes the first prose line of a SOUL.md and skips headings", () => {
    expect(botDescription("# leon\n\n你是负责运维的 **工程师**\n\n## Never")).toBe(
      "你是负责运维的 工程师",
    );
    expect(botDescription("# only a title\n")).toBe("");
    expect(botDescription("- does `reviews`")).toBe("does reviews");
    expect(botDescription("---\n# leo\n***\nships growth")).toBe("ships growth");
  });
});
