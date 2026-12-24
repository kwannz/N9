// 职责：侧栏 Bots / Projects / Chats 三个分区的本地持久状态（折叠、排序、显示全部、本地分组）与其纯函数。
// 边界：不读写存储、不依赖 React；读写在 useSidebarSections.ts。Chats 的分组由服务端线程组负责，不在此处。
// 不变量：一个条目至多属于一个组；组至少有一个成员；已不存在的成员只是不显示，仍保留在存储中；
// 单个字段或单个组损坏时只丢弃该部分，其余设置照常读出。
import { ForwardCompatibleArray, type ThreadGroup } from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

export const SidebarSectionId = Schema.Literals(["bots", "projects", "chats"]);
export type SidebarSectionId = typeof SidebarSectionId.Type;
/** The sections whose groups are local to this client. */
export type LocalGroupSection = Exclude<SidebarSectionId, "chats">;

export const SidebarBotSort = Schema.Literals(["status", "name"]);
export type SidebarBotSort = typeof SidebarBotSort.Type;
export const SidebarChatSort = Schema.Literals(["activity", "created", "name"]);
export type SidebarChatSort = typeof SidebarChatSort.Type;

const SidebarLocalGroup = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  members: Schema.Array(Schema.String),
  collapsed: Schema.Boolean.pipe(
    Schema.catchDecoding(() => Effect.succeedSome(false)),
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
});
export type SidebarLocalGroup = typeof SidebarLocalGroup.Type;
type Groups = readonly SidebarLocalGroup[];

function separateGroups(groups: Groups): Groups {
  const ids = new Set<string>();
  const taken = new Set<string>();
  const result: SidebarLocalGroup[] = [];
  for (const group of groups) {
    if (ids.has(group.id)) continue;
    const members = [...new Set(group.members)].filter((key) => !taken.has(key));
    if (members.length === 0) continue;
    ids.add(group.id);
    for (const key of members) taken.add(key);
    result.push({ ...group, members });
  }
  return result;
}

const SidebarLocalGroups = ForwardCompatibleArray(SidebarLocalGroup).pipe(
  Schema.decodeTo(
    Schema.Array(Schema.toType(SidebarLocalGroup)),
    SchemaTransformation.transform({ decode: separateGroups, encode: (groups: Groups) => groups }),
  ),
  Schema.catchDecoding(() => Effect.succeedSome([])),
  Schema.withDecodingDefault(Effect.succeed([])),
);

