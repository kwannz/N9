// 职责：侧栏 Bots 分区的浏览器组件测试：Bot 行、空态、折叠、天空图裁切与图标折叠态。
// 边界：只测展示组件 SidebarBotCardView，数据与导航由 props 注入，不挂 RPC 或路由。
// 不变量：折叠态（data-collapsible=icon）名称不可见但头像按钮仍可点击并带可读标签。
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { toastManager } from "../ui/toast";
import { SidebarBotCardView } from "./SidebarBotCard";
import type { SidebarBotCardModel } from "./sidebarBotCards.logic";
import { SidebarFunctionCardView } from "./SidebarFunctionCard";

const card = (overrides: Partial<SidebarBotCardModel>): SidebarBotCardModel => ({
  botId: "bot-1",
  name: "leon",
  initial: "L",
  description: "Runs SEO and ops",
  status: "idle",
  activeCount: 0,
  roomId: "room-1",
  ...overrides,
});

const setup = () => localStorage.clear();

describe("SidebarBotCardView", () => {
  it("shows each bot's name, status, task count and description, and opens it on click", async () => {
    setup();
    const onOpen = vi.fn();
    const working = card({
      botId: "bot-2",
      name: "release",
      initial: "R",
      status: "working",
      activeCount: 2,
    });
    await using screen = await render(
      <SidebarBotCardView cards={[working, card({})]} onOpen={onOpen} onOpenAll={() => {}} />,
    );
    const buttons = screen.container.querySelectorAll<HTMLButtonElement>("button[data-bot-status]");
    expect([...buttons].map((button) => button.dataset.botStatus)).toEqual(["working", "idle"]);
    expect(buttons[0]!.textContent).toContain("release");
    expect(buttons[0]!.textContent).toContain("Working");
    expect(buttons[0]!.textContent).toContain("2");
    expect(buttons[1]!.textContent).toContain("Runs SEO and ops");
    expect(buttons[0]!.getAttribute("aria-label")).toBe("Open release, Working, 2 active");
    await act(() => buttons[0]!.click());
    expect(onOpen).toHaveBeenCalledWith(working);
  });

  it("caps the list at three and links the rest to the bots page", async () => {
    setup();
    const onOpenAll = vi.fn();
    const cards = ["a", "b", "c", "d", "e"].map((name) =>
      card({ botId: name, name, initial: name }),
    );
    await using screen = await render(
      <SidebarBotCardView cards={cards} onOpen={() => {}} onOpenAll={onOpenAll} />,
    );
    expect(screen.container.querySelectorAll("button[data-bot-status]")).toHaveLength(3);
    const all = [...screen.container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("All bots"),
    );
    expect(all?.textContent).toContain("+2");
    await act(() => all!.click());
    expect(onOpenAll).toHaveBeenCalledOnce();
  });

  it("offers to create a bot and to report an error when there are no bots", async () => {
    setup();
    const onNewBot = vi.fn();
    await using screen = await render(
      <SidebarBotCardView
        cards={[]}
        loadError="offline"
        onOpen={() => {}}
        onOpenAll={() => {}}
        onNewBot={onNewBot}
      />,
    );
    const empty = screen.container.querySelector("[data-testid=sidebar-bot-card-empty]")!;
    expect(empty.textContent).toContain("Could not load bots");
    expect(empty.querySelector("[data-testid=sidebar-report-github-button]")).not.toBeNull();
    await act(() => empty.querySelector<HTMLButtonElement>("button")!.click());
    expect(onNewBot).toHaveBeenCalledOnce();
  });

  it("ends the artwork under the first row, or under the header once collapsed", async () => {
    setup();
    await using screen = await render(
      <div>
        <div>
          <div className="sidebar-stage-backdrop" />
        </div>
        <SidebarBotCardView cards={[card({})]} onOpen={() => {}} onOpenAll={() => {}} onBackdrop />
      </div>,
    );
    const section = screen.container.querySelector<HTMLElement>("[data-testid=sidebar-bot-card]")!;
    const row = section.querySelector<HTMLElement>("button[data-bot-status]")!;
    const header = section.querySelector<HTMLElement>("[data-testid=sidebar-section-bots]")!;
    const scrim = () => Number.parseFloat(getComputedStyle(section, "::before").height);
    const top = section.getBoundingClientRect().top;
    expect(section.dataset.sidebarArt).toBe("bot");
    expect(scrim()).toBeCloseTo(row.getBoundingClientRect().bottom - top, 0);
    await act(() => header.querySelector<HTMLButtonElement>("button")!.click());
    expect(section.dataset.sidebarArt).toBe("header");
    expect(section.querySelector("button[data-bot-status]")).toBeNull();
    expect(scrim()).toBeCloseTo(header.getBoundingClientRect().bottom - top, 0);
  });

  it("shows only the avatar in an icon-collapsed sidebar", async () => {
    setup();
    await using screen = await render(
      <div className="group" data-collapsible="icon">
        <SidebarBotCardView cards={[card({})]} onOpen={() => {}} onOpenAll={() => {}} />
      </div>,
    );
    const name = screen.container.querySelector<HTMLElement>("[data-testid=sidebar-bot-name]")!;
    const button = screen.container.querySelector<HTMLButtonElement>("button[data-bot-status]")!;
    expect(name.offsetParent).toBeNull();
    expect(button.offsetWidth).toBeGreaterThan(0);
    expect(button.getAttribute("aria-label")).toBe("Open leon, Idle");
  });

  it("shows the name when the sidebar is expanded (witness for the collapsed check)", async () => {
    setup();
    await using screen = await render(
      <div className="group" data-collapsible="">
        <SidebarBotCardView cards={[card({})]} onOpen={() => {}} onOpenAll={() => {}} />
      </div>,
    );
    const name = screen.container.querySelector<HTMLElement>("[data-testid=sidebar-bot-name]")!;
    expect(name.offsetParent).not.toBeNull();
  });
});

const functionCardDefaults = {
  onBackdrop: true,
  onAddBot: () => {},
  onNewRoom: () => {},
  buildReportUrl: () => "https://example.invalid",
  onUploadReport: () => Promise.reject(new Error("unused")),
};

describe("SidebarFunctionCardView", () => {
  it("runs its actions and leaves out the ones the person may not use", async () => {
    const onAddBot = vi.fn();
    const onNewRoom = vi.fn();
    await using screen = await render(
      <SidebarFunctionCardView
        {...functionCardDefaults}
        onAddBot={onAddBot}
        onNewRoom={onNewRoom}
      />,
    );
    await userEvent.click(page.getByRole("button", { name: "Add bot" }));
    expect(onAddBot).toHaveBeenCalledOnce();
    await userEvent.click(page.getByRole("button", { name: "New room" }));
    expect(onNewRoom).toHaveBeenCalledOnce();
    await screen.rerender(
      <SidebarFunctionCardView {...functionCardDefaults} onAddBot={null} onNewRoom={null} />,
    );
    expect(page.getByRole("button", { name: "Add bot" }).elements()).toHaveLength(0);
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
        <SidebarFunctionCardView {...functionCardDefaults} onUploadReport={onUploadReport} />,
      );
      await userEvent.click(page.getByRole("button", { name: "Report error to GitHub" }));
      await vi.waitFor(() => {
        expect(onUploadReport).toHaveBeenCalledOnce();
      });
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
