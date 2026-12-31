// oxlint-disable n9code/no-mock-soup-in-tests -- 以最小 hook/组件替身验证侧栏 Bot 卡片与顶部快捷入口的导航和弹窗行为。
import { EnvironmentId, type Bot } from "@n9tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  navigations: [] as Array<unknown>,
  bots: [] as ReadonlyArray<Bot>,
  createRoomDialogMounts: 0,
  setOpenMobile: vi.fn(),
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
      delete: { label: "rooms.delete", permissionAtom: () => Atom.make(true) },
    },
  } as never;
});

vi.mock(import("../rooms/roomLabs"), () => ({ useRoomsLabsEnabled: () => true }) as never);

vi.mock(
  import("../rooms/CreateRoomDialog"),
  () =>
    ({
      CreateRoomDialog: ({
        open,
        onOpenChange,
        onCreated,
      }: {
        readonly open: boolean;
        readonly onOpenChange: (open: boolean) => void;
        readonly onCreated: (roomId: string) => void;
      }) => {
        state.createRoomDialogMounts += 1;
        return open ? (
          <div role="dialog" aria-label="New room">
            <button type="button" onClick={() => onCreated("room:new")}>
              create-room-submit
            </button>
            <button type="button" onClick={() => onOpenChange(false)}>
              create-room-close
            </button>
          </div>
        ) : null;
      },
    }) as never,
);

vi.mock(import("../ui/sidebar"), async (original) => {
  const actual = await original<typeof import("../ui/sidebar")>();
  return {
    ...actual,
    useSidebarMobile: () => ({ isMobile: false, setOpenMobile: state.setOpenMobile }),
  } as never;
});

import "~/index.css";
import { render } from "../../../test/render";
import { closeBotCreateDialog, useBotCreateDialogRequest } from "../rooms/botCreateDialogStore";
import { SidebarBotCard } from "./SidebarBotCard";
import { SidebarFunctionCard } from "./SidebarFunctionCard";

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
  it("routes a Bot card click and All bots to the standalone Bots page", async () => {
    state.navigations = [];
    state.bots = [makeBot(1), makeBot(2), makeBot(3), makeBot(4)];
    await using screen = await render(<SidebarBotCard />);
    const cards = screen.container.querySelectorAll<HTMLButtonElement>("button[data-bot-status]");
    expect(cards).toHaveLength(3);
    await userEvent.click(cards[0]!);
    expect(state.navigations).toContainEqual({
      to: "/bots/$botId",
      params: { botId: "bot:1" },
      search: { env: EnvironmentId.make("env:1") },
    });

    state.navigations = [];
    const all = [...screen.container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
      button.textContent?.includes("All bots"),
    );
    expect(all instanceof HTMLButtonElement).toBe(true);
    await userEvent.click(all!);
    expect(state.navigations).toEqual([
      { to: "/bots", search: { env: EnvironmentId.make("env:1") } },
    ]);
  });

  it("keeps Add bot and New room visible when expanded, triggers bot and lazy room dialogs, and hides when icon-collapsed", async () => {
    state.navigations = [];
    state.createRoomDialogMounts = 0;
    closeBotCreateDialog();
    try {
      await using screen = await render(
        <div className="group" data-collapsible="">
          <SidebarFunctionCard />
        </div>,
      );

      await expect.element(page.getByRole("button", { name: "Add bot" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "New room" })).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Report error to GitHub" }))
        .toBeVisible();
      expect(state.createRoomDialogMounts).toBe(0);

      await userEvent.click(page.getByRole("button", { name: "Add bot" }));
      expect(useBotCreateDialogRequest.getState().request).toMatchObject({
        environmentId: EnvironmentId.make("env:1"),
      });

      await userEvent.click(page.getByRole("button", { name: "New room" }));
      await expect.element(page.getByRole("dialog", { name: "New room" })).toBeVisible();
      expect(state.navigations).toEqual([]);

      await userEvent.click(page.getByRole("button", { name: "create-room-submit" }));
      await expect.element(page.getByRole("dialog", { name: "New room" })).not.toBeInTheDocument();
      expect(state.navigations).toEqual([
        {
          to: "/rooms/$roomId",
          params: { roomId: "room:new" },
          search: { env: EnvironmentId.make("env:1") },
        },
      ]);

      await screen.rerender(
        <div className="group" data-collapsible="icon">
          <SidebarFunctionCard />
        </div>,
      );
      const cardEl = screen.container.querySelector<HTMLElement>(
        "[data-testid=sidebar-function-card]",
      )!;
      expect(cardEl.offsetParent).toBeNull();
    } finally {
      closeBotCreateDialog();
    }
  });
});
