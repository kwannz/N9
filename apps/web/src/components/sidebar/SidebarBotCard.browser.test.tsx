// 职责：侧栏功能卡片与独立 Bots / Rooms 板块的浏览器组件测试：全量 Bot/房间展示（无 3 条截断）、+ 新建按钮、可折叠已归档房间与图标折叠态。
// 边界：只测展示组件，数据与导航由 props 注入，不挂 RPC 或路由。
// 不变量：折叠态（data-collapsible=icon）名称不可见但头像按钮仍可点击并带可读标签。
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { SidebarBotCardView } from "./SidebarBotCard";
import type { SidebarBotCardModel, SidebarRoomRowModel } from "./sidebarBotCards.logic";
import { toastManager } from "../ui/toast";
import { SidebarFunctionCardView } from "./SidebarFunctionCard";

const card = (overrides: Partial<SidebarBotCardModel>): SidebarBotCardModel => ({
  botId: "bot-1",
  name: "leon",
  initial: "L",
  description: "Runs SEO and ops",
  status: "idle",
  activeCount: 0,
  roomId: "room-1",
  threadId: null,
  ...overrides,
});

const room = (overrides: Partial<SidebarRoomRowModel>): SidebarRoomRowModel => ({
  roomId: "room-1",
  name: "Release room",
  status: "idle",
  paused: false,
  archived: false,
  ...overrides,
});

const section = {
  rooms: [],
  archivedRooms: [],
  expanded: true,
  onToggle: () => {},
  roomsExpanded: true,
  onToggleRooms: () => {},
  onOpen: () => {},
  onOpenAll: () => {},
  onOpenRoom: () => {},
};

const functions = {
  onBackdrop: true,
  buildReportUrl: () => "https://example.invalid",
  onUploadReport: () => Promise.reject(new Error("unused")),
};

