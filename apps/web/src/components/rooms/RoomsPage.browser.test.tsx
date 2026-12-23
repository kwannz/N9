// oxlint-disable n9code/no-mock-soup-in-tests -- 以最小 hook/组件替身验证房间页的导航、状态、Bot 窗口与环境保持。
import { EnvironmentId } from "@n9tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  navigations: [] as Array<unknown>,
  search: {} as Record<string, string | undefined>,
  params: {} as Record<string, string | undefined>,
  refresh: vi.fn(),
  links: [] as Array<unknown>,
  roomsQuery: {
    data: { rooms: [] } as unknown,
    error: null as string | null,
    isPending: false,
    refresh: () => {},
  },
  botsQuery: {
    data: { bots: [] } as unknown,
    error: null as string | null,
    isPending: false,
    refresh: () => {},
  },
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
    useSearch: () => state.search,
    useParams: () => state.params,
    Link: ({
      children,
      to,
      search,
    }: {
      readonly children?: unknown;
      readonly to?: unknown;
      readonly search?: unknown;
    }) => {
      state.links.push({ to, search });
      return <a>{children as never}</a>;
    },
  } as never;
});

vi.mock(
  import("../../state/environments"),
  () =>
    ({
      useConnectedEnvironmentIds: () => ["env:one", "env:two"],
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
      useEnvironmentQuery: (atom: { readonly __key?: string } | null) => {
        if (atom?.__key === "rooms-list") return state.roomsQuery;
        if (atom?.__key === "bots-list") return state.botsQuery;
        return null;
      },
    }) as never,
);

vi.mock(
  import("./roomAtoms"),
  () =>
    ({
      roomEnvironment: {
        list: (input: unknown) => ({ __key: "rooms-list", input }),
      },
      botEnvironment: {
        list: (input: unknown) => ({ __key: "bots-list", input }),
      },
    }) as never,
);

vi.mock(import("./roomLabs"), () => ({ useRoomsLabsEnabled: () => true }));
vi.mock(
  import("../WorkspacePageHeader"),
  () =>
    ({
      WorkspacePageHeader: ({ children }: { readonly children?: unknown }) => (
        <header>{children as never}</header>
      ),
    }) as never,
);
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
vi.mock(
  import("./CreateRoomDialog"),
  () =>
    ({
      CreateRoomDialog: ({
        open,
        onCreated,
      }: {
        readonly open: boolean;
        readonly onCreated: (roomId: string) => void;
      }) =>
        open ? (
          <button type="button" onClick={() => onCreated("room:new")}>
            create-room-submit
          </button>
        ) : null,
    }) as never,
);
vi.mock(import("./AddMemberDialog"), () => ({ AddMemberDialog: () => null }) as never);
vi.mock(import("./RoomView"), () => ({ RoomView: () => null }) as never);
vi.mock(
  import("./BotConversationView"),
  () =>
    ({
      BotConversationView: ({ botId }: { readonly botId: string }) => (
        <div data-testid="bot-conversation">{botId}</div>
      ),
    }) as never,
);

import "~/index.css";
import { render } from "../../../test/render";
import { Route } from "../../routes/_chat.rooms";
import { RoomsPage } from "./RoomsPage";

const environmentId = EnvironmentId.make("env:two");

