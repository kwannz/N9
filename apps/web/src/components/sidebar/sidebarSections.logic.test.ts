// 职责：以属性测试固化侧栏分区状态的不变量，并用非空 witness 防止空真。
// 边界：只测 sidebarSections.logic 的纯函数与 Schema，不触达 localStorage 与 React。
// 不变量：条目与打开的线程恰好列出一次；条目至多属于一个组；取消分组不留痕迹；
// 会话分组写入后与对话框一致；未知成员往返不丢失；任意损坏数据都能读出可用状态。
import * as fc from "fast-check";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  arrangeByGroup,
  chatGroupChanges,
  DEFAULT_SIDEBAR_SECTIONS,
  projectGroupMemberKeys,
  projectRowThreads,
  removeGroup,
  saveGroup,
  sidebarProjectRows,
  SidebarSections,
  sortBots,
  sortChats,
  toggleGroup,
  type LocalGroupSection,
  type SidebarLocalGroup,
} from "./sidebarSections.logic";

const codec = Schema.fromJsonString(SidebarSections);
const decode = Schema.decodeSync(codec);
const encode = Schema.encodeSync(codec);

const KEYS = ["a", "b", "c", "d", "e", "f"];
const keys = fc.subarray(KEYS);
const id = fc.constantFrom("g1", "g2", "g3");
const section = fc.constantFrom<LocalGroupSection>("bots", "projects");

// Raw groups break every rule on purpose: repeated ids, shared and repeated members, no members.
const rawGroup: fc.Arbitrary<SidebarLocalGroup> = fc.record({
  id,
  name: fc.string(),
  members: fc.array(fc.constantFrom(...KEYS, "gone"), { maxLength: 8 }),
  collapsed: fc.boolean(),
});
const rawGroups = fc.array(rawGroup, { maxLength: 5 });

type Action = (state: SidebarSections) => SidebarSections;
const action: fc.Arbitrary<Action> = fc.oneof(
  fc.tuple(section, id, keys, keys, fc.string()).map(
    ([at, target, chosen, offered, name]): Action =>
      (state) =>
        saveGroup(state, at, target, { name, keys: chosen, listed: [...chosen, ...offered] }),
  ),
  fc.tuple(section, id).map(
    ([at, target]): Action =>
      (state) =>
        removeGroup(state, at, target),
  ),
  fc.tuple(section, id).map(
    ([at, target]): Action =>
      (state) =>
        toggleGroup(state, at, target),
  ),
);
const start = fc
  .record({ botGroups: rawGroups, projectGroups: rawGroups })
  .map((raw) => decode(JSON.stringify(raw)));

const memberKeys = (groups: readonly SidebarLocalGroup[]) => groups.flatMap((g) => g.members);
const self = (key: string) => [key];
const closed = () => false;

describe("arrangeByGroup", () => {
  it("lists every item exactly once and keeps the sort inside each part", () => {
    fc.assert(
      fc.property(fc.shuffledSubarray(KEYS), rawGroups, (items, groups) => {
        const arranged = arrangeByGroup(items, groups, self, closed);
        const parts = [...arranged.groups.map((g) => g.items), arranged.rest];
        expect(parts.flat().toSorted()).toEqual(items.toSorted());
        for (const part of parts) expect(part).toEqual(items.filter((key) => part.includes(key)));
      }),
    );
  });

  it("draws the open item of a collapsed group only", () => {
    const groups: SidebarLocalGroup[] = [
      { id: "g1", name: "One", members: ["gone", "a", "c"], collapsed: true },
      { id: "g2", name: "Two", members: ["b"], collapsed: false },
    ];
    const arranged = arrangeByGroup(["d", "c", "b", "a"], groups, self, (key) => key === "a");
    expect(arranged.groups.map((g) => [g.items, g.shown])).toEqual([
      [["c", "a"], ["a"]],
      [["b"], ["b"]],
    ]);
    expect(arranged.rest).toEqual(["d"]);
  });
});

