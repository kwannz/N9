import { msg } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import { registerDefaultHarnessExtensions } from "../harness";
import { BOT_MEMORY_EXTENSION_ID } from "../harness/inspector/BotMemoryPanel";
import {
  getRightPanelExtension,
  listRightPanelExtensions,
  registerRightPanelExtension,
  type ExtensionPanelProps,
} from "./rightPanelRegistry";

function DummyPanel(_props: ExtensionPanelProps) {
  return null;
}

describe("rightPanelRegistry", () => {
  it("registers, retrieves, lists, and unregisters extensions", () => {
    const id = "test:dummy-panel";
    const unregister = registerRightPanelExtension({
      id,
      title: msg("Dummy"),
      component: DummyPanel,
    });
    try {
      expect(getRightPanelExtension(id)?.id).toBe(id);
      expect(listRightPanelExtensions().some((entry) => entry.id === id)).toBe(true);
    } finally {
      unregister();
    }
    expect(getRightPanelExtension(id)).toBeUndefined();
  });

  it("ref-counts idempotent duplicate registrations so disposing one handle keeps the other active", () => {
    const id = "test:idempotent-panel";
    const title = msg("Idempotent");
    const disposeA = registerRightPanelExtension({
      id,
      title,
      component: DummyPanel,
    });
    const disposeB = registerRightPanelExtension({
      id,
      title,
      component: DummyPanel,
    });
    try {
      expect(listRightPanelExtensions().filter((entry) => entry.id === id)).toHaveLength(1);
      // Disposing B (even twice) must not remove A's active registration.
      disposeB();
      disposeB();
      expect(getRightPanelExtension(id)?.id).toBe(id);
    } finally {
      disposeA();
    }
    expect(getRightPanelExtension(id)).toBeUndefined();
  });

  it("registers built-in harness:bot-memory idempotently via registerDefaultHarnessExtensions", () => {
    registerDefaultHarnessExtensions();
    registerDefaultHarnessExtensions();
    const matching = listRightPanelExtensions().filter(
      (entry) => entry.id === BOT_MEMORY_EXTENSION_ID,
    );
    expect(matching).toHaveLength(1);
  });
});