describe("SidebarBotCardView", () => {
  it("shows each bot's name, status, task count and description, and opens it on click", async () => {
    const onOpen = vi.fn();
    const working = card({
      botId: "bot-2",
      name: "release",
      initial: "R",
      status: "working",
      activeCount: 2,
    });
    await using screen = await render(
      <SidebarBotCardView {...section} cards={[working, card({})]} onOpen={onOpen} />,
    );
    const buttons = screen.container.querySelectorAll<HTMLButtonElement>("button[data-bot-status]");
    expect([...buttons].map((button) => button.dataset.botStatus)).toEqual(["working", "idle"]);
    expect(buttons[0]!.textContent).toContain("release");
    expect(buttons[0]!.textContent).toContain("Working");
    expect(buttons[0]!.textContent).toContain("2");
    expect(buttons[1]!.textContent).toContain("Runs SEO and ops");
    await act(() => buttons[0]!.click());
    expect(onOpen).toHaveBeenCalledWith(working);
  });

  it("shows all active bots without 3-row truncation and exposes section + create buttons", async () => {
    const onAddBot = vi.fn();
    const onNewRoom = vi.fn();
    const cards = ["a", "b", "c", "d", "e"].map((name) =>
      card({ botId: name, name, initial: name }),
    );
    await using screen = await render(
      <SidebarBotCardView {...section} cards={cards} onAddBot={onAddBot} onNewRoom={onNewRoom} />,
    );
    expect(screen.container.querySelectorAll("button[data-bot-status]")).toHaveLength(5);
    await userEvent.click(page.getByRole("button", { name: "New Bot" }));
    expect(onAddBot).toHaveBeenCalledOnce();
    await userEvent.click(page.getByRole("button", { name: "New room" }));
    expect(onNewRoom).toHaveBeenCalledOnce();
  });

  it("lists all active rooms and keeps archived rooms in a collapsible subsection", async () => {
    const onOpenRoom = vi.fn();
    const rooms = ["a", "b", "c", "d"].map((name) => room({ roomId: name, name }));
    const archived = [room({ roomId: "old", name: "Old archive", archived: true, paused: true })];
    await using screen = await render(
      <SidebarBotCardView
        {...section}
        cards={[]}
        rooms={rooms}
        archivedRooms={archived}
        onOpenRoom={onOpenRoom}
      />,
    );
    expect(screen.container.textContent).toContain("No bots yet");
    expect(screen.container.querySelectorAll("button[data-room-status]")).toHaveLength(4);
    await userEvent.click(page.getByRole("button", { name: "Open room b" }));
    expect(onOpenRoom).toHaveBeenCalledWith(rooms[1]);
    expect(page.getByRole("button", { name: "Open room Old archive" }).elements()).toHaveLength(0);
    await userEvent.click(page.getByRole("button", { name: /^Archived/ }));
    await expect.element(page.getByRole("button", { name: "Open room Old archive" })).toBeVisible();
  });

  it("folds to its heading and still says when something needs the person", async () => {
    await using screen = await render(
      <SidebarBotCardView {...section} cards={[card({ status: "attention" })]} expanded={false} />,
    );
    expect(
      screen.container.querySelector<HTMLElement>("[data-bot-status]")!.offsetParent,
    ).toBeNull();
    await expect.element(page.getByRole("button", { name: "Bots Needs you" })).toBeVisible();
  });

  it("shows only the avatar in an icon-collapsed sidebar", async () => {
    await using screen = await render(
      <div className="group" data-collapsible="icon">
        <SidebarBotCardView {...section} cards={[card({})]} />
      </div>,
    );
    const name = screen.container.querySelector<HTMLElement>("[data-testid=sidebar-bot-name]")!;
    const button = screen.container.querySelector<HTMLButtonElement>("button[data-bot-status]")!;
    expect(name.offsetParent).toBeNull();
    expect(button.offsetWidth).toBeGreaterThan(0);
    expect(button.getAttribute("aria-label")).toBe("Open leon");
  });

  it("shows the name when the sidebar is expanded (witness for the collapsed check)", async () => {
    await using screen = await render(
      <div className="group" data-collapsible="">
        <SidebarBotCardView {...section} cards={[card({})]} />
      </div>,
    );
    const name = screen.container.querySelector<HTMLElement>("[data-testid=sidebar-bot-name]")!;
    expect(name.offsetParent).not.toBeNull();
  });
});

describe("SidebarFunctionCardView", () => {
  it("renders only the lightweight GitHub error report entry without duplicated bot/room create buttons", async () => {
    await using _screen = await render(<SidebarFunctionCardView {...functions} />);
    expect(page.getByRole("button", { name: "Add bot" }).elements()).toHaveLength(0);
    expect(page.getByRole("button", { name: "New room" }).elements()).toHaveLength(0);
    await expect
      .element(page.getByRole("button", { name: "Report error to GitHub" }))
      .toBeVisible();
  });

  it("returns quietly without opening fallback URL or warning toast when preview upload is cancelled", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const toastSpy = vi.spyOn(toastManager, "add");
    try {
      const onUploadReport = vi.fn().mockResolvedValue({
        uploaded: false,
        reason: "cancelled" as const,
        fallbackUrl: "https://github.com/example/fallback",
        collectedServerFailures: 0,
      });
      await using _screen = await render(
        <SidebarFunctionCardView {...functions} onUploadReport={onUploadReport} />,
      );
      await userEvent.click(page.getByRole("button", { name: "Report error to GitHub" }));
      await vi.waitFor(() => {
        expect(onUploadReport).toHaveBeenCalledOnce();
      });
      // Wait for the microtask chain (.then/.finally) to finish re-enabling the button.
      await expect
        .element(page.getByRole("button", { name: "Report error to GitHub" }))
        .toBeEnabled();
      expect(openSpy).not.toHaveBeenCalled();
      expect(toastSpy).not.toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
      toastSpy.mockRestore();
    }
  });
});
