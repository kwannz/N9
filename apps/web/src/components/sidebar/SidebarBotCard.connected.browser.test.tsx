// oxlint-disable n9code/no-mock-soup-in-tests -- 以最小 hook/组件替身验证侧栏 Bot 卡片与 All bots 的导航目标。
import { EnvironmentId, type Bot } from "@n9tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  navigations: [] as Array<unknown>,
  bots: [] as ReadonlyArray<Bot>,
}));

vi.mock(import("@tanstack/react-router"), async (original) => {
  const actual = await original<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    useNavigate:
      () =>
      (options: unknown): Promise<void> => {
        state.navigations.push(options);
        return Promise.resolve();
      },
  } as never;
});

vi.mock(
  import("../../state/environments"),
  () =>
    ({
      usePrimaryEnvironment: () => ({
        environmentId: EnvironmentId.make("env:1"),
        label: "One",
        serverConfig: null,
      }),
    }) as never,
);

vi.mock(
  import("../../state/query"),
  () =>
    ({
      useEnvironmentQuery: (atom: { readonly __key?: string } | null) => {
        if (atom?.__key === "bots-list") {
          return { data: { bots: state.bots }, error: null, isPending: false, refresh: () => {} };
        }
        if (atom?.__key === "rooms-list") {
          return { data: { rooms: [] }, error: null, isPending: false, refresh: () => {} };
        }
        return null;
      },
    }) as never,
);

vi.mock(import("../../confirmDialog"), () => ({
  requestConfirmDialog: async () => true,
}));

vi.mock(import("../../state/use-atom-command"), async () => {
  const { AsyncResult } = await import("effect/reactivity");
  return {
    useAtomCommand: () => () => Promise.resolve(AsyncResult.success(undefined)),
  } as never;
});

vi.mock(import("../rooms/roomAtoms"), async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    botEnvironment: {
      list: () => ({ __key: "bots-list" }),
      create: { permissionAtom: () => Atom.make(true) },
      remove: { label: "bots.remove", permissionAtom: () => Atom.make(true) },
    },
    roomEnvironment: {
      list: () => ({ __key: "rooms-list" }),
      create: { permissionAtom: () => Atom.make(true) },
      archive: { label: "rooms.archive", permissionAtom: () => Atom.make(true) },
      unarchive: { label: "rooms.unarchive", permissionAtom: () => Atom.make(true) },
      delete: { label: "rooms.delete", permissionAtom: () => Atom.make(true) },
    },
  } as never;
});

vi.mock(import("../rooms/roomLabs"), () => ({ useRoomsLabsEnabled: () => true }) as never);

vi.mock(import("../ui/sidebar"), async (original) => {
  const actual = await original<typeof import("../ui/sidebar")>();
  return {
    ...actual,
    useSidebarMobile: () => ({ isMobile: false, setOpenMobile: vi.fn() }),
  } as never;
});

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarBotCard } from "./SidebarBotCard";

function makeBot(index: number): Bot {
  return {
    botId: `bot:${index}`,
    name: `Bot ${index}`,
    status: "active",
    templateId: "tpl:reviewer",
    pinnedVersion: 1,
    baseline: {
      persona: `persona ${index}`,
      defaultModel: { instanceId: "n9", model: "deepseek-chat" },
      runtimeModeLimit: "approval-required",
      allowMcp: true,
      skills: [],
      seedNotes: [],
    },
    overrides: {},
    standaloneThreadId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    deletedAt: null,
  } as unknown as Bot;
}

describe("SidebarBotCard navigation", () => {
  it("shows all active Bots without truncation and routes clicks to standalone Bots pages", async () => {
    state.navigations = [];
    state.bots = [makeBot(1), makeBot(2), makeBot(3), makeBot(4)];
    await using screen = await render(<SidebarBotCard />);
    const cards = screen.container.querySelectorAll<HTMLButtonElement>("button[data-bot-status]");
    expect(cards).toHaveLength(4);
    await userEvent.click(cards[0]!);
    expect(state.navigations).toContainEqual({
      to: "/bots/$botId",
      params: { botId: "bot:1" },
      search: { env: EnvironmentId.make("env:1") },
    });

    state.navigations = [];
    const all = screen.container.querySelector<HTMLButtonElement>('button[aria-label="All bots"]');
    expect(all instanceof HTMLButtonElement).toBe(true);
    await userEvent.click(all!);
    expect(state.navigations).toEqual([
      { to: "/bots", search: { env: EnvironmentId.make("env:1") } },
    ]);
  });
});