describe("sidebarProjectRows", () => {
  const folder = (projectKey: string, collapsed: boolean, open: string) => {
    const allThreads = [`${projectKey}1`, `${projectKey}2`];
    return {
      group: { projectKey, memberProjects: [{ physicalProjectKey: projectKey }] },
      allThreads,
      threads: collapsed ? allThreads.filter((thread) => thread === open) : allThreads,
    };
  };

  it("lists the open thread once and hides the rest of what is collapsed", () => {
    fc.assert(
      fc.property(
        fc.shuffledSubarray(KEYS, { minLength: 1 }),
        keys,
        rawGroups,
        fc.boolean(),
        fc.nat(),
        (projects, closedFolders, projectGroups, collapsed, pick) => {
          const open = `${projects[pick % projects.length]!}1`;
          const folders = projects.map((key) => folder(key, closedFolders.includes(key), open));
          const sections: SidebarSections = {
            ...DEFAULT_SIDEBAR_SECTIONS,
            projectGroups,
            collapsed: collapsed ? ["projects"] : [],
          };
          const rows = sidebarProjectRows(folders, sections, (thread) => thread === open);
          const listed = projectRowThreads(rows);
          expect(new Set(listed).size).toBe(listed.length);
          expect(listed).toContain(open);
          if (collapsed) {
            expect(listed).toEqual([open]);
            return;
          }
          // Every thread is on screen, counted by a collapsed group, or in a collapsed folder.
          const hidden = rows.flatMap((row) =>
            row.kind === "group"
              ? row.hiddenThreads
              : row.kind === "folder"
                ? row.folder.allThreads.filter((thread) => !row.folder.threads.includes(thread))
                : [],
          );
          expect([...listed, ...hidden].toSorted()).toEqual(
            folders.flatMap((entry) => entry.allThreads).toSorted(),
          );
        },
      ),
    );
  });

  it("keeps a project in its group when its key changes", () => {
    const project = (...physicalKeys: string[]) => ({
      memberProjects: physicalKeys.map((physicalProjectKey) => ({ physicalProjectKey })),
    });
    // Each checkout belongs to one repository, and shows alone or merged with the others.
    const checkouts = KEYS.map((key, index) => ({ key, remote: `remote${index % 3}` }));
    const view = (separate: readonly string[]) => {
      const alone = checkouts.filter(({ key }) => separate.includes(key));
      const merged = ["remote0", "remote1", "remote2"].map((remote) =>
        checkouts.filter((entry) => entry.remote === remote && !separate.includes(entry.key)),
      );
      return [
        ...alone.map(({ key }) => project(key)),
        ...merged.flatMap((members) =>
          members.length === 0 ? [] : [project(...members.map(({ key }) => key))],
        ),
      ];
    };
    const groupOf = (projects: ReturnType<typeof view>, state: SidebarSections) => {
      const { groups } = arrangeByGroup(
        projects,
        state.projectGroups,
        projectGroupMemberKeys,
        () => false,
      );
      return new Map(
        groups.flatMap(({ group, items }) =>
          items.flatMap((item) =>
            item.memberProjects.map((member) => [member.physicalProjectKey, group.id] as const),
          ),
        ),
      );
    };
    fc.assert(
      fc.property(keys, keys, fc.array(fc.nat(), { maxLength: 4 }), (before, after, picks) => {
        const projects = view(before);
        const listed = projects.flatMap(projectGroupMemberKeys);
        const state = picks.reduce(
          (current, pick, index) =>
            saveGroup(current, "projects", `g${index}`, {
              name: "N",
              keys: projectGroupMemberKeys(projects[pick % projects.length]!),
              listed,
            }),
          DEFAULT_SIDEBAR_SECTIONS,
        );
        const stored = groupOf(projects, state);
        const shown = groupOf(view(after), state);
        for (const { memberProjects } of view(after)) {
          const checkout = memberProjects.map((member) => member.physicalProjectKey);
          const old = checkout.find((key) => stored.has(key));
          for (const key of checkout)
            expect(shown.get(key)).toBe(old === undefined ? undefined : stored.get(old));
        }
      }),
    );
    const work = saveGroup(DEFAULT_SIDEBAR_SECTIONS, "projects", "work", {
      name: "Work",
      keys: projectGroupMemberKeys(project("a", "d")),
      listed: KEYS,
    });
    expect([...groupOf(view(KEYS), work)]).toEqual([
      ["a", "work"],
      ["d", "work"],
    ]);
  });

  it("draws groups first and only the open row of a collapsed one", () => {
    const rows = sidebarProjectRows(
      ["a", "b", "c"].map((key) => folder(key, false, "c1")),
      {
        ...DEFAULT_SIDEBAR_SECTIONS,
        projectGroups: [
          { id: "g1", name: "One", members: ["c"], collapsed: true },
          { id: "g2", name: "Two", members: ["b"], collapsed: false },
          { id: "g3", name: "Gone", members: ["gone"], collapsed: false },
        ],
      },
      (thread) => thread === "c1",
    );
    expect(
      rows.map((row) =>
        row.kind === "group"
          ? row.group.id
          : `${row.groupId}/${row.kind === "thread" ? row.thread : row.folder.group.projectKey}`,
      ),
    ).toEqual(["g1", "g1/c1", "g2", "g2/b", "null/a"]);
    expect(projectRowThreads(rows)).toEqual(["c1", "b1", "b2", "a1", "a2"]);
  });
});

