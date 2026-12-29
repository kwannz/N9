import { useState } from "react";
import { redirect, useLocation } from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../test/render";
import { useCommitOnBlur } from "../hooks/useCommitOnBlur";
import { AppRouteModal } from "./AppRouteModal";
import { N9Wordmark } from "./N9Wordmark";
import { SidebarStageBackdrop } from "./SidebarStageBackdrop";
import { SidebarBrandWidthProbe } from "./sidebar/SidebarChrome";
import { Popover, PopoverPopup, PopoverTrigger } from "./ui/popover";
import { RefreshIcon } from "./ui/refresh-icon";

vi.mock("./chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));

function CommitOnBlurField({ onCommit }: { onCommit: (next: string) => void }) {
  return <input aria-label="Instructions" {...useCommitOnBlur("", onCommit)} />;
}

describe("AppRouteModal", () => {
  it("commits a focused field when Esc closes it", async () => {
    const onCommit = vi.fn();
    await using _screen = await render(
      <AppRouteModal label="Settings">
        <CommitOnBlurField onCommit={onCommit} />
      </AppRouteModal>,
      { router: "/settings/general" },
    );

    await page.getByRole("textbox", { name: "Instructions" }).fill("Keep titles short");
    await userEvent.keyboard("{Escape}");

    expect(onCommit).toHaveBeenCalledWith("Keep titles short");
  });

  // regression: #42075. Navigation: Back (mod+[) leaves the Settings route without closing the dialog.
  it("commits a focused field when the route goes back", async () => {
    const onCommit = vi.fn();
    function SettingsRoute() {
      const pathname = useLocation({ select: (location) => location.pathname });
      return pathname.startsWith("/settings") ? (
        <AppRouteModal label="Settings">
          <CommitOnBlurField onCommit={onCommit} />
        </AppRouteModal>
      ) : null;
    }
    await using screen = await render(<SettingsRoute />, { router: "/" });
    // The app redirects /settings, and the router skips onBeforeNavigate after a redirect.
    screen.router!.routeTree.update({
      beforeLoad: ({ location }: { location: { pathname: string } }) => {
        if (location.pathname === "/settings") throw redirect({ to: "/settings/general" });
      },
    });
    await screen.router!.navigate({ to: "/settings" });

    await page.getByRole("textbox", { name: "Instructions" }).fill("Keep titles short");
    screen.router!.history.back();

    await expect.element(page.getByRole("dialog", { name: "Settings" })).not.toBeInTheDocument();
    expect(onCommit).toHaveBeenCalledWith("Keep titles short");
  });

  it("uses a non-blurring backdrop and pauses background sidebar animations only for modals", async () => {
    function ShellWithSettings() {
      const pathname = useLocation({ select: (location) => location.pathname });
      const [popoverOpen, setPopoverOpen] = useState(false);
      return (
        <>
          <div data-testid="sidebar-shell" className="relative h-48 w-64">
            <SidebarStageBackdrop variant="cycle" />
            <span className="n9-brand inline-flex items-center gap-1.5">
              <N9Wordmark className="size-7" />
              N9
            </span>
            <span data-testid="bg-status" className="motion-safe:animate-status-pulse" />
            <RefreshIcon data-testid="bg-refresh" refreshing />
            <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
              <PopoverTrigger>Toggle details</PopoverTrigger>
              <PopoverPopup aria-label="Status details">Details</PopoverPopup>
            </Popover>
          </div>
          <div data-testid="probe-wrapper">
            <SidebarBrandWidthProbe isElectron={false} onWidthChange={() => {}} />
          </div>
          {pathname.startsWith("/settings") ? (
            <AppRouteModal label="Settings">
              <span data-testid="modal-status" className="motion-safe:animate-status-pulse" />
            </AppRouteModal>
          ) : null}
        </>
      );
    }

    await using screen = await render(<ShellWithSettings />, { router: "/" });

    const sidebarShell = screen.container.querySelector<HTMLElement>(
      '[data-testid="sidebar-shell"]',
    )!;
    const bgRefresh = screen.container.querySelector<SVGSVGElement>('[data-testid="bg-refresh"]')!;
    const probeWrapper = screen.container.querySelector<HTMLElement>(
      '[data-testid="probe-wrapper"]',
    )!;

    // The hidden width-measurement probe must not run infinite CSS animations.
    expect(probeWrapper.getAnimations({ subtree: true })).toEqual([]);

    // Visible sidebar artwork, brand, and refresh-spinner animations run before any modal opens.
    await vi.waitFor(() => {
      const initialAnimations = sidebarShell.getAnimations({ subtree: true });
      expect(initialAnimations.length).toBeGreaterThanOrEqual(7);
      expect(initialAnimations.every((animation) => animation.playState === "running")).toBe(true);
      expect(bgRefresh.getAnimations().some((animation) => animation.playState === "running")).toBe(
        true,
      );
    });

    // A non-modal Popover sets data-base-ui-inert on siblings but must not pause background animations.
    await userEvent.click(screen.getByRole("button", { name: "Toggle details" }));
    await expect.element(page.getByRole("dialog", { name: "Status details" })).toBeVisible();
    expect(screen.container.hasAttribute("data-base-ui-inert")).toBe(true);
    expect(
      sidebarShell
        .getAnimations({ subtree: true })
        .every((animation) => animation.playState === "running"),
    ).toBe(true);
    expect(bgRefresh.getAnimations().some((animation) => animation.playState === "running")).toBe(
      true,
    );

    await userEvent.keyboard("{Escape}");
    await expect
      .element(page.getByRole("dialog", { name: "Status details" }))
      .not.toBeInTheDocument();

    await screen.router!.navigate({ to: "/settings/general" });
    await expect.element(page.getByRole("dialog", { name: "Settings" })).toBeVisible();

    const backdrop = document.querySelector<HTMLElement>('[data-slot="dialog-backdrop"]');
    expect(backdrop).not.toBeNull();
    expect(getComputedStyle(backdrop!).backdropFilter).toBe("none");

    await vi.waitFor(() => {
      const backgroundAnimations = sidebarShell.getAnimations({ subtree: true });
      expect(backgroundAnimations.length).toBeGreaterThanOrEqual(7);
      expect(backgroundAnimations.every((animation) => animation.playState === "paused")).toBe(
        true,
      );
    });

    // Animations inside the modal itself remain active.
    const modalStatus = document.querySelector<HTMLElement>('[data-testid="modal-status"]')!;
    expect(
      modalStatus
        .getAnimations({ subtree: true })
        .some((animation) => animation.playState === "running"),
    ).toBe(true);

    // Closing the modal resumes background sidebar animations.
    await expect.element(page.getByRole("dialog", { name: "Settings" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("dialog", { name: "Settings" })).not.toBeInTheDocument();

    await vi.waitFor(() => {
      const resumedAnimations = sidebarShell.getAnimations({ subtree: true });
      expect(resumedAnimations.every((animation) => animation.playState === "running")).toBe(true);
    });
  });
});
