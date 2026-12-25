/**
 * Where the permissions chip shows, whether the mode block overflows, and which control answers
 * the composer.mode shortcut. The model picker's footer always holds Permissions, so the chip
 * only shows while the mode differs from the default, or is full access, which always stays in
 * sight. The rule: composer.mode has one target.
 */
export function resolveComposerControlsOwnership(input: {
  readonly matchesDefault: boolean;
  readonly fullAccess: boolean;
  /** The strip under a new thread already holds a permissions control. */
  readonly shownInStrip: boolean;
  readonly collapsed: boolean;
  /** How many trailing blocks the width measurement moved into the overflow menu. */
  readonly measuredHiddenBlockCount: number;
}) {
  const accessDisplay =
    input.shownInStrip || (input.matchesDefault && !input.fullAccess)
      ? ("hidden" as const)
      : input.collapsed
        ? ("icon" as const)
        : ("label" as const);
  const showModeBlock = accessDisplay !== "hidden";
  const modeHidden = showModeBlock && input.measuredHiddenBlockCount > 0;
  const hiddenBlockIds = modeHidden ? (["mode"] as const) : ([] as const);
  const overflowShowsPermissions = modeHidden;
  return {
    accessDisplay,
    showModeBlock,
    hiddenBlockCount: hiddenBlockIds.length,
    hiddenBlockIds,
    overflowShowsPermissions,
    /** Without a visible chip or an overflow menu holding it, the model picker answers composer.mode. */
    pickerOwnsModeShortcut: !overflowShowsPermissions && (accessDisplay === "hidden" || modeHidden),
  };
}
