// 职责：读取助手的“辅助功能/屏幕录制”授权状态，并打开助手自带的授权窗口。
// 边界：每次读取都会短暂启动一次助手（只查询，不弹窗）；授权窗口只在用户主动请求时打开。
//       读取频率由 permissionStatusGate.ts 限制，窗口的排队与取消在 setupWindowQueue.ts。
// 不变量：锁屏时 macOS 会误报未授权，此时状态必须带 sessionLocked，且不得打开授权窗口。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import { ComputerUseError, type ComputerUsePermissionId } from "@n9tools/contracts";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../../processRunner.ts";
import type { OpenPermissionsOptions } from "../protocol.ts";
import type { MacosHelper } from "./MacosHelper.ts";
import * as PermissionStatusGate from "./permissionStatusGate.ts";
import * as SetupWindowQueue from "./setupWindowQueue.ts";

const STATUS_TIMEOUT = "10 seconds";
const STDERR_TAIL_CHARS = 1_000;
const HELPER_BUNDLE_ID = "com.n9tools.n9.computer-use";

const Grant = Schema.Literals(["granted", "not-granted"]);
const decodeStatus = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      accessibility: Grant,
      screenshots: Grant,
      sessionLocked: Schema.optionalKey(Schema.Boolean),
    }),
  ),
);

const permissionError = (reason: string) => (cause: unknown) =>
  new ComputerUseError({ code: "accessibility_error", reason, cause });

/** The reason reaches every client and the agent, so a long crash dump is cut. */
const stderrTail = (stderr: string) => stderr.trim().slice(-STDERR_TAIL_CHARS);

const escapeExtendedRegex = (value: string) => value.replace(/[\\^$.|?*+()[\]{}]/g, "\\$&");