describe("RoomsPage", () => {
  it("navigates to the new room while keeping the environment and workspace area", async () => {
    state.search = { env: environmentId };
    state.params = {};
    state.navigations = [];
    state.links = [];
    state.roomsQuery = {
      data: { rooms: [] },
      error: null,
      isPending: false,
      refresh: state.refresh,
    };
    state.botsQuery = { data: { bots: [] }, error: null, isPending: false, refresh: state.refresh };
    await using screen = await render(<RoomsPage />);
    expect(screen).toBeDefined();
    expect(page.getByRole("button", { name: "Create Bot" }).elements()).toHaveLength(0);
    expect(state.links).toContainEqual({ to: "/bot-templates", search: { env: environmentId } });
    await userEvent.click(page.getByRole("button", { name: "Create room" }));
    await userEvent.click(page.getByRole("button", { name: "create-room-submit" }));
    expect(state.navigations).toEqual([
      { to: "/rooms/$roomId", params: { roomId: "room:new" }, search: { env: environmentId } },
    ]);
    expect(
      screen.container
        .querySelector('[data-workspace-area="rooms"]')
        ?.getAttribute("data-workspace-order"),
    ).toBe("1");
  });

  it("shows the loading state for the room content window", async () => {
    state.search = { env: environmentId };
    state.params = { roomId: "room:one" };
    state.roomsQuery = { data: null, error: null, isPending: true, refresh: state.refresh };
    state.botsQuery = { data: { bots: [] }, error: null, isPending: false, refresh: state.refresh };
    await using screen = await render(<RoomsPage />);
    expect(screen).toBeDefined();
    await expect.element(page.getByRole("status")).toHaveTextContent("Loading N9 Bots rooms…");
  });

  it("shows the error and Retry action for the room content window", async () => {
    state.search = { env: environmentId };
    state.params = { roomId: "room:one" };
    state.roomsQuery = {
      data: null,
      error: "Room request failed",
      isPending: false,
      refresh: state.refresh,
    };
    state.botsQuery = { data: { bots: [] }, error: null, isPending: false, refresh: state.refresh };
    await using screen = await render(<RoomsPage />);
    expect(screen).toBeDefined();
    await expect.element(page.getByRole("button", { name: "Retry" })).toBeVisible();
    expect(page.getByText("Room request failed").elements().length).toBeGreaterThanOrEqual(1);
    await userEvent.click(page.getByRole("button", { name: "Retry" }));
    expect(state.refresh).toHaveBeenCalled();
  });

  it("clears the selected room when switching environment", async () => {
    state.search = { env: environmentId };
    state.params = { roomId: "room:one" };
    state.navigations = [];
    state.roomsQuery = {
      data: { rooms: [] },
      error: null,
      isPending: false,
      refresh: state.refresh,
    };
    state.botsQuery = { data: { bots: [] }, error: null, isPending: false, refresh: state.refresh };
    await using screen = await render(<RoomsPage />);
    expect(screen).toBeDefined();
    await userEvent.click(page.getByRole("combobox", { name: "Environment" }));
    await userEvent.click(page.getByRole("option", { name: "One" }));
    expect(state.navigations).toEqual([
      { to: "/rooms", search: { env: EnvironmentId.make("env:one") }, replace: true },
    ]);
  });

  it("renders the Bot conversation window for the selected Bot", async () => {
    state.search = { env: environmentId, bot: "bot:scout" };
    state.params = {};
    state.roomsQuery = {
      data: { rooms: [] },
      error: null,
      isPending: false,
      refresh: state.refresh,
    };
    state.botsQuery = {
      data: {
        bots: [
          {
            botId: "bot:scout",
            name: "Scout",
            status: "active",
          },
        ],
      },
      error: null,
      isPending: false,
      refresh: state.refresh,
    };
    await using screen = await render(<RoomsPage />);
    expect(screen).toBeDefined();
    await expect.element(page.getByTestId("bot-conversation")).toHaveTextContent("bot:scout");
  });

  it("keeps the room sidebar title on one line at 1024x700", async () => {
    state.search = { env: environmentId };
    state.params = {};
    state.navigations = [];
    state.links = [];
    state.roomsQuery = {
      data: { rooms: [] },
      error: null,
      isPending: false,
      refresh: state.refresh,
    };
    state.botsQuery = { data: { bots: [] }, error: null, isPending: false, refresh: state.refresh };
    const previous = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1024, 700);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(previous.width, previous.height),
    };
    await using screen = await render(<RoomsPage />);
    expect(screen).toBeDefined();
    const aside = screen.container.querySelector('aside[aria-label="N9 Bots"]');
    expect(aside).not.toBeNull();
    const title = [...aside!.querySelectorAll("span")].find(
      (span) => span.textContent === "N9 Bots",
    );
    expect(title).toBeDefined();
    expect(title!.getBoundingClientRect().height).toBeLessThan(32);
    await expect.element(page.getByRole("button", { name: "Create room" })).toBeVisible();
    await expect.element(page.getByText("Bot templates")).toBeVisible();
  });

  it("redirects legacy ?room= links to the content window preserving env", () => {
    const options = Route.options as unknown as {
      readonly beforeLoad?: (input: {
        readonly location: { readonly searchStr: string };
      }) => unknown;
    };
    let caught: unknown;
    try {
      options.beforeLoad?.({ location: { searchStr: "room=room%3Aone&env=env%3Atwo" } });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeDefined();
    expect(caught).toMatchObject({
      options: {
        to: "/rooms/$roomId",
        params: { roomId: "room:one" },
        search: { env: "env:two" },
        replace: true,
      },
    });
  });

  it("narrows the room sidebar by container width at a wide viewport", async () => {
    state.search = { env: environmentId };
    state.params = {};
    state.navigations = [];
    state.links = [];
    state.roomsQuery = {
      data: { rooms: [] },
      error: null,
      isPending: false,
      refresh: state.refresh,
    };
    state.botsQuery = { data: { bots: [] }, error: null, isPending: false, refresh: state.refresh };
    const previous = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1440, 900);
    const container = document.createElement("div");
    container.style.width = "760px";
    container.style.height = "600px";
    await using screen = await render(<RoomsPage />, { container });
    const aside = screen.container.querySelector('aside[aria-label="N9 Bots"]');
    expect(aside).not.toBeNull();
    await expect.poll(() => Math.round(aside!.getBoundingClientRect().width)).toBe(208);
    await page.viewport(previous.width, previous.height);
  });
});
