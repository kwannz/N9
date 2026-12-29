// oxlint-disable n9code/no-mock-soup-in-tests -- 以最小 hook/组件替身验证独立 Bots 页的头部入口、列表与创建导航。
import { EnvironmentId, type Bot } from "@n9tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  navigations: [] as Array<unknown>,
  search: {} as Record<string, string | undefined>,
  params: {} as Record<string, string | undefined>,
  links: [] as Array<unknown>,
  connectedIds: ["env:one", "env:two"] as ReadonlyArray<string>,
  canCreateBot: true,
  canCreateTemplate: true,
  canRemoveBot: true,
  canRestoreBot: true,
  labsEnabled: true,
  calls: [] as Array<{ readonly command: string; readonly value: unknown }>,
  botsQuery: {
    data: { bots: [] } as unknown,
    error: null as string | null,
    isPending: false,
    refresh: () => {},
  },
}));

vi.mock(import("../../confirmDialog"), () => ({
  requestConfirmDialog: async () => true,
}));

vi.mock(import("../../state/use-atom-command"), async () => {
  const { AsyncResult } = await import("effect/reactivity");
  return {
    useAtomCommand: (command: { readonly __key?: string } | undefined) => (value: unknown) => {
      state.calls.push({ command: command?.__key ?? "unknown", value });
      return Promise.resolve(AsyncResult.success(undefined));
    },
  } as never;
});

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
    useSearch: () => state.search,
    useParams: () => state.params,
    Link: ({
      children,
      to,
      params,
      search,
      onClick,
      ...rest
    }: {
      readonly children?: unknown;
      readonly to?: unknown;
      readonly params?: unknown;
      readonly search?: unknown;
      readonly onClick?: (event: { readonly preventDefault: () => void }) => void;
      readonly [key: string]: unknown;
    }) => {
      state.links.push({ to, params, search });
      return (
        <a
          href="#"
          {...rest}
          onClick={(event) => {
            let prevented = false;
            onClick?.({ preventDefault: () => (prevented = true) });
            if (!prevented) state.navigations.push({ to, params, search });
            event.preventDefault();
          }}
        >
          {children as never}
        </a>
      );
    },
  } as never;
});

vi.mock(
  import("../../state/environments"),
  () =>
    ({
      useConnectedEnvironmentIds: () => state.connectedIds,
      useEnvironments: () => ({
        environments: [
          { environmentId: "env:one", label: "One" },
          { environmentId: "env:two", label: "Two" },
        ],
      }),
      usePrimaryEnvironmentId: () => "env:one",
    }) as never,
);

vi.mock(
  import("../../state/query"),
  () =>
    ({
      useEnvironmentQuery: () => state.botsQuery,
    }) as never,
);

vi.mock(import("./roomAtoms"), async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    botEnvironment: {
      list: () => ({ __key: "bots-list" }),
      create: { permissionAtom: () => Atom.make(state.canCreateBot) },
      remove: { __key: "bots.remove", permissionAtom: () => Atom.make(state.canRemoveBot) },
      restore: { __key: "bots.restore", permissionAtom: () => Atom.make(state.canRestoreBot) },
    },
    roomEnvironment: {
      list: () => ({ __key: "rooms-list" }),
    },
    botTemplateEnvironment: {
      create: { permissionAtom: () => Atom.make(state.canCreateTemplate) },
    },
  } as never;
});

vi.mock(import("../WorkspacePageHeader"), () => ({
  WorkspacePageHeader: ({ children }: { readonly children?: unknown }) => (
    <header>{children as never}</header>
  ),
}));

vi.mock(
  import("../ui/sidebar"),
  () =>
    ({
      SidebarInset: ({
        children,
        ...rest
      }: {
        readonly children?: unknown;
        readonly [key: string]: unknown;
      }) => <div {...rest}>{children as never}</div>,
    }) as never,
);

vi.mock(import("./BotConversationView"), () => ({
  BotConversationView: ({ botId }: { readonly botId: string }) => (
    <div data-testid="bot-conversation">{botId}</div>
  ),
}));

