// 职责：读取助手的“辅助功能/屏幕录制”授权状态，并打开助手自带的授权窗口。
// 边界：每次读取都会短暂启动一次助手（只查询，不弹窗）；授权窗口只在用户主动请求时打开。
// 不变量：锁屏时 macOS 会误报未授权，此时必须报 screen_locked 而不是把用户引去系统设置。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import {
  ComputerUseError,
  type ComputerUsePermission,
  type ComputerUsePermissionId,
} from "@n9tools/contracts";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ProcessRunner from "../../processRunner.ts";
import type { MacosHelper } from "./MacosHelper.ts";

// A read takes the helper about two seconds, so a polling client shares one answer.
const STATUS_TTL = "5 seconds";
const STATUS_TIMEOUT = "10 seconds";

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

const escapeExtendedRegex = (value: string) => value.replace(/[\\^$.|?*+()[\]{}]/g, "\\$&");

export const make = Effect.fn("computerUse.macos.makePermissions")(function* (helper: MacosHelper) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const userId = yield* HostProcess.UserId;

  const readStatus = Effect.gen(function* () {
    const { stdout } = yield* runner.run({
      command: helper.executablePath,
      args: ["--permission-status"],
      timeout: STATUS_TIMEOUT,
      maxOutputBytes: 64 * 1024,
    });
    const status = yield* decodeStatus(stdout);
    if (status.sessionLocked === true) {
      return yield* new ComputerUseError({
        code: "screen_locked",
        reason:
          "The Mac's screen is locked or asleep, so N9 can't see or control windows. Wake and unlock the Mac, then retry.",
      });
    }
    const permissions: ReadonlyArray<ComputerUsePermission> = [
      { id: "accessibility", granted: status.accessibility === "granted" },
      { id: "screenshots", granted: status.screenshots === "granted" },
    ];
    return permissions;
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
  const [permissions, invalidate] = yield* Effect.cachedInvalidateWithTTL(readStatus, STATUS_TTL);

  const setupWindow = yield* Semaphore.make(1);
  const openPermissions = Effect.fn("computerUse.macos.openPermissions")(function* (
    id: ComputerUsePermissionId | undefined,
  ) {
    const current = yield* permissions;
    if (id === undefined && current.every((permission) => permission.granted)) return;
    // `open -n` always starts another copy. Only this helper's own setup window matches, never
    // its agent or a status read, and that window holds no state worth a graceful exit.
    yield* runner
      .run({
        command: "/usr/bin/pkill",
        args: [
          "-KILL",
          ...(userId === undefined ? [] : ["-U", String(userId)]),
          "-f",
          `^${escapeExtendedRegex(helper.executablePath)} --permissions?( |$)`,
        ],
        timeout: STATUS_TIMEOUT,
      })
      .pipe(Effect.ignore);
    // LaunchServices starts it so macOS shows and judges the helper as its own app.
    const opened = yield* runner
      .run({
        command: "/usr/bin/open",
        args: [
          "-n",
          helper.appPath,
          "--args",
          ...(id === undefined ? ["--permissions"] : ["--permission", id]),
        ],
        timeout: STATUS_TIMEOUT,
      })
      .pipe(Effect.mapError(permissionError("Could not open the computer use permissions.")));
    if (opened.code !== 0) {
      return yield* new ComputerUseError({
        code: "accessibility_error",
        reason: "macOS could not open the computer use permissions.",
      });
    }
    yield* invalidate;
  }, setupWindow.withPermits(1));

  return { permissions, openPermissions };
});