describe("chatGroupChanges", () => {
  interface Chat {
    readonly key: string;
    readonly group: { readonly id: string; readonly name: string } | null;
  }
  const groupOf = fc.constantFrom(
    null,
    { id: "g1", name: "One" },
    { id: "g1", name: "Later" },
    { id: "g2", name: "Two" },
  );
  const saved = (chats: readonly Chat[], chosen: string[], listed: string[]) => {
    const changes = chatGroupChanges(
      chats,
      "g1",
      { name: "Later", keys: chosen, listed },
      (chat) => chat.key,
    );
    const groups = new Map(changes.map((change) => [change.thread.key, change.group]));
    return {
      changes,
      after: chats.map((chat) => (groups.has(chat.key) ? groups.get(chat.key)! : chat.group)),
    };
  };

  it("makes the group hold the ticked chats and the members it could not list", () => {
    fc.assert(
      fc.property(fc.array(groupOf, { maxLength: 6 }), keys, keys, (groups, chosen, offered) => {
        const chats = groups.map((group, index) => ({ key: KEYS[index]!, group }));
        const listed = [...new Set([...chosen, ...offered])];
        const { changes, after } = saved(chats, chosen, listed);
        chats.forEach((chat, index) => {
          const member =
            chosen.includes(chat.key) || (chat.group?.id === "g1" && !listed.includes(chat.key));
          expect(after[index]).toEqual(
            member ? { id: "g1", name: "Later" } : chat.group?.id === "g1" ? null : chat.group,
          );
        });
        expect(changes.every(({ thread, group }) => !Object.is(thread.group, group))).toBe(true);
      }),
    );
    const one = { id: "g1", name: "One" };
    expect(
      saved(
        [
          { key: "a", group: one },
          { key: "b", group: null },
          { key: "snoozed", group: one },
        ],
        ["b"],
        ["a", "b"],
      ).after,
    ).toEqual([null, { id: "g1", name: "Later" }, { id: "g1", name: "Later" }]);
  });
});

describe("group actions", () => {
  it("never leave an item in two groups, or a group without members", () => {
    fc.assert(
      fc.property(start, fc.array(action, { maxLength: 12 }), (initial, actions) => {
        let state = initial;
        for (const act of [(same: SidebarSections) => same, ...actions]) {
          state = act(state);
          for (const groups of [state.botGroups, state.projectGroups]) {
            const members = memberKeys(groups);
            expect(new Set(members).size).toBe(members.length);
            expect(new Set(groups.map((g) => g.id)).size).toBe(groups.length);
            expect(groups.every((g) => g.members.length > 0)).toBe(true);
          }
        }
      }),
    );
  });

  it("move a chosen item out of its old group", () => {
    const first = saveGroup(DEFAULT_SIDEBAR_SECTIONS, "bots", "g1", {
      name: " One ",
      keys: ["a", "b"],
      listed: KEYS,
    });
    const second = saveGroup(first, "bots", "g2", { name: "Two", keys: ["b", "c"], listed: KEYS });
    expect(second.botGroups.map((g) => [g.name, g.members])).toEqual([
      ["One", ["a"]],
      ["Two", ["b", "c"]],
    ]);
    expect(second.projectGroups).toEqual([]);
  });

  it("leave no trace after create, edit and ungroup", () => {
    fc.assert(
      fc.property(start, section, keys, keys, (initial, at, created, edited) => {
        const other = at === "bots" ? "projectGroups" : "botGroups";
        const field = at === "bots" ? "botGroups" : "projectGroups";
        const saved = saveGroup(initial, at, "new", { name: "N", keys: created, listed: KEYS });
        const changed = saveGroup(saved, at, "new", { name: "M", keys: edited, listed: KEYS });
        const after = removeGroup(changed, at, "new");
        const moved = new Set([...created, ...edited]);
        expect(encode(after)).not.toContain('"new"');
        expect(after[other]).toEqual(initial[other]);
        expect(after[field]).toEqual(
          initial[field]
            .map((g) => ({ ...g, members: g.members.filter((key) => !moved.has(key)) }))
            .filter((g) => g.members.length > 0),
        );
      }),
    );
    const grouped = saveGroup(DEFAULT_SIDEBAR_SECTIONS, "projects", "new", {
      name: "N",
      keys: ["a"],
      listed: KEYS,
    });
    expect(encode(grouped)).toContain('"new"');
    expect(removeGroup(grouped, "projects", "new")).toEqual(DEFAULT_SIDEBAR_SECTIONS);
  });
});

