import * as Schema from "effect/Schema";

export const ComputerUsePermissionId = Schema.Literals(["accessibility", "screenshots"]);
export type ComputerUsePermissionId = typeof ComputerUsePermissionId.Type;

export const ComputerUsePermission = Schema.Struct({
  id: ComputerUsePermissionId,
  granted: Schema.Boolean,
});
export type ComputerUsePermission = typeof ComputerUsePermission.Type;

/**
 * What the environment's own machine can do, not the client's. `unavailable` carries why, in
 * words a person can act on. `permissions` is empty where the OS has no permission to grant.
 */
export const ComputerUseStatus = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("available"),
    platform: Schema.Literals(["darwin", "linux", "win32"]),
    permissions: Schema.Array(ComputerUsePermission),
    /** macOS reports Accessibility as missing behind the lock screen, so a denial then says nothing. */
    sessionLocked: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    state: Schema.Literal("unavailable"),
    reason: Schema.String,
  }),
]);
export type ComputerUseStatus = typeof ComputerUseStatus.Type;

export const ComputerUseOpenPermissionsInput = Schema.Struct({
  id: Schema.optional(ComputerUsePermissionId),
  /** Opens nothing when the named permission is already granted. */
  skipGranted: Schema.optional(Schema.Boolean),
  /** The UI language of the app that asks, as a BCP 47 tag. The window falls back to English. */
  locale: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
});
export type ComputerUseOpenPermissionsInput = typeof ComputerUseOpenPermissionsInput.Type;

export const ComputerUseOpenPermissionsResult = Schema.Struct({
  openedSettings: Schema.Boolean,
  launchedHelper: Schema.Boolean,
  /** Queued behind another setup window; a newer request or a reset may replace it. */
  launchQueued: Schema.optionalKey(Schema.Boolean),
  nextStep: Schema.NullOr(Schema.String),
});
export type ComputerUseOpenPermissionsResult = typeof ComputerUseOpenPermissionsResult.Type;

export const ComputerUseErrorCode = Schema.Literals([
  "app_not_found",
  "app_blocked",
  "app_launch_failed",
  "system_shortcut_blocked",
  "window_not_found",
  "window_not_focused",
  "background_unavailable",
  "window_stale",
  "provider_incompatible",
  "unsupported_capability",
  "permission_denied",
  "screen_locked",
  "element_not_found",
  "element_not_clickable",
  "element_not_enabled",
  "action_not_supported",
  "value_not_settable",
  "invalid_argument",
  "action_timeout",
  "wait_timeout",
  "verification_failed",
  "screenshot_failed",
  "accessibility_error",
]);
export type ComputerUseErrorCode = typeof ComputerUseErrorCode.Type;

export class ComputerUseError extends Schema.TaggedError<ComputerUseError>()("ComputerUseError", {
  code: ComputerUseErrorCode,
  /** Traces record this, so it must not quote what an app shows or what was typed into it. */
  reason: Schema.String,
  /** What the app showed, for the agent only. Kept out of `message`. */
  screenText: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason;
  }
}
