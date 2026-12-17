import { assert, describe, it } from "vite-plus/test";

import { N9_PIERRE_ICONS } from "./pierre-icons";

describe("Pierre file icons", () => {
  it("ships every custom icon referenced by the extended resolver", () => {
    const customIconNames = new Set(
      [
        ...Object.values(N9_PIERRE_ICONS.byFileName),
        ...Object.values(N9_PIERRE_ICONS.byFileExtension),
      ].filter((name) => name.startsWith("n9-")),
    );
    for (const iconName of customIconNames) {
      assert.include(N9_PIERRE_ICONS.spriteSheet, `id="${iconName}"`);
    }
  });
});
