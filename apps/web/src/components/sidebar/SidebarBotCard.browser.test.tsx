// 职责：侧栏 Bot 卡片的浏览器组件测试：有 Bot 的卡片、空态、权限门控与图标折叠态。
// 边界：只测展示组件 SidebarBotCardView，数据与导航由 props 注入，不挂 RPC 或路由。
// 不变量：折叠态（data-collapsible=icon）名称不可见但头像按钮仍可点击并带可读标签。
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { SidebarBotCardView } from "./SidebarBotCard";
import type { SidebarBotCardModel } from "./sidebarBotCards.logic";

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
      <SidebarBotCardView
        cards={[working, card({})]}
        onOpen={onOpen}
        onOpenAll={() => {}}
        onAddBot={() => {}}
        canCreate={true}
      />,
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

  it("caps the list at three and links the rest to the bots page", async () => {
    const onOpenAll = vi.fn();
    const cards = ["a", "b", "c", "d", "e"].map((name) =>
      card({ botId: name, name, initial: name }),
    );
    await using screen = await render(
      <SidebarBotCardView
        cards={cards}
        onOpen={() => {}}
        onOpenAll={onOpenAll}
        onAddBot={() => {}}
        canCreate={true}
      />,
    );
    expect(screen.container.querySelectorAll("button[data-bot-status]")).toHaveLength(3);
    const all = [...screen.container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("All bots"),
    );
    expect(all?.textContent).toContain("+2");
    await act(() => all!.click());
    expect(onOpenAll).toHaveBeenCalledOnce();
  });

  it("offers an add-bot action when there are no bots", async () => {
    const onAddBot = vi.fn();
    await using screen = await render(
      <SidebarBotCardView
        cards={[]}
        onOpen={() => {}}
        onOpenAll={() => {}}
        onAddBot={onAddBot}
        canCreate={true}
      />,
    );
    expect(screen.container.querySelector("[data-testid=sidebar-bot-card-empty]")).not.toBeNull();
    expect(screen.container.textContent).toContain("No bots yet");
    const addButton = page.getByRole("button", { name: "Add bot" });
    await expect.element(addButton).toBeVisible();
    await userEvent.click(addButton);
    expect(onAddBot).toHaveBeenCalledOnce();
  });

  it("keeps the add-bot action visible when bots already exist", async () => {
    const onAddBot = vi.fn();
    await using _screen = await render(
      <SidebarBotCardView
        cards={[card({})]}
        onOpen={() => {}}
        onOpenAll={() => {}}
        onAddBot={onAddBot}
        canCreate={true}
      />,
    );
    const addButton = page.getByRole("button", { name: "Add bot" });
    await expect.element(addButton).toBeVisible();
    await userEvent.click(addButton);
    expect(onAddBot).toHaveBeenCalledOnce();
  });

  it("hides the add-bot action without the create permission", async () => {
    await using _screen = await render(
      <SidebarBotCardView
        cards={[card({})]}
        onOpen={() => {}}
        onOpenAll={() => {}}
        onAddBot={() => {}}
        canCreate={false}
      />,
    );
    expect(page.getByRole("button", { name: "Add bot" }).elements()).toHaveLength(0);
  });

  it("hides the add-bot action in the empty state without permission", async () => {
    await using _screen = await render(
      <SidebarBotCardView
        cards={[]}
        onOpen={() => {}}
        onOpenAll={() => {}}
        onAddBot={() => {}}
        canCreate={false}
      />,
    );
    expect(page.getByRole("button", { name: "Add bot" }).elements()).toHaveLength(0);
  });

  it("shows only the avatar in an icon-collapsed sidebar", async () => {
    await using screen = await render(
      <div className="group" data-collapsible="icon">
        <SidebarBotCardView
          cards={[card({})]}
          onOpen={() => {}}
          onOpenAll={() => {}}
          onAddBot={() => {}}
          canCreate={true}
        />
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
        <SidebarBotCardView
          cards={[card({})]}
          onOpen={() => {}}
          onOpenAll={() => {}}
          onAddBot={() => {}}
          canCreate={true}
        />
      </div>,
    );
    const name = screen.container.querySelector<HTMLElement>("[data-testid=sidebar-bot-name]")!;
    expect(name.offsetParent).not.toBeNull();
  });
});