vi.mock(
  import("./BotCreateDialog"),
  () =>
    ({
      BotCreateDialog: ({
        open,
        onCreated,
        onOpenChange,
      }: {
        readonly open: boolean;
        readonly onCreated: (bot: Bot) => void;
        readonly onOpenChange: (open: boolean) => void;
      }) =>
        open ? (
          <button
            type="button"
            onClick={() => {
              onCreated({ botId: "bot:created", name: "Created" } as Bot);
              onOpenChange(false);
            }}
          >
            bot-create-submit
          </button>
        ) : null,
    }) as never,
);

vi.mock(
  import("./roomLabs"),
  () =>
    ({
      useRoomsLabsEnabled: () => state.labsEnabled,
    }) as never,
);

import "~/index.css";
import { act, render } from "../../../test/render";
import { BotsPage, BotContentPage } from "./BotsPage";

describe("BotsPage navigation", () => {
  it("lists active Bots and routes creation to the new Bot session", async () => {
    state.labsEnabled = true;
    state.search = { env: "env:two" };
    state.params = {};
    state.links = [];
    state.navigations = [];
    state.canCreateBot = true;
    state.canCreateTemplate = true;
    state.botsQuery = {
      data: {
        bots: [
          { botId: "bot:scout", name: "Scout", status: "active", standaloneThreadId: null },
          { botId: "bot:gone", name: "Gone", status: "deleted", standaloneThreadId: null },
        ],
      },
      error: null,
      isPending: false,
      refresh: () => {},
    };
    await using _screen = await render(<BotsPage />);
    expect(page.getByRole("link", { name: /Scout/ })).toBeVisible();
    expect(page.getByText("Gone")).not.toBeInTheDocument();
    expect(state.links).toContainEqual({
      to: "/bots/$botId",
      params: { botId: "bot:scout" },
      search: { env: "env:two" },
    });
  });

  it("renders the selected Bot conversation route", async () => {
    state.labsEnabled = true;
    state.connectedIds = ["env:one", "env:two"];
    state.search = { env: "env:two" };
    state.params = { botId: "bot:scout" };
    state.links = [];
    state.navigations = [];
    state.canCreateBot = true;
    state.canCreateTemplate = true;
    state.botsQuery = {
      data: { bots: [] },
      error: null,
      isPending: false,
      refresh: () => {},
    };
    await using screen = await render(<BotContentPage />);
    await expect.element(page.getByTestId("bot-conversation")).toHaveTextContent("bot:scout");
    expect(screen.container.querySelector('aside[aria-label="Bots"]')).toBeNull();
  });

  it("shows the disconnected notice and preserves search.env on narrow detail routes", async () => {
    state.labsEnabled = true;
    state.connectedIds = [];
    state.search = { env: "env:offline" };
    state.params = { botId: "bot:scout" };
    state.links = [];
    state.navigations = [];
    state.canCreateBot = false;
    state.canCreateTemplate = false;
    state.botsQuery = {
      data: null,
      error: null,
      isPending: false,
      refresh: () => {},
    };
    const container = document.createElement("div");
    container.style.width = "480px";
    container.style.height = "700px";
    try {
      await using _screen = await render(<BotContentPage />, { container });
      await expect
        .element(page.getByText("This environment is not connected.", { exact: true }).last())
        .toBeVisible();
      await expect
        .element(page.getByText("Connect an environment in Settings to start using N9 Bots."))
        .toBeVisible();
      await userEvent.click(page.getByRole("link", { name: "All bots" }));
      expect(state.navigations).toEqual([
        { to: "/bots", params: undefined, search: { env: "env:offline" } },
      ]);
    } finally {
      state.connectedIds = ["env:one", "env:two"];
    }
  });
});