export const make = Effect.fn("computerUse.macos.makePermissions")(function* (input: {
  /** Looked up for every launch, because an update can move or remove the helper. */
  readonly helper: Effect.Effect<MacosHelper, ComputerUseError>;
  /** Called with every status read while the screen is unlocked. */
  readonly onStatus: (status: PermissionStatusGate.PermissionStatus) => Effect.Effect<void>;
}) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const userId = yield* HostProcess.UserId;

  const probe = Effect.gen(function* () {
    const { executablePath } = yield* input.helper;
    const { stdout, stderr, code } = yield* runner.run({
      command: executablePath,
      args: ["--permission-status"],
      timeout: STATUS_TIMEOUT,
      maxOutputBytes: 64 * 1024,
    });
    if (code !== 0) {
      return yield* new ComputerUseError({
        code: "accessibility_error",
        reason: `Could not check computer use permissions: ${stderrTail(stderr) || `N9 Computer Use exited with code ${code}`}`,
      });
    }
    const { accessibility, screenshots, sessionLocked } = yield* decodeStatus(stdout);
    const status: PermissionStatusGate.PermissionStatus = {
      permissions: [
        { id: "accessibility", granted: accessibility === "granted" },
        { id: "screenshots", granted: screenshots === "granted" },
      ],
      ...(sessionLocked === undefined ? {} : { sessionLocked }),
    };
    if (sessionLocked !== true) yield* input.onStatus(status);
    return status;
  }).pipe(
    Effect.catchTags({
      ProcessSpawnError: permissionError("Could not start N9 Computer Use to read permissions."),
      ProcessTimeoutError: permissionError("N9 Computer Use took too long to read permissions."),
      ProcessStdinError: permissionError("Could not read computer use permissions."),
      ProcessOutputLimitError: permissionError("Could not read computer use permissions."),
      ProcessReadError: permissionError("Could not read computer use permissions."),
      SchemaError: permissionError("Could not read computer use permissions."),
    }),
    Effect.withSpan("computerUse.macos.readPermissions"),
  );
  const status = yield* PermissionStatusGate.make(probe);

  // `open -n` always starts another copy. Only this helper's own setup window matches, never
  // its agent or a status read, and that window holds no state worth a graceful exit.
  const closeSetupWindow = Effect.flatMap(input.helper, ({ executablePath }) =>
    runner.run({
      command: "/usr/bin/pkill",
      args: [
        "-KILL",
        ...(userId === undefined ? [] : ["-U", String(userId)]),
        "-f",
        `^${escapeExtendedRegex(executablePath)} --permissions?( |$)`,
      ],
      timeout: STATUS_TIMEOUT,
    }),
  ).pipe(Effect.ignore);
  const setupWindow = yield* SetupWindowQueue.make({
    close: closeSetupWindow,
    open: Effect.fn("computerUse.macos.openSetupWindow")(function* (args) {
      const { appPath } = yield* input.helper;
      // LaunchServices starts it so macOS shows and judges the helper as its own app.
      const opened = yield* runner
        .run({
          command: "/usr/bin/open",
          args: ["-n", appPath, "--args", ...args],
          timeout: STATUS_TIMEOUT,
        })
        .pipe(Effect.mapError(permissionError("Could not open the computer use permissions.")));
      if (opened.code !== 0) {
        return yield* new ComputerUseError({
          code: "accessibility_error",
          reason: "macOS could not open the computer use permissions.",
        });
      }
    }),
  });

  const cancelled = new ComputerUseError({
    code: "accessibility_error",
    reason: "Computer use setup was cancelled because its permissions were reset.",
  });
  const openPermissions = Effect.fn("computerUse.macos.openPermissions")(function* (
    id: ComputerUsePermissionId | undefined,
    options?: OpenPermissionsOptions,
  ) {
    const request = yield* setupWindow.arrive;
    // A read during a reset could still show the old grants.
    yield* setupWindow.awaitReset;
    const { permissions, sessionLocked } = yield* status.peek;
    if (sessionLocked === true) {
      return yield* new ComputerUseError({
        code: "screen_locked",
        reason:
          "The Mac's screen is locked or asleep, so N9 can't see or control windows. Wake and unlock the Mac, then retry.",
      });
    }
    // An error, because a result without a window would read as "already set up".
    if (setupWindow.isCancelled(request)) return yield* cancelled;
    const missing = permissions.find((permission) => !permission.granted);
    const nextStep =
      missing === undefined
        ? null
        : `Grant ${missing.id === "accessibility" ? "Accessibility" : "Screen Recording"} to N9 Computer Use.`;
    const alreadyGranted =
      id === undefined
        ? missing === undefined
        : options?.skipGranted === true &&
          permissions.some((permission) => permission.id === id && permission.granted);
    if (alreadyGranted) return { openedSettings: false, launchedHelper: false, nextStep };
    const outcome = yield* setupWindow.open({
      ...request,
      args: [
        ...(id === undefined ? ["--permissions"] : ["--permission", id]),
        ...(options?.locale === undefined ? [] : ["--locale", options.locale]),
      ],
    });
    if (outcome === "cancelled") return yield* cancelled;
    return {
      openedSettings: outcome === "launched" && id !== undefined,
      launchedHelper: true,
      ...(outcome === "queued" ? { launchQueued: true } : {}),
      nextStep,
    };
  });

  // Grants outlive the app, so they are cleared by the helper's bundle id, one service at a time.
  const resetGrant = Effect.fn("computerUse.macos.resetGrant")(function* (service: string) {
    const failed = `Could not reset ${service} for N9 Computer Use.`;
    const reset = yield* runner
      .run({
        command: "/usr/bin/tccutil",
        args: ["reset", service, HELPER_BUNDLE_ID],
        timeout: STATUS_TIMEOUT,
      })
      .pipe(Effect.mapError(permissionError(failed)));
    if (reset.code !== 0) {
      return yield* new ComputerUseError({
        code: "accessibility_error",
        reason: `${failed} ${stderrTail(reset.stderr)}`.trim(),
      });
    }
  });
  const resetPermissions = setupWindow
    .reset(
      resetGrant("Accessibility").pipe(
        Effect.andThen(resetGrant("ScreenCapture")),
        // A partial reset may already have revoked a grant.
        Effect.ensuring(status.invalidate),
      ),
    )
    .pipe(Effect.withSpan("computerUse.macos.resetPermissions"));

  return { permissions: status.read, openPermissions, resetPermissions };
});