describe("stored state", () => {
  it("keeps members that no longer exist through a round trip and an edit", () => {
    fc.assert(
      fc.property(start, section, keys, (initial, at, chosen) => {
        expect(decode(encode(initial))).toEqual(initial);
        const field = at === "bots" ? "botGroups" : "projectGroups";
        const holder = initial[field].find((g) => g.members.includes("gone"));
        if (!holder) return;
        const edited = saveGroup(initial, at, holder.id, {
          name: "Edited",
          keys: chosen,
          listed: KEYS,
        });
        const stored = decode(encode(edited))[field].find((g) => g.id === holder.id);
        expect(stored?.members.toSorted()).toEqual([...chosen, "gone"].toSorted());
      }),
    );
    const witness = saveGroup(
      decode('{"botGroups":[{"id":"g1","name":"One","members":["gone","a"]}]}'),
      "bots",
      "g1",
      { name: "Renamed", keys: ["b"], listed: ["a", "b"] },
    );
    expect(decode(encode(witness)).botGroups).toEqual([
      { id: "g1", name: "Renamed", members: ["gone", "b"], collapsed: false },
    ]);
  });

  it("reads any JSON object as a usable state", () => {
    const field = fc.oneof(fc.jsonValue(), rawGroups);
    fc.assert(
      fc.property(
        fc.record(
          {
            collapsed: field,
            botSort: field,
            botShowAll: field,
            chatSort: field,
            botGroups: field,
            projectGroups: field,
          },
          { requiredKeys: [] },
        ),
        (raw) => {
          const state = decode(JSON.stringify(raw));
          expect(decode(encode(state))).toEqual(state);
        },
      ),
    );
  });

  it("drops only the damaged parts", () => {
    expect(decode("{}")).toEqual(DEFAULT_SIDEBAR_SECTIONS);
    expect(
      decode(
        JSON.stringify({
          collapsed: ["chats", "later-section"],
          botSort: "later-sort",
          botShowAll: true,
          chatSort: "name",
          botGroups: [{ id: "bad" }, { id: "g1", name: "One", members: ["a"], collapsed: "?" }],
          projectGroups: "broken",
        }),
      ),
    ).toEqual({
      collapsed: ["chats"],
      botSort: "status",
      botShowAll: true,
      chatSort: "name",
      botGroups: [{ id: "g1", name: "One", members: ["a"], collapsed: false }],
      projectGroups: [],
    });
  });
});

describe("section sorts", () => {
  it("order by the chosen field and keep the incoming order by default", () => {
    const chats = [
      { title: "Beta", createdAt: "2026-01-01T00:00:00.000Z" },
      { title: "alpha", createdAt: "2026-01-03T00:00:00.000Z" },
      { title: "Gamma", createdAt: "2026-01-02T00:00:00.000Z" },
    ];
    const titles = (sort: Parameters<typeof sortChats>[1]) =>
      sortChats(chats, sort).map((chat) => chat.title);
    expect(titles("activity")).toEqual(["Beta", "alpha", "Gamma"]);
    expect(titles("created")).toEqual(["alpha", "Gamma", "Beta"]);
    expect(titles("name")).toEqual(["alpha", "Beta", "Gamma"]);
    const bots = [{ name: "Zed" }, { name: "Ann" }];
    expect(sortBots(bots, "status")).toBe(bots);
    expect(sortBots(bots, "name").map((bot) => bot.name)).toEqual(["Ann", "Zed"]);
  });
});