describe("BotsPage actions", () => {
  it("creates a Bot from the header dialog and opens its session", async () => {
    state.labsEnabled = true;
    state.search = { env: "env:two" };
    state.params = {};
    state.links = [];
    state.navigations = [];
    state.canCreateBot = true;
    state.canCreateTemplate = true;
    state.botsQuery = { data: { bots: [] }, error: null, isPending: false, refresh: () => {} };
    await using _screen = await render(<BotsPage />);
    await userEvent.click(page.getByRole("button", { name: "New Bot" }));
    await userEvent.click(page.getByRole("button", { name: "bot-create-submit" }));
    expect(state.navigations).toEqual([
      { to: "/bots/$botId", params: { botId: "bot:created" }, search: { env: "env:two" } },
    ]);
  });

  it("disables New Bot without create permission while keeping Bot templates readable", async () => {
    state.labsEnabled = true;
    state.search = { env: "env:two" };
    state.params = {};
    state.links = [];
    state.navigations = [];
    state.canCreateBot = false;
    state.canCreateTemplate = false;
    state.botsQuery = { data: { bots: [] }, error: null, isPending: false, refresh: () => {} };
    await using _screen = await render(<BotsPage />);
    await expect.element(page.getByRole("button", { name: "New Bot" })).toBeDisabled();
    const templates = page.getByText("Bot templates");
    expect(templates.element().closest('[aria-disabled="true"]')).toBeNull();
    await act(() => {
      (templates.element() as HTMLElement).click();
    });
    expect(state.navigations).toContainEqual({
      to: "/bot-templates",
      params: undefined,
      search: { env: "env:two" },
    });
  });

  it("shows deleted Bots when Show deleted is toggled and invokes soft/restore/hard commands", async () => {
    state.labsEnabled = true;
    state.search = { env: "env:one" };
    state.params = {};
    state.calls = [];
    state.canCreateBot = true;
    state.canRemoveBot = true;
    state.canRestoreBot = true;
    const liveBot = {
      botId: "bot:live",
      name: "Live Scout",
      status: "active",
    };
    const deletedBot = {
      botId: "bot:old",
      name: "Old Scout",
      status: "deleted",
      deletedAt: "2026-01-02T00:00:00.000Z",
    };
    state.botsQuery = {
      data: { bots: [liveBot, deletedBot] },
      error: null,
      isPending: false,
      refresh: () => {},
    };
    await using _screen = await render(<BotsPage />);
    await expect.element(page.getByText("Live Scout")).toBeVisible();
    expect(page.getByText("Old Scout").elements()).toHaveLength(0);

    await userEvent.click(page.getByText("Show deleted"));
    await expect.element(page.getByText("Old Scout")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "More actions for Live Scout" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Delete" }));
    expect(state.calls).toContainEqual({
      command: "bots.remove",
      value: {
        environmentId: EnvironmentId.make("env:one"),
        input: { botId: "bot:live", mode: "soft", removeFromRooms: true },
      },
    });

    await userEvent.click(page.getByRole("button", { name: "More actions for Old Scout" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Delete permanently" }));
    expect(state.calls).toContainEqual({
      command: "bots.remove",
      value: {
        environmentId: EnvironmentId.make("env:one"),
        input: { botId: "bot:old", mode: "hard" },
      },
    });
  });

  it("shows the Labs off state when Rooms is disabled", async () => {
    state.labsEnabled = false;
    state.search = { env: "env:two" };
    state.params = {};
    state.links = [];
    state.navigations = [];
    state.botsQuery = { data: { bots: [] }, error: null, isPending: false, refresh: () => {} };
    await using _screen = await render(<BotsPage />);
    await expect.element(page.getByRole("heading", { name: "N9 Bots are off" })).toBeVisible();
    expect(page.getByRole("button", { name: "New Bot" }).elements()).toHaveLength(0);
  });

  it("switches environment back to the Bots index", async () => {
    state.labsEnabled = true;
    state.search = { env: "env:two" };
    state.params = {};
    state.links = [];
    state.navigations = [];
    state.canCreateBot = true;
    state.canCreateTemplate = true;
    state.botsQuery = { data: { bots: [] }, error: null, isPending: false, refresh: () => {} };
    await using _screen = await render(<BotsPage />);
    await userEvent.click(page.getByRole("combobox", { name: "Environment" }));
    await userEvent.click(page.getByRole("option", { name: "One" }));
    expect(state.navigations).toEqual([
      { to: "/bots", search: { env: EnvironmentId.make("env:one") }, replace: true },
    ]);
  });
});