export const SidebarSections = Schema.Struct({
  collapsed: ForwardCompatibleArray(SidebarSectionId).pipe(
    Schema.catchDecoding(() => Effect.succeedSome([])),
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  botSort: SidebarBotSort.pipe(
    Schema.catchDecoding(() => Effect.succeedSome("status" as const)),
    Schema.withDecodingDefault(Effect.succeed("status" as const)),
  ),
  botShowAll: Schema.Boolean.pipe(
    Schema.catchDecoding(() => Effect.succeedSome(false)),
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  chatSort: SidebarChatSort.pipe(
    Schema.catchDecoding(() => Effect.succeedSome("activity" as const)),
    Schema.withDecodingDefault(Effect.succeed("activity" as const)),
  ),
  botGroups: SidebarLocalGroups,
  projectGroups: SidebarLocalGroups,
});
export type SidebarSections = typeof SidebarSections.Type;

export const DEFAULT_SIDEBAR_SECTIONS: SidebarSections = {
  collapsed: [],
  botSort: "status",
  botShowAll: false,
  chatSort: "activity",
  botGroups: [],
  projectGroups: [],
};

const GROUPS_FIELD = { bots: "botGroups", projects: "projectGroups" } as const;

export function toggleSection(state: SidebarSections, section: SidebarSectionId): SidebarSections {
  return {
    ...state,
    collapsed: state.collapsed.includes(section)
      ? state.collapsed.filter((id) => id !== section)
      : [...state.collapsed, section],
  };
}

/** What the group dialog submits. `listed` holds every key it offered, ticked or not. */
export interface SidebarGroupDraft {
  readonly name: string;
  readonly keys: readonly string[];
  readonly listed: readonly string[];
}

/**
 * Creates the group `id`, or edits it in place. Chosen items leave their old group, and a group
 * left without members goes away. Members the dialog could not list stay in the group.
 */
export function saveGroup(
  state: SidebarSections,
  section: LocalGroupSection,
  id: string,
  draft: SidebarGroupDraft,
): SidebarSections {
  const field = GROUPS_FIELD[section];
  const groups = state[field];
  const current = groups.find((group) => group.id === id);
  const listed = new Set(draft.listed);
  const members = new Set([
    ...(current?.members.filter((key) => !listed.has(key)) ?? []),
    ...draft.keys,
  ]);
  const saved: SidebarLocalGroup = {
    id,
    name: draft.name.trim(),
    members: [...members],
    collapsed: current?.collapsed ?? false,
  };
  const next = groups.map((group) =>
    group.id === id
      ? saved
      : { ...group, members: group.members.filter((key) => !members.has(key)) },
  );
  if (!current) next.push(saved);
  return { ...state, [field]: next.filter((group) => group.members.length > 0) };
}

export function removeGroup(
  state: SidebarSections,
  section: LocalGroupSection,
  id: string,
): SidebarSections {
  const field = GROUPS_FIELD[section];
  return { ...state, [field]: state[field].filter((group) => group.id !== id) };
}

export function toggleGroup(
  state: SidebarSections,
  section: LocalGroupSection,
  id: string,
): SidebarSections {
  const field = GROUPS_FIELD[section];
  return {
    ...state,
    [field]: state[field].map((group) =>
      group.id === id ? { ...group, collapsed: !group.collapsed } : group,
    ),
  };
}

export interface ArrangedGroup<Item> {
  readonly group: SidebarLocalGroup;
  /** Every item of the group that exists now. Empty when none does. */
  readonly items: readonly Item[];
  /** The items to draw: all of them, or only the open one while the group is collapsed. */
  readonly shown: readonly Item[];
}

/**
 * Splits already sorted items into groups, in group order, and the rest. Both keep the sort.
 * An item with several keys sits in the group of its first grouped key.
 */
export function arrangeByGroup<Item>(
  items: readonly Item[],
  groups: Groups,
  keysOf: (item: Item) => readonly string[],
  isOpen: (item: Item) => boolean,
): { readonly groups: readonly ArrangedGroup<Item>[]; readonly rest: readonly Item[] } {
  const buckets = groups.map((): Item[] => []);
  const bucketByKey = new Map<string, Item[]>();
  groups.forEach((group, index) => {
    for (const key of group.members)
      if (!bucketByKey.has(key)) bucketByKey.set(key, buckets[index]!);
  });
  const rest: Item[] = [];
  for (const item of items) {
    const key = keysOf(item).find((candidate) => bucketByKey.has(candidate));
    (key === undefined ? rest : bucketByKey.get(key)!).push(item);
  }
  return {
    groups: groups.map((group, index) => {
      const members = buckets[index]!;
      return { group, items: members, shown: group.collapsed ? members.filter(isOpen) : members };
    }),
    rest,
  };
}

interface SidebarFolderProject {
  readonly memberProjects: readonly { readonly physicalProjectKey: string }[];
}

/**
 * The keys a project joins a local group with. Not `projectKey`: it changes with the grouping
 * mode and the git remote.
 */
export function projectGroupMemberKeys(project: SidebarFolderProject): readonly string[] {
  return project.memberProjects.map((member) => member.physicalProjectKey);
}

export interface SidebarProjectFolder<Thread> {
  readonly group: SidebarFolderProject;
  /** Every active thread of the project. */
  readonly allThreads: readonly Thread[];
  /** The threads the folder lists now. */
  readonly threads: readonly Thread[];
}

/** A row of the Projects section. `groupId` names the group it sits in, null outside groups. */
export type SidebarProjectRow<Thread, Folder> =
  | {
      readonly kind: "group";
      readonly group: SidebarLocalGroup;
      readonly count: number;
      readonly hiddenThreads: readonly Thread[];
    }
  | { readonly kind: "folder"; readonly folder: Folder; readonly groupId: string | null }
  | { readonly kind: "thread"; readonly thread: Thread; readonly groupId: string | null };

/**
 * The Projects section as drawn. A collapsed section or group keeps the open thread's row only,
 * and a group with no folder to show has no heading.
 */
export function sidebarProjectRows<Thread, Folder extends SidebarProjectFolder<Thread>>(
  folders: readonly Folder[],
  sections: SidebarSections,
  isOpen: (thread: Thread) => boolean,
): readonly SidebarProjectRow<Thread, Folder>[] {
  const openThreads = (from: readonly Folder[], groupId: string | null) =>
    from
      .flatMap((folder) => folder.allThreads.filter(isOpen))
      .map((thread) => ({ kind: "thread", thread, groupId }) as const);
  if (sections.collapsed.includes("projects")) return openThreads(folders, null);
  const arranged = arrangeByGroup(
    folders,
    sections.projectGroups,
    (folder) => projectGroupMemberKeys(folder.group),
    (folder) => folder.allThreads.some(isOpen),
  );
  return [
    ...arranged.groups.flatMap(({ group, items, shown }): SidebarProjectRow<Thread, Folder>[] =>
      items.length === 0
        ? []
        : [
            {
              kind: "group",
              group,
              count: items.length,
              hiddenThreads: group.collapsed
                ? items.flatMap((folder) => folder.allThreads.filter((thread) => !isOpen(thread)))
                : [],
            },
            ...(group.collapsed
              ? openThreads(shown, group.id)
              : shown.map((folder) => ({ kind: "folder", folder, groupId: group.id }) as const)),
          ],
    ),
    ...arranged.rest.map((folder) => ({ kind: "folder", folder, groupId: null }) as const),
  ];
}

/** The threads the rows list, in drawn order. Shortcuts and range selection follow it. */
export function projectRowThreads<Thread, Folder extends SidebarProjectFolder<Thread>>(
  rows: readonly SidebarProjectRow<Thread, Folder>[],
): readonly Thread[] {
  return rows.flatMap((row) =>
    row.kind === "thread" ? [row.thread] : row.kind === "folder" ? row.folder.threads : [],
  );
}

/**
 * The server writes that make a chat group match the dialog. Members the dialog could not list,
 * such as snoozed or archived ones, stay in the group and take its new name.
 */
export function chatGroupChanges<Chat extends { readonly group?: ThreadGroup | null | undefined }>(
  chats: readonly Chat[],
  groupId: string,
  draft: SidebarGroupDraft,
  keyOf: (chat: Chat) => string,
): { readonly thread: Chat; readonly group: ThreadGroup | null }[] {
  const group = { id: groupId, name: draft.name };
  const chosen = new Set(draft.keys);
  const listed = new Set(draft.listed);
  return chats.flatMap((thread): { thread: Chat; group: ThreadGroup | null }[] => {
    const key = keyOf(thread);
    const member = thread.group?.id === groupId;
    if (chosen.has(key) || (member && !listed.has(key)))
      return member && thread.group?.name === group.name ? [] : [{ thread, group }];
    return member ? [{ thread, group: null }] : [];
  });
}

/** `cards` arrive in status order. */
export function sortBots<Bot extends { readonly name: string }>(
  cards: readonly Bot[],
  sort: SidebarBotSort,
): readonly Bot[] {
  return sort === "status" ? cards : cards.toSorted((a, b) => a.name.localeCompare(b.name));
}

/** `threads` arrive in last-activity order. */
export function sortChats<Chat extends { readonly title: string; readonly createdAt: string }>(
  threads: readonly Chat[],
  sort: SidebarChatSort,
): readonly Chat[] {
  if (sort === "activity") return threads;
  return threads.toSorted((a, b) =>
    sort === "name"
      ? a.title.localeCompare(b.title)
      : Date.parse(b.createdAt) - Date.parse(a.createdAt),
  );
}
