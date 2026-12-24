// 职责：把侧栏分区的本地状态与操作暴露给各组件，持久化到 localStorage。
// 边界：只经 hooks/useLocalStorage 读写；规则与结构在 sidebarSections.logic.ts。
// Bots 与线程列表各用一个键：Bots 的操作不会让 Sidebar.tsx 重新渲染。
// 不变量：同一个键的所有挂载的使用者（含其他标签页）读到同一份状态；每个操作都基于存储中的最新值计算，互不覆盖。
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { randomUUID } from "../../lib/utils";
import {
  DEFAULT_SIDEBAR_SECTIONS,
  removeGroup,
  saveGroup,
  SidebarSections,
  toggleGroup,
  toggleSection,
  type LocalGroupSection,
  type SidebarBotSort,
  type SidebarChatSort,
  type SidebarGroupDraft,
  type SidebarSectionId,
} from "./sidebarSections.logic";

const STORAGE_KEYS = {
  bots: "n9code:sidebar:bots",
  threads: "n9code:sidebar:sections",
} as const;

export function useSidebarSections(owner: keyof typeof STORAGE_KEYS) {
  const [sections, update] = useLocalStorage(
    STORAGE_KEYS[owner],
    DEFAULT_SIDEBAR_SECTIONS,
    SidebarSections,
  );
  return {
    sections,
    toggleSection: (section: SidebarSectionId) => update((state) => toggleSection(state, section)),
    setBotSort: (botSort: SidebarBotSort) => update((state) => ({ ...state, botSort })),
    setBotShowAll: (botShowAll: boolean) => update((state) => ({ ...state, botShowAll })),
    setChatSort: (chatSort: SidebarChatSort) => update((state) => ({ ...state, chatSort })),
    createGroup: (section: LocalGroupSection, draft: SidebarGroupDraft) => {
      const id = randomUUID();
      update((state) => saveGroup(state, section, id, draft));
    },
    editGroup: (section: LocalGroupSection, id: string, draft: SidebarGroupDraft) =>
      update((state) => saveGroup(state, section, id, draft)),
    ungroup: (section: LocalGroupSection, id: string) =>
      update((state) => removeGroup(state, section, id)),
    toggleGroup: (section: LocalGroupSection, id: string) =>
      update((state) => toggleGroup(state, section, id)),
  };
}
