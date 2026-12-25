import { describe, expect, it } from "vite-plus/test";

import { resolveComposerControlsOwnership } from "./composerControlsOwnership";

const base = {
  matchesDefault: true,
  fullAccess: false,
  shownInStrip: false,
  collapsed: false,
  measuredHiddenBlockCount: 0,
};

describe("resolveComposerControlsOwnership", () => {
  it("shows a labelled chip that owns composer.mode when the mode differs", () => {
    const result = resolveComposerControlsOwnership({ ...base, matchesDefault: false });
    expect(result).toMatchObject({
      accessDisplay: "label",
      showModeBlock: true,
      pickerOwnsModeShortcut: false,
    });
  });

  it("always gives full access a control outside the model picker", () => {
    for (const matchesDefault of [true, false]) {
      for (const collapsed of [true, false]) {
        for (const measuredHiddenBlockCount of [0, 1]) {
          const result = resolveComposerControlsOwnership({
            matchesDefault,
            fullAccess: true,
            shownInStrip: false,
            collapsed,
            measuredHiddenBlockCount,
          });
          expect(result).toMatchObject({
            showModeBlock: true,
            overflowShowsPermissions: measuredHiddenBlockCount > 0,
            pickerOwnsModeShortcut: false,
          });
        }
      }
    }
  });
});
