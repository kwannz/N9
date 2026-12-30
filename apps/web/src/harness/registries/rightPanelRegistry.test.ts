import { describe, expect, it } from "vite-plus/test";

import { registerDefaultHarnessExtensions } from "../index";
import { BOT_MEMORY_EXTENSION_ID } from "../inspector/BotMemoryPanel";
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
      title: "Dummy",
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

  it("is idempotent when registering the same extension repeatedly", () => {
    const id = "test:idempotent-panel";
    const disposeA = registerRightPanelExtension({
      id,
      title: "Idempotent",
      component: DummyPanel,
    });
    const disposeB = registerRightPanelExtension({
      id,
      title: "Idempotent",
      component: DummyPanel,
    });
    try {
      const matching = listRightPanelExtensions().filter((entry) => entry.id === id);
      expect(matching).toHaveLength(1);
    } finally {
      disposeB();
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
