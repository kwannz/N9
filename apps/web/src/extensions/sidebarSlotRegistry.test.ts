import { describe, expect, it } from "vite-plus/test";

import { getSidebarSlotContributions, registerSidebarSlot } from "./sidebarSlotRegistry";

describe("sidebarSlotRegistry", () => {
  it("returns an empty list when no contributions are registered", () => {
    expect(getSidebarSlotContributions("top-nav")).toEqual([]);
    expect(getSidebarSlotContributions("bottom-nav")).toEqual([]);
  });

  it("sorts contributions by ascending order and isolates slots", () => {
    const disposeC = registerSidebarSlot({
      id: "third",
      slot: "top-nav",
      order: 30,
      render: () => "third",
    });
    const disposeA = registerSidebarSlot({
      id: "first",
      slot: "top-nav",
      order: 10,
      render: () => "first",
    });
    const disposeB = registerSidebarSlot({
      id: "second",
      slot: "top-nav",
      order: 20,
      render: () => "second",
    });
    const disposeBottom = registerSidebarSlot({
      id: "bottom-only",
      slot: "bottom-nav",
      order: 1,
      render: () => "bottom",
    });
    try {
      expect(getSidebarSlotContributions("top-nav").map((entry) => entry.id)).toEqual([
        "first",
        "second",
        "third",
      ]);
      expect(getSidebarSlotContributions("bottom-nav").map((entry) => entry.id)).toEqual([
        "bottom-only",
      ]);
    } finally {
      disposeBottom();
      disposeB();
      disposeA();
      disposeC();
    }
    expect(getSidebarSlotContributions("top-nav")).toEqual([]);
    expect(getSidebarSlotContributions("bottom-nav")).toEqual([]);
  });

  it("ref-counts idempotent duplicate registrations so disposing one handle preserves the other", () => {
    const render = () => "same";
    const disposeA = registerSidebarSlot({ id: "dup", slot: "top-nav", order: 5, render });
    const disposeB = registerSidebarSlot({ id: "dup", slot: "top-nav", order: 5, render });
    try {
      expect(getSidebarSlotContributions("top-nav")).toHaveLength(1);
      disposeB();
      disposeB();
      expect(getSidebarSlotContributions("top-nav")).toHaveLength(1);
    } finally {
      disposeA();
    }
    expect(getSidebarSlotContributions("top-nav")).toEqual([]);
  });
});
