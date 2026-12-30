import "~/index.css";

import { describe, expect, it } from "vite-plus/test";

import { render } from "../../test/render";
import { SidebarExtensionSlot, registerSidebarSlot } from "./sidebarSlotRegistry";

describe("SidebarExtensionSlot", () => {
  it("renders null with zero DOM nodes when no contributions are registered", async () => {
    await using screen = await render(<SidebarExtensionSlot slot="top-nav" />, {
      router: false, // Slot renders plain fragments without router context.
    });
    expect(screen.container.innerHTML).toBe("");
  });

  it("renders registered contributions in order across top-nav and bottom-nav", async () => {
    const disposeSecond = registerSidebarSlot({
      id: "slot-second",
      slot: "top-nav",
      order: 20,
      render: () => <div data-testid="slot-item">Second</div>,
    });
    const disposeFirst = registerSidebarSlot({
      id: "slot-first",
      slot: "top-nav",
      order: 10,
      render: () => <div data-testid="slot-item">First</div>,
    });
    const disposeBottom = registerSidebarSlot({
      id: "slot-bottom",
      slot: "bottom-nav",
      order: 5,
      render: () => <div data-testid="bottom-slot-item">Bottom</div>,
    });
    using _cleanup = {
      [Symbol.dispose]: () => {
        disposeBottom();
        disposeFirst();
        disposeSecond();
      },
    };

    await using screen = await render(
      <>
        <SidebarExtensionSlot slot="top-nav" />
        <SidebarExtensionSlot slot="bottom-nav" />
      </>,
      {
        router: false, // Slot renders plain fragments without router context.
      },
    );
    const topItems = [...screen.container.querySelectorAll('[data-testid="slot-item"]')].map(
      (element) => element.textContent,
    );
    const bottomItems = [
      ...screen.container.querySelectorAll('[data-testid="bottom-slot-item"]'),
    ].map((element) => element.textContent);
    expect(topItems).toEqual(["First", "Second"]);
    expect(bottomItems).toEqual(["Bottom"]);
  });
});
